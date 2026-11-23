/**
 * v0.23 W-2 / W-5 UI / R-7 — Dashboard 静态资源结构回归
 *
 * 不做浏览器渲染，只保证：
 * - 新增 Tab/表单所需的 DOM 钩子存在
 * - 前端模块与后端接口路径一致
 * - app.js 能被 JS 引擎解析（避免模板字符串拼坏）
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../dashboard/static/index.html", import.meta.url), "utf-8");
const appJs = readFileSync(new URL("../dashboard/static/app.js", import.meta.url), "utf-8");

describe("v0.23 查询 Tab（W-2）", () => {
  it("导航与编辑器 DOM 钩子存在", () => {
    expect(html).toContain('data-tab="query"');
    expect(html).toContain('id="tab-query"');
    expect(html).toContain('id="query-input"');
    expect(html).toContain('id="query-gutter"');
    expect(html).toContain('id="query-run-btn"');
    expect(html).toContain('id="query-result-panel"');
  });

  it("QueryModule 接上 SQL Runner / 口径 / 看板接口", () => {
    expect(appJs).toContain("const QueryModule = {");
    expect(appJs).toContain('api.fetch("/sql/run"');
    expect(appJs).toContain('api.fetch("/verified-queries"');
    expect(appJs).toContain('api.fetch("/dashboard/cards"');
    expect(appJs).toContain("data-query-action");
    expect(appJs).toContain("Ctrl / Cmd + Enter");
  });

  it("app.js 语法可解析", () => {
    expect(() => new Function(appJs)).not.toThrow();
  });
});

describe("v0.23 自动化 UI（W-5 UI / R-7）", () => {
  it("表单与告警面板 DOM 钩子存在", () => {
    expect(html).toContain('id="scheduled-tasks-panel"');
    expect(html).toContain('id="alerts-panel"');
    expect(html).toContain('data-subtab="schedules"');
    expect(html).toContain('data-subtab="alerts"');
  });

  it("AutomationModule 覆盖 CRUD / 运行 / 事件", () => {
    expect(appJs).toContain("const AutomationModule = {");
    for (const method of [
      "openForm(",
      "submitForm(",
      "editTask(",
      "deleteTask(",
      "toggleTask(",
      "runTask(",
      "renderAlerts(",
      "renderAlertSummary(",
    ]) {
      expect(appJs).toContain(method);
    }
    expect(appJs).toContain('api.fetch("/scheduled-tasks"');
    expect(appJs).toContain("/events?limit=");
    expect(appJs).toContain('"resume" : "pause"');
    expect(appJs).toContain("/run");
  });

  it("告警空状态不再声称「尚未接入」", () => {
    expect(appJs).not.toContain("告警尚未接入");
    expect(appJs).toContain("暂无告警任务");
  });

  it("告警最近检查时间回退到 alertState，卡片可定位", () => {
    expect(appJs).toContain("alertLastChecked");
    expect(appJs).toContain("data-task-id");
    expect(appJs).toContain("task-actions");
  });

  it("脚本缓存版本与侧栏版本号已升级", () => {
    // v0.29：改成跟 package.json 对账，而不是每版手改一次字面量。
    // 真正要防的是「改了 app.js 却忘了 bump ?v=」→ 用户拿旧缓存。
    const pkg = JSON.parse(
      readFileSync(new URL("../../package.json", import.meta.url), "utf-8"),
    ) as { version: string };
    expect(html).toContain(`app.js?v=${pkg.version}`);
    expect(html).toContain(`style.css?v=${pkg.version}`);
    // markdown.js 本次未改：只要求带版本号，不要求跟着 package 走
    expect(html).toMatch(/markdown\.js\?v=\d+\.\d+\.\d+/);
    // v0.27 P3-1：侧栏版本号不再写死（写死的 v0.23 会随版本漂移），
    // 改为空占位 + /api/config 下发，由 app.js 的 init() 填充
    expect(html).toContain('class="version" id="app-version"');
    expect(html).not.toContain('class="version">v0.');
    expect(appJs).toContain('getElementById("app-version")');
  });
});
