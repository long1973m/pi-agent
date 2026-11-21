/**
 * v0.26 P0 — 项目菜单前端结构（静态检查）
 *
 * 断言执行说明 §4 P0-3 里可以静态验证的部分：
 * - 搜索框只在项目多时出现，且是纯前端过滤
 * - 移除按钮不进 active 项目、只发 DELETE、不删数据
 * - 清理按钮带数量、只在 deadCount > 0 时出现
 * - 新接口只用无参数 /projects（默认过滤死条目）
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const staticDir = join(dirname(fileURLToPath(import.meta.url)), "..", "dashboard", "static");
const html = readFileSync(join(staticDir, "index.html"), "utf-8");
const appJs = readFileSync(join(staticDir, "app.js"), "utf-8");
const css = readFileSync(join(staticDir, "style.css"), "utf-8");

const projectsBlock = appJs.slice(
  appJs.indexOf("const ProjectsModule = {"),
  appJs.indexOf("function TabCardsReset()"),
);

describe("v0.26 P0 项目菜单", () => {
  it("搜索框与清理按钮挂在菜单里，新建按钮改指 openCreateDialog", () => {
    expect(html).toContain('id="project-menu-search"');
    expect(html).toContain("ProjectsModule.onSearch(this.value)");
    expect(html).toContain('id="project-prune-btn"');
    expect(html).toContain("ProjectsModule.pruneDead()");
    expect(html).toContain("ProjectsModule.openCreateDialog()");
    // 旧的直接调用不再出现在按钮上
    expect(html).not.toContain('onclick="ProjectsModule.openRegisterHint()"');
  });

  it("load() 用默认 /projects（过滤死条目），并记录 deadCount", () => {
    expect(projectsBlock).toContain('api.fetch("/projects")');
    expect(projectsBlock).not.toContain('"/projects?include=dead"');
    expect(projectsBlock).toContain("this.deadCount = res.data?.deadCount");
  });

  it("搜索只在项目 > 8 时出现，且是纯前端过滤（不发请求）", () => {
    const fn = projectsBlock.slice(projectsBlock.indexOf("renderSearch() {"), projectsBlock.indexOf("renderPruneButton() {"));
    expect(fn).toContain("this.projects.length > 8");
    // filtered() 不允许出现网络调用
    const filtered = projectsBlock.slice(projectsBlock.indexOf("filtered()"), projectsBlock.indexOf("onSearch(value)"));
    expect(filtered).not.toMatch(/api\.fetch|fetch\(/);
    expect(filtered).toContain("p.name");
    expect(filtered).toContain("src.host");
  });

  it("移除：活跃项目不渲染按钮，确认后只发 DELETE", () => {
    expect(projectsBlock).toMatch(/\$\{p\.isActive \? "" : `.*project-menu-remove/s);
    const fn = projectsBlock.slice(projectsBlock.indexOf("async remove("), projectsBlock.indexOf("async pruneDead()"));
    expect(fn).toContain("showConfirm(");
    expect(fn).toContain('method: "DELETE"');
    expect(fn).toContain("不会删除任何数据文件");
    // 不允许顺手删目录
    expect(fn).not.toMatch(/rmSync|rm -rf|unlink/);
  });

  it("清理：按钮文案带数量，确认框写明只移记录 + 有备份", () => {
    expect(projectsBlock).toContain("清理失效项目（${this.deadCount}）");
    const fn = projectsBlock.slice(projectsBlock.indexOf("async pruneDead()"), projectsBlock.indexOf("openCreateDialog()"));
    expect(fn).toContain('api.fetch("/projects/prune", { method: "POST" })');
    expect(fn).toContain("备份");
    expect(fn).toContain("不会删除任何数据文件");
  });

  it("移除当前浏览项目后回落到会话项目", () => {
    const fn = projectsBlock.slice(projectsBlock.indexOf("async remove("), projectsBlock.indexOf("async pruneDead()"));
    expect(fn).toContain("currentProjectId = this.sessionProjectId");
    expect(fn).toContain('localStorage.removeItem("dashboard-project-id")');
  });

  it("移除当前浏览项目后重新加载当前 Tab（主区域不能停在已删项目）", () => {
    const fn = projectsBlock.slice(projectsBlock.indexOf("async remove("), projectsBlock.indexOf("async pruneDead()"));
    expect(fn).toContain("const wasCurrent = projectId === currentProjectId");
    expect(fn).toContain("if (wasCurrent)");
    // 顺序：先落回会话项目 → load() 重渲染菜单 → 再重载当前 Tab
    expect(fn.indexOf("await this.load()")).toBeLessThan(fn.indexOf("loadTab(active)"));
    expect(fn).toContain("tabInitialized[active] = false");
  });

  it("select() 不再有 keepTab：切换项目始终保留当前 Tab", () => {
    // 仅约束结构：静态断言防的是「又冒出强制跳 overview / keepTab 分支」的回退，
    // 真实点击行为仍靠浏览器验收。
    const fn = appJs.slice(appJs.indexOf("async select("), appJs.indexOf("removeFromRow(btn"));
    expect(fn).not.toContain("keepTab");
    expect(fn).toContain('document.querySelector(".nav-item.active")?.dataset.tab || "overview"');
    expect(fn).toContain("tabInitialized[active] = false");
    expect(fn).toContain("loadTab(active)");
    // 调用方也不再传第二参
    expect(appJs).not.toContain("select(d.project.id, {");
  });

  it("项目名不进内联 onclick 的字符串字面量（名字带引号不会截断 / 注入）", () => {
    // 名字走 data-project-name，按钮只传 this + id
    expect(projectsBlock).toContain('data-project-name="${escapeHtml(p.name)}"');
    expect(projectsBlock).toContain("ProjectsModule.removeFromRow(this, '${p.id}')");
    // 内联 onclick 里不允许再出现 name 的插值
    const rowTemplate = projectsBlock.slice(projectsBlock.indexOf("class=\"project-menu-row\""), projectsBlock.indexOf("</li>`"));
    expect(rowTemplate).not.toMatch(/onclick="[^"]*\$\{escapeHtml\(p\.name\)/);
  });

  it("样式：hover 显示移除、触屏常显、清理按钮用警示色", () => {
    expect(css).toMatch(/\.project-menu-row:hover \.project-menu-remove/);
    expect(css).toMatch(/@media \(hover: none\)[\s\S]{0,80}\.project-menu-remove \{ opacity: 1; \}/);
    expect(css).toContain(".project-prune-btn { color: var(--warning); }");
  });
});
