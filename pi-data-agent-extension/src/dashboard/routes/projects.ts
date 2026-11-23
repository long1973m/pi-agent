/**
 * v0.18 PJ-5 — 项目路由
 *
 * GET    /api/projects                  项目列表（默认过滤死条目，含活跃标记）
 * GET    /api/projects/:id              单项目基本情况
 * GET    /api/projects/:id/structure    结构树（schema → tables → columns）
 * POST   /api/projects/register         注册新项目
 * DELETE /api/projects/:id              移除项目（只删注册记录）
 * POST   /api/projects/prune            清理目录已消失的条目（先备份）
 *
 * 全部只读聚合，单块失败降级为 null。密码永不进响应。
 */

import { Router } from "express";
import type { Request, Response } from "express";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { writeTokenGuard } from "../middleware/write-token.js";
import { ProjectRegistry, makeProjectId, type ProjectKind, type ProjectSource } from "../services/project-registry.js";
import { ConnectionConfigStore, passwordStorageEnabled } from "../services/connection-config-store.js";
import type { ProjectEnginePool } from "../services/project-scope.js";
import { withProjectEngine } from "../services/project-scope.js";
import { sanitizeMessage } from "../middleware/error-handler.js";
import { isPathAllowed } from "../services/path-allowlist.js";
import { ProjectLaunchError, launchProjectDashboard } from "../services/project-launcher.js";
import type { DuckDBEngine } from "../../engine/duckdb.js";
import { DASHBOARD_QUERY_TIMEOUT_MS } from "../config.js";

/**
 * 结构树里远程表的 COUNT(*) 超时。
 *
 * 远程 COUNT 是真扫远端（DuckDB→MySQL 网络往返 + 远端执行），不能按本地 IO 的
 * 30s 预算算；拿不到就降级为行数未知，不拖住整个结构树请求。
 */
const REMOTE_STRUCTURE_COUNT_TIMEOUT_MS = 8000;

export interface ProjectRouterDeps {
  registry: ProjectRegistry;
  pool: ProjectEnginePool;
  activeProjectId: string;
  /** 允许注册的路径白名单（与 config.allowedPaths 同源） */
  allowedPaths: string[];
  /** v0.29：测试注入点；缺省调用真实 launchProjectDashboard */
  launchProject?: typeof launchProjectDashboard;
}

/** 结构树节点 */
export interface StructureSchema {
  schema: string;
  kind: "local" | "remote";
  tables: Array<{
    name: string;
    rowCount: number;
    columnCount: number;
    columns: Array<{ name: string; type: string }>;
  }>;
}

export function createProjectsRouter(deps: ProjectRouterDeps): Router {
  const router = Router();
  const { registry, pool, activeProjectId, allowedPaths } = deps;

  /** 项目列表：默认只给「目录还在」的条目 + 活跃项目 */
  router.get("/api/projects", (req: Request, res: Response) => {
    try {
      const includeDead = String(req.query?.include ?? "") === "dead";
      const all = registry.list();
      const views = all.map((p) => viewOf(p, activeProjectId));
      const alive = views.filter((v) => v.pathExists || v.isActive);
      const visible = includeDead ? views : alive;
      res.json({
        data: {
          projects: visible,
          activeProjectId,
          revision: registry.revision(),
          // 死条目数按「不在返回列表里」计算，带 include=dead 时前端也能知道该清理多少
          deadCount: views.length - alive.length,
          passwordStorageEnabled: passwordStorageEnabled(),
        },
        meta: { requestId: randomUUID() },
      });
    } catch (err) {
      res.status(500).json({
        error: { code: "PROJECTS_LIST_ERROR", message: errMsg(err, "获取项目列表失败") },
        meta: { requestId: randomUUID() },
      });
    }
  });

  /** 单项目基本情况 */
  router.get("/api/projects/:id", async (req: Request, res: Response) => {
    const project = registry.get(req.params.id as string);
    if (!project) {
      res.status(404).json({
        error: { code: "PROJECT_NOT_FOUND", message: "项目不存在" },
        meta: { requestId: randomUUID() },
      });
      return;
    }

    const dbPath = join(project.projectDir, "session.duckdb");
    const connStore = new ConnectionConfigStore(project.projectDir);
    const conn = connStore.read();

    // 体积与更新时间（文件可能不存在，都降级为 null）
    let dbSizeBytes: number | null = null;
    let dbUpdatedAt: string | null = null;
    try {
      if (existsSync(dbPath)) {
        const st = statSync(dbPath);
        dbSizeBytes = st.size;
        dbUpdatedAt = st.mtime.toISOString();
      }
    } catch { /* 降级 */ }

    // 资产计数（读 JSON，不需要 engine）
    const assets = countAssets(project.projectDir);

    // 表数与连接状态需要 engine；withProjectEngine 保证请求结束归还池引用
    let tableCount: number | null = null;
    const acquired = await withProjectEngine(pool, project, async (acq) => {
      if (acq.engine) {
        try {
          // v0.27：本地表 + ATTACH 远程表一起算。MySQL 项目的 main 通常是空的，
          // 只数 getTables() 会让「连上库却显示 0 张表」的老问题重现。
          const tables = await acq.engine.getTables();
          let remote = 0;
          try {
            remote = (await acq.engine.listAttachedTables()).length;
          } catch {
            // 远程库掉线只影响这一个数，不当作整体失败
            remote = 0;
          }
          tableCount = tables.length + remote;
        } catch { /* 降级 */ }
      }
      return acq;
    });

    res.json({
      data: {
        ...viewOf(project, activeProjectId),
        dbSizeBytes,
        dbUpdatedAt,
        tableCount,
        assets,
        connection: conn
          ? { kind: conn.kind, source: conn.source, savedAt: conn.savedAt, hasPassword: connStore.hasPassword() }
          : null,
        engineAvailable: Boolean(acquired.engine),
        degraded: acquired.degraded ?? null,
        degradedMessage: acquired.degradedMessage ?? null,
      },
      meta: { requestId: randomUUID() },
    });
  });

  /** 结构树：本地 main + 各远程 ATTACH schema */
  router.get("/api/projects/:id/structure", async (req: Request, res: Response) => {
    const project = registry.get(req.params.id as string);
    if (!project) {
      res.status(404).json({
        error: { code: "PROJECT_NOT_FOUND", message: "项目不存在" },
        meta: { requestId: randomUUID() },
      });
      return;
    }

    // v0.21 P0-2：结构树读路径必须在 finally 归还池引用，否则 engine 永不关闭
    try {
      const outcome = await withProjectEngine(pool, project, async (acquired) => {
        if (!acquired.engine) {
          return {
            ok: false as const,
            degraded: acquired.degraded,
            degradedMessage: acquired.degradedMessage,
          };
        }
        return {
          ok: true as const,
          schemas: await buildStructure(acquired.engine, project.id === activeProjectId),
        };
      });

      if (!outcome.ok) {
        res.status(503).json({
          error: {
            code: "PROJECT_ENGINE_UNAVAILABLE",
            message: outcome.degradedMessage ?? "该项目数据库暂不可用",
            degraded: outcome.degraded,
          },
          meta: { requestId: randomUUID() },
        });
        return;
      }

      res.json({ data: { schemas: outcome.schemas }, meta: { requestId: randomUUID() } });
    } catch (err) {
      res.status(500).json({
        error: { code: "PROJECT_STRUCTURE_ERROR", message: errMsg(err, "获取结构失败") },
        meta: { requestId: randomUUID() },
      });
    }
  });

  /** 注册项目（写令牌） */
  router.post("/api/projects/register", writeTokenGuard, (req: Request, res: Response) => {
    const { cwd, name, kind, source } = req.body as {
      cwd?: string;
      name?: string;
      kind?: ProjectKind;
      source?: ProjectSource;
    };

    if (!cwd || typeof cwd !== "string") {
      res.status(400).json({
        error: { code: "INVALID_CWD", message: "缺少项目工作目录 cwd" },
        meta: { requestId: randomUUID() },
      });
      return;
    }

    // 白名单校验：先 resolve（消除 .. / 相对路径）再比较，只允许注册 allowedPaths 内的目录
    const resolvedCwd = resolve(cwd);
    const projectDir = join(resolvedCwd, ".pi-data-agent");
    if (!isPathAllowed(resolvedCwd, allowedPaths)) {
      res.status(403).json({
        error: {
          code: "PATH_NOT_ALLOWED",
          message: `目录不在白名单内：${resolvedCwd}。请先在配置的 allowedPaths 中加入该路径。`,
        },
        meta: { requestId: randomUUID() },
      });
      return;
    }

    try {
      const record = registry.upsert({
        projectDir,
        cwd: resolvedCwd,
        name,
        kind: kind ?? "local",
        source,
      });
      res.json({ data: viewOf(record, activeProjectId), meta: { requestId: randomUUID() } });
    } catch (err) {
      res.status(500).json({
        error: { code: "PROJECT_REGISTER_ERROR", message: errMsg(err, "注册项目失败") },
        meta: { requestId: randomUUID() },
      });
    }
  });

  /**
   * 移除项目（写令牌由全局中间件负责）。
   *
   * 只调 registry.remove()：不删目录、不删 session.duckdb、不删任何文件（D-3）。
   * 活跃项目拒绝移除——它是当前会话的上下文，删了 Dashboard 就失去了「我在哪」。
   */
  router.delete("/api/projects/:id", (req: Request, res: Response) => {
    const id = String(req.params.id ?? "");
    const project = registry.get(id);
    if (!project) {
      res.status(404).json({
        error: { code: "PROJECT_NOT_FOUND", message: "项目不存在" },
        meta: { requestId: randomUUID() },
      });
      return;
    }
    if (id === activeProjectId) {
      res.status(400).json({
        error: { code: "CANNOT_REMOVE_ACTIVE", message: "不能移除当前对话所在的项目" },
        meta: { requestId: randomUUID() },
      });
      return;
    }

    try {
      const removed = registry.remove(id);
      if (!removed) {
        res.status(404).json({
          error: { code: "PROJECT_NOT_FOUND", message: "项目不存在" },
          meta: { requestId: randomUUID() },
        });
        return;
      }
      res.json({
        // remaining 只数「仍然存在」的项目：注册表里的死条目不算可见项目
        data: { removed: id, remaining: registry.list().filter((p) => existsSync(p.cwd)).length },
        meta: { requestId: randomUUID() },
      });
    } catch (err) {
      res.status(500).json({
        error: { code: "PROJECT_REMOVE_ERROR", message: errMsg(err, "移除项目失败") },
        meta: { requestId: randomUUID() },
      });
    }
  });

  /**
   * 清理失效项目（写令牌由全局中间件负责）。
   *
   * 先备份再删——注册表是索引不是数据，但批量操作的后悔成本远高于一次 copyFileSync。
   */
  router.post("/api/projects/prune", (_req: Request, res: Response) => {
    try {
      let backup = "";
      try {
        backup = registry.backupSnapshot("pre-prune");
      } catch (err) {
        // 备份失败就不清理：宁可留着脏数据，也不要制造「无法回滚的批量删除」
        res.status(500).json({
          error: { code: "PRUNE_BACKUP_FAILED", message: errMsg(err, "备份注册表失败，已中止清理") },
          meta: { requestId: randomUUID() },
        });
        return;
      }

      const { removed, kept } = registry.pruneDead([activeProjectId]);
      res.json({
        data: {
          removed: removed.length,
          kept,
          // 响应体不随脏数据条数膨胀
          removedIds: removed.slice(0, 50),
          backup,
        },
        meta: { requestId: randomUUID() },
      });
    } catch (err) {
      res.status(500).json({
        error: { code: "PROJECT_PRUNE_ERROR", message: errMsg(err, "清理失效项目失败") },
        meta: { requestId: randomUUID() },
      });
    }
  });

  /**
   * v0.29：在指定项目里打开面板（写令牌）。
   *
   * 面板的对话绑定在启动时的项目上，切浏览项目跨不过去，所以这里为该注册项目
   * 起一个独立的面板进程，返回地址由前端跳转。
   *
   * 两条前置条件必须按顺序做，否则新进程会启动失败：
   * 1. 目录还在（注册表可能有死条目）
   * 2. 先放掉本进程持有该项目的 DuckDB 句柄——DuckDB 是单写者
   *
   * 路径只取自注册表；请求体里没有、也不会接受任何路径。
   */
  router.post("/api/projects/:id/launch", writeTokenGuard, async (req: Request, res: Response) => {
    const id = String(req.params.id ?? "");
    const project = registry.get(id);
    if (!project) {
      res.status(404).json({
        error: { code: "PROJECT_NOT_FOUND", message: "项目不存在" },
        meta: { requestId: randomUUID() },
      });
      return;
    }
    if (!existsSync(project.cwd)) {
      res.status(409).json({
        error: {
          code: "PROJECT_DIR_MISSING",
          message: `项目目录已不存在：${project.cwd}`,
          details: { cwd: project.cwd },
        },
        meta: { requestId: randomUUID() },
      });
      return;
    }

    try {
      // 必须等关闭完成：新进程抢锁时若旧句柄还在，会直接失败
      await pool.closeProject(project.id);
      const launched = await (deps.launchProject ?? launchProjectDashboard)(project);
      res.json({ data: launched, meta: { requestId: randomUUID() } });
    } catch (err) {
      if (err instanceof ProjectLaunchError) {
        res.status(503).json({
          error: { code: err.code, message: err.message },
          meta: { requestId: randomUUID() },
        });
        return;
      }
      res.status(500).json({
        error: { code: "PROJECT_LAUNCH_ERROR", message: errMsg(err, "启动项目面板失败") },
        meta: { requestId: randomUUID() },
      });
    }
  });

  return router;
}

/** 注册表记录 → 前端视图（附加活跃标记与密码状态） */
function viewOf(p: ReturnType<ProjectRegistry["list"]>[number], activeId: string) {
  const pathExists = existsSync(p.cwd);
  const base = {
    id: p.id,
    name: p.name,
    cwd: p.cwd,
    kind: p.kind,
    source: p.source ?? null,
    createdAt: p.createdAt,
    lastOpenedAt: p.lastOpenedAt,
    isActive: p.id === activeId,
    pathExists,
  };

  // 死条目短路：目录都没了，再去构造 ConnectionConfigStore 只是多两次无意义的 stat。
  // 333 条历史脏数据就是 666 次 syscall，列表接口会被拖慢。
  if (!pathExists) {
    return { ...base, hasSavedPassword: false, dbExists: false };
  }

  const conn = new ConnectionConfigStore(p.projectDir);
  return {
    ...base,
    hasSavedPassword: conn.hasPassword(),
    dbExists: existsSync(join(p.projectDir, "session.duckdb")),
  };
}

/** 读取项目内各资产计数（全部读 JSON，失败降级为 null） */
function countAssets(projectDir: string) {
  const revisionedArr = (v: unknown): unknown[] => {
    if (v && typeof v === "object" && Array.isArray((v as { data?: unknown[] }).data)) {
      return (v as { data: unknown[] }).data;
    }
    return Array.isArray(v) ? v : [];
  };

  /** 读 JSON 文件并按 pick 取数组；文件不存在 → 0，解析失败 → null */
  const countJsonArray = (relPath: string, pick?: (v: unknown) => unknown[]): number | null => {
    const path = join(projectDir, relPath);
    if (!existsSync(path)) return 0;
    try {
      const parsed = JSON.parse(readFileSync(path, "utf-8")) as unknown;
      return (pick ? pick(parsed) : revisionedArr(parsed)).length;
    } catch {
      return null;
    }
  };

  return {
    dictionaries: countJsonArray("data-dictionary.json"),
    metrics: countJsonArray("metrics.json"),
    verifiedQueries: countJsonArray("verified-queries.json"),
    tableCards: countJsonArray("table-cards.json"),
    sqlHistory: countJsonArray("query-memory.json", (v) => {
      const entries = (v as { data?: { entries?: unknown[] } })?.data?.entries;
      return Array.isArray(entries) ? entries : [];
    }),
    reports: countFiles(join(projectDir, "reports"), /\.html$/),
    scheduledTasks: countJsonArray("scheduler/tasks.json"),
  };
}

function countFiles(dir: string, pattern: RegExp): number | null {
  if (!existsSync(dir)) return 0;
  try {
    return readdirSync(dir).filter((f) => pattern.test(f)).length;
  } catch {
    return null;
  }
}

/**
 * 构建结构树。
 *
 * 本地表来自 main（table_catalog = current_database）；
 * 远程表来自各 ATTACH 进来的 alias schema。行数逐表 COUNT（表多时会慢，
 * 因此上限 200 张，超出部分 rowCount 返回 -1 表示未统计）。
 */
async function buildStructure(engine: DuckDBEngine, isActive: boolean): Promise<StructureSchema[]> {
  const MAX_COUNT_TABLES = 200;

  // 0. 当前连接自身的库名（DuckDB 用文件名作 database_name，不是 'main'）
  let ownDatabase = "main";
  try {
    const own = await engine.query("SELECT current_database()", DASHBOARD_QUERY_TIMEOUT_MS);
    ownDatabase = String(own.rows[0]?.[0] ?? "main");
  } catch { /* 降级用 main */ }

  // 1. 列出所有 schema（本地库 + 远程 alias）
  const dbRow = await engine.query(
    `SELECT database_name, type FROM duckdb_databases() ` +
    `WHERE NOT internal AND database_name <> 'system' AND database_name <> 'temp' ` +
    `ORDER BY database_name`,
    DASHBOARD_QUERY_TIMEOUT_MS,
  );
  const databases = dbRow.rows.map((r) => ({
    schema: String(r[0]),
    type: String(r[1] ?? ""),
  }));

  const result: StructureSchema[] = [];
  let counted = 0;

  for (const db of databases) {
    const escaped = db.schema.replace(/'/g, "''");
    let tableNames: string[] = [];
    try {
      const t = await engine.query(
        `SELECT table_name FROM information_schema.tables ` +
        `WHERE table_catalog = '${escaped}' AND table_schema NOT IN ('information_schema','pg_catalog') ` +
        `ORDER BY table_name`,
        DASHBOARD_QUERY_TIMEOUT_MS,
      );
      tableNames = t.rows.map((r) => String(r[0]));
    } catch {
      tableNames = [];
    }

    // 本地库判定：DuckDB 用文件名作 database_name，与 current_database() 一致即为本地
    const kind: StructureSchema["kind"] = db.schema === ownDatabase ? "local" : "remote";
    const tables: StructureSchema["tables"] = [];

    for (const name of tableNames) {
      let columnCount = -1;
      let columns: Array<{ name: string; type: string }> = [];
      try {
        const cols = await engine.query(
          `SELECT column_name, data_type FROM information_schema.columns ` +
          `WHERE table_catalog = '${escaped}' AND table_name = '${name.replace(/'/g, "''")}' ` +
          `ORDER BY ordinal_position`,
          DASHBOARD_QUERY_TIMEOUT_MS,
        );
        columns = cols.rows.map((r) => ({ name: String(r[0]), type: String(r[1]) }));
        columnCount = columns.length;
      } catch { /* 降级 */ }

      let rowCount = -1;
      if (counted < MAX_COUNT_TABLES) {
        counted++;
        try {
          const ref = kind === "local" ? `"${name.replace(/"/g, '""')}"` : `"${db.schema.replace(/"/g, '""')}"."${name.replace(/"/g, '""')}"`;
          const c = await engine.query(
            `SELECT COUNT(*) FROM ${ref}`,
            kind === "remote" ? REMOTE_STRUCTURE_COUNT_TIMEOUT_MS : DASHBOARD_QUERY_TIMEOUT_MS,
          );
          rowCount = Number(c.rows[0]?.[0] ?? -1);
        } catch { /* 降级 */ }
      }

      tables.push({ name, rowCount, columnCount, columns });
    }

    result.push({ schema: db.schema, kind, tables });
  }

  return result;
}

function errMsg(err: unknown, fallback: string): string {
  return sanitizeMessage(err instanceof Error ? err.message : fallback);
}
