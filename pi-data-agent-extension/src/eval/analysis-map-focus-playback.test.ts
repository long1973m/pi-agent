/**
 * v0.34 MP-6 — 聚焦推理路径 / 自动回放 / 导出预览
 *
 * 画布本身的视觉行为要人工验收；这里钉住的是「逻辑与结构」：
 * - 推理路径是纯函数：根节点、单路径、多路径取最长 + 另有 N 条、环降级
 * - 推理路径只在聚焦态出现，且节点标题 / 边依据全部转义
 * - 自动播放按钮存在、每 3 秒一步、分叉停、退出/切 Tab/destroy/重建都清定时器
 * - 导出先预览再下载；Markdown 原文走 textContent（不拼 innerHTML）
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const staticDir = join(dirname(fileURLToPath(import.meta.url)), "..", "dashboard", "static");
const appJs = readFileSync(join(staticDir, "app.js"), "utf-8");
const mapJs = readFileSync(join(staticDir, "map.js"), "utf-8");
const css = readFileSync(join(staticDir, "style.css"), "utf-8");

/** 取某个 marker 之后的一段（默认 20000 字符） */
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

// map.js 是 IIFE，只暴露 window.MapView；在 node 里填一个假 window 就能拿到纯函数
interface MapViewApi {
  reasonPath(
    map: { nodes: Array<{ id: string; title: string; pinnedAt: string }>; edges: Array<Record<string, unknown>> },
    targetId: string,
  ): {
    kind: "noAncestor" | "cycle" | "ok";
    ancestors?: string[];
    path?: Array<{ nodeId: string; via: { kind: string; basis?: string; label?: string } | null }>;
    shorterCount?: number;
    capped?: boolean;
  };
}

function loadMapView(): MapViewApi {
  const sandbox: { window: Record<string, unknown> } = { window: {} };
  // 顶层只引用 window；cytoscape 等依赖都在函数体内按需取用
  new Function("window", "document", "getComputedStyle", mapJs)(
    sandbox.window,
    { documentElement: { getAttribute: () => null } },
    () => ({ getPropertyValue: () => "" }),
  );
  return sandbox.window.MapView as MapViewApi;
}

const view = loadMapView();

const N = (id: string, pinnedAt = "2026-11-01T00:00:00.000Z") => ({ id, title: `标题-${id}`, pinnedAt });
const E = (from: string, to: string, kind = "derived", basis?: string) => ({ from, to, kind, basis });

describe("v0.34 MP-6 推理路径（纯函数）", () => {
  it("根节点：没有上游 → noAncestor", () => {
    const map = { nodes: [N("a")], edges: [] };
    expect(view.reasonPath(map, "a").kind).toBe("noAncestor");
  });

  it("单路径：根 → … → 目标，逐跳带进入该节点的边", () => {
    const map = {
      nodes: [N("a"), N("b"), N("c")],
      edges: [E("a", "b", "derived", "下钻:city"), E("b", "c", "compares", "同口径")],
    };
    const result = view.reasonPath(map, "c");
    expect(result.kind).toBe("ok");
    expect(result.path!.map((step) => step.nodeId)).toEqual(["a", "b", "c"]);
    expect(result.path![0].via).toBeNull();
    expect(result.path![1].via).toMatchObject({ kind: "derived", basis: "下钻:city" });
    expect(result.path![2].via).toMatchObject({ kind: "compares", basis: "同口径" });
    expect(result.shorterCount).toBe(0);
  });

  it("多路径：取最长的一条，并报「另有 N 条」", () => {
    // a→b→d→e（3 跳）与 a→d→e（2 跳，d 有两条入边）
    const map = {
      nodes: [N("a"), N("b"), N("d"), N("e")],
      edges: [E("a", "d"), E("a", "b"), E("b", "d"), E("d", "e")],
    };
    const result = view.reasonPath(map, "e");
    expect(result.kind).toBe("ok");
    expect(result.path!.map((step) => step.nodeId)).toEqual(["a", "b", "d", "e"]);
    expect(result.shorterCount).toBe(1);
    expect(result.capped).toBe(false);
  });

  it("菱形结构不是环（两支汇合）", () => {
    const map = {
      nodes: [N("a"), N("b"), N("c"), N("d")],
      edges: [E("a", "b"), E("a", "c"), E("b", "d"), E("c", "d")],
    };
    const result = view.reasonPath(map, "d");
    expect(result.kind).toBe("ok");
    // 两条等长路径；同长取字典序最小，结果稳定
    expect(result.path).toHaveLength(3);
    expect(result.shorterCount).toBe(1);
  });

  it("环：降级返回祖先列表（按 pinnedAt 排序）", () => {
    const map = {
      nodes: [N("a", "2026-11-01T00:00:02.000Z"), N("b", "2026-11-01T00:00:01.000Z")],
      edges: [E("a", "b"), E("b", "a")],
    };
    const result = view.reasonPath(map, "b");
    expect(result.kind).toBe("cycle");
    // a 是 b 的祖先；pinnedAt 只对多祖先有序，这里就是单个
    expect(result.ancestors).toEqual(["a"]);
  });

  it("目标不存在 → noAncestor（不抛错）", () => {
    const map = { nodes: [N("a")], edges: [] };
    expect(view.reasonPath(map, "z").kind).toBe("noAncestor");
    expect(view.reasonPath(null as never, "a").kind).toBe("noAncestor");
  });
});

describe("v0.34 MP-6 推理路径（渲染）", () => {
  it("只在聚焦态出现，且转义节点标题", () => {
    const render = blockFrom(mapJs, "function renderReasonPath(nodeId)", 3000);
    expect(render).toContain("state.focusId !== nodeId");
    expect(render).toContain('return ""');
    expect(render).toContain("这是起点节点");
    expect(render).toContain("另有 ");
    expect(render).toContain("条较短路径");
    expect(render).toContain("路径计算遇到环");
    expect(render).toContain("esc(node.title)");
    expect(render).toContain("esc(step.via.basis");
    // 详情面板里挂上了：问题之后、图表之前
    const detail = blockFrom(mapJs, "function renderDetail(nodeId)", 6000);
    const questionIndex = detail.indexOf("map-detail-question");
    const pathIndex = detail.indexOf("renderReasonPath(node.id)");
    const chartIndex = detail.indexOf("renderDetailChart(node)");
    expect(pathIndex).toBeGreaterThan(questionIndex);
    expect(chartIndex).toBeGreaterThan(pathIndex);
  });

  it("路径里的节点可点击跳转（复用 data-map-goto，无内联 onclick）", () => {
    const render = blockFrom(mapJs, "function renderReasonPath(nodeId)", 3000);
    expect(render).toContain('data-map-goto="');
    expect(render).not.toContain("onclick=");
    expect(css).toContain(".map-path");
    expect(css).toContain(".map-path-row.current");
  });
});

describe("v0.34 MP-6 自动回放", () => {
  it("回放条有自动播放按钮与分支提示位", () => {
    const bar = blockFrom(mapJs, "function createPlaybackBar(host)", 2000);
    expect(bar).toContain('data-map-playback="toggle"');
    expect(bar).toContain("自动播放");
    expect(bar).toContain('data-map-playback-hint');
    expect(bar).not.toContain("onclick=");
  });

  it("每 3 秒一步，间隔是具名常量", () => {
    expect(mapJs).toContain("const PLAYBACK_INTERVAL_MS = 3000;");
    const start = blockFrom(mapJs, "function startAutoplay()", 1600);
    expect(start).toContain("setInterval(autoplayTick, PLAYBACK_INTERVAL_MS)");
  });

  it("分叉必须停：出边 > 1 就停自动播放、标出分支、提示手动选择", () => {
    const tick = blockFrom(mapJs, "function autoplayTick()", 1800);
    expect(tick).toContain("atBranch()");
    expect(tick).toContain("stopAutoplay()");
    expect(tick).toContain("markBranches(outgoing)");
    const sync = blockFrom(mapJs, "function syncPlaybackBar()", 1600);
    expect(sync).toContain("个分支，请手动选择下一步");
    // 分支节点用专用 class 标出；样式在 buildStyle 里（画布是 canvas，不走 CSS 文件）
    expect(mapJs).toContain('addClass("branch-next")');
    expect(mapJs).toContain('"node.branch-next"');
  });

  it("退出 / 手动步进 / 换节点 / 重建 / destroy 都清定时器", () => {
    const stop = blockFrom(mapJs, "function stopAutoplay(silent)", 700);
    expect(stop).toContain("clearInterval(playback.timer)");
    expect(stop).toContain("playback.timer = null");
    expect(stop).toContain("playback.auto = false");

    // 退出回放
    const exit = blockFrom(mapJs, "function playbackExit()", 900);
    expect(exit).toContain("stopAutoplay(true)");
    // 手动上一步/下一步：fromAuto 之外的入口先停
    const step = blockFrom(mapJs, "function playbackStep(delta, fromAuto)", 900);
    expect(step).toContain("if (!fromAuto) stopAutoplay(true)");
    // 画布选中节点（手动换节点）
    const selectHandler = blockFrom(mapJs, 'cy.on("select", "node"', 900);
    expect(selectHandler).toContain("stopAutoplay()");
    // 重建画布
    const renderGraph = blockFrom(mapJs, "async function renderGraph(token)", 1600);
    expect(renderGraph).toContain("stopAutoplay(true)");
    // destroy
    const destroy = blockFrom(mapJs, "function destroy()", 600);
    expect(destroy).toContain("stopAutoplay(true)");
  });

  it("切 Tab 走 destroy（app.js），因此自动播放随 Tab 一起停", () => {
    const switchBlock = blockFrom(appJs, "function switchTab(tabId, subId)", 3000);
    expect(switchBlock).toContain("window.MapView.destroy()");
  });

  it("最后一步自动播放自行停下，不空转", () => {
    const tick = blockFrom(mapJs, "function autoplayTick()", 1800);
    expect(tick).toContain("playback.index >= playback.order.length - 1");
  });
});

describe("v0.34 MP-6 导出预览", () => {
  const mapModule = between(appJs, "const MapModule = {", "window.MapModule = MapModule;");

  it("先预览再下载：弹层用 textContent 放 Markdown 原文", () => {
    expect(mapModule).toContain("showExportPreview");
    const preview = between(mapModule, "showExportPreview({", "toggleLayout()"); // 到下一个方法
    expect(preview).toContain("map-export-pre");
    // 原文不拼 innerHTML
    expect(preview).toContain("pre.textContent = markdown");
    expect(preview).toContain('data-map-export-action="download"');
    expect(preview).toContain('data-map-export-action="copy"');
  });

  it("含环时显眼提示", () => {
    const preview = between(mapModule, "showExportPreview({", "toggleLayout()");
    expect(preview).toContain('markdown.includes("检测到环")');
    expect(preview).toContain("含环");
  });

  it("文件名格式 {安全地图名}-{YYYYMMDD}.md，预览与下载用同一个", () => {
    const exportFn = between(mapModule, "async exportMarkdown()", "showExportPreview({");
    expect(exportFn).toContain("safeFileName([data.title || \"分析地图\"], \"分析地图\")");
    expect(exportFn).toContain("-${ymd}.md");
  });

  it("Esc 关闭、点遮罩关闭，且摘掉 keydown 监听", () => {
    const preview = between(mapModule, "showExportPreview({", "toggleLayout()");
    expect(preview).toContain('event.key === "Escape"');
    expect(preview).toContain("document.removeEventListener(\"keydown\", escHandler)");
  });
});
