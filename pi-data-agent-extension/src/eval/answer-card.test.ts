import { describe, it, expect } from "vitest";

import {
  buildAnswerCard,
  deriveWindow,
  inferDataSources,
  summarizeResult,
  MAX_PREVIEW_ROWS,
} from "../trust/answer-card.js";
import type { AnalysisContext, DeterministicCheck, ResolvedCaliber } from "../trust/types.js";
import type { CheckResultView } from "../trust/checks.js";

/**
 * v0.31 AC-1 答案卡构造器
 *
 * 覆盖 spec §3.6 的 8 条：
 * 1 单行单列 → headline；多行 → 不生成
 * 2 口径优先级与粒度标签
 * 3 SQL 无日期字面量 → window 为空
 * 4 partial_period → dataCutoff / partial
 * 5 预览行 PII 脱敏、≤20 行
 * 6 检查失败/空结果不影响卡片
 * 7 远程限定名原样保留；本地 → dataSources:[{kind:"local"}]
 * 8 同结果同 digest
 */

function ctx(over: Partial<AnalysisContext> = {}): AnalysisContext {
  const calibers: ResolvedCaliber[] = over.calibers ?? [
    { kind: "default", id: "metric_sales", name: "销售额", definition: "SUM(amount)", granularity: "per-order" },
  ];
  return {
    input: { intent: "11 月销售额", sql: "SELECT 1", tables: ["orders"], executedBy: "query_data" },
    submittedSql: "SELECT 1",
    sql: "SELECT 1",
    tables: ["orders"],
    calibers,
    defaultMatches: [],
    verifiedMatch: null,
    verifiedDecision: "none",
    explicitOverride: false,
    timeColumns: [],
    ...over,
  };
}

function res(over: Partial<CheckResultView> = {}): CheckResultView {
  return {
    columns: [{ name: "sales", type: "DOUBLE" }],
    rows: [[12345.6]],
    totalRowCount: 1,
    truncated: false,
    ...over,
  };
}

describe("headline", () => {
  it("单行单列 → 生成 headline", () => {
    const card = buildAnswerCard({ context: ctx(), sql: "SELECT SUM(amount) FROM orders", result: res(), outlet: "query_data" });
    expect(card.headline).toEqual({ label: "sales", value: 12345.6 });
  });

  it("多行 → 不生成 headline，交给前端渲染表格", () => {
    const card = buildAnswerCard({
      context: ctx(),
      sql: "SELECT country, SUM(amount) FROM orders GROUP BY 1",
      result: res({ columns: [{ name: "country" }, { name: "sales" }], rows: [["UK", 1], ["DE", 2]], totalRowCount: 2 }),
      outlet: "query_data",
    });
    expect(card.headline).toBeUndefined();
    expect(card.rows).toHaveLength(2);
  });

  it("单行多列 → 也不生成", () => {
    const card = buildAnswerCard({
      context: ctx(),
      sql: "SELECT 1",
      result: res({ columns: [{ name: "a" }, { name: "b" }], rows: [[1, 2]] }),
      outlet: "query_data",
    });
    expect(card.headline).toBeUndefined();
  });
});

describe("口径与粒度", () => {
  it("取 calibers[0]（已按优先级排好）并翻译粒度标签", () => {
    const card = buildAnswerCard({
      context: ctx({
        calibers: [
          { kind: "user", id: "u1", name: "净销售额", definition: "SUM(amount)-SUM(refund)", granularity: "per-customer", denominator: "去重客户" },
          { kind: "model", name: "模型兜底", definition: "…" },
        ],
      }),
      sql: "SELECT 1",
      result: res(),
      outlet: "query_data",
    });
    expect(card.caliber.kind).toBe("user");
    expect(card.caliber.name).toBe("净销售额");
    expect(card.caliber.granularity).toBe("每位客户");
    expect(card.caliber.denominator).toBe("去重客户");
    expect(card.sample.unit).toBe("人");
  });

  it("粒度 per-order → 单位「单」；识别不到 → 「行」", () => {
    const perOrder = buildAnswerCard({ context: ctx(), sql: "SELECT 1", result: res(), outlet: "query_data" });
    expect(perOrder.sample.unit).toBe("单");

    const unknown = buildAnswerCard({
      context: ctx({ calibers: [{ kind: "model", name: "m", definition: "d" }] }),
      sql: "SELECT 1",
      result: res(),
      outlet: "query_data",
    });
    expect(unknown.sample.unit).toBe("行");
    expect(unknown.caliber.granularity).toBeUndefined();
  });

  it("口径为空时给诚实兜底，而不是编一个名字", () => {
    const card = buildAnswerCard({ context: ctx({ calibers: [] }), sql: "SELECT 1", result: res(), outlet: "query_data" });
    expect(card.caliber.kind).toBe("model");
    expect(card.caliber.name).toBe("未识别口径");
  });

  it("includeReturns=false → 写入排除项", () => {
    const card = buildAnswerCard({
      context: ctx({ defaultMatches: [{ id: "m", name: "销售额", definition: "SUM", includeReturns: false } as never] }),
      sql: "SELECT 1",
      result: res(),
      outlet: "query_data",
    });
    expect(card.exclusions).toEqual(["已排除退货/取消单（按口径定义）"]);
  });
});

describe("时间窗", () => {
  it("SQL 无日期字面量 → 不给 window（不猜）", () => {
    const card = buildAnswerCard({ context: ctx(), sql: "SELECT SUM(amount) FROM orders", result: res(), outlet: "query_data" });
    expect(card.window).toBeUndefined();
  });

  it("从字面量取 min/max，DATE 写法也认", () => {
    const w = deriveWindow(
      "SELECT * FROM orders WHERE d >= DATE '2026-03-01' AND d < '2026-04-01'",
      ctx(),
      [],
    );
    expect(w?.start).toBe("2026-03-01");
    expect(w?.end).toBe("2026-04-01");
  });

  it("恰好一个时间列时才写 column", () => {
    const w = deriveWindow("SELECT 1 WHERE d >= '2026-01-01'", ctx({ timeColumns: [{ table: "orders", column: "order_date" }] }), []);
    expect(w?.column).toBe("order_date");

    const many = deriveWindow(
      "SELECT 1 WHERE d >= '2026-01-01'",
      ctx({ timeColumns: [{ table: "orders", column: "a" }, { table: "orders", column: "b" }] }),
      [],
    );
    expect(many?.column).toBeUndefined();
  });

  it("partial_period → dataCutoff 与 partial", () => {
    const checks: DeterministicCheck[] = [
      {
        id: "partial_period",
        status: "warn",
        severity: "warning",
        message: "数据截止 …",
        evidence: { maxValue: "2026-11-15T00:00:00.000Z" },
      },
    ];
    const card = buildAnswerCard({
      context: ctx(),
      sql: "SELECT 1 WHERE d >= '2026-11-01'",
      result: res(),
      checks,
      outlet: "query_data",
    });
    expect(card.window?.dataCutoff).toBe("2026-11-15");
    expect(card.window?.partial).toBe(true);
  });
});

describe("预览行", () => {
  it("PII 已脱敏", () => {
    const card = buildAnswerCard({
      context: ctx(),
      sql: "SELECT 1",
      result: res({ columns: [{ name: "email" }], rows: [["alice@example.com"]], totalRowCount: 1 }),
      outlet: "query_data",
    });
    expect(String(card.rows?.[0]?.[0])).not.toContain("alice@example.com");
    expect(String(card.rows?.[0]?.[0])).toContain("***");
  });

  it(`最多 ${MAX_PREVIEW_ROWS} 行，超出标 truncated`, () => {
    const rows = Array.from({ length: MAX_PREVIEW_ROWS + 5 }, (_, i) => [i]);
    const card = buildAnswerCard({
      context: ctx(),
      sql: "SELECT 1",
      result: res({ columns: [{ name: "n" }], rows, totalRowCount: rows.length }),
      outlet: "query_data",
    });
    expect(card.rows).toHaveLength(MAX_PREVIEW_ROWS);
    expect(card.truncated).toBe(true);
    expect(card.rowCount).toBe(rows.length);
  });

  it("数字/布尔/null 原样保留，不被当成字符串处理", () => {
    const card = buildAnswerCard({
      context: ctx(),
      sql: "SELECT 1",
      result: res({ columns: [{ name: "a" }, { name: "b" }, { name: "c" }], rows: [[1, true, null]] }),
      outlet: "query_data",
    });
    expect(card.rows?.[0]).toEqual([1, true, null]);
  });
});

describe("失败与空结果不影响卡片", () => {
  it("没有 result 也能生成卡片（只是没有预览与样本量）", () => {
    const card = buildAnswerCard({ context: ctx(), sql: "SELECT 1", outlet: "query_data" });
    expect(card.cardVersion).toBe(1);
    expect(card.rows).toBeUndefined();
    expect(card.sample.rowCount).toBe(0);
    expect(card.caliber.name).toBe("销售额");
  });

  it("fail 级检查只体现在卡片里，不抛错", () => {
    const checks: DeterministicCheck[] = [
      { id: "verified_drift", status: "fail", severity: "error", message: "表结构已变更" },
    ];
    const card = buildAnswerCard({ context: ctx(), sql: "SELECT 1", result: res(), checks, outlet: "query_data" });
    expect(card.checks[0].status).toBe("fail");
    expect(card.caveats).toContain("表结构已变更");
  });

  it("result_sanity 不进 caveats（空结果已由 rowCount 表达）", () => {
    const checks: DeterministicCheck[] = [
      { id: "result_sanity", status: "warn", severity: "warning", message: "查询返回 0 行" },
    ];
    const card = buildAnswerCard({ context: ctx(), sql: "SELECT 1", result: res({ rows: [], totalRowCount: 0 }), checks, outlet: "query_data" });
    expect(card.caveats).toBeUndefined();
    expect(card.rowCount).toBe(0);
  });
});

describe("数据源", () => {
  it("全本地 → [{kind:'local'}]", () => {
    const card = buildAnswerCard({ context: ctx(), sql: "SELECT 1", result: res(), outlet: "query_data" });
    expect(card.dataSources).toEqual([{ kind: "local" }]);
  });

  it("远程限定名命中别名 → 带 label；表名原样保留不归一化", () => {
    const ctxRemote = ctx({ tables: ["salesdb.orders"] });
    const card = buildAnswerCard({
      context: ctxRemote,
      sql: "SELECT 1 FROM salesdb.orders",
      result: res(),
      outlet: "query_data",
      knownAliases: [{ alias: "salesdb", kind: "mysql" }],
    });
    expect(card.dataSources).toEqual([{ kind: "mysql", label: "salesdb" }]);
    expect(card.tables).toEqual(["salesdb.orders"]);
  });

  it("限定名但别名对不上 → 整个字段省略（不猜）", () => {
    const card = buildAnswerCard({
      context: ctx({ tables: ["unknown.orders"] }),
      sql: "SELECT 1",
      result: res(),
      outlet: "query_data",
      knownAliases: [{ alias: "salesdb", kind: "mysql" }],
    });
    expect(card.dataSources).toBeUndefined();
  });

  it("本地 + 远程混合：本地排第一并去重", () => {
    const sources = inferDataSources(["orders", "salesdb.orders", "salesdb.items"], [{ alias: "salesdb", kind: "mysql" }]);
    expect(sources).toEqual([{ kind: "local" }, { kind: "mysql", label: "salesdb" }]);
  });
});

describe("结果摘要 digest", () => {
  const r = res({ rows: [["a", 1], ["b", 2]], columns: [{ name: "k" }, { name: "v" }], totalRowCount: 2 });

  it("同结果同 digest", () => {
    expect(summarizeResult(r).digest).toBe(summarizeResult({ ...r, rows: [["a", 1], ["b", 2]] }).digest);
  });

  it("值变了 digest 就变", () => {
    expect(summarizeResult(r).digest).not.toBe(summarizeResult({ ...r, rows: [["a", 2], ["b", 2]] }).digest);
  });

  it("1 与 '1' 视为同一值（按字符串规范化）", () => {
    const num = summarizeResult({ ...r, rows: [[1]], totalRowCount: 1 });
    const str = summarizeResult({ ...r, rows: [["1"]], totalRowCount: 1 });
    expect(num.digest).toBe(str.digest);
  });

  it("null 与字符串 'null' 不同", () => {
    const n = summarizeResult({ ...r, rows: [[null]], totalRowCount: 1 });
    const s = summarizeResult({ ...r, rows: [["null"]], totalRowCount: 1 });
    expect(n.digest).not.toBe(s.digest);
  });
});
