/**
 * 统一的 Dashboard 启动入口
 *
 * v0.19 P1：`/dashboard` 命令与独立入口 `pida` 都从这里启动面板，
 * 避免两套「端口扫描 + 写令牌 + 打开浏览器」逻辑分叉。
 */

import type { DashboardHandle } from "./types.js";
import type { DashboardDependencies } from "./server.js";
import { createDashboardServer } from "./server.js";
import { startDashboard } from "./lifecycle.js";
import { openBrowser } from "../utils/open-browser.js";

export interface StartDashboardOptions {
  /** 优先端口；被占用时按 lifecycle 规则向上递增（3456~3465） */
  port?: number;
  /** 启动后自动打开浏览器（默认 true） */
  open?: boolean;
}

/**
 * 为指定项目启动 Dashboard。
 *
 * 依赖必须来自当前会话（engine / 知识层管理器），保证同进程只有一个 DuckDB 连接。
 */
export async function startDashboardForProject(
  deps: DashboardDependencies,
  options: StartDashboardOptions = {},
): Promise<DashboardHandle> {
  const open = options.open ?? true;

  const handle = await startDashboard(
    {
      projectDir: deps.projectDir,
      port: options.port,
      openBrowser: open,
    },
    (port, writeToken) => createDashboardServer(port, writeToken, deps),
  );

  if (open) {
    await openBrowser(handle.url);
  }

  return handle;
}
