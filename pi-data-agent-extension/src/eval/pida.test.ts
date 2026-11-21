/**
 * v0.19 P1 — pida 入口
 *
 * 覆盖：
 * - P1-6a: 参数解析（默认值 / 各选项 / 非法输入）
 * - P1-6b: Web UI 上下文把四个对话框转发到 bridge
 * - P1-6c: 统一面板启动入口 smoke（真实 server + /api/health，不调 LLM）
 */

import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { parseArgs } from "../bin/args.js";
import { createWebUIContext } from "../bin/web-ui-context.js";
import type { UIDialogRequest } from "../bin/web-ui-context.js";
import { startDashboardForProject } from "../dashboard/start-for-project.js";
import type { DashboardHandle } from "../dashboard/types.js";

// ============================================================================
// 参数解析
// ============================================================================

describe("parseArgs", () => {
  it("默认：自动打开浏览器、help 关闭、无覆盖项", () => {
    const options = parseArgs([]);
    expect(options).toEqual({ open: true, help: false });
  });

  it("接受空格与等号两种写法", () => {
    expect(parseArgs(["--port", "3457"]).port).toBe(3457);
    expect(parseArgs(["--port=3457"]).port).toBe(3457);
  });

  it("--no-open / --open 覆盖默认值", () => {
    expect(parseArgs(["--no-open"]).open).toBe(false);
    expect(parseArgs(["--no-open", "--open"]).open).toBe(true);
  });

  it("--session / --cwd / --model", () => {
    const options = parseArgs(["--session", "abc123", "--cwd", "/tmp/proj", "--model", "sonnet"]);
    expect(options.session).toBe("abc123");
    expect(options.cwd).toBe("/tmp/proj");
    expect(options.model).toBe("sonnet");
  });

  it("--help 与 -h", () => {
    expect(parseArgs(["--help"]).help).toBe(true);
    expect(parseArgs(["-h"]).help).toBe(true);
  });

  it("未知参数抛错", () => {
    expect(() => parseArgs(["--unknown"])).toThrow("未知参数");
  });

  it("--port 非 1024~65535 整数抛错", () => {
    expect(() => parseArgs(["--port", "0"])).toThrow("1024~65535");
    expect(() => parseArgs(["--port", "abc"])).toThrow("1024~65535");
    expect(() => parseArgs(["--port", "70000"])).toThrow("1024~65535");
  });

  it("--port 下界为 1024：80 抛错、1024 与 3499 合法", () => {
    expect(() => parseArgs(["--port", "80"])).toThrow("1024~65535");
    expect(parseArgs(["--port", "1024"]).port).toBe(1024);
    // 3499 曾因扫描上界写死 3465 而报「全部被占用」，参数层必须放行
    expect(parseArgs(["--port", "3499"]).port).toBe(3499);
  });

  it("缺少参数值抛错", () => {
    expect(() => parseArgs(["--port"])).toThrow("缺少参数值");
    expect(() => parseArgs(["--session", "--no-open"])).toThrow("缺少参数值");
  });
});

// ============================================================================
// Web UI 上下文
// ============================================================================

describe("createWebUIContext", () => {
  it("confirm / select / input 转发到 bridge 并转换返回值", async () => {
    const requests: UIDialogRequest[] = [];
    let confirmAnswer: boolean | string | undefined = true;

    const ui = createWebUIContext({
      request: async (request) => {
        requests.push(request);
        return confirmAnswer;
      },
      notify: () => {},
    });

    await expect(ui.confirm("t", "m", { timeout: 1000 })).resolves.toBe(true);
    expect(requests[0]).toEqual({ method: "confirm", title: "t", message: "m", timeout: 1000 });

    confirmAnswer = "b";
    await expect(ui.select("t", ["a", "b"])).resolves.toBe("b");
    expect(requests[1]).toEqual({ method: "select", title: "t", options: ["a", "b"], timeout: undefined });

    // 取消（undefined）→ confirm 视为拒绝，select/input 视为未选择
    confirmAnswer = undefined;
    await expect(ui.confirm("t", "m")).resolves.toBe(false);
    await expect(ui.select("t", ["a"])).resolves.toBeUndefined();
    await expect(ui.input("t", "hint")).resolves.toBeUndefined();
    expect(requests[4]).toEqual({ method: "input", title: "t", placeholder: "hint", timeout: undefined });
  });

  it("notify 透传消息与级别", () => {
    const seen: Array<[string, string | undefined]> = [];
    const ui = createWebUIContext({
      request: async () => undefined,
      notify: (text, level) => seen.push([text, level]),
    });

    ui.notify("hello", "warning");
    expect(seen).toEqual([["hello", "warning"]]);
  });
});

// ============================================================================
// 统一启动入口 smoke
// ============================================================================

describe("startDashboardForProject", () => {
  let root: string | null = null;
  let handle: DashboardHandle | null = null;

  afterEach(async () => {
    if (handle) {
      await handle.stop();
      handle = null;
    }
    if (root) {
      rmSync(root, { recursive: true, force: true });
      root = null;
    }
  });

  it("启动面板：/api/health 可达，stop 后端口关闭", async () => {
    root = mkdtempSync(join(tmpdir(), "pi-pida-test-"));
    const projectDir = join(root, ".pi-data-agent");
    const uploadsDir = join(root, "uploads");
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(uploadsDir, { recursive: true });

    handle = await startDashboardForProject(
      {
        projectDir,
        cwd: root,
        engine: null,
        uploadsDir,
        globalConfigDir: join(root, "global-config"),
        allowedPaths: [root],
      },
      { open: false },
    );

    expect(handle.url).toBe(`http://127.0.0.1:${handle.port}`);
    const response = await fetch(`${handle.url}/api/health`);
    expect(response.status).toBe(200);

    const url = handle.url;
    await handle.stop();
    handle = null;

    await expect(fetch(`${url}/api/health`)).rejects.toBeTruthy();
  });
});
