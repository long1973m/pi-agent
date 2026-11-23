/**
 * v0.29 — 项目面板启动器
 *
 * 用假的 spawn / probe 钉住协议行为，不真的起进程：
 * - 子进程提前退出 → 立刻报错，不等满超时
 * - 端口上是**别的项目** → 不算就绪（不能把别人的面板当成目标）
 * - 超时 → 收掉本进程起的那个子进程，不留半死服务器
 * - 项目目录不存在 → 直接拒绝，不起进程
 */

import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { EventEmitter } from "node:events";

import {
  ProjectLaunchError,
  launchProjectDashboard,
  resolvePidaCommand,
} from "../dashboard/services/project-launcher.js";
import type { ProjectRecord } from "../dashboard/services/project-registry.js";

const dirs: string[] = [];

function makeProject(overrides: Partial<ProjectRecord> = {}): ProjectRecord {
  const root = mkdtempSync(join(tmpdir(), "pi-launch-"));
  dirs.push(root);
  return {
    id: "proj-1",
    name: "测试项目",
    projectDir: join(root, ".pi-data-agent"),
    cwd: root,
    kind: "local",
    createdAt: new Date().toISOString(),
    lastOpenedAt: new Date().toISOString(),
    ...overrides,
  };
}

/** 假子进程：可控地「活着」或「立刻退出」 */
function fakeChild(behavior: "alive" | "exit" = "alive") {
  const child = new EventEmitter() as EventEmitter & {
    pid: number;
    unref: () => void;
    kill: (signal?: string) => boolean;
  };
  child.pid = 12345;
  child.unref = () => undefined;
  child.kill = () => true;
  if (behavior === "exit") {
    // 下一个 tick 才退出，让调用方先挂上监听器
    setTimeout(() => child.emit("exit", 1), 5);
  }
  return child;
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("v0.29 launchProjectDashboard", () => {
  it("端口上的面板属于目标项目 → 返回地址", async () => {
    const project = makeProject();
    const result = await launchProjectDashboard(project, {
      spawn: (() => fakeChild("alive")) as never,
      allocatePort: async () => 45123,
      probe: async (url, projectId) => url === "http://127.0.0.1:45123" && projectId === "proj-1",
    });

    expect(result.url).toBe("http://127.0.0.1:45123");
    expect(result.port).toBe(45123);
    expect(result.projectId).toBe("proj-1");
  });

  it("端口上是**别的项目** → 不算就绪，超时报错", async () => {
    const project = makeProject();
    await expect(
      launchProjectDashboard(project, {
        spawn: (() => fakeChild("alive")) as never,
        allocatePort: async () => 45124,
        // 永远是别的项目
        probe: async () => false,
        readyTimeoutMs: 400,
      }),
    ).rejects.toMatchObject({ code: "LAUNCH_TIMEOUT" });
  });

  it("子进程提前退出 → 立刻 LAUNCH_FAILED，不等满超时", async () => {
    const project = makeProject();
    const started = Date.now();
    await expect(
      launchProjectDashboard(project, {
        spawn: (() => fakeChild("exit")) as never,
        allocatePort: async () => 45125,
        probe: async () => false,
        readyTimeoutMs: 5000,
      }),
    ).rejects.toMatchObject({ code: "LAUNCH_FAILED" });
    // 真等满 5s 就说明「提前退出」没被识别
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("项目目录已不存在 → LAUNCH_FAILED，且不起进程", async () => {
    const project = makeProject();
    let spawned = false;
    await expect(
      launchProjectDashboard(
        { ...project, cwd: join(project.cwd, "gone") },
        {
          spawn: (() => {
            spawned = true;
            return fakeChild("alive");
          }) as never,
          allocatePort: async () => 45126,
          probe: async () => true,
        },
      ),
    ).rejects.toMatchObject({ code: "LAUNCH_FAILED" });
    expect(spawned).toBe(false);
  });

  it("spawn 抛错 → 包装成 LAUNCH_FAILED，不泄漏原始异常类型", async () => {
    const project = makeProject();
    await expect(
      launchProjectDashboard(project, {
        spawn: (() => {
          throw new Error("EACCES");
        }) as never,
        allocatePort: async () => 45127,
        probe: async () => true,
      }),
    ).rejects.toBeInstanceOf(ProjectLaunchError);
  });

  it("传给子进程的参数只包含注册表里的 cwd 与分配到的端口", async () => {
    const project = makeProject();
    let seen: { command: string; args: string[] } | null = null;
    await launchProjectDashboard(project, {
      spawn: ((command: string, args: string[]) => {
        seen = { command, args };
        return fakeChild("alive");
      }) as never,
      allocatePort: async () => 45128,
      probe: async () => true,
    });

    expect(seen).not.toBeNull();
    const args = seen!.args;
    expect(args).toContain("--cwd");
    expect(args[args.indexOf("--cwd") + 1]).toBe(project.cwd);
    expect(args).toContain("45128");
    // 必须 --no-open：不能在服务端机器上弹浏览器
    expect(args).toContain("--no-open");
  });
});

describe("v0.29 resolvePidaCommand", () => {
  it("开发态指向 src/bin/pida.ts 并用 tsx 跑", () => {
    const { command, args } = resolvePidaCommand();
    // vitest 跑的是 .ts，所以这里是开发态分支
    expect(command).toMatch(/tsx$/);
    expect(args[0]).toMatch(/bin[\\/]pida\.ts$/);
  });
});
