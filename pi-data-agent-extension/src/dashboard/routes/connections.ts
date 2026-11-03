/**
 * Dashboard — 连接路由（v0.12 M-8）
 *
 * GET /api/connections — 活跃远程连接 + 远程白名单（只读，无需写令牌）
 *
 * 安全边界：连接摘要不含凭据（RemoteAttachResult 本就无凭据字段）；
 * dbAllowedHosts 是用户自配置的白名单，非敏感信息。
 *
 * v0.21 P0-1：配置按当前选中项目解析，不再固定使用会话 cwd。
 * 远程连接注册表是本进程内活跃的项目引擎的附件；浏览非活跃项目时
 * 那些连接不属于该项目，返回空列表而不是把活跃项目的连接展示过去。
 */

import { Router } from "express";
import type { Request, Response } from "express";
import { randomUUID } from "node:crypto";
import { loadConfig } from "../../config.js";
import { getActiveRemoteConnections } from "../../engine/remote-dialect.js";
import { sanitizeMessage } from "../middleware/error-handler.js";
import type { ProjectScope } from "../services/project-scope.js";

/**
 * 组装连接视图（纯函数，便于按项目作用域回归测试）。
 */
export function buildConnectionsView(scope: ProjectScope | undefined, fallbackCwd: string) {
  const projectCwd = scope?.cwd ?? fallbackCwd;
  const isActive = scope?.isActive ?? true;
  const config = loadConfig({ cwd: projectCwd });
  return {
    projectId: scope?.project.id ?? null,
    isActive,
    // 远程连接注册表属于活跃项目引擎；浏览非活跃项目时不展示别人的连接
    connections: isActive ? getActiveRemoteConnections() : [],
    dbAllowedHosts: config.dbAllowedHosts,
    dbQueryTimeoutMs: config.dbQueryTimeoutMs,
  };
}

export function createConnectionsRouter(cwd: string): Router {
  const router = Router();

  router.get("/api/connections", (_req: Request, res: Response) => {
    // 项目作用域中间件在本路由之前挂载；未挂载（单测）时回落到会话 cwd
    const scope = res.locals?.scope as ProjectScope | undefined;
    try {
      res.json({
        data: buildConnectionsView(scope, cwd),
        meta: { requestId: randomUUID() },
      });
    } catch (err) {
      res.status(500).json({
        error: { code: "CONNECTIONS_READ_FAIL", message: sanitizeMessage(err instanceof Error ? err.message : String(err)) },
        meta: { requestId: randomUUID() },
      });
    }
  });

  return router;
}
