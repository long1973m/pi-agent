/**
 * Dashboard — 连接路由（v0.12 M-8 / v0.26 P1-4）
 *
 * GET  /api/connections — 活跃远程连接 + 远程白名单（只读，无需写令牌）
 * POST /api/connections — 填表连接 MySQL 并自动建项目（写令牌）
 *
 * 安全边界：连接摘要不含凭据（RemoteAttachResult 本就无凭据字段）；
 * dbAllowedHosts 是用户自配置的白名单，非敏感信息。
 *
 * POST 的密码只走 HTTP body，永不回显：错误响应经过 redactCredentials，
 * 成功响应根本不含密码字段（见 project-provisioner）。
 *
 * v0.26 挂载位置：必须在 createProjectContext 之前（server.ts）。
 * 建项目时活跃项目作用域与请求无关，多一次作用域解析只会多一条失败路径；
 * project-context 只豁免 /api/projects*，不豁免 /api/connections。
 */

import { Router } from "express";
import type { Request, Response } from "express";
import { randomUUID } from "node:crypto";
import { loadConfig } from "../../config.js";
import { getActiveRemoteConnections } from "../../engine/remote-dialect.js";
import { redactCredentials } from "../../security.js";
import { sanitizeMessage } from "../middleware/error-handler.js";
import type { ProjectScope } from "../services/project-scope.js";
import {
  ProvisionError,
  provisionMysqlProject,
  type ProvisionDeps,
  type ProvisionMysqlInput,
} from "../services/project-provisioner.js";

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

/** 字段白名单：多余的键直接丢掉，不往下传（防止把 password 之类写进别的字段） */
function pickProvisionInput(body: unknown): ProvisionMysqlInput {
  const b = (body ?? {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  return {
    name: str(b.name),
    host: str(b.host),
    // 缺省 / 空串 → undefined（由供给器取默认端口）；其余原样转 Number，
    // 非数字得到 NaN，交给供给器报 INVALID_CONNECTION_INPUT，不再静默回落 3306
    port:
      b.port === undefined || b.port === null || (typeof b.port === "string" && b.port.trim() === "")
        ? undefined
        : Number(b.port),
    user: str(b.user),
    database: str(b.database),
    password: str(b.password),
    // 缺省 true：表单默认勾选，未传字段按同意处理（见 spec §5.5）
    allowHost: b.allowHost === undefined ? true : Boolean(b.allowHost),
    alias: str(b.alias) || undefined,
    dialect: str(b.dialect) || undefined,
  };
}

/** ProvisionError → HTTP 状态码 */
const STATUS_BY_CODE: Record<string, number> = {
  INVALID_CONNECTION_INPUT: 400,
  HOST_NOT_ALLOWED: 403,
  CONNECT_FAILED: 502,
  EXTENSION_UNAVAILABLE: 503,
  PROVISION_FAILED: 500,
};

/** details 里的字符串值统一过一遍脱敏（防御性，正常路径不含密码） */
function redactDetails(details: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(details)) {
    out[k] = typeof v === "string" ? redactCredentials(v) : v;
  }
  return out;
}

/**
 * 建项目路由（v0.26 P1-4）。
 *
 * 依赖只在 globalConfigDir 之外再多一个注入点（attach / createEngine / projectsRoot），
 * 单测可以完全不碰真实 MySQL 与真实 HOME。
 */
export function createConnectionProvisionRouter(deps: {
  globalConfigDir: string;
  attach?: ProvisionDeps["attach"];
  createEngine?: ProvisionDeps["createEngine"];
  projectsRoot?: ProvisionDeps["projectsRoot"];
}): Router {
  const router = Router();

  router.post("/api/connections", async (req: Request, res: Response) => {
    const input = pickProvisionInput(req.body);

    try {
      const result = await provisionMysqlProject(input, {
        globalConfigDir: deps.globalConfigDir,
        attach: deps.attach,
        createEngine: deps.createEngine,
        projectsRoot: deps.projectsRoot,
      });

      res.status(201).json({
        data: {
          project: {
            id: result.project.id,
            name: result.project.name,
            cwd: result.project.cwd,
            projectDir: result.project.projectDir,
            kind: result.project.kind,
            source: result.project.source ?? null,
            createdAt: result.project.createdAt,
            lastOpenedAt: result.project.lastOpenedAt,
            isActive: false,
            // 刚建完，目录与库文件一定存在；与 viewOf 的字段保持一致，
            // 前端拿到后能直接插入列表，不必再拉一次
            pathExists: true,
            dbExists: true,
          },
          endpoint: result.endpoint,
          alias: result.alias,
          tables: result.tables,
          warnings: result.warnings,
        },
        meta: { requestId: randomUUID() },
      });
    } catch (err) {
      if (err instanceof ProvisionError) {
        // 最后一道防泄漏：message 已在 provisioner 里脱敏，这里对 details 再兜一次，
        // 避免将来有人往 details 里塞原始错误对象时把密码带出去
        res.status(STATUS_BY_CODE[err.code] ?? 500).json({
          error: {
            code: err.code,
            message: redactCredentials(err.message),
            // 与 types.ts 的 ApiErrorResponse 一致：details 是 error 下的一层
            details: redactDetails(err.details),
          },
          meta: { requestId: randomUUID() },
        });
        return;
      }
      res.status(500).json({
        error: {
          code: "PROVISION_FAILED",
          message: sanitizeMessage(err instanceof Error ? err.message : "建项目失败"),
        },
        meta: { requestId: randomUUID() },
      });
    }
  });

  return router;
}
