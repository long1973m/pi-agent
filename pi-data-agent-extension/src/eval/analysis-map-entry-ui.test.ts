/**
 * v0.34 MP-3 — 地图钉入入口的前端静态钉子
 *
 * 只钉「入口与交互」，不碰画布（MP-4）。浏览器行为要人工验收，
 * 这里守住的是「结构不许悄悄退回」：
 * - 答案卡的「入图」与非 compact 模式同进同退
 * - 对话侧钉入不能带 visual（没有完整结果行，服务端该走 rerun / preview）
 * - 查询页没有答案卡时不能伪造卡片
 * - 链导入必须串行，并用上一项的 nodeId 当父节点
 * - 所有新 UI 文本进 HTML 前都过 escapeHtml
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { AnswerCard } from "../trust/answer-card.js";

const staticDir = join(dirname(fileURLToPath(import.meta.url)), "..", "dashboard", "static");
const appJs = readFileSync(join(staticDir, "app.js"), "utf-8");
const answerCardJs = readFileSync(join(staticDir, "answer-card.js"), "utf-8");
const indexHtml = readFileSync(join(staticDir, "index.html"), "utf-8");

/** 从某个 marker 到下一个 marker 之间（用于精确圈定一个方法体） */
function between(source: string, startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  expect(start, `找不到起点：${startMarker}`).toBeGreaterThan(-1);
  const end = source.indexOf(endMarker, start + startMarker.length);
  expect(end, `找不到终点：${endMarker}`).toBeGreaterThan(start);
  return source.slice(start, end);
}

// 直接加载 answer-card.js：按钮显隐是渲染逻辑，断言真实 HTML 比扫源码可靠
interface AnswerCardApi {
  render(card: unknown, options?: { compact?: boolean }): string;
}

function loadView(): AnswerCardApi {
  const sandbox: { window: Record<string, unknown> } = { window: {} };
  new Function("window", answerCardJs)(sandbox.window);
  return sandbox.window.AnswerCardView as AnswerCardApi;
}

const view = loadView();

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
    sql: "SELECT 1",
    tables: ["orders"],
    ...over,
  };
}

describe("v0.34 答案卡「入图」按钮", () => {
  it("非 compact 渲染 data-pin-map，且紧跟「入链」之后", () => {
    const html = view.render(card());
    expect(html).toContain('data-pin-map="card-1"');
    const chainIndex = html.indexOf("data-chain-card");
    const pinIndex = html.indexOf("data-pin-map");
    expect(chainIndex).toBeGreaterThan(-1);
    expect(pinIndex).toBeGreaterThan(chainIndex);
  });

  it("compact 模式不渲染「入图」，也不渲染面板", () => {
    const html = view.render(card(), { compact: true });
    expect(html).not.toContain("data-pin-map");
    expect(html).not.toContain("ac-panel");
  });

  it("按钮的卡片 id 经过转义", () => {
    // 恶意 id 不能把属性闭合出去
    const html = view.render(card({ id: 'x"><script>alert(1)</script>' }));
    expect(html).not.toContain('"><script>');
    expect(html).toContain("&quot;&gt;&lt;script&gt;");
  });
});

describe("v0.34 MapsModule 结构", () => {
  const mapsBlock = between(appJs, "const MapsModule = {", "window.MapsModule = MapsModule;");

  it("模块存在并暴露到 window", () => {
    expect(mapsBlock.length).toBeGreaterThan(1000);
    expect(appJs).toContain("window.MapsModule = MapsModule;");
  });

  it("对话侧钉入调用 /maps/:id/nodes", () => {
    expect(mapsBlock).toContain("/maps/${encodeURIComponent(mapId)}/nodes");
    expect(mapsBlock).toContain('api.fetch("/maps"');
  });

  it("对话侧钉入不带 visual；查询侧带 visual 但 digest 只作为可选凭据", () => {
    const bodyBlock = between(mapsBlock, "buildNodeBody(ctx, note) {", "async confirm() {");
    // visual 有就带；digest 只在拿到时附上，绝不为了走 captured 而编造
    expect(bodyBlock).toContain("if (ctx.visual) {");
    expect(bodyBlock).toContain("if (ctx.visualDigest) body.visualDigest = ctx.visualDigest;");
    expect(bodyBlock.match(/body\.visual\b/g)?.length).toBe(1);
    // 对话入口明确不传 visual / visualDigest（对话卡没有完整结果行）
    const openPickerBlock = between(
      appJs,
      "async openPicker(cardId, btn) {",
      'await this.openForContext({ card, container: panel, sourceKind: "chat" });',
    );
    expect(openPickerBlock).not.toContain("visual:");
    expect(openPickerBlock).not.toContain("visualDigest");
  });

  it("409 NODE_ALREADY_PINNED 说人话，不报错", () => {
    expect(mapsBlock).toContain('err.code === "NODE_ALREADY_PINNED"');
    expect(mapsBlock).toContain("这张卡片已经在这张地图里了");
  });

  it("建议边随响应返回时追加到 toast", () => {
    expect(mapsBlock).toContain("suggestions");
    expect(mapsBlock).toContain("条关联建议等你确认");
  });

  it("加载中与失败状态都有", () => {
    expect(mapsBlock).toContain("加载分析地图…");
    expect(mapsBlock).toContain("ac-panel-error");
  });

  it("新建地图走 POST /maps，取回 id 再钉节点", () => {
    expect(mapsBlock).toContain('api.fetch("/maps", { method: "POST"');
    expect(mapsBlock).toContain("created.data.map.id");
  });
});

describe("v0.34 查询页「钉到地图」", () => {
  const queryBlock = between(appJs, "const QueryModule = {", "window.QueryModule = QueryModule;");

  it("结果动作区有 data-query-action=\"map\"", () => {
    expect(queryBlock).toContain('data-query-action="map"');
    expect(queryBlock).toContain("钉到地图");
    expect(queryBlock).toContain('action === "map"');
  });

  it("没有 answerCard 时提前返回，不伪造卡片", () => {
    const pinBlock = between(queryBlock, "async pinToMap() {", "buildCapturedVisual() {");
    expect(pinBlock).toContain("this.result.answerCard");
    expect(pinBlock).toContain("这次查询没有答案卡，无法钉入");
    // 守卫必须在建面板之前
    const guardIndex = pinBlock.indexOf("这次查询没有答案卡，无法钉入");
    const panelIndex = pinBlock.indexOf("query-map-panel");
    expect(guardIndex).toBeGreaterThan(-1);
    expect(guardIndex).toBeLessThan(panelIndex);
  });

  it("查询页带 visual，digest 可选；不伪造 digest 才允许带 visual", () => {
    const pinBlock = between(queryBlock, "async pinToMap() {", "buildCapturedVisual() {");
    // visual 有就传，digest 有才附上——两条路径分开，不是「必须都有」
    expect(pinBlock).toContain("...(captured ? { visual: captured.visual");
    expect(pinBlock).toContain("captured.digest ? { visualDigest: captured.digest } : {}");

    const capturedBlock = between(queryBlock, "buildCapturedVisual() {", "resultDigest() {");
    // 没有 digest 也要返回 visual：服务端会按 provenanceId 自己查摘要
    expect(capturedBlock).toContain("const digest = this.resultDigest();");
    expect(capturedBlock).not.toContain("if (!digest) return null;");
    expect(capturedBlock).toContain("...(digest ? { digest } : {})");
    // 空结果不钉图表
    expect(capturedBlock).toContain("if (result.rows.length === 0) return null;");
    // 最多 200 行，超出截断
    expect(capturedBlock).toContain("MAP_CAPTURED_MAX_ROWS");
    expect(capturedBlock).toContain("truncated:");
    expect(capturedBlock).toContain('source: "captured"');
    // 不自己发明推断规则：只做 kpi / table
    expect(capturedBlock).toContain('const chartType = isKpi ? "kpi" : "table";');
  });

  it("200 行上限常量与后端一致", () => {
    expect(appJs).toContain("const MAP_CAPTURED_MAX_ROWS = 200;");
  });
});

describe("v0.34 链「导入地图」", () => {
  const chainBlock = between(appJs, "const ChainsModule = {", "window.ChainsModule = ChainsModule;");
  const importBlock = between(appJs, "async importChain(state, mapId, createdMap, hint) {", "async openChainImport(chainId, btn) {");

  it("链行有导入按钮，且在「草稿」之前", () => {
    expect(chainBlock).toContain("data-chain-import=");
    expect(chainBlock).toContain("导入地图");
    const importIndex = chainBlock.indexOf("data-chain-import=");
    const draftIndex = chainBlock.indexOf("data-chain-draft=");
    expect(importIndex).toBeGreaterThan(-1);
    expect(importIndex).toBeLessThan(draftIndex);
  });

  it("拉整条链拿 items[].card", () => {
    const openBlock = between(appJs, "async openChainImport(chainId, btn) {", "window.MapsModule = MapsModule;");
    expect(openBlock).toContain("/chains/${encodeURIComponent(chainId)}");
    expect(openBlock).toContain("res.data.chain");
  });

  it("逐项串行，不用 Promise.all", () => {
    expect(importBlock).toContain("for (let i = 0; i < items.length; i += 1)");
    expect(importBlock).not.toContain("Promise.all");
    expect(importBlock).toContain("await api.fetch(");
  });

  it("父节点来自上一项刚创建的 nodeId，第一项不带", () => {
    expect(importBlock).toContain("let parentId = \"\";");
    expect(importBlock).toContain("if (parentId) body.parentNodeId = parentId;");
    expect(importBlock).toContain("if (node && node.id) parentId = node.id;");
  });

  it("无卡片的步骤跳过并汇总", () => {
    expect(importBlock).toContain("if (!item || !item.card)");
    expect(importBlock).toContain("skipped += 1;");
    expect(importBlock).toContain("跳过 ${skipped} 步（无卡片）");
  });

  it("部分失败保留已成功的，并说明第几步失败", () => {
    expect(importBlock).toContain("failedAt = i + 1;");
    expect(importBlock).toContain("第 ${failedAt} 步失败");
    // 失败用 break 而不是整批回滚：已成功的节点留在图上
    expect(importBlock).toContain("break;");
  });

  it("每一项带 card / question / note 三项", () => {
    expect(importBlock).toContain("card: item.card");
    expect(importBlock).toContain("question: item.question");
    expect(importBlock).toContain("note: item.note");
  });
});

describe("v0.34 地图入口的转义与事件委托", () => {
  const mapsBlock = between(appJs, "const MapsModule = {", "window.MapsModule = MapsModule;");

  it("地图标题与 id 进 HTML 前都转义", () => {
    expect(mapsBlock).toContain('escapeHtml(m.id)');
    expect(mapsBlock).toContain('escapeHtml(m.title)');
    expect(mapsBlock).toContain('escapeHtml(defaultTitle)');
  });

  it("链导入失败行转义错误文本", () => {
    expect(mapsBlock).toContain("escapeHtml(err.message)");
  });

  it("没有内联 onclick，全部走 data-* + 事件委托", () => {
    expect(mapsBlock).not.toContain("onclick=");
    expect(appJs).toContain('closest("[data-pin-map]")');
    expect(appJs).toContain('closest("[data-chain-import]")');
    expect(appJs).toContain('closest("[data-map-confirm]")');
    expect(appJs).toContain('closest("[data-map-select]")');
  });
});

describe("v0.34 资源版本号", () => {
  it("answer-card.js 与 app.js 的 ?v= 一致", () => {
    const answerVersion = /answer-card\.js\?v=([^"]+)/.exec(indexHtml);
    const appVersion = /app\.js\?v=([^"]+)/.exec(indexHtml);
    expect(answerVersion).not.toBeNull();
    expect(appVersion).not.toBeNull();
    expect(answerVersion![1]).toBe(appVersion![1]);
  });
});
