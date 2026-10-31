#!/usr/bin/env node
/**
 * pida — Pi Data Agent 面板直启入口
 *
 * 不进入 TUI：在同一进程内创建 AgentSession、加载本扩展、注入 Web UI 上下文，
 * 然后把当前会话的 Dashboard 依赖交给面板，并在终端打印访问地址。
 *
 * 退出顺序：session_shutdown（扩展内关 DuckDB / 停面板）→ session.dispose()
 * → 面板 server.close()（同时释放引擎池）。Ctrl+C 后 DuckDB 文件锁不残留。
 */

import { existsSync } from "node:fs";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  DefaultResourceLoader,
  SessionManager,
  createAgentSession,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import type { AgentSession } from "@earendil-works/pi-coding-agent";

import { parseArgs, USAGE } from "./args.js";
import { createWebUIContext } from "./web-ui-context.js";
import { ChatService } from "../dashboard/chat/service.js";
import { startDashboardForProject } from "../dashboard/start-for-project.js";
import { getDashboardDependencies } from "../runtime-state.js";

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** --session 解析：先按路径，再按会话 ID（完整或前缀） */
async function resolveSessionManager(
  sessionArg: string | undefined,
  cwd: string,
): Promise<SessionManager | undefined> {
  if (!sessionArg) return undefined;

  const asPath = isAbsolute(sessionArg) ? sessionArg : resolve(cwd, sessionArg);
  if (existsSync(asPath)) {
    return SessionManager.open(asPath);
  }

  const sessions = await SessionManager.listAll();
  const byId = sessions.find((s) => s.id === sessionArg)
    ?? sessions.find((s) => s.id.startsWith(sessionArg));
  if (!byId) {
    throw new Error(`找不到会话: ${sessionArg}`);
  }

  return SessionManager.open(byId.path);
}

/** --model 覆盖：按 provider/id/name 子串匹配，要求唯一命中 */
async function applyModelPattern(session: AgentSession, pattern: string): Promise<void> {
  const needle = pattern.toLowerCase();
  const matches = session.modelRegistry.getAvailable().filter((model) =>
    `${model.provider}/${model.id}`.toLowerCase().includes(needle)
    || model.id.toLowerCase().includes(needle)
    || model.name.toLowerCase().includes(needle));

  if (matches.length === 0) {
    throw new Error(`没有可用模型匹配 "${pattern}"`);
  }
  if (matches.length > 1) {
    const listed = matches.slice(0, 5).map((m) => `${m.provider}/${m.id}`).join(", ");
    throw new Error(`模型匹配不唯一（${matches.length} 个）: ${listed}`);
  }

  await session.setModel(matches[0]);
  console.log(`[pida] 模型: ${matches[0].provider}/${matches[0].id}`);
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
    return;
  }

  const requestedCwd = resolve(options.cwd ?? process.cwd());
  if (!existsSync(requestedCwd)) {
    throw new Error(`项目目录不存在: ${requestedCwd}`);
  }

  const sessionManager = await resolveSessionManager(options.session, requestedCwd);
  const sessionCwd = sessionManager?.getCwd() || requestedCwd;

  // 扩展入口与 pida 同目录层级，按当前模块后缀（.js / .ts 开发态）解析
  const extensionPath = fileURLToPath(
    new URL(`../index${extname(fileURLToPath(import.meta.url))}`, import.meta.url),
  );
  // 本扩展自带的 5 个数据技能（dist/bin/ → 包根/skills）
  const skillsDir = join(dirname(extensionPath), "..", "skills");

  const loader = new DefaultResourceLoader({
    cwd: sessionCwd,
    agentDir: getAgentDir(),
    additionalExtensionPaths: [extensionPath],
    additionalSkillPaths: [skillsDir],
    noPromptTemplates: true,
    noThemes: true,
  });
  // 必须先 reload，否则 getExtensions() 为空，扩展不会被加载
  await loader.reload();

  const { session } = await createAgentSession({
    cwd: sessionCwd,
    resourceLoader: loader,
    sessionManager,
  });

  // 对话服务同时承担 WebUIBridge：ctx.ui 对话框 → SSE → 面板内联确认卡
  const chat = new ChatService(session);

  await session.bindExtensions({
    uiContext: createWebUIContext(chat),
    mode: "rpc",
  });

  if (options.model) {
    await applyModelPattern(session, options.model);
  }

  const deps = getDashboardDependencies();
  if (!deps) {
    throw new Error("扩展未完成初始化（session_start 未触发），无法启动面板");
  }

  const handle = await startDashboardForProject({ ...deps, chat }, {
    port: options.port,
    open: options.open,
  });

  console.log(`[pida] 项目: ${deps.cwd}`);
  console.log(`[pida] 面板: ${handle.url}`);
  console.log("[pida] Ctrl+C 退出");

  let shuttingDown = false;
  const shutdown = async (code: number): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;

    // 先断开 SSE 长连接，否则 server.close() 会一直等这些连接结束
    chat.dispose();

    try {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    } catch (error) {
      console.error(`[pida] session_shutdown 失败: ${message(error)}`);
    }
    try {
      session.dispose();
    } catch (error) {
      console.error(`[pida] session.dispose 失败: ${message(error)}`);
    }
    try {
      // 扩展已停过面板时这里只是兜底；server close 同时会释放引擎池
      await handle.stop();
    } catch (error) {
      console.error(`[pida] 面板关闭失败: ${message(error)}`);
    }

    process.exit(code);
  };

  process.on("SIGINT", () => void shutdown(130));
  process.on("SIGTERM", () => void shutdown(143));
  process.on("SIGHUP", () => void shutdown(129));
}

main().catch((error) => {
  console.error(`[pida] 启动失败: ${message(error)}`);
  process.exit(1);
});
