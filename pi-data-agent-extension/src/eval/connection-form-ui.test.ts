/**
 * v0.26 P1-5 — 新建项目表单（静态检查）
 *
 * 表单的安全要求无法靠视觉验收，能静态钉住的部分先钉住：
 * - 密码不进 localStorage / sessionStorage / URL
 * - 提交失败清空密码框、保留其它字段
 * - 四个错误码各有分支
 * - 允许主机默认勾选
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const staticDir = join(dirname(fileURLToPath(import.meta.url)), "..", "dashboard", "static");
const appJs = readFileSync(join(staticDir, "app.js"), "utf-8");
const css = readFileSync(join(staticDir, "style.css"), "utf-8");

/** 只取 openCreateDialog + renderCreateError 这两块，避免命中文档里的其它 localStorage 用法 */
const start = appJs.indexOf("openCreateDialog(initialTab");
const end = appJs.indexOf("openRegisterHint() {");
const block = appJs.slice(start, end);

describe("v0.26 新建项目表单", () => {
  it("表单存在且提交到 POST /connections", () => {
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    expect(block).toContain('api.fetch("/connections"');
    expect(block).toContain('method: "POST"');
  });

  it("密码不进任何浏览器存储，也不进 URL", () => {
    expect(block).not.toMatch(/localStorage|sessionStorage/);
    expect(block).not.toMatch(/location\.|history\./);
    // 密码输入框关掉浏览器自动填充
    expect(block).toMatch(/name="password"[^>]*autocomplete="off"/);
  });

  it("允许主机默认勾选", () => {
    expect(block).toMatch(/name="allowHost" checked/);
  });

  it("提交失败清空密码框、保留其它字段（不重置表单）", () => {
    expect(block).toContain("renderCreateError(");
    expect(block).toMatch(/pwd\.value = ""/);
    // 不允许用 form.reset() 把用户填的其它字段一起清掉
    expect(block).not.toContain("form.reset(");
  });

  it("四个错误码各有分支文案", () => {
    for (const code of ["HOST_NOT_ALLOWED", "CONNECT_FAILED", "EXTENSION_UNAVAILABLE", "PROVISION_FAILED"]) {
      expect(block).toContain(`code === "${code}"`);
    }
  });

  it("防重复提交：请求期间按钮禁用", () => {
    expect(block).toContain("if (submitBtn.disabled) return");
    expect(block).toContain("submitBtn.disabled = true");
  });

  it("所有关闭路径共用 closeOverlay，Esc 监听器不累积", () => {
    // 静态断言只能防「又出现裸 overlay.remove() / 独立 Esc 分支」的结构回退，
    // 监听器是否真正回收仍以浏览器验收为准。
    expect(block).toContain("const closeOverlay = () =>");
    expect(block).toContain('document.removeEventListener("keydown", escHandler)');
    expect(block).toContain('document.addEventListener("keydown", escHandler)');
    // 直接移除 DOM 只允许出现在 closeOverlay 内部一次
    expect((block.match(/overlay\.remove\(\)/g) || []).length).toBe(1);
    // 取消 / 点遮罩、Esc、提交成功三个可触发路径都走 closeOverlay
    expect((block.match(/closeOverlay\(\)/g) || []).length).toBeGreaterThanOrEqual(3);
  });

  it("错误详情从 error.details 读，兼容旧响应的摊平结构", () => {
    const fn = appJs.slice(appJs.indexOf("renderCreateError(box, err) {"), end);
    expect(fn).toContain("err.data?.error?.details");
    expect(fn).toContain("|| err.data?.error");
  });

  it("空项目入口保留终端说明并可复制命令", () => {
    expect(block).toContain('data-tab="empty"');
    expect(block).toContain("mkdir -p ~/work/my-project");
    expect(block).toContain("copyToClipboard(");
  });

  it("样式：错误框按换行显示、小屏表单可滚", () => {
    expect(css).toContain(".project-create-error");
    expect(css).toMatch(/\.project-create-error[\s\S]{0,500}white-space: pre-wrap/);
    expect(css).toMatch(/\.project-create-form[\s\S]{0,500}overflow-y: auto/);
  });
});
