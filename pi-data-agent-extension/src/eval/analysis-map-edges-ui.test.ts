/**
 * v0.34 MP-5 — 分析地图「边规则」的前端静态钉子
 *
 * 覆盖 spec §6：
 * - 建议边：只在选中节点时算（按 nodeId 拉 suggestions，不一次算全图）、
 *   虚线 + suggest: 前缀、renderGraph 清理、确认走 POST /edges、
 *   忽略只进内存 Set 不发请求、失败不阻塞画布
 * - 显式连线：恰好 2 个选中节点，方向按 pinnedAt 早 → 晚
 * - 同对多边：groupEdgesByPair 折叠，优先级 derived > compares > cross > related
 * - 边的编辑 / 删除：改类型失败回滚下拉框、删除二次确认
 * - 开关 / 图例 / 转义 / 无内联 onclick
 *
 * 浏览器观感只能人工验收；这里守的是「结构不许悄悄退回」。
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const extDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const staticDir = join(extDir, "src", "dashboard", "static");
const mapJs = readFileSync(join(staticDir, "map.js"), "utf-8");
const appJs = readFileSync(join(staticDir, "app.js"), "utf-8");
const indexHtml = readFileSync(join(staticDir, "index.html"), "utf-8");
const css = readFileSync(join(staticDir, "style.css"), "utf-8");

function blockFrom(source: string, marker: string, length = 20000): string {
  const start = source.indexOf(marker);
  expect(start, `找不到 ${marker}`).toBeGreaterThan(-1);
  return source.slice(start, start + length);
}

function between(source: string, startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  expect(start, `找不到起点：${startMarker}`).toBeGreaterThan(-1);
  const end = source.indexOf(endMarker, start + startMarker.length);
  expect(end, `找不到终点：${endMarker}`).toBeGreaterThan(start);
  return source.slice(start, end);
}

// ============================================================================
// 1. 建议边：元素、前缀、清理
// ============================================================================

describe("v0.34 MP-5 建议边渲染", () => {
  it("建议边元素 id 前缀是 suggest:，与真实边 edge- 不冲突", () => {
    expect(mapJs).toContain('"suggest:" + from + ":" + to');
    expect(mapJs).toContain('edge.id().indexOf("suggest:") === 0');
    // 注释里点明真实边是 edge- 前缀
    expect(mapJs).toContain("真实边是 edge-");
  });

  it("renderGraph 重建元素时会清掉建议虚线", () => {
    const renderBlock = between(mapJs, "async function renderGraph(token) {", "function nodeElement(node) {");
    expect(renderBlock).toContain("removeSuggestedEdges()");
  });

  it("建议边是虚线、无箭头、低饱和（不只靠颜色）", () => {
    const styleBlock = blockFrom(mapJs, "function buildStyle(palette)", 9000);
    const suggestStyle = between(styleBlock, 'selector: "edge.suggested"', 'selector: "edge.suggested.show-label"');
    expect(suggestStyle).toContain('"line-style": "dashed"');
    expect(suggestStyle).toContain('"target-arrow-shape": "none"');
    expect(suggestStyle).toContain("suggest");
    // 依据平时不显示，悬浮才出现
    expect(styleBlock).toContain('selector: "edge.suggested.show-label"');
  });

  it("建议边 data 里带 basisText 与 score", () => {
    const renderBlock = blockFrom(mapJs, "function renderSuggestions(list)", 2600);
    expect(renderBlock).toContain("basisText");
    expect(renderBlock).toContain("score:");
    expect(renderBlock).toContain("classes: \"suggested\"");
  });
});

// ============================================================================
// 2. 只为选中节点算
// ============================================================================

describe("v0.34 MP-5 建议边只算选中节点", () => {
  it("按 nodeId 拉建议，而不是一次算全图", () => {
    const block = blockFrom(mapJs, "async function refreshSuggestionsForSelection()", 2600);
    expect(block).toContain('"/nodes/" + enc(nodeId) + "/suggestions"');
    // 只允许恰好一个选中节点才拉
    expect(block).toContain("selected.length === 1");
    expect(block).toContain("selectedNodeIds()");
    // 没有选中 → 只清掉旧虚线，不发请求
    expect(block).toContain("removeSuggestedEdges()");
  });

  it("选中/取消选中会触发刷新（select / unselect 事件接上）", () => {
    const cyBlock = between(mapJs, "function initCy(host) {", "// ==========================================================================\n  // 载入地图");
    expect(cyBlock).toContain('cy.on("select", "node"');
    expect(cyBlock).toContain("refreshSuggestionsForSelection()");
    expect(cyBlock).toContain('cy.on("unselect", "node"');
  });

  it("钉入响应里的 suggestions 直接渲染，不再请求（缓存命中分支）", () => {
    const adopt = blockFrom(mapJs, "function adoptSuggestionsFromPin(nodeId, suggestions)", 1400);
    expect(adopt).toContain("state.suggestionCache.set(nodeId, suggestions)");
    expect(adopt).not.toContain("api.fetch");
    // 刷新函数在缓存命中时直接 renderSuggestions，不发请求
    const refresh = blockFrom(mapJs, "async function refreshSuggestionsForSelection()", 2600);
    expect(refresh).toMatch(/state\.suggestionCache\.has\(nodeId\)[\s\S]{0,160}renderSuggestions/);
  });
});

// ============================================================================
// 3. 确认建议 = POST /edges
// ============================================================================

describe("v0.34 MP-5 确认建议", () => {
  it("走 POST /edges，kind=related，origin=user，basis 用建议 label", () => {
    const accept = blockFrom(mapJs, "async function acceptSuggestion()", 2000);
    expect(accept).toContain('"/edges?expectedRevision="');
    expect(accept).toContain('method: "POST"');
    expect(accept).toContain('kind: "related"');
    expect(accept).toContain('origin: "user"');
    expect(accept).toContain("basis: label");
    // 确认后删掉建议边（loadMap 重建时清掉）并 toast
    expect(accept).toContain("hideSuggestBar()");
    expect(accept).toContain("reloadMapKeepingView()");
  });

  it("EDGE_CYCLE 说人话；EDGE_INVALID 按幂等当成功", () => {
    const accept = blockFrom(mapJs, "async function acceptSuggestion()", 2400);
    expect(accept).toContain('err.code === "EDGE_CYCLE"');
    expect(accept).toContain("这两步会形成循环，不能连");
    expect(accept).toContain('err.code === "EDGE_INVALID"');
  });

  it("点建议边弹出浮条，有「建立关系」「忽略」两个按钮", () => {
    const bar = blockFrom(mapJs, "function showSuggestBar(edge, renderedPosition)", 2200);
    expect(bar).toContain('data-map-suggest="accept"');
    expect(bar).toContain('data-map-suggest="dismiss"');
    expect(bar).toContain("建立关系");
    expect(bar).toContain("忽略");
    expect(bar).toContain("esc(label");
    expect(bar).toContain("esc(score");
    // 点建议边的事件在 Cytoscape 上接好
    expect(mapJs).toContain('cy.on("tap", "edge.suggested"');
  });
});

// ============================================================================
// 4. 忽略：只进内存
// ============================================================================

describe("v0.34 MP-5 忽略只进内存", () => {
  it("dismissedSuggestions 是 Set，忽略时只 add，不发请求", () => {
    const dismiss = blockFrom(mapJs, "function dismissSuggestion()", 1200);
    expect(dismiss).toContain("state.dismissedSuggestions.add(");
    expect(dismiss).not.toContain("api.fetch");
    expect(dismiss).not.toContain("await ");
    // 状态里声明为 Set
    expect(mapJs).toContain("dismissedSuggestions: new Set()");
  });

  it("重新载入地图时清空忽略记录", () => {
    const load = blockFrom(mapJs, "async function loadMap(mapId, loadOptions)", 2600);
    expect(load).toContain("state.dismissedSuggestions.clear()");
    // 只在非 preserveSession（真正重载）时清
    expect(load).toContain("if (!preserveSession)");
  });

  it("渲染时跳过被忽略的建议", () => {
    const renderBlock = blockFrom(mapJs, "function renderSuggestions(list)", 2600);
    expect(renderBlock).toContain("state.dismissedSuggestions.has(");
  });
});

// ============================================================================
// 5. 同对多边折叠（纯函数）
// ============================================================================

describe("v0.34 MP-5 同对多边折叠", () => {
  it("groupEdgesByPair 存在，画布只用代表边", () => {
    expect(mapJs).toContain("function groupEdgesByPair(edges)");
    const renderBlock = between(mapJs, "async function renderGraph(token) {", "function nodeElement(node) {");
    expect(renderBlock).toContain("groupEdgesByPair(map.edges || [])");
    expect(renderBlock).toContain("entry.representative");
    // 全部 kind 挂在 data 里，悬浮可展开
    expect(renderBlock).toContain("pairKinds");
  });

  it("优先级顺序是 derived > compares > cross > related", () => {
    const priority = mapJs.match(/const EDGE_KIND_PRIORITY = \[([^\]]+)\]/);
    expect(priority).not.toBeNull();
    const kinds = priority![1].split(",").map((v) => v.trim().replace(/["']/g, ""));
    expect(kinds).toEqual(["derived", "compares", "cross", "related"]);
    // edgeRank 用数组下标决定优先级
    const rank = blockFrom(mapJs, "function edgeRank(kind)", 320);
    expect(rank).toContain("EDGE_KIND_PRIORITY.indexOf(kind)");
  });

  it("悬浮 label 列出同对全部类型", () => {
    const hover = blockFrom(mapJs, "function edgeHoverLabel(edge)", 900);
    expect(hover).toContain("pairKinds");
    expect(hover).toContain("kinds.length > 1");
  });

  it("详情面板列出全部边，不折叠", () => {
    const relations = blockFrom(mapJs, "function renderRelations(node)", 2400);
    expect(relations).toContain("map.edges || []");
    expect(relations).toContain(".filter((edge) => edge.to === node.id)");
    expect(relations).toContain(".filter((edge) => edge.from === node.id)");
    expect(relations).not.toContain("groupEdgesByPair");
  });
});

// ============================================================================
// 6. 手动画边：恰好两个节点
// ============================================================================

describe("v0.34 MP-5 手动画边", () => {
  it("恰好 2 个选中节点才给连线；>2 个提示", () => {
    const section = blockFrom(mapJs, "function renderConnectSection()", 2200);
    expect(section).toContain("selected.length < 2");
    expect(section).toContain("selected.length > 2");
    expect(section).toContain("一次只连两个节点");
    const pair = blockFrom(mapJs, "function connectPair()", 900);
    expect(pair).toContain("ids.length !== 2");
  });

  it("方向按 pinnedAt：早 → 晚，并在 UI 上写明", () => {
    const pair = blockFrom(mapJs, "function connectPair()", 900);
    expect(pair).toContain("pinnedAt");
    expect(pair).toContain("olderFirst");
    const section = blockFrom(mapJs, "function renderConnectSection()", 2200);
    expect(section).toContain("早钉入的指向晚钉入的");
    expect(section).toContain("→");
  });

  it("连线 POST /edges，带 kind / origin=user / basis", () => {
    const create = blockFrom(mapJs, "async function createManualEdge(", 1800);
    expect(create).toContain('"/edges?expectedRevision="');
    expect(create).toContain('method: "POST"');
    expect(create).toContain("origin: \"user\"");
    expect(create).toContain("basis:");
    expect(create).toContain('err.code === "EDGE_CYCLE"');
  });
});

// ============================================================================
// 7. 边的编辑与删除
// ============================================================================

describe("v0.34 MP-5 边编辑与删除", () => {
  it("选中真实边 → 详情面板显示类型 / 依据 / 来源 / 备注编辑 / 删除", () => {
    const edgeDetail = blockFrom(mapJs, "function renderSelectedEdge()", 2600);
    expect(edgeDetail).toContain("data-map-edge-kind");
    expect(edgeDetail).toContain("data-map-edge-note");
    expect(edgeDetail).toContain("data-map-edge-action=\"delete\"");
    expect(edgeDetail).toContain("依据：");
    expect(edgeDetail).toContain("EDGE_ORIGIN_LABEL");
    expect(mapJs).toContain('cy.on("select", "edge"');
  });

  it("改类型失焦/变更即 PATCH；失败回滚下拉框", () => {
    const save = blockFrom(mapJs, "async function saveEdgeKind(edgeId, kind)", 2000);
    expect(save).toContain("patchEdge(edgeId, { kind })");
    expect(save).toContain("select.value = original.kind");
    expect(save).toContain('err.code === "EDGE_CYCLE"');
    expect(save).toContain('err.code === "EDGE_INVALID"');
    const patch = blockFrom(mapJs, "async function patchEdge(edgeId, patch)", 900);
    expect(patch).toContain('method: "PATCH"');
    expect(patch).toContain("/edges/\" + enc(edgeId)");
    // change 事件接上
    const attach = blockFrom(mapJs, "state.onDetailChange = (event)", 800);
    expect(attach).toContain("data-map-edge-kind");
    expect(attach).toContain("saveEdgeKind");
  });

  it("删除边有二次确认（复用上膛模式）", () => {
    const arm = blockFrom(mapJs, "function armDeleteEdge(button, edgeId)", 1200);
    expect(arm).toContain('button.dataset.armed === "1"');
    expect(arm).toContain("确认删除");
    expect(arm).toContain("deleteEdge(edgeId)");
    const del = blockFrom(mapJs, "async function deleteEdge(edgeId)", 1100);
    expect(del).toContain('method: "DELETE"');
    expect(del).toContain('"/edges/" + enc(edgeId)');
  });

  it("边备注失焦保存走 PATCH label", () => {
    const save = blockFrom(mapJs, "async function saveEdgeNote(edgeId, value)", 1200);
    expect(save).toContain("patchEdge(edgeId, { label: text })");
    const blur = blockFrom(mapJs, "state.onDetailBlur = (event)", 1600);
    expect(blur).toContain("data-map-edge-note");
    expect(blur).toContain("saveEdgeNote");
  });

  // 下面三条是浏览器实测暴露的问题：重载后选中态丢失 / 上膛被重渲染冲掉 / 删除后残留旧面板
  it("改类型或改备注后重载，边详情仍保持选中", () => {
    const reload = blockFrom(mapJs, "async function reloadMapKeepingView()", 1600);
    expect(reload).toContain("keepEdgeId");
    expect(reload).toContain("edgeEl.select()");
  });

  it("上膛态记在内存里，详情重渲染后能恢复（否则改完备注再点确认会被当成第一次）", () => {
    const arm = blockFrom(mapJs, "function armDeleteEdge(button, edgeId)", 1600);
    expect(arm).toContain("state.armedEdgeDelete = { edgeId, at: Date.now() }");
    const restore = blockFrom(mapJs, "function restoreArmedEdgeDelete()", 1200);
    expect(restore).toContain('button.dataset.armed = "1"');
    expect(restore).toContain("CONFIRM_WINDOW_MS");
    // renderDetail 每条返回路径都要补回上膛态
    const renderDetail = blockFrom(mapJs, "function renderDetail(nodeId)", 9000);
    expect(renderDetail.match(/restoreArmedEdgeDelete\(\)/g)?.length || 0).toBeGreaterThanOrEqual(3);
  });

  it("删掉的边不会在详情面板里留下旧 HTML", () => {
    const reload = blockFrom(mapJs, "async function reloadMapKeepingView()", 1600);
    expect(reload).toContain("edgeEl.nonempty()");
    // 边已不存在 → 清空选中并重绘空态
    expect(reload).toMatch(/else \{\s*state\.selectedEdgeId = "";[\s\S]{0,80}renderDetail\(""\)/);
  });
});

// ============================================================================
// 8. 开关 / 图例 / 左栏标记
// ============================================================================

describe("v0.34 MP-5 开关、图例与左栏标记", () => {
  it("showSuggestions 默认开；关闭时不画也不拉建议", () => {
    expect(mapJs).toContain("showSuggestions: true");
    const setter = blockFrom(mapJs, "function setShowSuggestions(show)", 900);
    expect(setter).toContain("removeSuggestedEdges()");
    expect(setter).toContain("refreshSuggestionsForSelection()");
    const refresh = blockFrom(mapJs, "async function refreshSuggestionsForSelection()", 1200);
    expect(refresh).toContain("!state.showSuggestions");
  });

  it("顶栏「建议关系」按钮接到 MapView 开关", () => {
    expect(indexHtml).toContain('data-map-action="suggestions"');
    expect(indexHtml).toContain("建议关系");
    const toggle = blockFrom(appJs, "toggleSuggestions(button) {", 900);
    expect(toggle).toContain("setShowSuggestions");
    expect(toggle).toContain("isShowingSuggestions");
  });

  it("左栏有建议关系的节点加「· 建议 N」标记（经 escapeHtml）", () => {
    const moduleBlock = between(appJs, "const MapModule = {", "window.MapModule = MapModule;");
    expect(moduleBlock).toContain("suggestionCountOf(node.id)");
    expect(moduleBlock).toContain("map-side-suggest");
    expect(moduleBlock).toContain("· 建议");
    expect(moduleBlock).toContain("escapeHtml(String(suggestCount))");
    expect(css).toContain(".map-side-suggest");
  });

  it("图例：五种边类型，颜色 + 线型双编码", () => {
    const legend = blockFrom(mapJs, "const LEGEND_ITEMS = [", 900);
    for (const kind of ["derived", "compares", "cross", "related", "suggested"]) {
      expect(legend).toContain(`kind: "${kind}"`);
    }
    expect(legend).toContain('line: "dashed"');
    const create = blockFrom(mapJs, "function createLegend(host)", 1600);
    expect(create).toContain('data-map-legend="toggle"');
    expect(create).toContain("map-legend");
    // CSS 里图例线段有颜色与虚线
    expect(css).toContain(".map-legend-line.line-dashed");
    expect(css).toContain(".map-legend-line.kind-derived");
    expect(css).toContain(".map-legend-line.kind-suggested");
  });
});

// ============================================================================
// 9. 安全 / 健壮性
// ============================================================================

describe("v0.34 MP-5 安全与健壮性", () => {
  it("建议边渲染失败不阻塞画布（渲染循环里有 try/catch）", () => {
    const renderBlock = blockFrom(mapJs, "function renderSuggestions(list)", 2600);
    expect(renderBlock).toContain("try {");
    expect(renderBlock).toContain("catch {");
    const refresh = blockFrom(mapJs, "async function refreshSuggestionsForSelection()", 2200);
    expect(refresh).toContain("catch {");
    expect(refresh).toContain("不阻塞画布");
  });

  it("map.js 没有内联 onclick；用户文本（边备注 / 节点标题 / 建议 label）都过 esc", () => {
    expect(mapJs).not.toContain("onclick=");
    for (const pattern of [
      "esc(edge.label || \"\")",
      "esc(from ? from.title : edge.from)",
      "esc(label || \"建议关系\")",
      "esc(EDGE_KIND_LABEL[edge.kind] || edge.kind)",
      "esc(pair.from.title)",
      "esc(pair.to.title)",
      "esc(selected.length)",
    ]) {
      expect(mapJs, pattern).toContain(pattern);
    }
  });

  it("所有写请求带 expectedRevision", () => {
    for (const marker of [
      "async function acceptSuggestion()",
      "async function createManualEdge(",
      "async function patchEdge(edgeId, patch)",
      "async function deleteEdge(edgeId)",
    ]) {
      const block = blockFrom(mapJs, marker, 1400);
      expect(block, marker).toContain("expectedRevision=");
    }
  });

  it("不用内联事件；建议浮条与图例走 addEventListener + data-*", () => {
    const suggestBar = blockFrom(mapJs, "function createSuggestBar(host)", 1100);
    expect(suggestBar).toContain('bar.addEventListener("click"');
    expect(suggestBar).toContain("[data-map-suggest]");
    const legend = blockFrom(mapJs, "function createLegend(host)", 1700);
    expect(legend).toContain("legend.addEventListener");
  });

  it("销毁时摘掉 change 监听并清空建议状态", () => {
    const destroy = blockFrom(mapJs, "function destroy()", 4200);
    expect(destroy).toContain('detail.removeEventListener("change"');
    expect(destroy).toContain("state.dismissedSuggestions.clear()");
    expect(destroy).toContain("state.suggestionCache.clear()");
    expect(destroy).toContain("suggestBar");
  });

  it("后端建议接口没有被前端误用于写操作；确认 / 忽略不碰 suggestions 端点", () => {
    expect(mapJs).toContain("/suggestions");
    const accept = blockFrom(mapJs, "async function acceptSuggestion()", 2000);
    expect(accept).not.toContain("/suggestions");
    const dismiss = blockFrom(mapJs, "function dismissSuggestion()", 1000);
    expect(dismiss).not.toContain("/suggestions");
  });
});
