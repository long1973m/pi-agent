/**
 * v0.25 P1-2~P1-5 — 前端结构验收（静态检查，不起浏览器）
 *
 * 断言执行说明 §8 里可以静态验证的项：
 * - 没有新增一级 Tab / Alt 映射不变
 * - 常驻条、抽屉、知识子 Tab、概览卡挂载点存在
 * - 深链参数贯通 switchTab → switchSubTab
 * - 提示词正文只走 textContent，不拼 innerHTML
 * - 窄屏与 [hidden] 兜底样式存在
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const staticDir = join(dirname(fileURLToPath(import.meta.url)), "..", "dashboard", "static");
const html = readFileSync(join(staticDir, "index.html"), "utf-8");
const appJs = readFileSync(join(staticDir, "app.js"), "utf-8");
const css = readFileSync(join(staticDir, "style.css"), "utf-8");

describe("v0.25 前端结构", () => {
  // v0.34 MP-4 起一级 Tab 变成 10 个（「地图」插在「看板」之后）。
  // 这条断言的本意是「v0.25 不该悄悄加 Tab」，现在改成「一级 Tab 与 Alt 映射同步」，
  // 新增 Tab 必须同时出现在 VALID_TABS 与导航里，否则 Alt+N 会错位。
  it("一级 Tab 与 Alt 映射保持同步（v0.34 起 10 项，含「地图」）", () => {
    const match = appJs.match(/const VALID_TABS = \[([^\]]+)\]/);
    expect(match).not.toBeNull();
    const tabs = match![1].split(",").map((v) => v.trim().replace(/["']/g, ""));
    expect(tabs).toEqual([
      "chat", "board", "map", "overview", "data", "query", "knowledge", "assets", "automation", "sql-history",
    ]);

    const navItems = html.match(/class="nav-item[^"]*" data-tab=/g) ?? [];
    expect(navItems.length).toBe(tabs.length);
    for (const tab of tabs) {
      expect(html).toContain(`data-tab="${tab}"`);
    }
  });

  it("对话页常驻条与全局抽屉已挂载", () => {
    expect(html).toContain('id="chat-context-strip"');
    expect(html).toContain('id="chat-context-strip-text"');
    expect(html).toContain('id="context-drawer"');
    expect(html).toContain('id="context-drawer-backdrop"');
    expect(html).toContain('id="context-drawer-body"');
    expect(html).toContain('aria-modal="true"');

    // 常驻条在 chat-banner 之后、chat-messages 之前
    const banner = html.indexOf('id="chat-banner"');
    const strip = html.indexOf('id="chat-context-strip"');
    const messages = html.indexOf('id="chat-messages"');
    expect(banner).toBeGreaterThan(-1);
    expect(strip).toBeGreaterThan(banner);
    expect(messages).toBeGreaterThan(strip);
  });

  it("知识页第 4 子 Tab「AI 注入」与面板存在", () => {
    expect(html).toContain('data-subtab="context"');
    expect(html).toContain("AI 注入</button>");
    expect(html).toContain('id="knowledge-sub-context"');
    expect(html).toContain('id="context-page"');
  });

  it("深链贯通：switchTab 第二参 → switchSubTab；概览卡跳知识页", () => {
    expect(appJs).toMatch(/function switchTab\(tabId, subId\)/);
    expect(appJs).toContain("if (subId) switchSubTab(tabId, subId)");
    expect(appJs).toMatch(/openRouteFromString\(route\)/);
    expect(appJs).toContain('Dashboard.switchTab("knowledge", "context")');
    expect(appJs).toContain('tabId === "knowledge" && subId === "context"');
    expect(appJs).toContain("ContextModule.renderPage()");
  });

  it("界面只用 four 个读接口（history 按约定 v1 不展示）", () => {
    for (const path of [
      "/context/latest",
      "/context/estimated",
      "/context/catalog",
      "/context/sections/",
    ]) {
      expect(appJs).toContain(path);
    }
    expect(appJs).not.toContain("/context/history");
    // 检查器不做任何写请求
    const contextBlock = appJs.slice(appJs.indexOf("const ContextModule ="), appJs.indexOf("window.ContextModule ="));
    expect(contextBlock).not.toMatch(/method:\s*["'](POST|PATCH|DELETE|PUT)["']/);
  });

  it("提示词正文只用 textContent，不拼进 innerHTML", () => {
    const block = appJs.slice(appJs.indexOf("const ContextModule ="), appJs.indexOf("window.ContextModule ="));
    // 段正文 / 工具描述 / 技能描述 / 硬约束取值都走 textContent
    expect(block).toContain("pre.textContent = s.text");
    expect(block).toContain("desc.textContent = t.description");
    expect(block).toContain("value.textContent = h.value");
    // 不允许把 section.text 插入 innerHTML
    expect(block).not.toMatch(/innerHTML[^;]*\$\{[^}]*\.text\b/);
  });

  it("交互细节：Esc / 焦点回退 / 背景滚动锁定 / 复制回退", () => {
    const block = appJs.slice(appJs.indexOf("const ContextModule ="), appJs.indexOf("window.ContextModule ="));
    expect(block).toContain('e.key === "Escape"');
    expect(block).toContain("this.lastFocus.focus()");
    expect(block).toContain('document.body.classList.add("drawer-open")');
    expect(block).toContain("copyToClipboard(");
    // 复制内容带生成时间与段数，避免脱离上下文使用
    expect(block).toContain("共 ${s.totals.sections} 段");
  });

  it("观测到的回归：latest 只信 runtime，预估必须重算", () => {
    const block = appJs.slice(appJs.indexOf("async fetchSnapshot()"), appJs.indexOf("async ensureCatalog()"));
    // latest 直接 return 会让数据改动后的旧预估一直挂着
    expect(block).toMatch(/latest\.mode === "runtime"/);
    expect(block).toContain("/context/estimated");
  });

  it("观测到的回归：滚动锁要锁 .content / .sidebar，不是 body", () => {
    expect(css).toMatch(/body\.drawer-open \.content[\s\S]{0,120}overflow:\s*hidden/);
    expect(css).toMatch(/body\.drawer-open \.sidebar/);
  });

  it("导航组内不再重复显示单段预算", () => {
    const block = appJs.slice(appJs.indexOf("renderSections(root, snapshot)"), appJs.indexOf("toggleSection(el, id)"));
    expect(block).toContain("hideBudget");
    expect(block).toMatch(/if \(s\.budget && !opts\.hideBudget\)/);
  });

  it("抽屉有硬约束入口，跳到知识页的 AI 注入", () => {
    const block = appJs.slice(
      appJs.indexOf("async renderDrawerHardConstraints"),
      appJs.indexOf("// ------------------------------------------------------------ 知识页"),
    );
    expect(block.length).toBeGreaterThan(200);
    expect(block).toContain('Dashboard.switchTab("knowledge", "context")');
    expect(block).toMatch(/this\.open/); // 异步回来时抽屉可能已关
  });

  it("预估模式下技能清单给出原因，而不是整块消失", () => {
    expect(appJs).toContain("首次对话后显示（技能目录在真实轮次里才有）");
  });

  it("常驻条与抽屉的 [hidden] 有显式兜底（否则 display:flex 会盖掉）", () => {
    expect(css).toMatch(/\.context-strip\[hidden\][\s\S]*?display:\s*none/);
    expect(css).toMatch(/\.context-drawer\[hidden\][\s\S]*?display:\s*none/);
  });

  it("窄屏：720px 下抽屉全宽、工具单列", () => {
    const narrow = css.slice(css.indexOf("@media (max-width: 720px)"));
    expect(narrow).toContain(".context-drawer { width: 100vw; }");
    expect(narrow).toContain(".context-tools-grid { grid-template-columns: 1fr; }");
  });

  it("预估模式有明确标注与「实际以运行时为准」", () => {
    expect(appJs).toContain("实际以运行时为准");
    expect(appJs).toContain('s.mode === "estimated"');
  });
});
