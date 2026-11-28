/**
 * v0.35 — 概览页与数据页的第一层去重（静态钉子）
 *
 * 浏览器行为浏览器里验收，这里钉的是「结构不许悄悄退回」：
 * - 概览项目卡不再挂 6 个资产 chip（与 4 张 stat card 重复）
 * - 概览最近查询只渲染前 3 条 + 一个「查看全部」出口
 * - 列统计容器并入「体检」子 Tab，预览子 Tab 只剩前 N 行表格
 * - 详情头部不再有列统计按钮（入口移到体检卡里）
 * - 列统计结果不跨表残留（三处清空都走 clearStats）
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../dashboard/static/index.html", import.meta.url), "utf-8");
const appJs = readFileSync(new URL("../dashboard/static/app.js", import.meta.url), "utf-8");
const css = readFileSync(new URL("../dashboard/static/style.css", import.meta.url), "utf-8");

/** 用 indexOf 切片取出 id="<id>" 那个元素的整段（到下个 subtab-panel 起点为止） */
function panelSlice(id: string): string {
  const start = html.indexOf(`id="${id}"`);
  expect(start).toBeGreaterThan(-1);
  const end = html.indexOf('class="subtab-panel', start + 1);
  return html.slice(start, end === -1 ? undefined : end);
}

describe("v0.35 概览页去重", () => {
  it("项目卡不再渲染资产 chip", () => {
    expect(appJs).not.toContain("renderAssetChip");
    expect(appJs).not.toContain("asset-chip");
    expect(appJs).not.toContain("project-asset-row");
    // 失效样式同步删干净
    expect(css).not.toContain(".project-asset-row");
    expect(css).not.toContain(".asset-chip");
  });

  it("保留 4 张 stat card（数据集 / 口径资产 / 产物 / 自动化）", () => {
    for (const label of ["数据集", "口径资产", "产物", "自动化"]) {
      expect(appJs).toContain(`label: "${label}"`);
    }
  });

  it("最近查询只渲染前 3 条，并给「查看全部」出口", () => {
    expect(appJs).toContain("recent.slice(0, 3)");
    expect(appJs).toContain('Dashboard.switchTab(\'sql-history\')');
    expect(appJs).toContain("查看全部");
    // 空态文案保持原样
    expect(appJs).toContain("还没有查询记录。在对话窗口提一个问题就会记在这里。");
    // 出口按钮有最小间距样式
    expect(css).toContain(".recent-more");
  });
});

describe("v0.35 数据页「体检」与「列统计」合并", () => {
  it("#dataset-stats 位于体检子 Tab，而非预览子 Tab", () => {
    const profile = panelSlice("data-sub-profile");
    const preview = panelSlice("data-sub-preview");
    expect(profile).toContain('id="dataset-stats"');
    expect(profile).toContain('id="dataset-profile"');
    expect(preview).not.toContain('id="dataset-stats"');
    expect(preview).toContain('id="dataset-preview"');
    // 体检卡在前、列统计在后
    expect(profile.indexOf('id="dataset-profile"')).toBeLessThan(
      profile.indexOf('id="dataset-stats"'),
    );
  });

  it("两个数据子 Tab 面板的边界顺序正确，且没有 stats 子 Tab", () => {
    const previewStart = html.indexOf('id="data-sub-preview"');
    const profileStart = html.indexOf('id="data-sub-profile"');
    const cardStart = html.indexOf('id="data-sub-card"');
    expect(previewStart).toBeGreaterThan(-1);
    expect(profileStart).toBeGreaterThan(previewStart);
    expect(cardStart).toBeGreaterThan(profileStart);
    expect(html).not.toContain('data-subtab="stats"');
  });

  it("详情头部不再有列统计按钮（入口移到体检卡）", () => {
    const headStart = appJs.indexOf("renderDetailHead(meta) {");
    expect(headStart).toBeGreaterThan(-1);
    const headBlock = appJs.slice(headStart, appJs.indexOf("\n    },", headStart));
    expect(headBlock).not.toContain("loadStats()");
    expect(headBlock).not.toContain("action-divider");
    // 体检卡里有「计算列统计」次要按钮
    expect(appJs).toContain('<button class="btn btn-sm btn-ghost" onclick="DatasetsModule.loadStats()"');
    expect(appJs).toContain("计算列统计");
  });

  it("列统计结果不跨表残留：三处清空都走 clearStats", () => {
    expect(appJs).toContain("clearStats() {");
    expect((appJs.match(/this\.clearStats\(\);/g) || []).length).toBeGreaterThanOrEqual(3);
    // 迟到的响应也要丢弃，避免旧表统计写到新表下面
    expect(appJs).toContain("if (this.currentTableName !== tableName) return;");
    // loadStats 仍打同一个容器，且按需触发
    expect(appJs).toContain('showLoading("dataset-stats")');
    expect(appJs).toContain("mode=auto");
  });
});
