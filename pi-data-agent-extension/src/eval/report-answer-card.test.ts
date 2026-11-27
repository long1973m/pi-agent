/**
 * v0.31 AC-3 — 答案卡在报告里的呈现
 *
 * 两个消费方：
 * 1. 会话报告（renderToolCallCard）——紧凑版，只有口径/时间窗/样本/检查
 * 2. 分析报告（可信链路 ③ 数字溯源）——按查询逐条列答案卡要点
 *
 * 关键约定：没有卡就什么都不渲染。老会话的 transcript 里本来就没有 details，
 * 不做推导、不编内容。
 */

import { describe, it, expect } from "vitest";

import { renderMessages } from "../report/html-template.js";
import { renderAnalysisReport } from "../report/analysis/render-analysis-report.js";
import { isAnswerCard, readAnswerCard } from "../trust/card-read.js";
import type { AnswerCard } from "../trust/answer-card.js";
import type { TranscriptMessage } from "../report/session-transcript.js";
import type { EvidencePackage } from "../report/evidence/types.js";
import type { AnalysisReportDraft } from "../report/analysis/report-draft-schema.js";

function card(over: Partial<AnswerCard> = {}): AnswerCard {
  return {
    cardVersion: 1,
    id: "card-1",
    createdAt: "2026-11-27T00:00:00.000Z",
    outlet: "query_data",
    caliber: { kind: "verified", name: "销售额", definition: "SUM(amount)", granularity: "每单" },
    checks: [],
    sample: { rowCount: 30, unit: "单" },
    rowCount: 30,
    truncated: false,
    sql: "SELECT 1",
    tables: ["orders"],
    ...over,
  };
}

// ============================================================================
// card-read：工具结果是不可信数据，形状不对就当没有
// ============================================================================

describe("readAnswerCard", () => {
  it("正常卡片能读出", () => {
    expect(readAnswerCard({ answerCard: card() })?.id).toBe("card-1");
  });

  it("缺关键字段的当没有", () => {
    const bad: unknown[] = [
      null,
      undefined,
      "string",
      {},
      { answerCard: null },
      { answerCard: { cardVersion: 2, caliber: {}, outlet: "x", sql: "", rowCount: 0 } },
      { answerCard: { cardVersion: 1, outlet: "x", sql: "", rowCount: 0 } }, // 缺 caliber
      { answerCard: { cardVersion: 1, caliber: {}, sql: "", rowCount: 0 } }, // 缺 outlet
      { answerCard: { cardVersion: 1, caliber: {}, outlet: "x", rowCount: 0 } }, // 缺 sql
      { answerCard: { cardVersion: 1, caliber: {}, outlet: "x", sql: "" } }, // 缺 rowCount
    ];
    for (const value of bad) {
      expect(readAnswerCard(value)).toBeUndefined();
    }
  });

  it("isAnswerCard 与 readAnswerCard 判定一致", () => {
    expect(isAnswerCard(card())).toBe(true);
    expect(isAnswerCard({ cardVersion: 1 })).toBe(false);
  });
});

// ============================================================================
// 会话报告：紧凑卡
// ============================================================================

describe("会话报告紧凑答案卡", () => {
  function assistantWithCard(c: AnswerCard | undefined): TranscriptMessage[] {
    return [
      {
        role: "assistant",
        content: "查好了。",
        timestamp: "2026-11-27T00:00:00.000Z",
        entryId: "a1",
        toolCalls: [
          {
            id: "tc-1",
            name: "query_data",
            argsSummary: '{"sql":"SELECT 1"}',
            resultSummary: "Rows: 30",
            isError: false,
            card: c,
          },
        ],
      },
    ];
  }

  it("R1: 有卡时渲染口径、时间窗、样本、检查", () => {
    const html = renderMessages(
      assistantWithCard(
        card({
          window: { start: "2026-11-01", end: "2026-11-30" },
          checks: [
            { id: "granularity", status: "pass", severity: "info", message: "ok" },
            { id: "partial_period", status: "warn", severity: "warning", message: "11 月只到 15 日" },
          ],
          caveats: ["11 月只到 15 日"],
        }),
      ),
    );
    expect(html).toContain("已验证口径");
    expect(html).toContain("2026-11-01 ~ 2026-11-30");
    expect(html).toContain("30 单");
    expect(html).toContain("1 项提醒");
    expect(html).toContain("11 月只到 15 日");
  });

  it("R2: 弱口径（模型）加警示样式，已验证口径不加", () => {
    const weak = renderMessages(
      assistantWithCard(card({ caliber: { kind: "model", name: "销售额", definition: "SUM(amount)" } })),
    );
    expect(weak).toContain("ac-chip-warn");

    const strong = renderMessages(assistantWithCard(card()));
    expect(strong).not.toContain("ac-chip-warn");
  });

  it("R3: 没有卡时完全不渲染卡片区块", () => {
    const html = renderMessages(assistantWithCard(undefined));
    expect(html).not.toContain("ac-compact");
  });

  it("R4: 卡片里的文本要转义，不能穿透 HTML", () => {
    const html = renderMessages(
      assistantWithCard(card({ caliber: { kind: "verified", name: "<img src=x onerror=alert(1)>", definition: "d" } })),
    );
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img src=x");
  });
});

// ============================================================================
// 分析报告：可信链路 ③ 里的答案卡要点
// ============================================================================

describe("分析报告答案卡要点", () => {
  function evidenceWith(queries: EvidencePackage["queries"]): EvidencePackage {
    return {
      version: 1,
      sessionId: "s1",
      question: "q",
      reportMode: "detailed",
      scope: { datasets: ["orders"], filters: [] },
      metrics: [],
      findings: [],
      charts: [],
      queries,
      dictionary: [],
      limitations: [],
      generatedAt: "2026-11-27T00:00:00.000Z",
    };
  }

  function draft(): AnalysisReportDraft {
    return {
      title: "测试报告",
      executiveSummary: [{ text: "本月销售额 150 万。", findingRefs: [] }],
      background: "",
      scope: "",
      sections: [],
      recommendations: [],
      limitations: [],
    };
  }

  function render(evidence: EvidencePackage): string {
    return renderAnalysisReport({
      draft: draft(),
      evidence,
      reportId: "r1",
      sourceSessionReportId: "sr1",
      sourceSessionId: "s1",
      generatedAt: "2026-11-27T00:00:00.000Z",
      reportsDir: "/tmp/reports",
    }).html;
  }

  const baseQuery = {
    naturalLanguageQuery: "查询销售额",
    sql: "SELECT SUM(amount) FROM orders",
    success: true,
    columns: [],
    resultSummary: "1 row",
  };

  it("A1: 带卡的查询渲染口径与检查要点", () => {
    const html = render(
      evidenceWith([
        {
          ...baseQuery,
          id: "query-1",
          rowCount: 1,
          card: card({
            window: { start: "2026-11-01", end: "2026-11-30", partial: true, dataCutoff: "2026-11-15" },
            checks: [{ id: "partial_period", status: "warn", severity: "warning", message: "周期未走完" }],
          }),
        },
      ]),
    );
    expect(html).toContain("答案卡要点");
    expect(html).toContain("已验证口径");
    expect(html).toContain("2026-11-01 ~ 2026-11-30");
    expect(html).toContain("2026-11-15");
    expect(html).toContain("1 项提醒");
  });

  it("A2: 没有卡的老查询照常出表格，但不出现要点区块", () => {
    const html = render(evidenceWith([{ ...baseQuery, id: "query-1", rowCount: 1 }]));
    expect(html).toContain("query-1");
    expect(html).not.toContain("答案卡要点");
  });

  it("A3: 混合场景——只有带卡的查询出现在要点里", () => {
    const html = render(
      evidenceWith([
        { ...baseQuery, id: "query-1", rowCount: 1 },
        { ...baseQuery, id: "query-2", rowCount: 2, card: card() },
      ]),
    );
    const titles = [...html.matchAll(/<div class="rc-title">([^<]*)<\/div>/g)].map((m) => m[1]);
    expect(titles).toHaveLength(1);
    expect(titles[0]).toContain("query-2");
  });
});
