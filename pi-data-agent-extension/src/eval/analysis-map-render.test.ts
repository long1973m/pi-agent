/**
 * v0.34 MP-6 — 确定性 Markdown 的直接测试
 *
 * `renderMapMarkdown` 此前只有 API 层的两条间接断言；这里直接喂纯数据，
 * 把 §7.3 模板的每条规则钉死：
 * - 同一份数据两次输出逐字相同（不读当前时间、不调 LLM）
 * - 拓扑序（父在前子在后）、同层按 pinnedAt 升序
 * - 环 → 回退按 pinnedAt + 文首标注
 * - 字段缺失整行省略，不出现「—」「未知」占位符
 * - SQL 包在 <details> 里
 * - 空地图给空态文案
 * - 只有 dataCutoff、没有起止的时间窗也要输出（MP-6 修的偏差）
 * - 「需要留意」只列非 pass 的检查
 * - 入边「来源节点」一行带边类型与依据
 */

import { describe, it, expect } from "vitest";

import { renderMapMarkdown } from "../maps/render-map.js";
import type { AnalysisMap, MapEdge, MapNode } from "../maps/types.js";
import type { AnswerCard } from "../trust/answer-card.js";

/** 最小可用答案卡；每个测试按需覆盖字段 */
function card(overrides: Partial<AnswerCard> = {}): AnswerCard {
  return {
    cardVersion: 1,
    id: "card-1",
    createdAt: "2026-11-01T00:00:00.000Z",
    outlet: "query_data",
    rowCount: 2,
    truncated: false,
    caliber: { kind: "user", id: "cal-1", name: "复购窗口 90 天", definition: "d", granularity: "每位客户" },
    window: { column: "dt", start: "2026-01-01", end: "2026-03-31", dataCutoff: "2026-03-30" },
    headline: { label: "GMV", value: 100, unit: "元" },
    columns: [{ name: "id", type: "INTEGER" }, { name: "amount", type: "DOUBLE" }],
    rows: [[1, 10], [2, 20]],
    sample: { rowCount: 2, unit: "行" },
    dataSources: [{ kind: "local" }],
    checks: [],
    sql: "SELECT id, amount FROM t ORDER BY id",
    tables: ["t"],
    ...overrides,
  } as AnswerCard;
}

function node(id: string, pinnedAt: string, overrides: Partial<MapNode> = {}): MapNode {
  return {
    id,
    title: id,
    card: card({ id: `card-${id}` }),
    position: { x: 0, y: 0 },
    pinnedAt,
    ...overrides,
  };
}

function edge(from: string, to: string, overrides: Partial<MapEdge> = {}): MapEdge {
  return {
    id: `e-${from}-${to}`,
    from,
    to,
    kind: "derived",
    origin: "rule",
    basis: "下钻:top_n",
    createdAt: "2026-11-01T00:00:00.000Z",
    ...overrides,
  };
}

function map(nodes: MapNode[], edges: MapEdge[] = [], overrides: Partial<AnalysisMap> = {}): AnalysisMap {
  return {
    mapVersion: 1,
    id: "map-render-test",
    title: "渲染测试地图",
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-02T12:34:56.000Z",
    nodes,
    edges,
    groups: [],
    ...overrides,
  };
}

describe("v0.34 MP-6 确定性 Markdown", () => {
  it("1. 同一份数据两次输出逐字相同（确定性）", () => {
    const m = map(
      [node("a", "2026-11-01T00:00:01.000Z"), node("b", "2026-11-01T00:00:02.000Z")],
      [edge("a", "b")],
    );
    const first = renderMapMarkdown(m);
    const second = renderMapMarkdown(m);
    expect(second).toBe(first);
    // updatedAt 只取日期，不带时分秒
    expect(first).toContain("更新于 2026-11-02");
    expect(first).not.toContain("12:34:56");
  });

  it("2. 拓扑序：父在前、子在后（与 nodes 数组顺序无关）", () => {
    // 故意把子节点摆在数组前面
    const m = map(
      [node("child", "2026-11-01T00:00:02.000Z"), node("parent", "2026-11-01T00:00:01.000Z")],
      [edge("parent", "child")],
    );
    const md = renderMapMarkdown(m);
    expect(md.indexOf("## 1. parent")).toBeGreaterThan(-1);
    expect(md.indexOf("## 1. parent")).toBeLessThan(md.indexOf("## 2. child"));
  });

  it("3. 同层按 pinnedAt 升序（与 nodes 数组顺序无关）", () => {
    // 两个入度为 0 的节点，数组里晚钉入的在前
    const m = map([
      node("late", "2026-11-01T00:00:09.000Z"),
      node("early", "2026-11-01T00:00:01.000Z"),
    ]);
    const md = renderMapMarkdown(m);
    expect(md.indexOf("## 1. early")).toBeLessThan(md.indexOf("## 2. late"));
  });

  it("4. 有环 → 回退按 pinnedAt 排序，文首含「检测到环」", () => {
    const m = map(
      [node("b", "2026-11-01T00:00:02.000Z"), node("a", "2026-11-01T00:00:01.000Z")],
      [edge("a", "b"), edge("b", "a")],
    );
    const md = renderMapMarkdown(m);
    expect(md).toContain("检测到环");
    // 文首：标题与说明之后、第一个节点之前
    expect(md.indexOf("检测到环")).toBeLessThan(md.indexOf("## 1."));
    // 回退按 pinnedAt：a 在前
    expect(md.indexOf("## 1. a")).toBeLessThan(md.indexOf("## 2. b"));
  });

  it("5. 字段缺失整行省略，不出现占位符", () => {
    const bare = node("bare", "2026-11-01T00:00:01.000Z", {
      card: card({
        headline: undefined,
        caliber: undefined as never,
        window: undefined,
        rowCount: 0,
        sample: undefined as never,
        dataSources: undefined,
        checks: [],
        caveats: undefined,
        sql: "",
      }),
    });
    const md = renderMapMarkdown(map([bare]));
    expect(md).not.toContain("- 结论：");
    expect(md).not.toContain("- 口径：");
    expect(md).not.toContain("- 时间窗：");
    expect(md).not.toContain("- 数据源：");
    expect(md).not.toContain("**需要留意**");
    expect(md).not.toContain("<details>");
    // 模板里的占位符一个都不许漏出来
    expect(md).not.toContain("—");
    expect(md).not.toContain("未知");
  });

  it("6. SQL 用 <details> 包住，且 SQL 原文进代码块", () => {
    const md = renderMapMarkdown(map([node("a", "2026-11-01T00:00:01.000Z")]));
    expect(md).toContain("<details><summary>SQL</summary>");
    expect(md).toContain("```sql");
    expect(md).toContain("SELECT id, amount FROM t ORDER BY id");
    expect(md).toContain("</details>");
    // 结构顺序：summary 在代码块之前，闭合标签在代码块之后
    expect(md.indexOf("<details>")).toBeLessThan(md.indexOf("```sql"));
    expect(md.indexOf("</details>")).toBeGreaterThan(md.indexOf("```sql"));
  });

  it("7. 空地图 → 空态文案", () => {
    const md = renderMapMarkdown(map([]));
    expect(md).toContain("# 渲染测试地图");
    expect(md).toContain("还没有节点");
    // 空图不该有节点小节
    expect(md).not.toContain("## 1.");
  });

  it("8. 只有 dataCutoff、没有起止时也输出时间窗行（MP-6 修复）", () => {
    const cutoffOnly = node("cutoff", "2026-11-01T00:00:01.000Z", {
      card: card({ window: { dataCutoff: "2026-03-30", partial: true } }),
    });
    const md = renderMapMarkdown(map([cutoffOnly]));
    expect(md).toContain("- 时间窗：");
    expect(md).toContain("数据截止 2026-03-30");
    // 不编造起止日期
    expect(md).not.toContain("?~?");
  });

  it("8b. 起止都在时保留 spec 的「{start}~{end}（数据截止 …）」格式", () => {
    const md = renderMapMarkdown(map([node("a", "2026-11-01T00:00:01.000Z")]));
    expect(md).toContain("- 时间窗：2026-01-01~2026-03-31（数据截止 2026-03-30）");
  });

  it("9. 「需要留意」只列非 pass 的检查，再附 caveats", () => {
    const withChecks = node("a", "2026-11-01T00:00:01.000Z", {
      card: card({
        checks: [
          { id: "result_sanity", status: "pass", severity: "info", message: "通过的那条不该出现" },
          { id: "uncertainty", status: "warn", severity: "warning", message: "只有少部分客户命中" },
          { id: "partial_period", status: "fail", severity: "error", message: "周期未走完" },
        ],
        caveats: ["口径来自默认值"],
      }),
    });
    const md = renderMapMarkdown(map([withChecks]));
    const section = md.slice(md.indexOf("**需要留意**"), md.indexOf("<details>"));
    expect(section).toContain("[警告] 只有少部分客户命中");
    expect(section).toContain("[未通过] 周期未走完");
    expect(section).toContain("- 口径来自默认值");
    expect(section).not.toContain("通过的那条不该出现");
  });

  it("10. 入边「来源节点」行：标题 + 边类型中文 + 依据", () => {
    const parent = node("p", "2026-11-01T00:00:01.000Z", { title: "根因" });
    const child = node("c", "2026-11-01T00:00:02.000Z", { title: "下钻" });
    const md = renderMapMarkdown(
      map(
        [parent, child],
        [edge("p", "c", { kind: "derived", basis: "下钻:city" })],
      ),
    );
    expect(md).toContain("- 来源节点：根因（派生：下钻:city）");
    // 根节点没有入边，不该出现来源行
    const rootSection = md.slice(md.indexOf("## 1. 根因"), md.indexOf("## 2. 下钻"));
    expect(rootSection).not.toContain("- 来源节点：");
  });

  it("10b. 边没有 basis 时退回 label，二者都没有就只写类型", () => {
    const md = renderMapMarkdown(
      map(
        [
          node("p", "2026-11-01T00:00:01.000Z", { title: "甲" }),
          node("c", "2026-11-01T00:00:02.000Z", { title: "乙" }),
        ],
        [edge("p", "c", { kind: "related", basis: undefined, label: "同口径" })],
      ),
    );
    expect(md).toContain("- 来源节点：甲（相关：同口径）");

    const noBasis = renderMapMarkdown(
      map(
        [
          node("p", "2026-11-01T00:00:01.000Z", { title: "甲" }),
          node("c", "2026-11-01T00:00:02.000Z", { title: "乙" }),
        ],
        [edge("p", "c", { kind: "related", basis: undefined, label: undefined })],
      ),
    );
    expect(noBasis).toContain("- 来源节点：甲（相关）");
  });
});

/**
 * MP-7 补测：导出 Markdown 的注入面（发布门 §13 第 5 条「XSS：标题/备注/边备注」）。
 *
 * 原来没人测什么：§11.1 / §11.2 只要求前端 `escapeHtml`，从未验证服务端产出的
 * Markdown 里带着 `<script>` / `<img onerror>` 时会不会破坏结构。
 *
 * 结论（这条测试守住的两件事）：
 * 1. 导出物是**纯文本 Markdown**，不是 HTML——原文里的标签必须原样保留，
 *    前端预览走 `textContent`（见 analysis-map-focus-playback.test.ts），
 *    所以「不执行」由渲染侧保证，模板侧不转义才是对的（转了会污染正文）。
 * 2. 但模板必须保证**结构不被注入**：标题/备注/依据都用 oneLine 压成一行，
 *    用户文本不能伪造出新的 Markdown 标题层级。
 */
describe("v0.34 MP-7 导出 Markdown 的注入面", () => {
  it("正文里的 HTML 标签原样保留（导出是纯文本，不负责转义）", () => {
    const md = renderMapMarkdown(
      map([node("a", "2026-11-01T00:00:01.000Z", { title: "<script>alert(1)</script>" })]),
    );
    expect(md).toContain("<script>alert(1)</script>");
    // 关键：它只出现在标题行内，没有引入新的块级结构
    const lines = md.split("\n");
    const titleLines = lines.filter((line) => line.startsWith("# "));
    expect(titleLines).toHaveLength(1); // 只有地图标题
  });

  it("标题里的换行被压平：不能伪造 Markdown 标题层级", () => {
    // MP-7 曾发现缺陷：`## ${node.title}` 直接拼原始标题，没有过 oneLine；
    // store 的 readText 也只 trim 首尾、不清内部换行。标题带「\n## xxx」
    // 就能在导出物里伪造出一个标题层级。已在 render-map.ts 修复：节点标题与
    // 地图大标题都过 oneLine。这条测试守住修复，防止回退。
    const md = renderMapMarkdown(
      map([node("a", "2026-11-01T00:00:01.000Z", { title: "第一行\n## 伪造标题" })]),
    );
    const lines = md.split("\n");
    // 伪造标题不能再成为独立一行（块级结构注入被堵住）
    expect(lines).not.toContain("## 伪造标题");
    // 它被压进节点标题那一行里
    expect(md).toContain("## 1. 第一行 ## 伪造标题");
  });

  it("地图大标题里的换行也被压平", () => {
    const base = map([node("a", "2026-11-01T00:00:01.000Z", { title: "甲" })]);
    const md = renderMapMarkdown({ ...base, title: "地图名\n## 伪造顶层" });
    const lines = md.split("\n");
    expect(lines).not.toContain("## 伪造顶层");
    expect(lines.filter((line) => line.startsWith("# "))).toHaveLength(1);
    expect(md).toContain("# 地图名 ## 伪造顶层");
  });

  it("备注与边依据里的换行被压平（与标题不同，这边有 oneLine 兜底）", () => {
    const md = renderMapMarkdown(
      map(
        [
          node("a", "2026-11-01T00:00:01.000Z", { title: "甲" }),
          node("b", "2026-11-01T00:00:02.000Z", {
            title: "乙",
            note: "备注第一行\n## 伪造层级",
          }),
        ],
        [edge("a", "b", { basis: "依据\n## 注入" })],
      ),
    );
    const lines = md.split("\n");
    expect(lines.filter((line) => line.trim() === "## 伪造层级")).toHaveLength(0);
    expect(lines.filter((line) => line.trim() === "## 注入")).toHaveLength(0);
    expect(md).toContain("> 备注第一行 ## 伪造层级");
    expect(md).toContain("（派生：依据 ## 注入）");
  });

  it("问题文本里的 <img onerror> 不进执行上下文（原样输出纯文本）", () => {
    const md = renderMapMarkdown(
      map([
        node("a", "2026-11-01T00:00:01.000Z", {
          question: '问一句 <img src=x onerror="alert(1)">',
        }),
      ]),
    );
    expect(md).toContain('<img src=x onerror="alert(1)">');
    // 页面用 textContent 渲染 → 不会生成 img 元素；这里只确认导出侧没有额外包装
    expect(md).not.toContain("<img src=x onerror=alert(1)><");
  });
});
