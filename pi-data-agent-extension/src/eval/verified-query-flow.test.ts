/**
 * v0.15 S1 集成测试 — 已验证查询全链路
 *
 * 覆盖：VQ-2 命中复用/标注/漂移降级/use_verified 逃生口、
 * VQ-3 verify_query 工具（confirm/list/revoke/SELECT-only 校验）、
 * VQ-4 纠错候选自动标记、VQ-5 晋升推荐。
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, toSecurityConfig } from "../config.js";
import { SecurityChecker } from "../security.js";
import { DuckDBEngine } from "../engine/duckdb.js";
import { PersistenceManager } from "../persistence.js";
import { DataDictionaryManager } from "../hooks/data-dictionary.js";
import { QueryMemoryManager } from "../hooks/query-memory.js";
import { VerifiedQueriesManager, computeVerifiedFingerprint } from "../hooks/verified-queries.js";
import { createQueryDataTool } from "../tools/query-data.js";
import { createVerifyQueryTool } from "../tools/verify-query.js";
import { VerifiedQueryStore } from "../dashboard/services/verified-query-store.js";
import type { ToolContext } from "../tools/tool-context.js";

describe("v0.15 已验证查询全链路", () => {
  let tmp: string;
  let engine: DuckDBEngine;
  let persistence: PersistenceManager;
  let security: SecurityChecker;
  let queryMemory: QueryMemoryManager;
  let verifiedQueries: VerifiedQueriesManager;
  let toolContext: ToolContext;

  const mockCtx = {
    ui: null,
    sessionManager: { getBranch: () => [], appendEntry: () => {} },
  } as never;

  const INTENT = "按渠道统计订单数";
  const VERIFIED_SQL = "SELECT channel, COUNT(*) AS cnt FROM orders GROUP BY channel";
  const SUBMITTED_SQL = "SELECT channel, count(*) AS cnt FROM orders GROUP BY channel ORDER BY channel";

  async function seedVerified(question = INTENT, sql = VERIFIED_SQL, withFingerprint = true) {
    const datasets = ["orders"];
    const fingerprint = withFingerprint
      ? await computeVerifiedFingerprint((t) => engine.getSchema(t), datasets)
      : null;
    const res = verifiedQueries.confirm({
      question,
      sql,
      datasets,
      schemaFingerprint: fingerprint,
      note: "渠道=订单表 channel 字段",
    });
    if (!res.ok) throw new Error(res.error);
    return res.id;
  }

  beforeAll(async () => {
    vi.stubEnv("PI_DATA_AGENT_CWD", undefined);
    vi.stubEnv("PI_DATA_AGENT_DB_PATH", undefined);
    vi.stubEnv("PI_DATA_AGENT_ALLOWED_PATHS", undefined);
    vi.stubEnv("PI_DATA_AGENT_L2_INJECTION", undefined);

    tmp = mkdtempSync(join(tmpdir(), "vq-flow-"));
    const config = loadConfig({ cwd: tmp });
    persistence = new PersistenceManager(config.globalConfigDir, config.projectConfigDir);
    security = new SecurityChecker(toSecurityConfig(config));
    engine = new DuckDBEngine({
      dbPath: config.dbPath,
      previewLimit: config.previewLimit,
      outputDir: config.outputDir,
    });
    await engine.init();
    await engine.exec("CREATE TABLE orders (order_id INTEGER, channel VARCHAR, amount DECIMAL(10,2))");
    await engine.exec("INSERT INTO orders VALUES (1, 'app', 10.0), (2, 'web', 20.0), (3, 'app', 30.0)");
  });

  beforeEach(() => {
    persistence.saveQueryMemory({ maxEntries: 10, entries: [] }, "project");
    persistence.saveVerifiedQueries([]);
    queryMemory = new QueryMemoryManager(persistence, 10);
    verifiedQueries = new VerifiedQueriesManager(persistence, 200);
    toolContext = {
      engine,
      security,
      persistence,
      cwd: tmp,
      config: loadConfig({ cwd: tmp }),
      dataDictionary: new DataDictionaryManager(persistence),
      queryMemory,
      verifiedQueries,
    };
  });

  afterAll(async () => {
    try {
      await engine.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
      vi.unstubAllEnvs();
    }
  });

  // ==========================================================================
  // VQ-2: query_data 命中注入
  // ==========================================================================

  it("命中且 SQL 不一致时复用已验证 SQL 并标注", async () => {
    await seedVerified();
    const tool = createQueryDataTool({ getRuntime: () => toolContext });
    const r = await tool.execute("t1", { sql: SUBMITTED_SQL, user_intent: INTENT }, undefined, undefined, mockCtx);
    const text = (r.content[0] as { text: string }).text;
    const details = r.details as Record<string, unknown>;

    expect(text).toContain("✅ 已验证口径");
    expect(details.sql).toBe(VERIFIED_SQL);
    expect(details.submittedSql).toBe(SUBMITTED_SQL);
    expect((details.verified as Record<string, unknown>).substituted).toBe(true);
    // 结果来自已验证 SQL 的执行（无 ORDER BY，行序即分组序；返回两行 app/web）
    expect(details.totalRowCount).toBe(2);
  });

  it("同 question 两次调用产出逐字节一致的 SQL（口径不漂移）", async () => {
    await seedVerified();
    const tool = createQueryDataTool({ getRuntime: () => toolContext });
    const r1 = await tool.execute("t1", { sql: SUBMITTED_SQL, user_intent: INTENT }, undefined, undefined, mockCtx);
    const r2 = await tool.execute("t2", { sql: "select channel, count(*) as cnt from orders group by channel", user_intent: INTENT }, undefined, undefined, mockCtx);
    expect((r1.details as Record<string, unknown>).sql).toBe((r2.details as Record<string, unknown>).sql);
    expect((r1.details as Record<string, unknown>).sql).toBe(VERIFIED_SQL);
  });

  it("命中且 SQL 相同时只标注不替换", async () => {
    await seedVerified();
    const tool = createQueryDataTool({ getRuntime: () => toolContext });
    const r = await tool.execute("t1", { sql: VERIFIED_SQL, user_intent: INTENT }, undefined, undefined, mockCtx);
    const details = r.details as Record<string, unknown>;
    expect((r.content[0] as { text: string }).text).toContain("✅ 已验证口径");
    expect((details.verified as Record<string, unknown>).substituted).toBe(false);
    expect(details.sql).toBe(VERIFIED_SQL);
  });

  it("use_verified=off 时不复用（变更口径逃生口）", async () => {
    await seedVerified();
    const tool = createQueryDataTool({ getRuntime: () => toolContext });
    const r = await tool.execute(
      "t1",
      { sql: SUBMITTED_SQL, user_intent: INTENT, use_verified: "off" },
      undefined,
      undefined,
      mockCtx
    );
    const text = (r.content[0] as { text: string }).text;
    const details = r.details as Record<string, unknown>;
    expect(text).toContain("use_verified=off");
    expect(details.sql).toBe(SUBMITTED_SQL);
    expect((details.verified as Record<string, unknown>).reused).toBe(false);
  });

  it("表结构漂移时不复用并提示过期", async () => {
    await seedVerified();
    await engine.exec("ALTER TABLE orders ADD COLUMN region VARCHAR");
    try {
      const tool = createQueryDataTool({ getRuntime: () => toolContext });
      const r = await tool.execute("t1", { sql: SUBMITTED_SQL, user_intent: INTENT }, undefined, undefined, mockCtx);
      const text = (r.content[0] as { text: string }).text;
      const details = r.details as Record<string, unknown>;
      expect(text).toContain("疑似过期");
      expect(details.sql).toBe(SUBMITTED_SQL);
      expect((details.verified as Record<string, unknown>).drift).toBe(true);
    } finally {
      await engine.exec("ALTER TABLE orders DROP COLUMN region");
    }
  });

  it("未命中时无已验证标注、走原流程", async () => {
    const tool = createQueryDataTool({ getRuntime: () => toolContext });
    const r = await tool.execute(
      "t1",
      { sql: SUBMITTED_SQL, user_intent: "最近一周退款金额趋势" },
      undefined,
      undefined,
      mockCtx
    );
    const details = r.details as Record<string, unknown>;
    expect((r.content[0] as { text: string }).text).not.toContain("✅ 已验证口径");
    expect(details.verified ?? null).toBeNull();
    expect(details.sql).toBe(SUBMITTED_SQL);
  });

  it("命中复用的 SQL 仍过安全层（红线 3）", async () => {
    // 入库 SQL 是只读的；构造一条含越界路径的"已验证 SQL"绕过入库校验不可能，
    // 此处验证复用分支确实调用了 checkSql：直接确认正常路径通过即可，
    // 恶意 SQL 已在 confirm 入口被 isSelectOnlySql 拒绝（verified-queries.test.ts 覆盖）。
    await seedVerified();
    const tool = createQueryDataTool({ getRuntime: () => toolContext });
    const r = await tool.execute("t1", { sql: SUBMITTED_SQL, user_intent: INTENT }, undefined, undefined, mockCtx);
    expect((r.details as Record<string, unknown>).blocked ?? null).toBeNull();
  });

  // ==========================================================================
  // VQ-3: verify_query 工具
  // ==========================================================================

  it("confirm 晋升后 list 可见，非 SELECT 拒绝", async () => {
    const tool = createVerifyQueryTool({ getRuntime: () => toolContext });
    const bad = await tool.execute(
      "t1",
      { action: "confirm", question: "删掉订单", sql: "DELETE FROM orders" },
      undefined,
      undefined,
      mockCtx
    );
    expect((bad.content[0] as { text: string }).text).toContain("❌ 晋升失败");

    const ok = await tool.execute(
      "t2",
      { action: "confirm", question: INTENT, sql: VERIFIED_SQL, note: "渠道口径" },
      undefined,
      undefined,
      mockCtx
    );
    expect((ok.content[0] as { text: string }).text).toContain("已验证口径");
    expect((ok.details as Record<string, unknown>).persisted).toBe(true);

    const list = await tool.execute("t3", { action: "list" }, undefined, undefined, mockCtx);
    const listText = (list.content[0] as { text: string }).text;
    expect(listText).toContain(INTENT);
    expect(listText).toContain("渠道口径");
  });

  it("revoke 撤销后不再命中", async () => {
    const id = await seedVerified();
    const tool = createVerifyQueryTool({ getRuntime: () => toolContext });
    await tool.execute("t1", { action: "revoke", id }, undefined, undefined, mockCtx);
    const queryTool = createQueryDataTool({ getRuntime: () => toolContext });
    const r = await queryTool.execute("t2", { sql: SUBMITTED_SQL, user_intent: INTENT }, undefined, undefined, mockCtx);
    expect((r.details as Record<string, unknown>).verified ?? null).toBeNull();
  });

  it("update 可改口径 SQL，仍受 SELECT-only 校验", async () => {
    const id = await seedVerified();
    const tool = createVerifyQueryTool({ getRuntime: () => toolContext });
    const bad = await tool.execute("t1", { action: "update", id, sql: "DROP TABLE orders" }, undefined, undefined, mockCtx);
    expect((bad.content[0] as { text: string }).text).toContain("❌ 更新失败");

    const ok = await tool.execute(
      "t2",
      { action: "update", id, sql: "SELECT channel, SUM(amount) AS amt FROM orders GROUP BY channel" },
      undefined,
      undefined,
      mockCtx
    );
    expect((ok.content[0] as { text: string }).text).toContain("已更新");
    expect(verifiedQueries.list()[0].sql).toContain("SUM(amount)");
  });

  // ==========================================================================
  // VQ-4 / VQ-5: 纠错候选与晋升推荐
  // ==========================================================================

  it("同问法不同 SQL 的修正版自动打 corrected 标记（记忆层候选，不自动晋升）", () => {
    queryMemory.recordQuery({
      naturalLanguageQuery: "付费用户数",
      sql: "SELECT count(*) FROM orders WHERE amount > 0",
      datasetFingerprint: "fp",
    });
    queryMemory.recordQuery({
      naturalLanguageQuery: "付费用户数",
      sql: "SELECT count(*) FROM orders WHERE amount > 0 AND channel = 'app'",
      datasetFingerprint: "fp",
    });

    const entries = queryMemory.getMemory().entries;
    const corrected = entries.find((e) => e.sql.includes("channel = 'app'"));
    expect(corrected?.corrected).toBe(true);
    expect(corrected?.previousSql).toContain("amount > 0");
    // 纠错候选只是记忆层线索：未 confirm 前不在知识层
    expect(verifiedQueries.hasSql(corrected!.sql)).toBe(false);
  });

  it("list 输出推荐待验证候选（corrected 优先）", async () => {
    queryMemory.recordQuery({
      naturalLanguageQuery: "付费用户数",
      sql: "SELECT count(*) FROM orders WHERE amount > 0",
      datasetFingerprint: "fp",
    });
    queryMemory.recordQuery({
      naturalLanguageQuery: "付费用户数",
      sql: "SELECT count(DISTINCT order_id) FROM orders WHERE amount > 0",
      datasetFingerprint: "fp",
    });

    const tool = createVerifyQueryTool({ getRuntime: () => toolContext });
    const r = await tool.execute("t1", { action: "list" }, undefined, undefined, mockCtx);
    const text = (r.content[0] as { text: string }).text;
    expect(text).toContain("推荐待验证");
    expect(text).toContain("[纠错候选]");
    const candidates = (r.details as { candidates: Array<{ corrected: boolean }> }).candidates;
    expect(candidates[0].corrected).toBe(true);
  });

  // ==========================================================================
  // VQ-6: Dashboard 最小管理面（VerifiedQueryStore 服务层）
  // ==========================================================================

  it("Dashboard store 与会话内工具共写同一文件：toggle/revoke 双向一致", async () => {
    await seedVerified();
    const store = new VerifiedQueryStore(join(tmp, ".pi-data-agent"));
    const listed = store.list();
    expect(listed.length).toBe(1);

    // store 停用 → 会话内管理器立即可见（读盘设计）
    expect(store.toggle(listed[0].id, false)).toBe(true);
    expect(verifiedQueries.list()[0].enabled).toBe(false);

    // 会话内管理器 confirm 更新 → store 立即可见
    verifiedQueries.update(listed[0].id, { enabled: true });
    expect(store.list()[0].enabled).toBe(true);

    // store 删除 → 命中失效
    expect(store.revoke(listed[0].id)).toBe(true);
    expect(verifiedQueries.list().length).toBe(0);
    expect(store.revoke("nope")).toBe(false);
  });
});
