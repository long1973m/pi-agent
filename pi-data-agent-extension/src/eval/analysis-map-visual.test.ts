/**
 * v0.34 MP-2 — 图表快照（纯函数）
 *
 * 要守的：
 * - 图表类型只按结果形状推断，不猜语义
 * - 行数 ≤200、体积 ≤256KB、单元格只允许标量
 * - PII 脱敏标记
 * - captured 的 digest 用与 provenance 同一套规范化重算：同数据同 digest，改一行就拒绝
 */

import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";

import {
  MAX_VISUAL_BYTES,
  MAX_VISUAL_ROWS,
  buildVisualFromCard,
  buildVisualFromRows,
  inferChartShape,
  isVisualShaped,
  sanitizeVisual,
  verifyVisualDigest,
} from "../maps/capture-visual.js";
import { canonicalResultRows, summarizeResult } from "../trust/answer-card.js";
import type { AnswerCard } from "../trust/answer-card.js";

function digestOf(rows: unknown[][]): string {
  return `sha256:${createHash("sha256").update(canonicalResultRows(rows)).digest("hex")}`;
}

function card(overrides: Partial<AnswerCard> = {}): AnswerCard {
  return {
    cardVersion: 1,
    id: "card-1",
    createdAt: "2026-11-01T00:00:00.000Z",
    outlet: "query_data",
    rowCount: 2,
    truncated: false,
    caliber: { kind: "user", name: "口径", definition: "d" },
    headline: { label: "GMV", value: 100, unit: "元" },
    columns: [{ name: "dt", type: "DATE" }, { name: "gmv", type: "DOUBLE" }],
    rows: [["2026-01-01", 50], ["2026-01-02", 50]],
    sample: { rowCount: 2, unit: "行" },
    checks: [],
    sql: "SELECT dt, gmv FROM t",
    tables: ["t"],
    ...overrides,
  } as AnswerCard;
}

describe("v0.34 MP-2 图表推断", () => {
  it("1 行 1 列 → kpi", () => {
    expect(inferChartShape([{ name: "gmv", type: "DOUBLE" }], [[1234]])).toBe("kpi");
  });

  it("时间列 + 数值列 → line（类型或列名任一命中都算时间列）", () => {
    expect(inferChartShape([{ name: "dt", type: "DATE" }, { name: "gmv", type: "DOUBLE" }], [[1, 2]])).toBe("line");
    expect(inferChartShape([{ name: "day" }, { name: "gmv" }], [["2026-01-01", 2]])).toBe("line");
    expect(inferChartShape([{ name: "created_at", type: "TIMESTAMP" }, { name: "n", type: "BIGINT" }], [["", 1]])).toBe("line");
  });

  it("分类列 + 数值列 → bar", () => {
    expect(inferChartShape([{ name: "city" }, { name: "gmv", type: "DOUBLE" }], [["上海", 10]])).toBe("bar");
  });

  it("两个数值列 → scatter", () => {
    expect(
      inferChartShape([{ name: "a", type: "DOUBLE" }, { name: "b", type: "DOUBLE" }], [[1, 2]]),
    ).toBe("scatter");
  });

  it("其他（数值列不是 2 个）→ table", () => {
    // 3 个数值列：不是散点，退成表格
    expect(
      inferChartShape(
        [{ name: "a", type: "DOUBLE" }, { name: "b", type: "DOUBLE" }, { name: "c", type: "DOUBLE" }],
        [[1, 2, 3]],
      ),
    ).toBe("table");
    // 三列都无数值
    expect(inferChartShape([{ name: "a" }, { name: "b" }, { name: "c" }], [["x", "y", "z"]])).toBe("table");
    // 多分类 + 两数值：按 spec 顺序走到「2 个数值列 → scatter」
    expect(
      inferChartShape(
        [{ name: "city" }, { name: "channel" }, { name: "a", type: "DOUBLE" }, { name: "b", type: "DOUBLE" }],
        [["上海", "自然", 1, 2]],
      ),
    ).toBe("scatter");
  });

  it("x / y 记录列名，单位取 card.headline.unit", () => {
    const visual = buildVisualFromRows({
      columns: [{ name: "dt", type: "DATE" }, { name: "gmv", type: "DOUBLE" }],
      rows: [["2026-01-01", 10]],
      unit: "元",
    })!;
    expect(visual.x).toBe("dt");
    expect(visual.y).toBe("gmv");
    expect(visual.unit).toBe("元");
    expect(visual.chartType).toBe("line");
  });
});

describe("v0.34 MP-2 图表快照的边界", () => {
  it("200 行截断（只从尾部截，行序不变）", () => {
    const rows = Array.from({ length: 350 }, (_, i) => [i, i]);
    const visual = buildVisualFromRows({ columns: [{ name: "a" }, { name: "b" }], rows })!;
    expect(visual.rows).toHaveLength(MAX_VISUAL_ROWS);
    expect(visual.truncated).toBe(true);
    expect(visual.rows[0]).toEqual([0, 0]);
    expect(visual.rows[199]).toEqual([199, 199]);
  });

  it("列上限 50：多出的列被截掉并标 truncated", () => {
    const columns = Array.from({ length: 60 }, (_, i) => ({ name: `c${i}` }));
    const visual = buildVisualFromRows({ columns, rows: [columns.map((_, i) => i)] })!;
    expect(visual.columns).toHaveLength(50);
    expect(visual.truncated).toBe(true);
  });

  it("PII 脱敏：字符串单元格过 maskPII，有命中就标 piiMasked", () => {
    const visual = buildVisualFromRows({
      columns: [{ name: "user" }, { name: "email" }],
      rows: [
        ["张三", "zhangsan@example.com"],
        ["李四", "13812345678"],
      ],
    })!;
    expect(visual.piiMasked).toBe(true);
    expect(String(visual.rows[0][1])).not.toContain("zhangsan@");
    expect(String(visual.rows[1][1])).not.toContain("13812345678");
  });

  it("单元格只留 string / number / boolean / null；NaN 落成 null", () => {
    const visual = buildVisualFromRows({
      columns: [{ name: "a" }, { name: "b" }, { name: "c" }, { name: "d" }],
      rows: [[1, true, null, Number.NaN]],
    })!;
    expect(visual.rows[0][0]).toBe(1);
    expect(visual.rows[0][1]).toBe(true);
    expect(visual.rows[0][2]).toBeNull();
    expect(visual.rows[0][3]).toBeNull();
    for (const cell of visual.rows[0]) {
      expect(["string", "number", "boolean", "object"].includes(typeof cell)).toBe(true);
      if (typeof cell === "object") expect(cell).toBeNull();
    }
  });

  it("序列化上限 256KB：超了按行丢尾；表头都装不下则返回 undefined", () => {
    const rows = Array.from({ length: 200 }, (_, i) => ["x".repeat(4000), i]);
    const visual = buildVisualFromRows({ columns: [{ name: "a" }, { name: "b" }], rows })!;
    expect(Buffer.byteLength(JSON.stringify(visual), "utf-8")).toBeLessThanOrEqual(MAX_VISUAL_BYTES);
    expect(visual.rows.length).toBeLessThan(200);
    expect(visual.truncated).toBe(true);

    // 列名本身 1MB：截行也救不回来
    const giant = buildVisualFromRows({
      columns: [{ name: "x".repeat(1024 * 1024) }],
      rows: [[1]],
    });
    // 单列 1MB 仍在 256KB 之外 → undefined
    expect(giant).toBeUndefined();
  });

  it("buildVisualFromCard 回退：source=preview，truncated 恒为真", () => {
    const visual = buildVisualFromCard(card())!;
    expect(visual.source).toBe("preview");
    expect(visual.truncated).toBe(true);
    expect(visual.rows).toEqual([["2026-01-01", 50], ["2026-01-02", 50]]);

    // 没有 rows / columns 但有 headline：只画 KPI 单值
    const kpi = buildVisualFromCard(card({ columns: undefined, rows: undefined }))!;
    expect(kpi.chartType).toBe("kpi");
    expect(kpi.rows).toEqual([[100]]);

    // 什么都没有：按 spec 记成 kind "none"（节点只显示标题与口径徽标）
    expect(buildVisualFromCard(card({ columns: undefined, rows: undefined, headline: undefined }))?.kind).toBe("none");
  });
});

describe("v0.34 MP-2 captured digest 校验", () => {
  it("与 provenance 的 summarizeResult 同一套规范化：同数据同 digest", () => {
    const rows = [["a", 1], ["b", null]];
    const summary = summarizeResult({ columns: [], rows, totalRowCount: 2, truncated: false });
    expect(summary.digest).toBe(digestOf(rows));

    const visual = buildVisualFromRows({ columns: [{ name: "k" }, { name: "v" }], rows })!;
    expect(verifyVisualDigest(visual, summary.digest)).toBe(true);
  });

  it("数字 1 与字符串 \"1\" 规范化后相同（避免假差异）", () => {
    const visual = buildVisualFromRows({ columns: [{ name: "v" }], rows: [[1]] })!;
    expect(verifyVisualDigest(visual, digestOf([["1"]]))).toBe(true);
  });

  it("篡改一行即不一致", () => {
    const rows = [["a", 1], ["b", 2]];
    const visual = buildVisualFromRows({ columns: [{ name: "k" }, { name: "v" }], rows })!;
    const expected = digestOf(rows);
    expect(verifyVisualDigest(visual, expected)).toBe(true);

    const tampered = { ...visual, rows: [["a", 1], ["b", 3]] };
    expect(verifyVisualDigest(tampered, expected)).toBe(false);

    // 格式不对也不认
    expect(verifyVisualDigest(visual, "md5:abc")).toBe(false);
    expect(verifyVisualDigest(visual, undefined)).toBe(false);
  });

  it("快照与卡片预览行不一致时，以快照为准（digest 按快照重算）", () => {
    const cardRows = [["2026-01-01", 50]];
    const visualRows = [
      ["2026-01-01", 50],
      ["2026-01-02", 60],
    ];
    const visual = buildVisualFromRows({ columns: [{ name: "dt" }, { name: "gmv" }], rows: visualRows })!;
    expect(verifyVisualDigest(visual, digestOf(visualRows))).toBe(true);
    expect(verifyVisualDigest(visual, digestOf(cardRows))).toBe(false);
  });
});

describe("v0.34 MP-2 sanitizeVisual（外部数据清洗）", () => {
  it("合法数据原样保留，重新脱敏并标 truncated", () => {
    const result = sanitizeVisual({
      kind: "chart",
      chartType: "bar",
      columns: [{ name: "city" }, { name: "gmv" }],
      rows: [["上海", 10], ["北京", 20]],
      truncated: false,
      capturedAt: "2026-11-01T00:00:00.000Z",
      source: "captured",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.visual.chartType).toBe("bar");
    expect(result.visual.rows).toHaveLength(2);
    expect(result.visual.truncated).toBe(false);
  });

  it("对象 / undefined 单元格判非法（不猜）", () => {
    expect(sanitizeVisual({
      kind: "table",
      columns: [{ name: "a" }],
      rows: [[{ nested: true }]],
      truncated: false,
      capturedAt: "2026-11-01T00:00:00.000Z",
      source: "captured",
    }).ok).toBe(false);

    expect(sanitizeVisual({ kind: "chart", columns: [], rows: [], source: "bogus" }).ok).toBe(false);
    expect(sanitizeVisual({ kind: "chart", columns: "no", rows: [] }).ok).toBe(false);
    expect(sanitizeVisual(null).ok).toBe(false);
  });
});

describe("v0.34 MP-2 isVisualShaped", () => {
  it("只认 kind / columns / rows / source 三件套齐全的对象", () => {
    const visual = buildVisualFromRows({ columns: [{ name: "a" }], rows: [[1]] })!;
    expect(isVisualShaped(visual)).toBe(true);
    expect(isVisualShaped({ kind: "chart" })).toBe(false);
    expect(isVisualShaped(null)).toBe(false);
  });
});
