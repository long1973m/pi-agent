/**
 * v0.33 KC-3 — 口径中心页面（静态结构验收，不起浏览器）
 *
 * 钉五件事（spec §6.4）：
 * 1. 「知识」页有「口径」子 Tab（data-subtab="calibers"；v0.35 起是 2 个子 Tab 中的第 1 个）
 * 2. 列表列齐全：名称 / 类型 / 定义 / 粒度 / 命中次数 / 最近使用 / 状态
 * 3. 详情抽屉：定义全文 + 影响面列表 + 回放按钮（≤20）
 * 4. 空态区分「没有任何定义」与「有定义但从未命中」
 * 5. 三个 API 路径正确，且回放走写令牌（POST）
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const staticDir = join(dirname(fileURLToPath(import.meta.url)), "..", "dashboard", "static");
const html = readFileSync(join(staticDir, "index.html"), "utf-8");
const appJs = readFileSync(join(staticDir, "app.js"), "utf-8");
const css = readFileSync(join(staticDir, "style.css"), "utf-8");

describe("KC-3 口径页结构", () => {
  it("知识页「口径」子 Tab（默认选中）与面板存在", () => {
    expect(html).toContain('data-subtab="calibers"');
    expect(html).toContain(">口径</button>");
    expect(html).toContain('id="knowledge-sub-calibers"');
    expect(html).toContain('id="calibers-content"');

    // v0.35：知识页子 Tab 由 5 个并为 2 个（口径 / AI 注入）。
    // 原「字段字典 / 指标口径 / 已验证口径」三个子 Tab 与口径中心的条目重复，
    // 已降级为「口径」页下方三个默认收起的编辑区，不再是独立子 Tab。
    const bar = html.slice(html.indexOf('id="knowledge-subtabs"'), html.indexOf('id="knowledge-sub-context"'));
    const tabs = [...bar.matchAll(/data-subtab="([^"]+)"/g)].map((m) => m[1]);
    expect(tabs).toEqual(["calibers", "context"]);
  });

  it("详情抽屉已挂载（复用 context-drawer 样式）", () => {
    expect(html).toContain('id="caliber-drawer"');
    expect(html).toContain('id="caliber-drawer-backdrop"');
    expect(html).toContain('id="caliber-drawer-body"');
    expect(html).toContain('id="caliber-drawer-title"');
    expect(html).toContain('aria-modal="true"');
  });

  it("列表七列齐全", () => {
    for (const heading of ["名称", "类型", "定义", "粒度", "命中次数", "最近使用", "状态"]) {
      expect(appJs).toContain(`<th>${heading}</th>`);
    }
  });

  it("模块方法与 API 路径齐备", () => {
    expect(appJs).toMatch(/const CalibersModule = \{/);
    expect(appJs).toMatch(/async load\(\)/);
    expect(appJs).toMatch(/async openDetail\(/);
    expect(appJs).toMatch(/closeDetail\(\)/);
    expect(appJs).toMatch(/async replaySelected\(/);
    expect(appJs).toMatch(/toggleSelect\(/);
    expect(appJs).toContain('api.fetch("/calibers")');
    expect(appJs).toContain("/calibers/${encodeURIComponent(id)}/impact?limit=20");
    expect(appJs).toContain("/impact/replay");
    expect(appJs).toContain('method: "POST"');
  });

  it("子 Tab 切换与项目切换都会刷新/清理口径缓存", () => {
    expect(appJs).toMatch(/tabId === "knowledge" && subId === "calibers"\)\s*\{\s*CalibersModule\.load\(\)/);
    expect(appJs).toContain("CalibersModule.items = [];");
    expect(appJs).toContain("CalibersModule.closeDetail();");
    // 进知识页就预取一次（口径与字典/指标同源）
    expect(appJs).toMatch(/function loadKnowledge\(\) \{[\s\S]*?CalibersModule\.load\(\);/);
  });

  it("空态分两种：没有任何定义 vs 有定义但从未命中", () => {
    expect(appJs).toContain("还没有任何口径定义");
    expect(appJs).toContain("没有任何答案使用过这些口径");
    expect(appJs).toContain("unusedCount");
    expect(css).toContain(".empty-state-hint");
  });

  it("回放：五态徽标 + 20 条上限 + 只读承诺", () => {
    for (const status of ["same", "changed", "no_baseline", "blocked", "error"]) {
      expect(appJs).toMatch(new RegExp(`${status}:\\s*\\{ text:`));
    }
    expect(appJs).toContain("一次最多回放 20 条");
    expect(appJs).toContain("不改历史、不改口径");
    // 字典条目不可回放
    expect(appJs).toContain('const replayBlocked = item.kind === "dictionary";');
  });

  it("所有内联 onclick 引用的模块都挂到了 window", () => {
    // app.js 整体包在 IIFE 里：模块是 const，HTML 的 onclick 只能看到 window 上的副本。
    // 少挂一个，按钮点了就是 ReferenceError（v0.33 验收实测踩到过）。
    const used = new Set<string>();
    for (const src of [html, appJs]) {
      for (const m of src.matchAll(/onclick="([A-Za-z]+Module)\.[A-Za-z]+\(/g)) used.add(m[1]);
    }
    expect(used.size).toBeGreaterThan(0);
    for (const name of used) {
      expect(appJs).toContain(`window.${name} = ${name};`);
    }
    expect(used.has("CalibersModule")).toBe(true);
  });

  it("Esc 能关掉口径抽屉", () => {
    expect(appJs).toMatch(/caliberDrawer && !caliberDrawer\.hidden\) \{ CalibersModule\.closeDetail\(\)/);
  });

  it("样式类齐备（不引用未定义的 token）", () => {
    for (const cls of [".caliber-filters", ".caliber-filter", ".caliber-definition",
      ".caliber-impact-row", ".caliber-replay-row", ".caliber-replay-same",
      ".caliber-replay-changed", ".caliber-replay-nobase", ".caliber-replay-blocked",
      ".caliber-replay-error"]) {
      expect(css).toContain(cls);
    }
    const block = css.slice(css.indexOf("v0.33 KC-3：口径中心"));
    expect(block).not.toMatch(/var\(--bg-raised|var\(--text-xs|var\(--bg-input/);
  });
});
