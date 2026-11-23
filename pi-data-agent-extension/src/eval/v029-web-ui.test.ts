/**
 * v0.29 — 网页端「本地文件夹项目」与「在别的项目里打开」的静态钉子
 *
 * 这两条都是浏览器行为，静态检查只能钉住结构，真正的验收在浏览器里跑。
 * 但结构一旦退回（按钮没了 / 走了错误的路由），用户就彻底没法在网页端加项目了，
 * 所以值得钉。
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const staticDir = join(dirname(fileURLToPath(import.meta.url)), "..", "dashboard", "static");
const appJs = readFileSync(join(staticDir, "app.js"), "utf-8");
const indexHtml = readFileSync(join(staticDir, "index.html"), "utf-8");
const css = readFileSync(join(staticDir, "style.css"), "utf-8");
const pkg = JSON.parse(
  readFileSync(join(staticDir, "..", "..", "..", "package.json"), "utf-8"),
) as { version: string };

describe("v0.29 本地文件夹项目入口", () => {
  it("建项目弹窗里有「本地文件夹」tab", () => {
    expect(appJs).toContain('data-tab="folder"');
    expect(appJs).toContain("本地文件夹");
  });

  it("文件夹表单收集 name + folderPath，并以 dialect=folder 提交", () => {
    const start = appJs.indexOf('class="project-folder-form"');
    const end = appJs.indexOf('data-pane="empty"');
    const markup = appJs.slice(start, end);
    expect(start).toBeGreaterThan(0);
    expect(markup).toContain('name="name"');
    expect(markup).toContain('name="folderPath"');

    // 提交逻辑在 markup 之后，单独取一段
    const submitStart = appJs.indexOf("const folderForm = overlay.querySelector");
    const submitBlock = appJs.slice(submitStart, submitStart + 3000);
    expect(submitBlock).toContain('dialect: "folder"');
    expect(submitBlock).toContain('api.fetch("/connections"');
  });

  it("白名单拒绝时走 folder/allow-path（不是 sqlite/allow-path）", () => {
    expect(appJs).toContain('"/connections/folder/allow-path"');
    expect(appJs).toContain("renderAllowFolderPrompt");
  });

  it("文件夹授权文案说明授权面是目录及其子目录", () => {
    const start = appJs.indexOf("renderAllowFolderPrompt(box");
    const block = appJs.slice(start, start + 1200);
    expect(block).toContain("子目录");
    expect(block).toContain("仅读");
  });
});

describe("v0.29 在别的项目里打开面板", () => {
  it("项目列表里每行都有「打开」按钮，且会话所在项目不显示", () => {
    expect(appJs).toContain("project-menu-open");
    expect(appJs).toContain("ProjectsModule.openInProject(");
    // isSession 的项目已经在对话里，不该再给「打开」
    const start = appJs.indexOf("project-menu-open");
    const block = appJs.slice(Math.max(0, start - 400), start + 200);
    expect(block).toContain("isSession ? \"\"");
  });

  it("调用的是 /projects/:id/launch，成功后跳转", () => {
    const start = appJs.indexOf("async openInProject(projectId, btn)");
    const block = appJs.slice(start, start + 1600);
    expect(block).toContain("/projects/${encodeURIComponent(projectId)}/launch");
    expect(block).toContain("window.location.href = url");
    expect(block).toContain('method: "POST"');
  });

  it("启动失败时给出可手动执行的命令", () => {
    const start = appJs.indexOf("async openInProject(projectId, btn)");
    const block = appJs.slice(start, start + 1600);
    expect(block).toContain("pida --cwd");
  });

  it("按钮样式存在（含无 hover 的触屏兜底）", () => {
    expect(css).toContain(".project-menu-open");
    expect(css).toMatch(/@media \(hover: none\)[\s\S]{0,120}\.project-menu-open/);
  });

  it("「回终端」提示不再是唯一出路", () => {
    const start = appJs.indexOf("openRegisterHint() {");
    const block = appJs.slice(start, start + 1200);
    expect(block).toContain("openCreateDialog");
  });
});

describe("v0.29 面板回报自己的 projectId", () => {
  it("静态资源里没有硬编码的端口/项目", () => {
    // 启动器靠 /api/config 的 projectId 对账，前端不该自己拼
    expect(appJs).not.toContain("127.0.0.1:3456");
  });

  it("index.html 的静态资源版本号已随本次改动更新", () => {
    // 改了 app.js / style.css 却没 bump ?v= 会让用户拿到旧缓存。
    // 与 package.json 对账，避免每发一版就来改一次字面量。
    const escaped = pkg.version.replace(/\./g, "\\.");
    expect(indexHtml).toMatch(new RegExp(`app\\.js\\?v=${escaped}`));
    expect(indexHtml).toMatch(new RegExp(`style\\.css\\?v=${escaped}`));
  });
});
