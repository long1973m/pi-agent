/**
 * v0.16 DC-1/DC-2/DC-3 — 项目级默认口径与度量粒度测试（vitest）
 *
 * 覆盖（spec §2.3 验收标准）：
 * - DC-1：4 个出厂种子幂等入库；granularity 缺失老口径按 per-row 提示补全；
 *         用户停用/编辑后不被种子覆盖；损坏文件不覆盖
 * - DC-2："客单价是多少"→ 结果带默认口径标注与粒度；命中已验证口径时不叠加；
 *         用户显式口径优先提示；无命中不标注
 * - DC-3：按行 AVG 冒充每单 → 粒度警示出现且不拦截；粒度一致 SQL 不警示
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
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
import { readMetricsRaw } from "../metrics/metric-definitions.js";
import {
  DEFAULT_CALIBER_SEEDS,
  ensureDefaultCalibers,
  listDefaultCalibers,
  matchDefaultCalibers,
  formatCaliberNoteLine,
  formatDefaultCaliberNote,
  hasExplicitCaliberOverride,
  checkGranularity,
  isDefaultCaliber,
} from "../metrics/default-calibers.js";
import type { MetricEntry } from "../dashboard/types.js";
import type { ToolContext } from "../tools/tool-context.js";

function readMetrics(dir: string): MetricEntry[] {
  return readMetricsRaw(dir).metrics;
}

function defaultCaliber(partial: Partial<MetricEntry> & { name: string }): MetricEntry {
  return {
    id: partial.id ?? `cal_${partial.name}`,
    kind: "default-caliber",
    definition: partial.definition ?? "测试口径",
    granularity: partial.granularity ?? "per-order",
    datasets: [],
    status: "user-confirmed",
    source: "user",
    revision: 0,
    updatedAt: new Date().toISOString(),
    archived: false,
    active: true,
    ...partial,
  };
}

// ============================================================================
// DC-1：种子幂等入库
// ============================================================================

describe("DC-1 默认口径种子", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "caliber-seed-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("空项目首次写入 4 个出厂种子（含 granularity/分母/含退货字段）", () => {
    expect(ensureDefaultCalibers(dir)).toBe(true);

    const defaults = readMetrics(dir).filter(isDefaultCaliber);
    expect(defaults).toHaveLength(DEFAULT_CALIBER_SEEDS.length);
    const names = defaults.map((m) => m.name);
    expect(names).toEqual(expect.arrayContaining(["销售额", "客单价", "复购率", "退货率"]));

    const aov = defaults.find((m) => m.name === "客单价")!;
    expect(aov.granularity).toBe("per-order");
    expect(aov.denominator).toBe("有效订单数");
    expect(aov.includeReturns).toBe(false);
    expect(aov.active).toBe(true);

    const repurchase = defaults.find((m) => m.name === "复购率")!;
    expect(repurchase.granularity).toBe("per-customer");
    const returnRate = defaults.find((m) => m.name === "退货率")!;
    expect(returnRate.includeReturns).toBe(true);
  });

  it("幂等：重复入库不产生重复条目、不递增 revision", () => {
    expect(ensureDefaultCalibers(dir)).toBe(true);
    const first = readMetricsRaw(dir);

    expect(ensureDefaultCalibers(dir)).toBe(false);
    const second = readMetricsRaw(dir);

    expect(second.metrics).toHaveLength(first.metrics.length);
    expect(second.revision).toBe(first.revision);
  });

  it("已有 default-caliber 条目（含用户停用）→ 种子不再写入、不覆盖用户修改", () => {
    ensureDefaultCalibers(dir);
    const { metrics, revision } = readMetricsRaw(dir);
    const edited = metrics.map((m) => (m.name === "客单价" ? { ...m, active: false, definition: "用户自定义口径" } : m));
    writeFileSync(
      join(dir, "metrics.json"),
      JSON.stringify({ data: edited, revision: revision + 1, updatedAt: new Date().toISOString() }),
      "utf-8"
    );

    expect(ensureDefaultCalibers(dir)).toBe(false);
    const aov = readMetrics(dir).find((m) => m.name === "客单价")!;
    expect(aov.active).toBe(false);
    expect(aov.definition).toBe("用户自定义口径");
  });

  it("已有普通指标不被种子挤掉（追加而非重写）", () => {
    writeFileSync(
      join(dir, "metrics.json"),
      JSON.stringify([
        { id: "m1", name: "GMV", definition: "已支付订单金额求和", datasets: ["orders"], updatedAt: new Date().toISOString() },
      ]),
      "utf-8"
    );

    ensureDefaultCalibers(dir);
    const all = readMetrics(dir);
    expect(all).toHaveLength(1 + DEFAULT_CALIBER_SEEDS.length);
    expect(all[0].name).toBe("GMV");
  });

  it("metrics.json 损坏时绝不用种子覆盖原文件", () => {
    writeFileSync(join(dir, "metrics.json"), "{not valid json", "utf-8");
    expect(ensureDefaultCalibers(dir)).toBe(false);
    expect(readFileSync(join(dir, "metrics.json"), "utf-8")).toBe("{not valid json");
  });

  it("granularity 缺失的老口径视为 per-row 并提示补全", () => {
    const line = formatCaliberNoteLine(defaultCaliber({ name: "毛利率", definition: "毛利 ÷ 收入", granularity: undefined }));
    expect(line).toContain("粒度：每行");
    expect(line).toContain("补全 granularity 字段");
  });
});

// ============================================================================
// DC-2：命中匹配与标注
// ============================================================================

describe("DC-2 默认口径注入与标注", () => {
  const metrics = [
    defaultCaliber({ id: "cal_sales", name: "销售额", definition: "剔除取消/退货订单后 SUM(数量 × 单价)", includeReturns: false }),
    defaultCaliber({ id: "cal_aov", name: "客单价", definition: "销售额 ÷ 有效订单数", denominator: "有效订单数", includeReturns: false }),
    defaultCaliber({ id: "cal_off", name: "停用指标", active: false }),
    defaultCaliber({ id: "cal_archived", name: "归档指标", archived: true }),
  ];

  it("user_intent 命中度量名 → 标注「📐 默认口径」含粒度", () => {
    const matched = matchDefaultCalibers("这份数据的客单价是多少", "SELECT 1", metrics);
    expect(matched.map((m) => m.name)).toEqual(["客单价"]);

    const note = formatDefaultCaliberNote(matched);
    expect(note).toContain("📐 默认口径：客单价 = 销售额 ÷ 有效订单数");
    expect(note).toContain("粒度：每单");
    expect(note).toContain("分母：有效订单数");
    expect(note).toContain("不含退货/取消单");
  });

  it("无命中 / 停用 / 归档条目不参与匹配", () => {
    expect(matchDefaultCalibers("按渠道统计订单数", "SELECT channel, COUNT(*) FROM orders GROUP BY channel", metrics)).toHaveLength(0);
    expect(matchDefaultCalibers("停用指标是多少", "SELECT 1", metrics)).toHaveLength(0);
    expect(matchDefaultCalibers("归档指标是多少", "SELECT 1", metrics)).toHaveLength(0);
  });

  it("用户显式口径 → 标注加'以用户口径为准'提示（只对照不改写）", () => {
    const matched = matchDefaultCalibers("客单价是多少（口径：含退货）", "SELECT 1", metrics);
    const note = formatDefaultCaliberNote(matched, { userOverride: hasExplicitCaliberOverride("客单价是多少（口径：含退货）") });
    expect(note).toContain("用户指定口径");
    expect(note).toContain("冲突以用户口径为准");
    expect(hasExplicitCaliberOverride("客单价是多少")).toBe(false);
    expect(hasExplicitCaliberOverride("按不含退货口径算销售额")).toBe(true);
  });
});

// ============================================================================
// DC-3：粒度校验（警示不拦截）
// ============================================================================

describe("DC-3 粒度校验", () => {
  const aov = defaultCaliber({ name: "客单价", definition: "销售额 ÷ 有效订单数", granularity: "per-order" });

  it("每单类问法 + 按行 AVG → 粒度不符警示", () => {
    const warn = checkGranularity(aov, "这份数据的客单价是多少", "SELECT AVG(amount) FROM orders");
    expect(warn).not.toBeNull();
    expect(warn!.message).toContain("粒度不符");
    expect(warn!.message).toContain("每单");
    expect(warn!.message).toContain("不拦截");
  });

  it("按订单分组/去重计数的 SQL → 粒度一致不警示", () => {
    expect(
      checkGranularity(aov, "客单价是多少", "SELECT AVG(o_amt) FROM (SELECT order_id, SUM(amount) o_amt FROM orders GROUP BY order_id)")
    ).toBeNull();
    expect(
      checkGranularity(aov, "客单价是多少", "SELECT SUM(amount) / COUNT(DISTINCT order_id) FROM orders")
    ).toBeNull();
  });

  it("per-customer 粒度同理（按客户去重/分组是证据）", () => {
    const repurchase = defaultCaliber({ name: "复购率", definition: "下单 ≥2 次客户 ÷ 全部客户", granularity: "per-customer" });
    expect(checkGranularity(repurchase, "每位客户的复购率是多少", "SELECT AVG(x) FROM t")).not.toBeNull();
    expect(
      checkGranularity(repurchase, "每位客户的复购率是多少", "SELECT COUNT(*) FROM (SELECT customer_id FROM t GROUP BY customer_id HAVING COUNT(*) >= 2)")
    ).toBeNull();
  });

  it("无每单位问法 / per-row 口径 / 无聚合 → 不警示", () => {
    expect(checkGranularity(aov, "销售额是多少", "SELECT AVG(amount) FROM orders")).toBeNull();
    const rowMetric = defaultCaliber({ name: "行金额", granularity: "per-row" });
    expect(checkGranularity(rowMetric, "每单行金额是多少", "SELECT AVG(amount) FROM orders")).toBeNull();
    expect(checkGranularity(aov, "客单价明细", "SELECT * FROM orders")).toBeNull();
  });
});

// ============================================================================
// query_data 集成：标注进结果头部、优先级链、警示不拦截
// ============================================================================

describe("DC-2/DC-3 query_data 集成", () => {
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

  beforeAll(async () => {
    vi.stubEnv("PI_DATA_AGENT_CWD", undefined);
    vi.stubEnv("PI_DATA_AGENT_DB_PATH", undefined);
    vi.stubEnv("PI_DATA_AGENT_ALLOWED_PATHS", undefined);
    vi.stubEnv("PI_DATA_AGENT_L2_INJECTION", undefined);

    tmp = mkdtempSync(join(tmpdir(), "caliber-flow-"));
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

    // 出厂种子入库（session_start 同款入口）
    ensureDefaultCalibers(config.projectConfigDir);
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

  it("『客单价是多少』→ 结果头部带默认口径标注与粒度；行级 AVG → 粒度警示且不拦截", async () => {
    const tool = createQueryDataTool({ getRuntime: () => toolContext });
    const r = await tool.execute(
      "t1",
      { sql: "SELECT AVG(amount) AS avg_amt FROM orders", user_intent: "这份数据的客单价是多少" },
      undefined,
      undefined,
      mockCtx
    );
    const text = (r.content[0] as { text: string }).text;
    const details = r.details as Record<string, unknown>;

    expect(text).toContain("📐 默认口径：客单价");
    expect(text).toContain("粒度：每单");
    // 标注在结果头部
    expect(text.indexOf("📐 默认口径")).toBeLessThan(text.indexOf("avg_amt"));
    // 粒度警示出现，但查询照常执行返回
    expect(text).toContain("粒度不符");
    expect(details.granularityWarning).toBeTruthy();
    expect(details.totalRowCount).toBe(1);
    expect((details.defaultCaliber as Array<{ name: string }>)[0].name).toBe("客单价");
  });

  it("粒度一致的 SQL（按订单去重计数）→ 无粒度警示", async () => {
    const tool = createQueryDataTool({ getRuntime: () => toolContext });
    const r = await tool.execute(
      "t2",
      { sql: "SELECT SUM(amount) / COUNT(DISTINCT order_id) AS aov FROM orders", user_intent: "这份数据的客单价是多少" },
      undefined,
      undefined,
      mockCtx
    );
    const text = (r.content[0] as { text: string }).text;
    expect(text).toContain("📐 默认口径：客单价");
    expect(text).not.toContain("粒度不符");
    expect((r.details as Record<string, unknown>).granularityWarning).toBeUndefined();
  });

  it("命中已验证口径并复用 → 不叠加默认口径标注（D-4 优先级）", async () => {
    const datasets = ["orders"];
    const fingerprint = await computeVerifiedFingerprint((t) => engine.getSchema(t), datasets);
    const res = verifiedQueries.confirm({
      question: "这份数据的客单价是多少",
      sql: "SELECT AVG(amount) AS avg_amt FROM orders",
      datasets,
      schemaFingerprint: fingerprint,
    });
    if (!res.ok) throw new Error(res.error);

    const tool = createQueryDataTool({ getRuntime: () => toolContext });
    const r = await tool.execute(
      "t3",
      { sql: "SELECT AVG(amount) AS avg_amt FROM orders", user_intent: "这份数据的客单价是多少" },
      undefined,
      undefined,
      mockCtx
    );
    const text = (r.content[0] as { text: string }).text;
    expect(text).toContain("✅ 已验证口径");
    expect(text).not.toContain("📐 默认口径");
    expect((r.details as Record<string, unknown>).defaultCaliber).toBeUndefined();
  });

  it("用户显式口径 → 默认口径仅作对照并提示以用户口径为准", async () => {
    const tool = createQueryDataTool({ getRuntime: () => toolContext });
    const r = await tool.execute(
      "t4",
      { sql: "SELECT AVG(amount) AS avg_amt FROM orders", user_intent: "客单价是多少（口径：含退货）" },
      undefined,
      undefined,
      mockCtx
    );
    const text = (r.content[0] as { text: string }).text;
    expect(text).toContain("用户指定口径");
    expect(text).toContain("冲突以用户口径为准");
  });

  it("未命中默认度量 → 无默认口径标注", async () => {
    const tool = createQueryDataTool({ getRuntime: () => toolContext });
    const r = await tool.execute(
      "t5",
      { sql: "SELECT channel, COUNT(*) AS cnt FROM orders GROUP BY channel", user_intent: "按渠道统计订单数" },
      undefined,
      undefined,
      mockCtx
    );
    const text = (r.content[0] as { text: string }).text;
    expect(text).not.toContain("📐 默认口径");
    expect((r.details as Record<string, unknown>).defaultCaliber).toBeUndefined();
  });

  it("listDefaultCalibers 只返回可用默认口径", () => {
    const list = listDefaultCalibers(join(tmp, ".pi-data-agent"));
    expect(list.length).toBeGreaterThanOrEqual(4);
    expect(list.every((m) => isDefaultCaliber(m) && m.active !== false && !m.archived)).toBe(true);
  });
});
