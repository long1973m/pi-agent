/**
 * Dashboard — 连接路由（v0.12 M-8 / v0.26 P1-4）
 *
 * GET  /api/connections — 活跃远程连接 + 远程白名单（只读，无需写令牌）
 * POST /api/connections — 填表连接数据库并自动建项目（写令牌）：
 *   按 body.dialect 分发 mysql（远程库） / sqlite（本地文件，v0.28）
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
import { lstatSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadConfig } from "../../config.js";
import { getActiveRemoteConnections } from "../../engine/remote-dialect.js";
import { redactCredentials } from "../../security.js";
import { sanitizeMessage } from "../middleware/error-handler.js";
import type { ProjectScope } from "../services/project-scope.js";
import {
  ProvisionError,
  mergeAllowedPath,
  provisionFolderProject,
  provisionMysqlProject,
  provisionSqliteProject,
  readAllowedPathsFromConfig,
  type ProvisionDeps,
  type ProvisionMysqlInput,
  type ProvisionSqliteInput,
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

/** SQLite 表单字段白名单（v0.28）：只取三个键，其余丢弃 */
function pickSqliteProvisionInput(body: unknown): ProvisionSqliteInput {
  const b = (body ?? {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  return {
    name: str(b.name),
    filePath: str(b.filePath),
    alias: str(b.alias) || undefined,
    dialect: str(b.dialect) || undefined,
  };
}

/** 表单里的方言（缺省 mysql，与 v0.26 老客户端兼容） */
/** v0.29：按 dialect 分发；folder 是本地文件夹项目，其余非 sqlite 一律走 MySQL */
function dialectOf(body: unknown): "mysql" | "sqlite" | "folder" {
  const raw = (body as Record<string, unknown> | null)?.dialect;
  const v = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (v === "sqlite") return "sqlite";
  if (v === "folder") return "folder";
  return "mysql";
}

/** ProvisionError → HTTP 状态码 */
const STATUS_BY_CODE: Record<string, number> = {
  INVALID_CONNECTION_INPUT: 400,
  HOST_NOT_ALLOWED: 403,
  PATH_NOT_ALLOWED: 403,
  SQLITE_FILE_NOT_FOUND: 404,
  FOLDER_NOT_FOUND: 404,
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
  /** v0.28：SQLite 文件路径白名单（与 /api/projects/register 同源） */
  allowedPaths?: ProvisionDeps["allowedPaths"];
  /** 测试注入点；缺省调用真实 provisionSqliteProject */
  provisionSqlite?: typeof provisionSqliteProject;
  /** v0.29：测试注入点；缺省调用真实 provisionFolderProject */
  provisionFolder?: typeof provisionFolderProject;
}): Router {
  const router = Router();
  const provisionSqlite = deps.provisionSqlite ?? provisionSqliteProject;

  /**
   * v0.28 任务 2：把用户手填的 SQLite 文件路径加进全局白名单。
   *
   * 原则：白名单仍然 fail-closed，但「用户在界面上亲手填了这个路径」就是一次
   * 显式同意。所以这里只接受**已存在的普通文件**、只记**精确路径**（不记目录），
   * 且写进全局 config.json 的 allowedPaths。
   *
   * 写令牌与 Origin 校验由全局中间件负责，路由内不重复实现。
   */
  router.post("/api/connections/sqlite/allow-path", (req: Request, res: Response) => {
    const raw = (req.body as Record<string, unknown> | null | undefined)?.filePath;
    const filePath = typeof raw === "string" ? raw.trim() : "";
    if (!filePath) {
      res.status(400).json({
        error: { code: "INVALID_CONNECTION_INPUT", message: "缺少必填字段：filePath" },
        meta: { requestId: randomUUID() },
      });
      return;
    }

    const absolute = resolve(filePath);

    // 先 lstat 判断：符号链接指向目录时，stat 会「是目录」，但用户填的是链接本身，
    // 两种都要拒绝——白名单只收录真实存在的普通文件。
    let isRegularFile = false;
    try {
      const st = lstatSync(absolute);
      isRegularFile = st.isFile() || (st.isSymbolicLink() && statSync(absolute).isFile());
    } catch {
      res.status(404).json({
        error: {
          code: "SQLITE_FILE_NOT_FOUND",
          message: `数据库文件不存在：${absolute}`,
          details: { filePath: absolute },
        },
        meta: { requestId: randomUUID() },
      });
      return;
    }
    if (!isRegularFile) {
      res.status(400).json({
        error: {
          code: "INVALID_CONNECTION_INPUT",
          message: `不是一个文件：${absolute}（请填写 .db / .sqlite / .sqlite3 文件路径）`,
          details: { filePath: absolute },
        },
        meta: { requestId: randomUUID() },
      });
      return;
    }

    try {
      const globalConfigPath = join(deps.globalConfigDir, "config.json");
      const result = mergeAllowedPath(globalConfigPath, absolute);
      res.json({
        data: { filePath: absolute, added: result.added, allowedPathsCount: result.count },
        meta: { requestId: randomUUID() },
      });
    } catch (err) {
      if (err instanceof ProvisionError) {
        res.status(STATUS_BY_CODE[err.code] ?? 500).json({
          error: {
            code: err.code,
            message: redactCredentials(err.message),
            details: redactDetails(err.details),
          },
          meta: { requestId: randomUUID() },
        });
        return;
      }
      res.status(500).json({
        error: {
          code: "PROVISION_FAILED",
          message: sanitizeMessage(err instanceof Error ? err.message : "写入白名单失败"),
        },
        meta: { requestId: randomUUID() },
      });
    }
  });

  /**
   * v0.29：把用户手填的**文件夹**加进全局白名单（「添加本地文件夹项目」用）。
   *
   * 和 SQLite 那条同源同规则：只接受已存在的真实路径，用户亲手填了就是显式同意。
   * 区别是这里收的是目录——目录条目在 isPathAllowed 里代表「该目录及其子目录」，
   * 授权面比文件大，所以前端的文案必须写清「整台机器共享」。
   */
  router.post("/api/connections/folder/allow-path", (req: Request, res: Response) => {
    const raw = (req.body as Record<string, unknown> | null | undefined)?.folderPath;
    const folderPath = typeof raw === "string" ? raw.trim() : "";
    if (!folderPath) {
      res.status(400).json({
        error: { code: "INVALID_CONNECTION_INPUT", message: "缺少必填字段：folderPath" },
        meta: { requestId: randomUUID() },
      });
      return;
    }

    const absolute = resolve(folderPath);
    let isRealDirectory = false;
    try {
      const st = lstatSync(absolute);
      isRealDirectory = st.isDirectory() || (st.isSymbolicLink() && statSync(absolute).isDirectory());
    } catch {
      res.status(404).json({
        error: {
          code: "FOLDER_NOT_FOUND",
          message: `目录不存在：${absolute}`,
          details: { folderPath: absolute },
        },
        meta: { requestId: randomUUID() },
      });
      return;
    }
    if (!isRealDirectory) {
      res.status(400).json({
        error: {
          code: "INVALID_CONNECTION_INPUT",
          message: `不是一个文件夹：${absolute}`,
          details: { folderPath: absolute },
        },
        meta: { requestId: randomUUID() },
      });
      return;
    }

    try {
      const result = mergeAllowedPath(join(deps.globalConfigDir, "config.json"), absolute);
      res.json({
        data: { folderPath: absolute, added: result.added, allowedPathsCount: result.count },
        meta: { requestId: randomUUID() },
      });
    } catch (err) {
      res.status(500).json({
        error: {
          code: "PROVISION_FAILED",
          message: sanitizeMessage(err instanceof Error ? err.message : "写入白名单失败"),
        },
        meta: { requestId: randomUUID() },
      });
    }
  });

  router.post("/api/connections", async (req: Request, res: Response) => {
    const dialect = dialectOf(req.body);
    const input = pickProvisionInput(req.body);

    try {
      // v0.28：按 dialect 分发；MySQL 路径与 v0.26 完全一致
      const result =
        dialect === "sqlite"
          ? await provisionSqlite(pickSqliteProvisionInput(req.body), {
              globalConfigDir: deps.globalConfigDir,
              createEngine: deps.createEngine,
              projectsRoot: deps.projectsRoot,
              // v0.28 任务 2：每次请求重新读全局 config.json——用户刚通过
              // allow-path 授权的路径，重试时立刻生效，不必重启 Dashboard。
              allowedPaths: [
                ...(deps.allowedPaths ?? []),
                ...readAllowedPathsFromConfig(join(deps.globalConfigDir, "config.json")),
              ],
            })
          : dialect === "folder"
          ? await (deps.provisionFolder ?? provisionFolderProject)(
              {
                name: String((req.body as Record<string, unknown>)?.name ?? ""),
                folderPath: String((req.body as Record<string, unknown>)?.folderPath ?? ""),
              },
              {
                globalConfigDir: deps.globalConfigDir,
                createEngine: deps.createEngine,
                // 同 SQLite：每次重读全局白名单，folder/allow-path 授权立即可用
                allowedPaths: [
                  ...(deps.allowedPaths ?? []),
                  ...readAllowedPathsFromConfig(join(deps.globalConfigDir, "config.json")),
                ],
              },
            )
          : await provisionMysqlProject(input, {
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
