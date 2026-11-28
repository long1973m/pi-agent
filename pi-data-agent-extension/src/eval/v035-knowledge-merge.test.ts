/**
 * v0.35 — 知识页 5 → 2 合并（静态钉子）
 *
 * 口径中心的表已经逐条列出 metric / default / verified / dictionary 四类定义，
 * 原来的「字段字典 / 指标口径 / 已验证口径」三个子 Tab 又把同一批条目列了一遍。
 * 这一轮把子 Tab 并为「口径」+「AI 注入」，前三个降级为口径页下方默认收起的编辑区。
 *
 * 浏览器行为浏览器里验收，这里钉的是「结构不许悄悄退回」：
 * - 子 Tab 只剩 calibers / context，且 calibers 在前（默认选中）
 * - 旧 subId（dictionary / metrics / verified）在 switchSubTab 里做别名映射，深链不断
 * - 三个编辑容器仍在，只是换了归属
 * - 编辑区默认收起，展开状态靠模块字段记录（不重建内容 → EditGuard 不丢）
 * - 抽屉是只读审计视图，带定位说明 + 「去编辑」跳转
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../dashboard/static/index.html", import.meta.url), "utf-8");
const appJs = readFileSync(new URL("../dashboard/static/app.js", import.meta.url), "utf-8");

describe("v0.35 知识页子 Tab 5 → 2", () => {
  it("#knowledge-subtabs 只有 calibers 和 context，口径在前", () => {
    const start = html.indexOf('id="knowledge-subtabs"');
    const end = html.indexOf('id="knowledge-sub-context"');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const bar = html.slice(start, end);
    const tabs = [...bar.matchAll(/data-subtab="([^"]+)"/g)].map((m) => m[1]);
    expect(tabs).toEqual(["calibers", "context"]);
    // 口径是默认选中的子 Tab
    expect(bar).toMatch(/class="subtab active"\s+data-subtab="calibers"/);
  });

  it("不再有 dictionary / metrics / verified 子 Tab 按钮", () => {
    expect(html).not.toContain('data-subtab="dictionary"');
    expect(html).not.toContain('data-subtab="metrics"');
    expect(html).not.toContain('data-subtab="verified"');
    // 旧子面板容器也不再存在
    expect(html).not.toContain('id="knowledge-sub-dictionary"');
    expect(html).not.toContain('id="knowledge-sub-metrics"');
    expect(html).not.toContain('id="knowledge-sub-verified"');
  });

  it("三个编辑容器都还在，且位于口径子面板内", () => {
    const calibersStart = html.indexOf('id="knowledge-sub-calibers"');
    const contextStart = html.indexOf('id="knowledge-sub-context"');
    for (const id of ["dictionaries-content", "metrics-content", "verified-queries-content"]) {
      const at = html.indexOf(`id="${id}"`);
      expect(at).toBeGreaterThan(calibersStart);
      expect(at).toBeLessThan(contextStart);
    }
    // 顺序：字典 → 指标 → 已验证
    expect(html.indexOf('id="dictionaries-content"')).toBeLessThan(
      html.indexOf('id="metrics-content"'),
    );
    expect(html.indexOf('id="metrics-content"')).toBeLessThan(
      html.indexOf('id="verified-queries-content"'),
    );
  });

  it("三个折叠区默认收起（内联 display:none + 模块状态全 false）", () => {
    for (const id of ["dictionary", "metrics", "verified"]) {
      expect(html).toContain(`id="knowledge-section-${id}" style="display:none`);
    }
    expect(appJs).toMatch(
      /expanded:\s*\{\s*dictionary:\s*false,\s*metrics:\s*false,\s*verified:\s*false\s*\}/,
    );
  });

  it("折叠开关走仓库已有的 reports-collapsed 样式，不新造设计语言", () => {
    const toggles = html.match(/reports-collapsed-toggle" onclick="KnowledgeSections\.toggle/g) ?? [];
    expect(toggles.length).toBe(3);
    expect(appJs).toContain("window.KnowledgeSections = KnowledgeSections;");
  });
});

describe("v0.35 知识页深链与懒加载", () => {
  it("switchSubTab 把旧 subId 别名映射到 calibers", () => {
    const start = appJs.indexOf("const KNOWLEDGE_SUBTAB_ALIASES");
    expect(start).toBeGreaterThan(-1);
    const aliases = appJs.slice(start, appJs.indexOf("};", start));
    expect(aliases).toContain('metrics: "calibers"');
    expect(aliases).toContain('verified: "calibers"');
    expect(aliases).toContain('dictionary: "calibers"');

    const fnStart = appJs.indexOf("function switchSubTab(tabId, subId)");
    expect(fnStart).toBeGreaterThan(start);
    const block = appJs.slice(fnStart, appJs.indexOf("function loadKnowledge", fnStart));
    expect(block).toContain("KNOWLEDGE_SUBTAB_ALIASES");
    // 并展开对应编辑区
    expect(block).toContain("KnowledgeSections.expand(sectionToOpen)");
    // 旧的 verified 懒加载分支已移除（改为 loadKnowledge 一并加载）
    expect(block).not.toContain('subId === "verified"');
  });

  it("editRoute 字符串未被改写（prompt catalog 依赖）", () => {
    const catalog = readFileSync(new URL("../prompt/catalog.ts", import.meta.url), "utf-8");
    expect(catalog).toContain('editRoute: "/knowledge?sub=metrics"');
    expect(catalog).toContain('editRoute: "/knowledge?sub=verified"');
  });

  it("loadKnowledge 一次性加载四个模块", () => {
    const start = appJs.indexOf("function loadKnowledge()");
    const block = appJs.slice(start, appJs.indexOf("\n  }", start));
    expect(block).toContain("DictionariesModule.load(");
    expect(block).toContain("MetricsModule.load()");
    expect(block).toContain("VerifiedQueriesModule.load()");
    expect(block).toContain("CalibersModule.load()");
    // 切子 Tab 的 calibers 分支保留（切回来刷新，现有行为）
    expect(appJs).toMatch(/tabId === "knowledge" && subId === "calibers"\)\s*\{\s*CalibersModule\.load\(\)/);
  });
});

describe("v0.35 口径抽屉：只读审计视图 + 跳转编辑", () => {
  it("抽屉有「审计视图」定位提示，按 kind 给不同文案", () => {
    expect(appJs).toContain("auditHint(kind)");
    expect(appJs).toContain("这里是审计视图，只读。");
    expect(appJs).toContain("要改定义请到下方「指标口径 · 编辑」");
    expect(appJs).toContain("要启停/删除请到下方「已验证口径 · 编辑」");
    expect(appJs).toContain("要改字段含义请到下方「字段字典 · 按表」");
  });

  it("抽屉里的「去编辑」展开对应区并关闭抽屉；字典还要切表", () => {
    expect(appJs).toContain('onclick="CalibersModule.gotoEditor()"');
    expect(appJs).toContain("async gotoEditor()");
    const start = appJs.indexOf("async gotoEditor()");
    const block = appJs.slice(start, appJs.indexOf("closeDetail() {", start));
    expect(block).toContain("KnowledgeSections.expand(section)");
    expect(block).toContain("this.closeDetail()");
    expect(block).toContain("dictTableFromId(item)");
    expect(block).toContain("DictionariesModule.setTable(tableName)");
  });

  it("字典 id 解析：优先 datasets 里的表名，失败退回最后一个点", () => {
    expect(appJs).toContain("dictTableFromId(item)");
    expect(appJs).toContain("raw.startsWith(t + \".\")");
    expect(appJs).toContain("raw.lastIndexOf(\".\")");
  });

  it("Expanded 时滚动定位（block:start），折叠只切 display 不重建内容", () => {
    const start = appJs.indexOf("const KnowledgeSections = {");
    const block = appJs.slice(start, appJs.indexOf("// Module: 数据字典", start));
    expect(block).toContain('scrollIntoView({ block: "start" })');
    expect(block).toContain("body.style.display");
    expect(block).not.toContain("innerHTML");
  });
});
