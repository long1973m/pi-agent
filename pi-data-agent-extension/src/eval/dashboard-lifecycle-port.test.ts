/**
 * Dashboard 端口扫描失败文案（v0.26 修复）
 *
 * 覆盖：
 * - 起始端口高于旧窗口上界 3465（如 3499）时，仍按 10 次尝试并报告真实区间
 * - 贴近 65535 时窗口自动收窄，不尝试非法端口
 * - 非 EADDRINUSE（如 EACCES）不再被误报为「全部被占用」
 *
 * 全部使用桩工厂，不真实绑定端口。
 */

import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Server } from "node:http";

import { startDashboard } from "../dashboard/lifecycle.js";

interface FailingFactory {
  factory: (port: number, writeToken: string) => Promise<Server>;
  /** 每次调用实际尝试的端口 */
  calls: number[];
}

/** 构造永远失败的 server 工厂，记录尝试过的端口 */
function createFailingFactory(code: string, message = `listen ${code}`): FailingFactory {
  const calls: number[] = [];
  const factory = async (port: number): Promise<Server> => {
    calls.push(port);
    throw Object.assign(new Error(message), { code });
  };
  return { factory, calls };
}

describe("startDashboard 端口扫描失败文案", () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  /** 每个用例独立的临时项目目录（令牌文件会写到 projectDir 下） */
  function makeProjectDir(): string {
    const root = mkdtempSync(join(tmpdir(), "pi-dashboard-port-"));
    roots.push(root);
    const projectDir = join(root, ".pi-data-agent");
    mkdirSync(projectDir, { recursive: true });
    return projectDir;
  }

  async function captureError(promise: Promise<unknown>): Promise<Error> {
    try {
      await promise;
    } catch (err) {
      return err as Error;
    }
    throw new Error("预期 startDashboard 抛错，但实际成功");
  }

  it("起始端口 3499 超出旧上界：尝试 10 次并报告 3499~3508", async () => {
    const projectDir = makeProjectDir();
    const { factory, calls } = createFailingFactory("EADDRINUSE");

    const error = await captureError(startDashboard({ port: 3499, projectDir }, factory));

    expect(error.message).toContain("3499~3508");
    expect(error.message).not.toContain("3465");
    expect(error.message).toContain("全部被占用");
    expect(calls).toHaveLength(10);
    expect(calls[0]).toBe(3499);
    expect(calls[9]).toBe(3508);
  });

  it("起始端口 65535：只尝试 1 次，报告 65535~65535", async () => {
    const projectDir = makeProjectDir();
    const { factory, calls } = createFailingFactory("EADDRINUSE");

    const error = await captureError(startDashboard({ port: 65535, projectDir }, factory));

    expect(error.message).toContain("65535~65535");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toBe(65535);
  });

  it("EACCES 等非占用错误：报告「无法监听」而不是「全部被占用」", async () => {
    const projectDir = makeProjectDir();
    const { factory } = createFailingFactory(
      "EACCES",
      "listen EACCES: permission denied 127.0.0.1:3499"
    );

    const error = await captureError(startDashboard({ port: 3499, projectDir }, factory));

    expect(error.message).toContain("无法监听");
    expect(error.message).toContain("3499~3508");
    expect(error.message).toContain("permission denied");
    expect(error.message).not.toContain("全部被占用");
  });
});
