/**
 * v0.34 MP-4 — 分析地图画布的前端静态钉子
 *
 * 浏览器行为（拖动手感、缩略图观感）只能人工验收；这里守的是「结构不许悄悄退回」：
 * - 一级 Tab / 面板 / 资源加载顺序
 * - 缩略图池不得用 display:none（MP-0 实测坑：canvas 尺寸 0 → toDataURL 空白）
 * - 首屏不无条件 fit、缩略图门槛、LR 布局间距（MP-0 六条约束里能静态钉的三条）
 * - 拖动保存走批量 /positions，不是逐个 PATCH 节点
 * - 「重新取数」建新节点而不是 PATCH 原卡片
 * - 删除有二次确认、无内联 onclick、用户文本全部经 escapeHtml
 */

import { describe, it, expect } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const extDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const staticDir = join(extDir, "src", "dashboard", "static");
const appJs = readFileSync(join(staticDir, "app.js"), "utf-8");
const mapJs = readFileSync(join(staticDir, "map.js"), "utf-8");
const indexHtml = readFileSync(join(staticDir, "index.html"), "utf-8");
const css = readFileSync(join(staticDir, "style.css"), "utf-8");
const pkg = JSON.parse(readFileSync(join(extDir, "package.json"), "utf-8")) as {
  scripts: Record<string, string>;
  devDependencies: Record<string, string>;
};

/** 取某个 marker 之后的一段（默认 20000 字符，足够覆盖单个模块） */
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
// 1. 一级 Tab / 面板 / 资源
// ============================================================================

describe("v0.34 MP-4 地图 Tab 与资源", () => {
  it("VALID_TABS 含 map，且在 board 之后", () => {
    const match = appJs.match(/const VALID_TABS = \[([^\]]+)\]/);
    expect(match).not.toBeNull();
    const tabs = match![1].split(",").map((v) => v.trim().replace(/["']/g, ""));
    expect(tabs).toContain("map");
    expect(tabs.indexOf("map")).toBe(tabs.indexOf("board") + 1);
    // Alt 映射按数组下标走，10 个 Tab 要都在
    expect(tabs.length).toBe(10);
  });

  it("index.html 有导航项与 tab-map 面板", () => {
    expect(indexHtml).toContain('data-tab="map"');
    expect(indexHtml).toContain('id="tab-map"');
    expect(indexHtml).toContain('id="map-toolbar"');
    expect(indexHtml).toContain('id="map-side"');
    expect(indexHtml).toContain('id="map-canvas"');
    expect(indexHtml).toContain('id="map-detail"');
    // 导航项在「看板」之后
    expect(indexHtml.indexOf('data-tab="map"')).toBeGreaterThan(indexHtml.indexOf('data-tab="board"'));
    expect(indexHtml.indexOf('data-tab="map"')).toBeLessThan(indexHtml.indexOf('data-tab="overview"'));
  });

  it("switchTab / loadTab 都接上了 MapModule，离开时销毁画布", () => {
    expect(appJs).toContain('case "map": MapModule.load();');
    const switchBlock = blockFrom(appJs, "function switchTab(tabId, subId)", 3000);
    expect(switchBlock).toContain("MapModule.load()");
    expect(switchBlock).toContain("window.MapView.destroy()");
  });
});

// ============================================================================
// 2. 模块暴露与依赖注入
// ============================================================================

describe("v0.34 MP-4 MapView 模块", () => {
  it("map.js 存在并暴露 window.MapView 的五个接口", () => {
    expect(existsSync(join(staticDir, "map.js"))).toBe(true);
    const apiBlock = blockFrom(mapJs, "window.MapView = {", 1200);
    for (const key of ["mount", "loadMap", "destroy", "focusNode", "playbackStart"]) {
      expect(apiBlock).toContain(key);
    }
  });

  it("map.js 在 index.html 里排在 cytoscape vendor 之后、app.js 之前", () => {
    const cyVendor = indexHtml.indexOf('vendor/cytoscape.min.js');
    const dagreVendor = indexHtml.indexOf('vendor/cytoscape-dagre.min.js');
    const mapScript = indexHtml.indexOf('src="map.js');
    const appScript = indexHtml.indexOf('src="app.js');
    expect(cyVendor).toBeGreaterThan(-1);
    expect(dagreVendor).toBeGreaterThan(cyVendor);
    expect(mapScript).toBeGreaterThan(dagreVendor);
    expect(appScript).toBeGreaterThan(mapScript);
    // answer-card.js 也要在 map.js 之前（详情面板复用 AnswerCardView）
    expect(indexHtml.indexOf('src="answer-card.js')).toBeLessThan(mapScript);
  });

  it("map.js 不直接读全局 api（全部依赖注入）", () => {
    // 任何裸的 api.fetch 都算违规；只允许 state.options.api.fetch
    expect(mapJs).not.toMatch(/(^|[^.[:alnum:]_$])api\.fetch\(/m);
    expect(mapJs).not.toContain("window.api");
    // 依赖从 mount 注入
    expect(mapJs).toContain("state.options.api");
    expect(appJs).toContain("view.mount(host, {");
    expect(appJs).toContain("api,");
    expect(appJs).toContain("escapeHtml,");
    expect(appJs).toContain("showToast,");
  });

  it("资源版本号与 app.js 同步（含 vendor 与 map.js）", () => {
    const appVersion = /app\.js\?v=([^"]+)/.exec(indexHtml);
    expect(appVersion).not.toBeNull();
    for (const pattern of [
      /map\.js\?v=([^"]+)/,
      /vendor\/cytoscape\.min\.js\?v=([^"]+)/,
      /vendor\/cytoscape-dagre\.min\.js\?v=([^"]+)/,
      /answer-card\.js\?v=([^"]+)/,
      /style\.css\?v=([^"]+)/,
    ]) {
      const match = pattern.exec(indexHtml);
      expect(match, `缺少 ${pattern}`).not.toBeNull();
      expect(match![1]).toBe(appVersion![1]);
    }
  });
});

// ============================================================================
// 3. vendor 构建
// ============================================================================

describe("v0.34 MP-4 vendor 构建", () => {
  it("cytoscape 与 cytoscape-dagre 在 devDependencies（不进运行时依赖）", () => {
    expect(pkg.devDependencies.cytoscape).toBeTruthy();
    expect(pkg.devDependencies["cytoscape-dagre"]).toBeTruthy();
  });

  it("build 脚本把两个 UMD 文件拷到 dist/dashboard/static/vendor/", () => {
    const build = pkg.scripts.build;
    expect(build).toContain("node_modules/cytoscape/dist/cytoscape.min.js");
    expect(build).toContain("node_modules/cytoscape-dagre/dist/cytoscape-dagre.min.js");
    expect(build).toContain("dist/dashboard/static/vendor/");
  });
});

// ============================================================================
// 4. MP-0 实测约束（能静态钉的部分）
// ============================================================================

describe("v0.34 MP-4 MP-0 约束", () => {
  it("缩略图池容器用 fixed + 负偏移 + visibility:hidden", () => {
    expect(mapJs).toContain('el.style.visibility = "hidden"');
    expect(mapJs).toContain('el.style.position = "fixed"');
    expect(mapJs).toContain('-9999px');
  });

  it("缩略图池容器绝不用 display:none（MP-0 实测：canvas 尺寸 0 → 空白图）", () => {
    // 整份文件都不该出现把缩略图容器藏起来的 display 写法
    expect(mapJs).not.toMatch(/display\s*[:=]\s*["']?none/i);
  });

  it("缩略图门槛 0.25", () => {
    expect(mapJs).toContain("const ZOOM_THUMB_THRESHOLD = 0.25;");
    expect(mapJs).toContain("cy.zoom() < ZOOM_THUMB_THRESHOLD");
  });

  it("首屏不无条件 fit：可读缩放与「装得下」取小，fit 只在适配画布按钮里", () => {
    const fitBlock = blockFrom(mapJs, "function fit()", 800);
    expect(fitBlock).toContain("cy.fit(");
    // 可读缩放常量与 applyReadableViewport
    expect(mapJs).toContain("READABLE_NODE_WIDTH");
    expect(mapJs).toContain("function applyReadableViewport()");
    const readBlock = between(
      mapJs,
      "function applyReadableViewport()",
      "async function persistLayoutPositions()",
    );
    expect(readBlock).toContain("cy.zoom(");
    expect(readBlock).toContain("cy.center(");
    expect(readBlock).not.toContain("cy.fit(");
    // 小图装得下才算「没有白屏」：可读缩放要让位给 fitZoom（浏览器验收发现
    // 8 节点按 1.11 缩放时上下两排被裁在视口外）
    expect(readBlock).toContain("fitZoom");
    expect(readBlock).toMatch(/fitZoom\s*<\s*zoom/);
    // 初始视口逻辑里不能出现 fit
    const renderBlock = between(mapJs, "async function renderGraph(token) {", "function nodeElement(node) {");
    expect(renderBlock).not.toContain("cy.fit(");
    expect(renderBlock).toContain("applyReadableViewport()");
  });

  it("LR 布局 nodeSep ≥ 40、rankSep ≥ 70；TB 保持 18 / 55", () => {
    const layoutBlock = blockFrom(mapJs, "function layoutOptions()", 900);
    expect(layoutBlock).toMatch(/nodeSep:\s*state\.rankDir === "LR" \? 40 : 18/);
    expect(layoutBlock).toMatch(/rankSep:\s*state\.rankDir === "LR" \? 70 : 55/);
  });

  it("echarts.init 显式传宽高（否则 canvas 尺寸 0）", () => {
    expect(mapJs).toContain("width: THUMB_W");
    expect(mapJs).toContain("height: THUMB_H");
  });

  it("节点标签不溢出节点框（浏览器验收：表格节点 5 行文字曾溢出 17px）", () => {
    // 有缩略图的节点：标签在缩略图上方的空档里，靠「居中 + 负 margin」定位；
    // text-valign:top + 正 margin 会把多行文字顶到框外。
    const nodeStyle = between(mapJs, 'selector: "node",', 'selector: "node.nothumb"');
    expect(nodeStyle).toContain('"text-valign": "center"');
    expect(nodeStyle).toMatch(/"text-margin-y":\s*-\d+/);
    expect(nodeStyle).not.toMatch(/"text-margin-y":\s*[1-9]/);
    // 无缩略图（KPI / 表格）整框居中；表格要 5 行，单独加高
    const nothumb = between(mapJs, 'selector: "node.nothumb",', 'selector: "node.kind-kpi"');
    expect(nothumb).toContain('"text-valign": "center"');
    const tableStyle = between(mapJs, 'selector: "node.kind-table",', 'caliber-user');
    expect(tableStyle).toMatch(/height:\s*(1[89]\d|2\d\d)/);
  });

  it("视口事件 debounce 200ms，缩略图缓存上限 300", () => {
    expect(mapJs).toContain("const VIEWPORT_DEBOUNCE_MS = 200;");
    expect(mapJs).toContain("const THUMB_CACHE_LIMIT = 300;");
    expect(mapJs).toContain("function scheduleViewportThumbs()");
    expect(mapJs).toContain("cy.on(\"viewport\", scheduleViewportThumbs)");
  });
});

// ============================================================================
// 5. 拖动保存 / 删除 / 重新取数
// ============================================================================

describe("v0.34 MP-4 拖动与写操作", () => {
  it("拖动在 dragend 批量提交 /positions，不在 drag 过程中提交", () => {
    const dragEnd = blockFrom(mapJs, 'cy.on("dragend", "node"', 900);
    expect(dragEnd).toContain("persistPositions(");
    expect(mapJs).toContain("/positions");
    expect(mapJs).toMatch(/positions:\s*changes\.map/);
    // drag 只记录，不发请求
    const dragBlock = between(mapJs, 'cy.on("drag", "node"', 'cy.on("dragend", "node"');
    expect(dragBlock).toContain("state.dragMoved.add(");
    expect(dragBlock).not.toContain("await ");
    expect(dragBlock).not.toContain("api.fetch");
    // 一次最多 200 个
    expect(mapJs).toContain("const MAX_POSITION_SAVES = 200;");
    // 保存带 expectedRevision；失败回滚
    expect(mapJs).toContain("expectedRevision: state.revision");
    expect(mapJs).toContain("el.position(entry.prev)");
  });

  it("删除节点必须二次确认（先上膛再删）", () => {
    const armBlock = blockFrom(mapJs, "function armDelete(button, ids)", 900);
    expect(armBlock).toContain('button.dataset.armed === "1"');
    expect(armBlock).toContain("确认删除");
    expect(armBlock).toContain("deleteNodeIds(ids)");
  });

  it("Delete 快捷键也要再按一次才删", () => {
    const keyBlock = blockFrom(mapJs, "function onKeyDown(event)", 2600);
    expect(keyBlock).toContain('event.key === "Delete"');
    expect(keyBlock).toContain("state.pendingDelete");
    expect(keyBlock).toContain("再按一次 Delete");
  });

  it("「重新取数」POST 新节点并带 parentNodeId，不 PATCH 原节点", () => {
    const refetch = blockFrom(mapJs, "async function refetchNode(node)", 1200);
    expect(refetch).toContain('"/maps/" + enc(state.mapId) + "/nodes"');
    expect(refetch).toContain("method: \"POST\"");
    expect(refetch).toContain("parentNodeId: node.id");
    expect(refetch).toContain("allowDuplicate: true");
    // 不 PATCH 原节点
    expect(refetch).not.toContain("method: \"PATCH\"");
    expect(refetch).not.toContain("/nodes/" + "${");
  });

  it("地图删除在 MapModule 里也是二次确认", () => {
    const mapModule = between(appJs, "const MapModule = {", "window.MapModule = MapModule;");
    const removeBlock = blockFrom(mapModule, "async removeCurrent(button) {", 1600);
    expect(removeBlock).toContain("this.pendingDelete");
    expect(removeBlock).toContain("确认删除");
    expect(removeBlock).toContain('method: "DELETE"');
  });

  it("地图页没有直接执行 SQL 的入口", () => {
    expect(mapJs).not.toContain("/sql/run");
    const mapModule = between(appJs, "const MapModule = {", "window.MapModule = MapModule;");
    expect(mapModule).not.toContain("/sql/run");
    expect(indexHtml).not.toMatch(/id="tab-map"[\s\S]{0,4000}\/sql\/run/);
  });
});

// ============================================================================
// 6. 边 / 分组 / 建议边
// ============================================================================

describe("v0.34 MP-4 边与分组", () => {
  it("边按 kind 分色，且有非颜色区分（箭头形状不同）", () => {
    const styleBlock = blockFrom(mapJs, "function buildStyle(palette)", 8000);
    for (const kind of ["derived", "compares", "cross", "related"]) {
      expect(styleBlock).toContain(`"edge.kind-${kind}"`);
    }
    // 箭头形状覆盖：三角 / vee / 菱形 / tee——不只靠颜色
    for (const shape of ["triangle", "vee", "diamond", "tee"]) {
      expect(styleBlock).toContain(`"target-arrow-shape": "${shape}"`);
    }
  });

  it("选中的边显示 basis；悬浮才露出 label", () => {
    expect(mapJs).toContain("function edgeHoverLabel(edge)");
    expect(mapJs).toContain('"edge.show-label"');
    expect(mapJs).toContain("edge.data(\"basis\")");
  });

  it("v0.34 不把建议边画到画布：只记录，代码里写明原因", () => {
    expect(mapJs).toContain("state.suggestions");
    const suggestLine = mapJs
      .split("\n")
      .find((line) => line.includes("state.suggestions = Array.isArray"));
    expect(suggestLine).toBeTruthy();
    // 注释要提 MP-5
    expect(mapJs).toContain("MP-5");
    // 建议边没有被转成边元素：schema 里没有任何读 suggestions 的 forEach/cy.add
    const suggestUsages = mapJs.split("\n").filter((line) => line.includes("state.suggestions"));
    for (const line of suggestUsages) {
      expect(line).not.toContain("cy.add");
      expect(line).not.toContain(".forEach");
      expect(line).not.toContain(".map(");
    }
  });

  it("分组：compound 折叠坐标簿，展开按父节点位移补偿", () => {
    const collapse = blockFrom(mapJs, "function collapseGroup(groupId, silent)", 1600);
    expect(collapse).toContain("saved.push(");
    expect(collapse).toContain('child.style("display", "none")');
    expect(collapse).toContain("child.move({ parent: null })");
    expect(collapse).toContain("parentPos");
    const expand = blockFrom(mapJs, "function expandGroup(groupId, silent)", 1400);
    expect(expand).toContain("const delta = {");
    expect(expand).toContain("child.position({ x: entry.x + delta.x, y: entry.y + delta.y })");
    expect(expand).toContain('child.style("display", "element")');
  });

  it("不提供建组 / 改组 / 解散 UI（v0.35）", () => {
    const mapModule = between(appJs, "const MapModule = {", "window.MapModule = MapModule;");
    for (const verb of ["createGroup", "updateGroup", "removeGroup", "/groups"]) {
      expect(mapModule).not.toContain(verb);
      expect(mapJs).not.toContain(verb);
    }
    expect(indexHtml).not.toContain("data-map-action=\"group-new\"");
  });
});

// ============================================================================
// 7. 详情 / 聚焦 / 回放 / 销毁
// ============================================================================

describe("v0.34 MP-4 详情、聚焦与回放", () => {
  it("详情复用 AnswerCardView.render(card)", () => {
    expect(mapJs).toContain("window.AnswerCardView");
    expect(mapJs).toContain("cardApi.render(node.card)");
  });

  it("详情动作齐了：重新取数 / 删除 / 加入分析链 / 聚焦", () => {
    const detail = blockFrom(mapJs, "function renderDetail(nodeId)", 5000);
    expect(detail).toContain('data-map-node-action="refetch"');
    expect(detail).toContain('data-map-node-action="delete"');
    expect(detail).toContain('data-map-node-action="chain"');
    expect(detail).toContain("重新取数");
    expect(detail).toContain("加入分析链");
  });

  it("标题 / 备注失焦保存走 PATCH 节点", () => {
    expect(mapJs).toContain("async function patchNode(nodeId, patch)");
    expect(mapJs).toContain('"/maps/" + enc(state.mapId) + "/nodes/" + enc(nodeId)');
    expect(mapJs).toContain('detail.addEventListener("focusout"');
    expect(mapJs).toContain("saveNodeTitle");
    expect(mapJs).toContain("saveNodeNote");
  });

  it("加链是建链 + 加项两步，并说明为什么不复用 openPicker", () => {
    const chainBlock = blockFrom(mapJs, "async function addNodeToChain(node)", 1400);
    expect(chainBlock).toContain('"/chains"');
    expect(chainBlock).toContain('"/chains/" + enc(chainId) + "/items"');
    // 注释里说明理由
    expect(mapJs).toContain("不复用 ChainsModule.openPicker");
  });

  it("聚焦 = 祖先/后代高亮 + 其他降透明（不删除）", () => {
    const focusBlock = blockFrom(mapJs, "function applyFocus(nodeId)", 1200);
    expect(focusBlock).toContain("predecessors()");
    expect(focusBlock).toContain("successors()");
    expect(focusBlock).toContain('addClass("dimmed")');
    // 没有 remove 元素
    expect(focusBlock).not.toContain(".remove()");
  });

  it("回放 = Kahn 拓扑序 + 同层按 pinnedAt；不执行 SQL", () => {
    const topo = blockFrom(mapJs, "function topoOrder(map)", 2200);
    expect(topo).toContain("indegree");
    expect(topo).toContain(".sort(byPinned)");
    expect(topo).toContain("cycle: true");
    const playback = blockFrom(mapJs, "function playbackStart()", 900);
    expect(playback).toContain("topoOrder(state.map)");
    // 不执行 SQL
    expect(mapJs).not.toContain("/sql/run");
  });

  it("快捷键齐了：+/- 缩放、0 适配、Delete、/ 搜索、Escape", () => {
    const keyBlock = blockFrom(mapJs, "function onKeyDown(event)", 3000);
    expect(keyBlock).toContain('event.key === "+"');
    expect(keyBlock).toContain('event.key === "-"');
    expect(keyBlock).toContain('event.key === "0"');
    expect(keyBlock).toContain('event.key === "Delete"');
    expect(keyBlock).toContain('event.key === "/"');
    expect(keyBlock).toContain('event.key === "Escape"');
  });

  it("destroy 释放 Cytoscape / 缩略图池 / 缓存 / 监听", () => {
    const destroy = blockFrom(mapJs, "function destroy()", 3600);
    expect(destroy).toContain("state.cy.destroy()");
    expect(destroy).toContain("state.pool.dispose()");
    expect(destroy).toContain("state.thumbCache.clear()");
    expect(destroy).toContain('document.removeEventListener("keydown"');
    expect(destroy).toContain('window.removeEventListener("resize"');
  });
});

// ============================================================================
// 8. 转义 / 事件 / 样式
// ============================================================================

describe("v0.34 MP-4 转义、事件与样式", () => {
  it("map.js 里没有内联 onclick", () => {
    expect(mapJs).not.toContain("onclick=");
  });

  it("用户文本进 HTML 前都过 esc()：标题 / 问题 / 备注 / 关系 / 错误", () => {
    for (const pattern of [
      "esc(meta.title)",
      "esc(node.title)",
      "esc(node.note || \"\")",
      "esc(node.question)",
      "esc(basis)",
      "esc(other ? other.title : otherId)",
      "esc(fmtDate(",
    ]) {
      expect(mapJs).toContain(pattern);
    }
    // 错误态 / 空态里的动态文本也必须转义
    const overlay = blockFrom(mapJs, "function showCanvasError(message)", 500);
    expect(overlay).toContain("esc(message)");
    // toast 文案走 notify → app.js 的 showToast，那里统一 escapeHtml（见 app.js）
    expect(appJs).toContain("${escapeHtml(message)}");
    // map.js 自己的兜底 esc 也要存在（注入缺失时不能裸拼）
    expect(mapJs).toContain("function esc(value)");
  });

  it("MapModule 的用户文本也全部 escapeHtml", () => {
    const mapModule = between(appJs, "const MapModule = {", "window.MapModule = MapModule;");
    expect(mapModule).toContain("escapeHtml(m.id)");
    expect(mapModule).toContain("escapeHtml(m.title)");
    expect(mapModule).toContain("escapeHtml(node.title)");
    expect(mapModule).toContain("escapeHtml(node.id)");
    expect(mapModule).toContain("escapeHtml(MAP_CALIBER_LABEL[kind] || kind)");
    expect(mapModule).toContain("escapeHtml(formatDate(");
    // 这个模块也不许用内联 onclick
    expect(mapModule).not.toContain("onclick=");
  });

  it("画布容器最小高度 calc(100vh - 160px)", () => {
    expect(css).toContain("calc(100vh - 160px)");
    expect(css).toContain(".map-canvas-wrap");
    expect(css).toContain("#map-canvas");
  });

  it("狭窄屏：<1200px 左栏抽屉，<1100px 显示放大提示", () => {
    expect(css).toContain("@media (max-width: 1200px)");
    expect(css).toContain(".map-side.drawer-open");
    expect(css).toContain("@media (max-width: 1100px)");
    expect(css).toContain(".map-narrow-hint");
    expect(indexHtml).toContain("map-narrow-hint");
  });

  it("画布状态有非颜色区分：选中粗描边、聚焦双线、检查状态虚线", () => {
    const styleBlock = blockFrom(mapJs, "function buildStyle(palette)", 8000);
    expect(styleBlock).toContain('"node:selected"');
    expect(styleBlock).toContain('"node.focused"');
    expect(styleBlock).toContain('"border-style": "double"');
    expect(styleBlock).toContain('"border-style": "dashed"');
  });
});
