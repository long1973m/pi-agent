/**
 * v0.21 M3 Trust Pipeline Step 1 回归
 *
 * - 口径解析优先级：user > verified > default > dictionary > model
 * - 确定性检查：granularity / filter_consistency / partial_period / result_sanity / verified_drift
 * - provenance：revisioned 索引、可查询、SQL hash、schemaVersion
 * - query_data 集成：provenance id 出现在文本与 details；feature flag 可关闭
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  resolveAnalysisContext,
  runDeterministicChecks,
  ProvenanceStore,
  isTrustPipelineEnabled,
  type AnalysisContext,
} from "../trust/index.js";
import { CURRENT_SCHEMA_VERSION } from "../store/revisioned-store.js";
import type { VerifiedMatch } from "../hooks/verified-queries.js";
import type { VerifiedQueryEntry } from "../types.js";
import type { MetricEntry } from "../dashboard/types.js";
import { DuckDBEngine } from "../engine/duckdb.js";
import { loadConfig, toSecurityConfig } from "../config.js";
import { SecurityChecker } from "../security.js";
import { PersistenceManager } from "../persistence.js";
import { DataDictionaryManager } from "../hooks/data-dictionary.js";
import { QueryMemoryManager } from "../hooks/query-memory.js";
import { VerifiedQueriesManager } from "../hooks/verified-queries.js";
import { createQueryDataTool } from "../tools/query-data.js";
import type { ToolContext } from "../tools/tool-context.js";

// ============================================================================
// Fixtures
// ============================================================================

function metric(over: Partial<MetricEntry> = {}): MetricEntry {
  return {
    id: "m-aov",
    name: "客单价",
    definition: "销售额 / 有效订单数",
    datasets: ["orders"],
    status: "user-confirmed",
    source: "user",
    revision: 1,
    updatedAt: "2026-01-01T00:00:00Z",
    archived: false,
    kind: "default-caliber",
    granularity: "per-order",
    active: true,
    ...over,
  };
}

function verifiedEntry(over: Partial<VerifiedQueryEntry> = {}): VerifiedQueryEntry {
  return {
    id: "vq_1",
    question: "这份数据的客单价是多少",
    questionVariants: [],
    sql: "SELECT SUM(amount) / COUNT(DISTINCT order_id) AS aov FROM orders",
    datasets: ["orders"],
    schemaFingerprint: null,
    metricIds: [],
    verifiedBy: "user",
    verifiedAt: "2026-01-01T00:00:00Z",
    enabled: true,
    hitCount: 3,
    ...over,
  };
}

function verifiedMatch(over: Partial<VerifiedQueryEntry> = {}): VerifiedMatch {
  return { entry: verifiedEntry(over), score: 0.9, questionScore: 0.9, fingerprintOk: true };
}

function context(over: Partial<AnalysisContext> = {}): AnalysisContext {
  const input = {
    intent: "这份数据的客单价是多少",
    sql: "SELECT AVG(amount) AS avg_amt FROM orders",
    tables: ["orders"],
    executedBy: "query_data" as const,
  };
  return {
    input,
    submittedSql: input.sql,
    sql: input.sql,
    tables: input.tables,
    calibers: [],
    defaultMatches: [],
    verifiedMatch: null,
    verifiedDecision: "none",
    explicitOverride: false,
    timeColumns: [],
    ...over,
  };
}

// ============================================================================
// 解析优先级
// ============================================================================

describe("M3 口径解析优先级", () => {
  it("verified 命中且未漂移 → 复用已验证 SQL，默认口径仍被解析用于对照", async () => {
    const ctx = await resolveAnalysisContext(
      { intent: "这份数据的客单价是多少", sql: "SELECT AVG(amount) AS a FROM orders", tables: ["orders"], executedBy: "query_data" },
      {
        verifiedQueries: { findMatch: () => verifiedMatch() },
        defaultCalibers: [metric()],
      },
    );
    expect(ctx.verifiedDecision).toBe("reused");
    expect(ctx.sql).toBe(verifiedEntry().sql);
    expect(ctx.calibers[0].kind).toBe("verified");
    expect(ctx.defaultMatches).toHaveLength(1);
  });

  it("用户显式口径 → 复用被跳过，user 口径排第一，verified 标记 stale", async () => {
    const ctx = await resolveAnalysisContext(
      {
        intent: "客单价是多少（口径：含退货）",
        sql: "SELECT AVG(amount) AS a FROM orders",
        tables: ["orders"],
        executedBy: "query_data",
      },
      {
        verifiedQueries: { findMatch: () => verifiedMatch() },
        defaultCalibers: [metric()],
      },
    );
    expect(ctx.explicitOverride).toBe(true);
    expect(ctx.verifiedDecision).toBe("skipped");
    expect(ctx.sql).toBe("SELECT AVG(amount) AS a FROM orders");
    expect(ctx.calibers[0].kind).toBe("user");
    expect(ctx.calibers.find((c) => c.kind === "verified")?.stale).toBe(true);
  });

  it("指纹漂移 → 不复用，decision=drift", async () => {
    const ctx = await resolveAnalysisContext(
      { intent: "这份数据的客单价是多少", sql: "SELECT 1", tables: ["orders"], executedBy: "query_data" },
      {
        verifiedQueries: { findMatch: () => verifiedMatch({ schemaFingerprint: "old" }) },
        computeFingerprint: async () => "new",
      },
    );
    expect(ctx.verifiedDecision).toBe("drift");
    expect(ctx.sql).toBe("SELECT 1");
    expect(ctx.calibers.find((c) => c.kind === "verified")?.stale).toBe(true);
  });

  it("use_verified=false → 跳过复用", async () => {
    const ctx = await resolveAnalysisContext(
      { intent: "这份数据的客单价是多少", sql: "SELECT 1", tables: ["orders"], executedBy: "query_data" },
      {
        verifiedQueries: { findMatch: () => verifiedMatch() },
        useVerified: false,
      },
    );
    expect(ctx.verifiedDecision).toBe("skipped");
    expect(ctx.sql).toBe("SELECT 1");
  });

  it("无 verified/default → 使用用户确认过的字典语义", async () => {
    const ctx = await resolveAnalysisContext(
      { intent: "看看订单", sql: "SELECT * FROM orders", tables: ["orders"], executedBy: "query_data" },
      {
        dictionary: new Map([
          ["orders", {
            tableName: "orders",
            columns: [
              { name: "amount", type: "DOUBLE", inferredMeaning: "金额", userMeaning: "成交金额", status: "user-corrected" },
              { name: "channel", type: "VARCHAR", inferredMeaning: "渠道", status: "ai-guessed" },
            ],
          }],
        ]),
      },
    );
    expect(ctx.calibers[0].kind).toBe("dictionary");
    expect(ctx.calibers[0].definition).toContain("amount=成交金额");
    expect(ctx.calibers[0].definition).not.toContain("channel");
  });

  it("什么都没命中 → model 兜底", async () => {
    const ctx = await resolveAnalysisContext(
      { intent: "随便看看", sql: "SELECT 1", tables: ["orders"], executedBy: "query_data" },
      {},
    );
    expect(ctx.calibers).toHaveLength(1);
    expect(ctx.calibers[0].kind).toBe("model");
  });
});

// ============================================================================
// 确定性检查
// ============================================================================

describe("M3 确定性检查", () => {
  it("verified_drift → fail（阻止复用）", async () => {
    const checks = await runDeterministicChecks({
      context: context({ verifiedMatch: verifiedMatch(), verifiedDecision: "drift" }),
    });
    const drift = checks.find((c) => c.id === "verified_drift");
    expect(drift?.status).toBe("fail");
    expect(drift?.severity).toBe("error");
  });

  it("粒度不一致 → warn", async () => {
    const checks = await runDeterministicChecks({
      context: context({ defaultMatches: [metric()] }),
    });
    expect(checks.some((c) => c.id === "granularity" && c.status === "warn")).toBe(true);
  });

  it("声明不含退货但 SQL 没有过滤 → warn", async () => {
    const checks = await runDeterministicChecks({
      context: context({
        input: {
          intent: "不含退货的销售额",
          sql: "SELECT SUM(amount) FROM orders",
          tables: ["orders"],
          executedBy: "query_data",
        },
      }),
    });
    expect(checks.some((c) => c.id === "filter_consistency" && c.status === "warn")).toBe(true);
  });

  it("目标月份数据不完整 → warn", async () => {
    const checks = await runDeterministicChecks({
      context: context({
        input: {
          intent: "12 月销售额",
          sql: "SELECT SUM(amount) FROM orders",
          tables: ["orders"],
          executedBy: "query_data",
        },
        timeColumns: [{ table: "orders", column: "order_date" }],
      }),
      lookupMaxTime: async () => "2011-12-09",
    });
    const partial = checks.find((c) => c.id === "partial_period");
    expect(partial?.status).toBe("warn");
    expect(partial?.message).toContain("不完整");
  });

  it("结果 0 行 / 金额为负 → result_sanity warn", async () => {
    const empty = await runDeterministicChecks({
      context: context(),
      result: { columns: [], rows: [], totalRowCount: 0, truncated: false },
    });
    expect(empty.some((c) => c.id === "result_sanity")).toBe(true);

    const negative = await runDeterministicChecks({
      context: context(),
      result: {
        columns: [{ name: "amount", type: "DOUBLE" }],
        rows: [[-5]],
        totalRowCount: 1,
        truncated: false,
      },
    });
    expect(negative.some((c) => c.id === "result_sanity" && c.message.includes("负值"))).toBe(true);
  });
});

// ============================================================================
// Provenance
// ============================================================================

describe("M3 provenance 存储", () => {
  it("记录 / 查询 / SQL hash / schemaVersion", () => {
    const dir = mkdtempSync(join(tmpdir(), "v021-m3-prov-"));
    try {
      const store = new ProvenanceStore(dir);
      const first = store.record({
        executedBy: "query_data",
        intent: "销售额",
        sql: "SELECT SUM(amount) FROM orders",
        tables: ["orders"],
        calibers: [{ kind: "model", name: "模型自定口径", definition: "未命中" }],
        checks: [],
        rowCount: 1,
        durationMs: 5,
      });
      const second = store.record({
        executedBy: "export_result",
        intent: "导出销售额",
        sql: "SELECT 2",
        tables: ["orders"],
        calibers: [],
        checks: [],
      });

      expect(first.id).toMatch(/^prov-\d{8}-[0-9a-f]{6}$/);
      expect(first.sqlHash).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(store.size()).toBe(2);
      expect(store.list(1)[0].id).toBe(second.id);
      expect(store.get(first.id)?.sql).toBe("SELECT SUM(amount) FROM orders");

      const raw = JSON.parse(readFileSync(join(dir, "provenance", "index.json"), "utf-8"));
      expect(raw.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
      expect(raw.revision).toBe(2);
      expect(Array.isArray(raw.data)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("feature flag 解析：默认开，off/0/false 关闭", () => {
    vi.unstubAllEnvs();
    delete process.env.PI_DATA_AGENT_TRUST_PIPELINE;
    expect(isTrustPipelineEnabled()).toBe(true);
    for (const value of ["off", "0", "false", "OFF"]) {
      vi.stubEnv("PI_DATA_AGENT_TRUST_PIPELINE", value);
      expect(isTrustPipelineEnabled()).toBe(false);
    }
    vi.unstubAllEnvs();
  });
});

// ============================================================================
// query_data 集成
// ============================================================================

describe("M3 query_data 集成", () => {
  let tmp: string;
  let engine: DuckDBEngine;
  let persistence: PersistenceManager;
  let toolContext: ToolContext;
  let verifiedQueries: VerifiedQueriesManager;

  const mockCtx = { ui: null, sessionManager: { getBranch: () => [], appendEntry: () => {} } } as never;

  beforeAll(async () => {
    tmp = mkdtempSync(join(tmpdir(), "v021-m3-query-"));
    const config = loadConfig({ cwd: tmp });
    persistence = new PersistenceManager(config.globalConfigDir, config.projectConfigDir);
    engine = new DuckDBEngine({
      dbPath: config.dbPath,
      previewLimit: config.previewLimit,
      outputDir: config.outputDir,
    });
    await engine.init();
    await engine.exec("CREATE TABLE orders (order_id INTEGER, amount DECIMAL(10,2))");
    await engine.exec("INSERT INTO orders VALUES (1, 10.0), (2, 20.0), (3, 30.0)");
  });

  beforeEach(() => {
    const config = loadConfig({ cwd: tmp });
    persistence.saveQueryMemory({ maxEntries: 10, entries: [] }, "project");
    persistence.saveVerifiedQueries([]);
    verifiedQueries = new VerifiedQueriesManager(persistence, 200);
    toolContext = {
      engine,
      security: new SecurityChecker(toSecurityConfig(config)),
      persistence,
      cwd: tmp,
      config,
      dataDictionary: new DataDictionaryManager(persistence),
      queryMemory: new QueryMemoryManager(persistence, 10),
      verifiedQueries,
    };
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    try {
      await engine.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
      vi.unstubAllEnvs();
    }
  });

  async function runQuery(sql: string, intent: string) {
    const tool = createQueryDataTool({ getRuntime: () => toolContext });
    return tool.execute("t", { sql, user_intent: intent }, undefined, undefined, mockCtx);
  }

  it("普通查询生成 provenance，并出现在文本与 details", async () => {
    const r = await runQuery("SELECT SUM(amount) AS total FROM orders", "销售额是多少");
    const text = (r.content[0] as { text: string }).text;
    const details = r.details as Record<string, unknown>;

    expect(details.provenanceId).toMatch(/^prov-\d{8}-[0-9a-f]{6}$/);
    expect(text).toContain(`🔍 provenance: ${details.provenanceId as string}`);

    const store = new ProvenanceStore(join(tmp, ".pi-data-agent"));
    const entry = store.get(details.provenanceId as string);
    expect(entry?.executedBy).toBe("query_data");
    expect(entry?.sql).toBe("SELECT SUM(amount) AS total FROM orders");
    expect(entry?.calibers[0].kind).toBe("model");
    expect(Array.isArray(entry?.checks)).toBe(true);
  });

  it("命中已验证口径 → provenance 记录 verified 口径与实际执行 SQL", async () => {
    const verifiedSql = "SELECT SUM(amount) / COUNT(DISTINCT order_id) AS aov FROM orders";
    const res = verifiedQueries.confirm({
      question: "这份数据的客单价是多少",
      sql: verifiedSql,
      datasets: ["orders"],
    });
    expect(res.ok).toBe(true);

    const r = await runQuery("SELECT AVG(amount) AS aov FROM orders", "这份数据的客单价是多少");
    const details = r.details as Record<string, unknown>;
    expect((details.verified as { reused?: boolean }).reused).toBe(true);
    expect(details.sql).toBe(verifiedSql);

    const entry = new ProvenanceStore(join(tmp, ".pi-data-agent")).get(details.provenanceId as string);
    expect(entry?.sql).toBe(verifiedSql);
    expect(entry?.calibers[0].kind).toBe("verified");
  });

  it("用户显式口径 → 不复用已验证 SQL，provenance 保留 user 口径", async () => {
    const verifiedSql = "SELECT SUM(amount) / COUNT(DISTINCT order_id) AS aov FROM orders";
    const res = verifiedQueries.confirm({
      question: "这份数据的客单价是多少",
      sql: verifiedSql,
      datasets: ["orders"],
    });
    expect(res.ok).toBe(true);

    const submitted = "SELECT AVG(amount) AS aov FROM orders";
    const r = await runQuery(submitted, "客单价是多少（口径：含退货）");
    const details = r.details as Record<string, unknown>;
    expect((details.verified as { reused?: boolean }).reused).toBeFalsy();
    expect(details.sql).toBe(submitted);

    const entry = new ProvenanceStore(join(tmp, ".pi-data-agent")).get(details.provenanceId as string);
    expect(entry?.calibers.some((c) => c.kind === "user")).toBe(true);
  });

  it("PI_DATA_AGENT_TRUST_PIPELINE=off → 不写 provenance、不输出标记", async () => {
    const store = new ProvenanceStore(join(tmp, ".pi-data-agent"));
    const before = store.size();
    vi.stubEnv("PI_DATA_AGENT_TRUST_PIPELINE", "off");
    const r = await runQuery("SELECT 1 AS ok", "测试");
    const text = (r.content[0] as { text: string }).text;
    const details = r.details as Record<string, unknown>;

    expect(details.provenanceId).toBeUndefined();
    expect(text).not.toContain("🔍 provenance");
    expect(store.size()).toBe(before);
  });
});
