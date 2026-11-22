/**
 * Dashboard — 数据集路由
 *
 * GET /api/datasets
 * GET /api/datasets/:table/preview?rows=50&catalog=<alias>&schema=<schema>
 * GET /api/datasets/:table/schema?catalog=...
 * GET /api/datasets/:table/stats?mode=auto&catalog=...
 * GET /api/datasets/:table/profile?catalog=...   （v0.10.2 数据体检常驻化）
 *
 * v0.27 远程表约定（D-5）：表名路径参数保持 `/^[\w-]+$/` 不变（这是安全边界），
 * 远程表通过 `?catalog=<alias>` 传，服务端用 listAttachedTables() 白名单校验后
 * 自行拼限定名。放过点号 = 让 URL 能表达跨 catalog 引用，爆炸半径太大。
 */

import { Router } from "express";
import type { Request, Response } from "express";
import { randomUUID } from "node:crypto";
import { createHash } from "node:crypto";
import { DatasetReader } from "../services/dataset-reader.js";
import { profileTable } from "../../hooks/data-profile.js";
import type { DashboardDependencies } from "../server.js";
import { PREVIEW_MAX_ROWS } from "../config.js";
import { normalizeSql } from "../../utils/sql-normalizer.js";
import { quoteSqlIdentifier } from "../../utils/sql.js";
import { TableCardStore } from "../../table-cards/store.js";
import { DictionaryStore } from "../services/dictionary-store.js";
import { createLogger } from "../../utils/logger.js";
import { scopeOf, fallbackScope } from "../middleware/project-context.js";
import type { ProjectScope } from "../services/project-scope.js";

const logger = createLogger("datasets");

export interface DatasetDependencies extends DashboardDependencies {
  /** @deprecated v0.18 起 engine 由请求作用域提供；保留此字段仅为兼容旧调用点 */
  engine: import("../../engine/duckdb.js").DuckDBEngine | null;
}

// 查询缓存，有效期5分钟
const queryCache = new Map<string, { data: unknown; expireAt: number }>();
const CACHE_TTL = 5 * 60 * 1000; // 5分钟

/**
 * 获取缓存 key（@internal 供隔离回归测试使用）
 *
 * v0.21 P0-1：key 显式带项目 id。两个项目有同名表时，preview/schema/stats
 * 不能共享缓存，否则切项目会显示另一个项目的数据。
 */
function getCacheKey(
  projectId: string,
  prefix: string,
  table: string,
  params: Record<string, string | number>,
): string {
  const str = JSON.stringify(params);
  return `${projectId}:${prefix}:${table}:${createHash("md5").update(str).digest("hex")}`;
}

/** 获取缓存数据 */
function getCache<T>(key: string): T | null {
  const cached = queryCache.get(key);
  if (!cached) return null;
  if (Date.now() > cached.expireAt) {
    queryCache.delete(key);
    return null;
  }
  return cached.data as T;
}

/**
 * 按项目 + 表名失效缓存条目（@internal 供隔离回归测试使用）
 *
 * key 格式为 `<projectId>:<prefix>:<table>:<hash>`；按分段比对而非字符串包含，
 * 避免表名互为子串时误删（`sales` 不应失效 `sales_detail` 的缓存），
 * 也避免删 A 项目的表清掉 B 项目的同名表缓存。
 */
function invalidateTableCache(projectId: string, table: string): number {
  let removed = 0;
  for (const key of Array.from(queryCache.keys())) {
    const parts = key.split(":");
    if (parts.length >= 4 && parts[0] === projectId && parts[2] === table) {
      queryCache.delete(key);
      removed++;
    }
  }
  return removed;
}

/** 设置缓存数据 */
function setCache(key: string, data: unknown): void {
  // 缓存超过100条时，清理最旧的条目
  if (queryCache.size >= 100) {
    const now = Date.now();
    for (const [k, v] of queryCache) {
      if (now > v.expireAt) {
        queryCache.delete(k);
      }
    }
    // 如果还是超过100条，删除最早的10条
    if (queryCache.size >= 100) {
      const keys = Array.from(queryCache.keys()).slice(0, 10);
      keys.forEach(k => queryCache.delete(k));
    }
  }
  queryCache.set(key, { data, expireAt: Date.now() + CACHE_TTL });
}

/** @internal 测试专用：跨项目缓存隔离回归 */
export const cacheTesting = {
  getCacheKey,
  invalidateTableCache,
  get: getCache,
  set: setCache,
};

/** v0.27：远程表解析结果 */
type RemoteTableResolution =
  | { ok: true; qualified: string; catalog: string; schema: string }
  | { ok: false; status: number; code: string; message: string };

export function createDatasetsRouter(deps: DatasetDependencies): Router {
  const router = Router();
  // v0.18: 请求级作用域；未挂载中间件时（单测直接挂 router）回落到构造期 deps
  const scopeFor = (res: Response) => scopeOf(res, fallbackScope(deps));

  /**
   * 解析 `?catalog=` / `?schema=`（v0.27 P1-3）
   *
   * 返回值里的 `qualified` 一律取自 `listAttachedTables()` 的**库侧结果**，
   * 不用请求里的字符串拼——这样进 SQL 的限定名永远不包含用户输入。
   */
  async function resolveRemoteTable(
    engine: NonNullable<ProjectScope["engine"]>,
    table: string,
    catalog: string,
    schema: string,
  ): Promise<RemoteTableResolution> {
    let attached: Array<{ catalog: string; schema: string; table: string; qualified: string }> = [];
    try {
      attached = await engine.listAttachedTables();
    } catch {
      attached = [];
    }
    const matches = attached.filter((a) => a.catalog === catalog && a.table === table);
    if (matches.length === 0) {
      return {
        ok: false,
        status: 404,
        code: "TABLE_NOT_FOUND",
        message: `表 ${catalog}.${table} 不存在（远程连接可能已断开）`,
      };
    }
    if (!schema) {
      if (matches.length > 1) {
        return {
          ok: false,
          status: 400,
          code: "AMBIGUOUS_TABLE",
          message: `表 ${table} 在 ${catalog} 下有多个 schema 同名，请带 schema 参数：${matches
            .map((m) => m.schema)
            .join(" / ")}`,
        };
      }
      const only = matches[0];
      return { ok: true, qualified: only.qualified, catalog: only.catalog, schema: only.schema };
    }
    const hit = matches.find((m) => m.schema === schema);
    if (!hit) {
      return {
        ok: false,
        status: 404,
        code: "TABLE_NOT_FOUND",
        message: `表 ${catalog}.${schema}.${table} 不存在`,
      };
    }
    return { ok: true, qualified: hit.qualified, catalog: hit.catalog, schema: hit.schema };
  }

  /** 统一的远程解析失败响应 */
  function sendResolutionError(res: Response, resolution: Extract<RemoteTableResolution, { ok: false }>) {
    res.status(resolution.status).json({
      error: { code: resolution.code, message: resolution.message },
      meta: { requestId: randomUUID() },
    });
  }

  /** 数据集列表 */
  router.get("/api/datasets", async (_req: Request, res: Response) => {
    const scope = scopeFor(res);
    // v0.18: engine 不可用（项目库被其它会话锁定）→ 503 并给出可读原因
    if (!scope.engine) {
      res.status(503).json({
        error: {
          code: "PROJECT_ENGINE_UNAVAILABLE",
          message: scope.degradedMessage ?? "该项目数据库暂不可用",
          degraded: scope.degraded,
        },
        meta: { requestId: randomUUID() },
      });
      return;
    }
    try {
      const datasets = await new DatasetReader(scope.engine).listDatasets();
      res.json({
        data: datasets,
        meta: { requestId: randomUUID() },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "获取数据集列表失败";
      res.status(500).json({
        error: { code: "DATASETS_LIST_ERROR", message: msg },
        meta: { requestId: randomUUID() },
      });
    }
  });

  /** 数据预览 */
  router.get("/api/datasets/:table/preview", async (req: Request, res: Response) => {
    const scope = scopeFor(res);
    const table = req.params.table as string;
    let rows = parseInt(req.query.rows as string, 10) || undefined;

    if (!/^[\w-]+$/.test(table)) {
      res.status(400).json({
        error: { code: "INVALID_TABLE_NAME", message: "无效的表名" },
        meta: { requestId: randomUUID() },
      });
      return;
    }

    if (rows !== undefined && (rows < 1 || rows > PREVIEW_MAX_ROWS)) {
      res.status(413).json({
        error: { code: "ROWS_LIMIT_EXCEEDED", message: `预览行数不能超过 ${PREVIEW_MAX_ROWS}` },
        meta: { requestId: randomUUID() },
      });
      return;
    }

    // v0.27：远程表走 catalog 参数，解析出的限定名取自引擎侧，不用请求字符串拼
    const catalog = typeof req.query.catalog === "string" ? req.query.catalog : "";
    const schemaParam = typeof req.query.schema === "string" ? req.query.schema : "";
    let target = table;
    if (catalog) {
      if (!scope.engine) {
        res.status(503).json({
          error: { code: "PROJECT_ENGINE_UNAVAILABLE", message: scope.degradedMessage ?? "DuckDB 引擎不可用", degraded: scope.degraded },
          meta: { requestId: randomUUID() },
        });
        return;
      }
      const resolution = await resolveRemoteTable(scope.engine, table, catalog, schemaParam);
      if (!resolution.ok) {
        sendResolutionError(res, resolution);
        return;
      }
      target = resolution.qualified;
    }

    try {
      const cacheKey = getCacheKey(scope.project.id, "preview", table, {
        table,
        rows: rows || 50,
        catalog,
        schema: schemaParam,
      });
      const cached = getCache(cacheKey);
      if (cached) {
        res.json({
          data: cached,
          meta: { requestId: randomUUID(), cached: true },
        });
        return;
      }

      const result = await new DatasetReader(scope.engine).preview(target, rows);
      setCache(cacheKey, result);
      res.json({
        data: result,
        meta: { requestId: randomUUID() },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "数据预览失败";
      const statusCode = msg.includes("不存在") ? 404 : 500;
      res.status(statusCode).json({
        error: { code: "DATASET_PREVIEW_ERROR", message: msg },
        meta: { requestId: randomUUID() },
      });
    }
  });

  /** 表 Schema */
  router.get("/api/datasets/:table/schema", async (req: Request, res: Response) => {
    const scope = scopeFor(res);
    const table = req.params.table as string;

    if (!/^[\w-]+$/.test(table)) {
      res.status(400).json({
        error: { code: "INVALID_TABLE_NAME", message: "无效的表名" },
        meta: { requestId: randomUUID() },
      });
      return;
    }

    const catalog = typeof req.query.catalog === "string" ? req.query.catalog : "";
    const schemaParam = typeof req.query.schema === "string" ? req.query.schema : "";
    let target = table;
    if (catalog) {
      if (!scope.engine) {
        res.status(503).json({
          error: { code: "PROJECT_ENGINE_UNAVAILABLE", message: scope.degradedMessage ?? "DuckDB 引擎不可用", degraded: scope.degraded },
          meta: { requestId: randomUUID() },
        });
        return;
      }
      const resolution = await resolveRemoteTable(scope.engine, table, catalog, schemaParam);
      if (!resolution.ok) {
        sendResolutionError(res, resolution);
        return;
      }
      target = resolution.qualified;
    }

    try {
      const cacheKey = getCacheKey(scope.project.id, "schema", table, { table, catalog, schema: schemaParam });
      const cached = getCache(cacheKey);
      if (cached) {
        res.json({
          data: cached,
          meta: { requestId: randomUUID(), cached: true },
        });
        return;
      }

      const schema = await new DatasetReader(scope.engine).getSchema(target);
      setCache(cacheKey, schema);
      res.json({
        data: schema,
        meta: { requestId: randomUUID() },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "获取 Schema 失败";
      const statusCode = msg.includes("不存在") ? 404 : 500;
      res.status(statusCode).json({
        error: { code: "DATASET_SCHEMA_ERROR", message: msg },
        meta: { requestId: randomUUID() },
      });
    }
  });

  /** 列统计 */
  router.get("/api/datasets/:table/stats", async (req: Request, res: Response) => {
    const scope = scopeFor(res);
    const table = req.params.table as string;
    const mode = (req.query.mode as string || "auto") as "auto" | "full" | "approximate" | "sample";

    if (!/^[\w-]+$/.test(table)) {
      res.status(400).json({
        error: { code: "INVALID_TABLE_NAME", message: "无效的表名" },
        meta: { requestId: randomUUID() },
      });
      return;
    }

    const catalog = typeof req.query.catalog === "string" ? req.query.catalog : "";
    const schemaParam = typeof req.query.schema === "string" ? req.query.schema : "";
    let target = table;
    if (catalog) {
      if (!scope.engine) {
        res.status(503).json({
          error: { code: "PROJECT_ENGINE_UNAVAILABLE", message: scope.degradedMessage ?? "DuckDB 引擎不可用", degraded: scope.degraded },
          meta: { requestId: randomUUID() },
        });
        return;
      }
      const resolution = await resolveRemoteTable(scope.engine, table, catalog, schemaParam);
      if (!resolution.ok) {
        sendResolutionError(res, resolution);
        return;
      }
      target = resolution.qualified;
    }

    try {
      const cacheKey = getCacheKey(scope.project.id, "stats", table, { table, mode, catalog, schema: schemaParam });
      const cached = getCache(cacheKey);
      if (cached) {
        res.json({
          data: cached,
          meta: { requestId: randomUUID(), cached: true },
        });
        return;
      }

      const result = await new DatasetReader(scope.engine).getStats(target, mode);
      setCache(cacheKey, result);
      res.json({
        data: result,
        meta: { requestId: randomUUID() },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "获取列统计失败";
      const statusCode = msg.includes("不存在") ? 404 : 500;
      res.status(statusCode).json({
        error: { code: "DATASET_STATS_ERROR", message: msg },
        meta: { requestId: randomUUID() },
      });
    }
  });

  /** 数据体检（v0.10.2 常驻化：任意选中表随时可取画像，不再限于上传后一次性展示） */
  router.get("/api/datasets/:table/profile", async (req: Request, res: Response) => {
    const scope = scopeFor(res);
    const table = req.params.table as string;

    if (!/^[\w-]+$/.test(table)) {
      res.status(400).json({
        error: { code: "INVALID_TABLE_NAME", message: "无效的表名" },
        meta: { requestId: randomUUID() },
      });
      return;
    }

    if (!scope.engine) {
      res.status(503).json({
        error: { code: "PROJECT_ENGINE_UNAVAILABLE", message: scope.degradedMessage ?? "DuckDB 引擎不可用", degraded: scope.degraded },
        meta: { requestId: randomUUID() },
      });
      return;
    }

    const catalog = typeof req.query.catalog === "string" ? req.query.catalog : "";
    const schemaParam = typeof req.query.schema === "string" ? req.query.schema : "";
    let target = table;
    if (catalog) {
      const resolution = await resolveRemoteTable(scope.engine, table, catalog, schemaParam);
      if (!resolution.ok) {
        sendResolutionError(res, resolution);
        return;
      }
      target = resolution.qualified;
    } else {
      const tables = await scope.engine.getTables();
      if (!tables.includes(table)) {
        res.status(404).json({
          error: { code: "TABLE_NOT_FOUND", message: `表 ${table} 不存在` },
          meta: { requestId: randomUUID() },
        });
        return;
      }
    }

    try {
      const profile = await profileTable(scope.engine, target);
      res.json({
        data: { profile },
        meta: { requestId: randomUUID() },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "数据体检失败";
      res.status(500).json({
        error: { code: "DATASET_PROFILE_ERROR", message: msg },
        meta: { requestId: randomUUID() },
      });
    }
  });

  /**
   * 删除表（DROP TABLE）
   *
   * **不可逆**：DuckDB 采用文件模式持久化，DROP 即从库文件移除，无回收站、无事务回滚。
   *
   * 防护链（由外到内）：
   * 1. writeTokenGuard —— 全局中间件，DELETE 属写方法，缺令牌 403
   * 2. 表名白名单正则 —— 与 GET 路由同一套
   * 3. 请求体必须携带 `confirm` 且等于表名 —— 挡误触与脚本误删
   * 4. 只允许删 engine.getTables() 可见的表 —— 该列表只含 main schema，
   *    ATTACH 进来的外部库表（SQLite 及未来的 MySQL/PostgreSQL）不在其中，
   *    因此**删不到外部库**，这是刻意保留的安全边界
   * 5. v0.27 D-6：远程表一律 fail-closed —— 即便有人手工拼出 `a.b` 或带上
   *    `?catalog=`，也直接 400 REMOTE_READ_ONLY。连接本身是 READ_ONLY，
   *    UI 不能给出「可删」的错觉。
   *
   * 级联清理：查询缓存 + 表卡片 + 字典条目，避免"表没了、资产还在"的孤儿态。
   * 清理单项失败不回滚 DROP（表已删，回滚反而更不一致），只记录日志并在响应中如实返回。
   *
   * **不删 .uploads/ 下的源文件**：表→源文件映射未持久化（load_data 不记录来源路径），
   * 反查不可靠，误删用户原始数据的风险高于收益。响应里提示用户自行处理。
   */
  router.delete("/api/datasets/:table", async (req: Request, res: Response) => {
    const scope = scopeFor(res);
    const table = req.params.table as string;

    // v0.27 D-6：先于正则判断——含点号或带 catalog 参数都明确指向远程表
    if (table.includes(".") || typeof req.query.catalog === "string") {
      res.status(400).json({
        error: { code: "REMOTE_READ_ONLY", message: "远程库表只读，不能在此删除" },
        meta: { requestId: randomUUID() },
      });
      return;
    }

    if (!/^[\w-]+$/.test(table)) {
      res.status(400).json({
        error: { code: "INVALID_TABLE_NAME", message: "无效的表名" },
        meta: { requestId: randomUUID() },
      });
      return;
    }

    const confirm = (req.body as { confirm?: unknown } | undefined)?.confirm;
    if (confirm !== table) {
      res.status(400).json({
        error: {
          code: "CONFIRM_REQUIRED",
          message: `删除表不可撤销，请求体需携带 confirm 字段且值等于表名 "${table}"`,
        },
        meta: { requestId: randomUUID() },
      });
      return;
    }

    if (!scope.engine) {
      res.status(503).json({
        error: { code: "PROJECT_ENGINE_UNAVAILABLE", message: scope.degradedMessage ?? "DuckDB 引擎不可用", degraded: scope.degraded },
        meta: { requestId: randomUUID() },
      });
      return;
    }

    try {
      const tables = await scope.engine.getTables();
      if (!tables.includes(table)) {
        res.status(404).json({
          error: { code: "TABLE_NOT_FOUND", message: `表 ${table} 不存在` },
          meta: { requestId: randomUUID() },
        });
        return;
      }

      // 1) 删表本体
      await scope.engine.exec(`DROP TABLE ${quoteSqlIdentifier(table)}`);

      // 2) 级联清理关联资产
      const cleaned: { queryCache: number; tableCard: boolean; dictionary: boolean } = {
        queryCache: 0,
        tableCard: false,
        dictionary: false,
      };

      cleaned.queryCache = invalidateTableCache(scope.project.id, table);

      try {
        cleaned.tableCard = new TableCardStore(scope.projectDir).remove(table);
      } catch (cardErr) {
        logger.debug(`清理表卡片失败 ${table}: ${cardErr instanceof Error ? cardErr.message : String(cardErr)}`);
      }

      try {
        // v0.21 P0-1：字典清理必须落在请求作用域的项目上。
        // 活跃项目复用运行时管理器（同一目录，且能同步内存缓存）；
        // 非活跃项目一律按 scope.projectDir 构造 store，避免删 A 表清掉 B 的字典。
        if (scope.isActive && deps.dictionaryManager) {
          cleaned.dictionary = deps.dictionaryManager.removeDictionary(table);
        } else {
          cleaned.dictionary = new DictionaryStore(scope.projectDir, scope.engine).remove(table);
        }
      } catch (dictErr) {
        logger.debug(`清理字典条目失败 ${table}: ${dictErr instanceof Error ? dictErr.message : String(dictErr)}`);
      }

      res.json({
        data: {
          table,
          dropped: true,
          cleaned,
          note: "表已从 DuckDB 中删除（不可撤销）。上传的源数据文件未被删除，如需清理请手动处理。",
        },
        meta: { requestId: randomUUID() },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "删除表失败";
      res.status(500).json({
        error: { code: "DATASET_DELETE_ERROR", message: msg },
        meta: { requestId: randomUUID() },
      });
    }
  });

  return router;
}
