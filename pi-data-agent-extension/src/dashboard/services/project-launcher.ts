/**
 * v0.29 — 在指定项目里重新启动一个面板进程
 *
 * 为什么需要单独的进程：
 * 面板的「对话」绑定在 pida 启动时所在的项目上（`activeProjectId` 在 server 构造时
 * 固定），而引擎池可以按请求浏览任意已注册项目。于是「切到 B 项目接着聊」跨不过去
 * ——除非真的为 B 起一个新会话。这个模块只做那一步。
 *
 * 安全边界：
 * - **路径只来自注册表**，不接受请求体里的任意路径。否则这个接口等于「按 HTTP 请求
 *   执行任意目录的程序」。
 * - 与所有写操作一样走写令牌 + Origin 校验（由服务器中间件负责）。
 * - 只起我们自己的 bin（`bin/pida.{js,ts}`），不解析用户输入的任何命令。
 *
 * 端口策略：自己先占一个空闲端口再交给子进程，然后**验证响应里的 projectId**。
 * 不解析子进程 stdout——那需要保持管道，而进程 detach 之后管道语义会变得很难收拾。
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { ProjectRecord } from "./project-registry.js";

/** 子进程启动后等待面板就绪的上限（首次启动要加载扩展 + 打开 DuckDB） */
const DEFAULT_READY_TIMEOUT_MS = 25_000;
/** 轮询间隔 */
const POLL_INTERVAL_MS = 150;

export interface LaunchResult {
  url: string;
  port: number;
  projectId: string;
}

export interface LaunchDeps {
  /** 测试注入点；缺省用 child_process.spawn */
  spawn?: typeof spawn;
  /** 测试注入点；缺省用真实 HTTP 探活 */
  probe?: (url: string, projectId: string) => Promise<boolean>;
  /** 测试注入点；缺省随机空闲端口 */
  allocatePort?: () => Promise<number>;
  readyTimeoutMs?: number;
}

/** 可判定的失败：路由按 code 映射状态码与文案 */
export class ProjectLaunchError extends Error {
  constructor(
    readonly code: "LAUNCH_FAILED" | "LAUNCH_TIMEOUT",
    message: string,
  ) {
    super(message);
    this.name = "ProjectLaunchError";
  }
}

/**
 * 解析本包的 bin 入口。
 *
 * 层级：`<srcOrDist>/dashboard/services/project-launcher.js` 上两层即 `<srcOrDist>`，
 * 无论它是 `dist` 还是开发态的 `src` 都成立；tsx 在包根的 node_modules 里。
 */
export function resolvePidaCommand(): { command: string; args: string[] } {
  const here = fileURLToPath(import.meta.url);
  const root = join(dirname(here), "..", "..");
  const ext = extname(here) || ".js";
  const entry = join(root, "bin", `pida${ext}`);

  if (ext === ".ts") {
    // 开发态：pida.ts 需要 tsx 才能跑
    const tsx = join(root, "..", "node_modules", ".bin", "tsx");
    return { command: tsx, args: [entry] };
  }
  return { command: process.execPath, args: [entry] };
}

/** 取一个当前空闲的端口（listen(0) 让内核分配，随即释放） */
export async function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => {
        if (port > 0) resolve(port);
        else reject(new Error("未能分配端口"));
      });
    });
  });
}

/**
 * 探活：面板起来了，而且**是那个项目**。
 *
 * 只看到 200 不够——端口可能被别的面板抢先占用。`/api/config` 会带上 projectId，
 * 对不上就继续等，等到超时为止。
 */
async function probeConfig(url: string, projectId: string): Promise<boolean> {
  try {
    const res = await fetch(`${url}/api/config`, { signal: AbortSignal.timeout(2000) });
    if (!res.ok) return false;
    const body = (await res.json()) as { data?: { projectId?: unknown } };
    const got = body?.data?.projectId;
    // 老版本面板不回 projectId：认它（至少端口上是一个面板），但不认为「确认正确」
    return typeof got === "string" ? got === projectId : true;
  } catch {
    return false;
  }
}

/** 为项目启动一个独立的面板进程，返回可直接跳转的地址 */
export async function launchProjectDashboard(
  project: ProjectRecord,
  deps: LaunchDeps = {},
): Promise<LaunchResult> {
  if (!existsSync(project.cwd)) {
    throw new ProjectLaunchError("LAUNCH_FAILED", `项目目录已不存在：${project.cwd}`);
  }

  const { command, args: baseArgs } = resolvePidaCommand();
  if (!existsSync(command)) {
    throw new ProjectLaunchError(
      "LAUNCH_FAILED",
      `找不到启动入口：${command}（安装不完整，请重新构建扩展）`,
    );
  }

  const allocatePort = deps.allocatePort ?? allocateFreePort;
  const port = await allocatePort();
  const args = [...baseArgs, "--cwd", project.cwd, "--port", String(port), "--no-open"];

  const spawnImpl = deps.spawn ?? spawn;
  let child;
  try {
    child = spawnImpl(command, args, {
      // detached + ignore：父面板退出后子面板继续活着，也不占用父进程的 stdout
      detached: true,
      stdio: "ignore",
      cwd: project.cwd,
      env: process.env,
    });
  } catch (err) {
    throw new ProjectLaunchError(
      "LAUNCH_FAILED",
      `启动面板进程失败：${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const exited = new Promise<number | null>((resolve) => {
    child.once("exit", (code) => resolve(code));
    child.once("error", () => resolve(-1));
  });
  child.unref();

  const url = `http://127.0.0.1:${port}`;
  const probe = deps.probe ?? probeConfig;
  const deadline = Date.now() + (deps.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS);

  while (Date.now() < deadline) {
    // 子进程已经退出就不必再等到超时——直接带着退出码报错
    const early = await Promise.race([
      exited.then((code) => code),
      new Promise<null>((r) => setTimeout(() => r(null), POLL_INTERVAL_MS)),
    ]);
    if (early !== null) {
      throw new ProjectLaunchError(
        "LAUNCH_FAILED",
        `面板进程启动后立即退出（退出码 ${early}）。请在终端执行 pida --cwd "${project.cwd}" 查看完整报错。`,
      );
    }
    if (await probe(url, project.id)) {
      return { url, port, projectId: project.id };
    }
  }

  // 超时：把刚起的进程收掉，避免留下一个半死的服务器
  try {
    if (child.pid) process.kill(-child.pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      // 已经退了
    }
  }
  throw new ProjectLaunchError(
    "LAUNCH_TIMEOUT",
    `等待面板就绪超时（${Math.round((deps.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS) / 1000)}s）。请在终端执行 pida --cwd "${project.cwd}" 查看完整报错。`,
  );
}
