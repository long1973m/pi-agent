/**
 * v0.31 EX-2 — 答案卡复制为 Markdown
 *
 * 复制出去的内容要能脱离 Dashboard 单独读懂，所以顺序、脚注与上限都要可断言。
 */

import { describe, it, expect } from "vitest";

import { buildAnswerCard, renderAnswerCardMarkdown, MAX_MARKDOWN_BYTES } from "../trust/index.js";
import type { AnswerCard } from "../trust/answer-card.js";
import type { AnalysisContext } from "../trust/types.js";

function card(over: Partial<AnswerCard> = {}): AnswerCard {
  return {
    cardVersion: 1,
    id: "card-1",
    createdAt: "2026-11-27T00:00:00.000Z",
    outlet: "query_data",
    caliber: { kind: "default", name: "销售额", definition: "SUM(amount)", granularity: "每单" },
    checks: [],
    sample: { rowCount: 2, unit: "单" },
    rowCount: 2,
    truncated: false,
    sql: "SELECT SUM(amount) FROM orders",
    tables: ["orders"],
    ...over,
  };
}

describe("renderAnswerCardMarkdown", () => {
  it("M1: headline 进标题，无 headline 用行数", () => {
    const withHead = renderAnswerCardMarkdown(card({ headline: { label: "sales", value: 12345.6 } }));
    expect(withHead).toContain("## sales：12345.6");

    const without = renderAnswerCardMarkdown(card());
    expect(without).toContain("## 查询结果（2 行）");
  });

  it("M2: 顺序是 结论 → 口径 → 检查 → SQL", () => {
    const text = renderAnswerCardMarkdown(
      card({
        rows: [["UK", 1]],
        columns: [{ name: "country" }, { name: "sales" }],
        checks: [{ id: "partial_period", status: "warn", severity: "warning", message: "11 月只到 15 日" }],
        caveats: ["11 月只到 15 日"],
      }),
    );
    const iTable = text.indexOf("| country | sales |");
    const iCaliber = text.indexOf("**口径**");
    const iChecks = text.indexOf("**确定性检查**");
    const iSql = text.indexOf("```sql");

    expect(iTable).toBeGreaterThan(-1);
    expect(iCaliber).toBeGreaterThan(iTable);
    expect(iChecks).toBeGreaterThan(iCaliber);
    expect(iSql).toBeGreaterThan(iChecks);
  });

  it("M3: 表格单元格里的竖线与换行不破坏表格", () => {
    const text = renderAnswerCardMarkdown(
      card({ columns: [{ name: "note" }], rows: [["a|b\nc"]], rowCount: 1 }),
    );
    expect(text).toContain("| a\\|b c |");
  });

  it("M4: 超长时降级——先截断表格，并注明", () => {
    const rows = Array.from({ length: 20 }, (_, i) => [`第${i}行的一段比较长的说明文字用来撑大内容`, i]);
    const full = card({ columns: [{ name: "k" }, { name: "v" }], rows, rowCount: 20 });

    // 用小上限逼出降级路径
    const text = renderAnswerCardMarkdown(full, { maxBytes: 1200 });
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(1200);
    expect(text).toContain("已截断");
    // 结论与口径仍在，不会只剩半张表
    expect(text).toContain("**口径**");
  });

  it("M5: 默认上限 16KB，且始终返回完整段落", () => {
    expect(MAX_MARKDOWN_BYTES).toBe(16 * 1024);
    const rows = Array.from({ length: 20 }, (_, i) => ["x".repeat(2000), i]);
    const text = renderAnswerCardMarkdown(card({ columns: [{ name: "k" }, { name: "v" }], rows, rowCount: 20 }));
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(MAX_MARKDOWN_BYTES);
    expect(text.trim().endsWith("。")).toBe(true);
  });

  it("M6: 脱敏时加脚注，未脱敏不加", () => {
    const masked = renderAnswerCardMarkdown(card({ piiMasked: true }));
    expect(masked).toContain("部分字段已按 PII 规则脱敏");

    const plain = renderAnswerCardMarkdown(card());
    expect(plain).not.toContain("PII");
  });

  it("M7: 检查未通过逐条列出，全通过时一行汇总", () => {
    const pass = renderAnswerCardMarkdown(
      card({ checks: [{ id: "granularity", status: "pass", severity: "info", message: "ok" }] }),
    );
    expect(pass).toContain("1 项全部通过");

    const warn = renderAnswerCardMarkdown(
      card({ checks: [{ id: "verified_drift", status: "fail", severity: "error", message: "表结构已变更" }] }),
    );
    expect(warn).toContain("⚠ 口径漂移（fail）：表结构已变更");
  });

  it("M8: buildAnswerCard 自带 markdown 字段，且行内已脱敏", () => {
    const ctx: AnalysisContext = {
      input: { intent: "q", sql: "SELECT 1", tables: ["orders"], executedBy: "query_data" },
      submittedSql: "SELECT 1",
      sql: "SELECT 1",
      tables: ["orders"],
      calibers: [{ kind: "model", name: "m", definition: "d" }],
      defaultMatches: [],
      verifiedMatch: null,
      verifiedDecision: "none",
      explicitOverride: false,
      timeColumns: [],
    };
    const built = buildAnswerCard({
      context: ctx,
      sql: "SELECT 1",
      outlet: "query_data",
      result: { columns: [{ name: "email" }], rows: [["alice@example.com"]], totalRowCount: 1, truncated: false },
    });
    expect(built.markdown).toBeDefined();
    expect(built.markdown).not.toContain("alice@example.com");
    expect(built.piiMasked).toBe(true);
    expect(built.markdown).toContain("部分字段已按 PII 规则脱敏");
  });
});
