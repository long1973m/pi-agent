/**
 * v0.23 W-1 — 只读 SQL Runner
 *
 * POST /api/sql/run
 *
 * 安全链（全部满足才执行）：
 * - writeToken（路由中间件）
 * - security.checkSql 无 block
 * - security.isReadOnly 为 true
 * - validateWrappableSql 通过（单语句、括号配平）
 * - 超时 + 行数/字节上限
 *
 * 返回结果 + provenanceId（Trust 开启时）。
 */

import { Router } from "express";
import type { Request, Response } from "express";
import { randomUUID } from "node:crypto";
import { writeTokenGuard } from "../middleware/write-token.js";
import { scopeOf, fallbackScope } from "../middleware/project-context.js";
import type { ProjectScope } from "../services/project-scope.js";
import type { DashboardDependencies } from "../server.js";
import { SecurityChecker, validateWrappableSql } from "../../security.js";
import { loadConfig, toSecurityConfig } from "../../config.js";
import { extractSqlTableNames } from "../../hooks/l2-injection.js";
import { listDefaultCalibers } from "../../metrics/default-calibers.js";
import { knownAliasesOf } from "../services/connection-config-store.js";
import {
  ProvenanceStore,
  isTrustPipelineEnabled,
  resolveAnalysisContext,
  runDeterministicChecks,
  buildAnswerCard,
  summarizeResult,
  type AnswerCard,
} from "../../trust/index.js";

const MAX_SQL_LENGTH = 20_000;
const DEFAULT_MAX_ROWS = 5_000;
const MAX_MAX_ROWS = 5_000;

export interface SqlRunParams {
  sql: string;
  maxRows?: number;
}

export interface SqlRunSuccess {
  ok: true;
  columns: Array<{ name: string; type: string }>;
  rows: unknown[][];
  rowCount: number;
  totalRowCount: number;
  truncated: boolean;
  durationMs: number;
  provenanceId?: string;
  /** v0.31 AC-2：与 query_data 同源的答案卡 */
  answerCard?: AnswerCard;
}

export interface SqlRunFailure {
  ok: false;
  status: number;
  code: string;
  message: string;
}

export type SqlRunOutcome = SqlRunSuccess | SqlRunFailure;

/**
 * 执行只读 SQL（从路由抽出便于单测）。
 */
export async function runReadOnlySql(
  scope: ProjectScope,
  deps: DashboardDependencies,
  params: SqlRunParams,
): Promise<SqlRunOutcome> {
  if (!scope.engine) {
    return {
      ok: false,
      status: 503,
      code: "PROJECT_ENGINE_UNAVAILABLE",
      message: scope.degradedMessage ?? "该项目数据库暂不可用",
    };
  }

  const sql = typeof params.sql === "string" ? params.sql.trim() : "";
  if (!sql) {
    return { ok: false, status: 400, code: "EMPTY_SQL", message: "sql 不能为空" };
  }
  if (sql.length > MAX_SQL_LENGTH) {
    return {
      ok: false,
      status: 400,
      code: "SQL_TOO_LONG",
      message: `SQL 长度超过上限 ${MAX_SQL_LENGTH} 字符`,
    };
  }

  const config = deps.runtimeConfig ?? loadConfig({ cwd: scope.cwd });
  const security =
    deps.security ?? new SecurityChecker(toSecurityConfig(loadConfig({ cwd: scope.cwd })));

  const sqlCheck = security.checkSql(sql);
  if (sqlCheck.action === "block") {
    return { ok: false, status: 400, code: "SQL_BLOCKED", message: sqlCheck.reason ?? "SQL 被安全层拒绝" };
  }
  if (!security.isReadOnly(sql)) {
    return {
      ok: false,
      status: 400,
      code: "READ_ONLY_ONLY",
      message: "SQL Runner 只允许只读查询（SELECT/DESCRIBE/SHOW/PRAGMA/EXPLAIN）",
    };
  }
  const structureError = validateWrappableSql(sql);
  if (structureError) {
    return { ok: false, status: 400, code: "UNSAFE_SQL_STRUCTURE", message: structureError };
  }

  const requested = params.maxRows === undefined ? DEFAULT_MAX_ROWS : Number(params.maxRows);
  if (!Number.isFinite(requested) || requested < 1) {
    return { ok: false, status: 400, code: "INVALID_MAX_ROWS", message: "maxRows 必须是正整数" };
  }
  const maxRows = Math.min(MAX_MAX_ROWS, Math.floor(requested));

  try {
    const result = await scope.engine.query(sql, config.localQueryTimeoutMs, {
      maxRows,
      maxBytes: config.maxResultBytes,
    });

    let provenanceId: string | undefined;
    let answerCard: AnswerCard | undefined;
    if (isTrustPipelineEnabled()) {
      // v0.31 AC-2：SQL Runner 不再硬编码 kind:"model" + checks:[]，
      // 与 query_data 走同一套解析与确定性检查。任何一步失败都降级为模型口径，
      // 绝不因为「解析不出可信上下文」而拒绝执行用户 SQL。
      try {
        const tables = extractSqlTableNames(sql);
        let defaultCalibers: ReturnType<typeof listDefaultCalibers> = [];
        try {
          defaultCalibers = listDefaultCalibers(scope.projectDir);
        } catch {
          defaultCalibers = [];
        }
        const dictionary = (() => {
          try {
            const mgr = deps.dictionaryManager;
            return mgr ? new Map(mgr.getAllDictionaries().map((e) => [e.tableName, e])) : undefined;
          } catch {
            return undefined;
          }
        })();

        const trust = await resolveAnalysisContext(
          { intent: sql.slice(0, 500), sql, tables, executedBy: "sql_runner" },
          // verifiedQueries 在 dashboard 侧没有实例，传 null → 降级为模型口径
          { verifiedQueries: null, defaultCalibers, dictionary },
        );

        const checks = await runDeterministicChecks({
          context: trust,
          result: {
            columns: result.columns,
            rows: result.rows,
            totalRowCount: result.totalRowCount,
            truncated: result.returnedRowCount < result.totalRowCount,
          },
        });

        const provenance = new ProvenanceStore(scope.projectDir).record({
          executedBy: "sql_runner",
          intent: sql.slice(0, 500),
          sql,
          tables,
          calibers: trust.calibers,
          checks,
          rowCount: result.totalRowCount,
          durationMs: result.executionTimeMs,
          resultSummary: summarizeResult({
            columns: result.columns,
            rows: result.rows,
            totalRowCount: result.totalRowCount,
            truncated: result.returnedRowCount < result.totalRowCount,
          }),
        });
        provenanceId = provenance.id;

        try {
          answerCard = buildAnswerCard({
            context: trust,
            sql,
            question: sql.slice(0, 500),
            result: {
              columns: result.columns,
              rows: result.rows,
              totalRowCount: result.totalRowCount,
              truncated: result.returnedRowCount < result.totalRowCount,
            },
            checks,
            outlet: "sql_runner",
            provenanceId,
            knownAliases: knownAliasesOf(scope.projectDir),
          });
        } catch {
          // 卡片构造失败不影响 SQL 结果
        }
      } catch {
        // provenance / 解析失败不影响查询结果
      }
    }

    return {
      ok: true,
      columns: result.columns.map((column) => ({ name: column.name, type: column.type })),
      rows: result.rows,
      rowCount: result.returnedRowCount,
      totalRowCount: result.totalRowCount,
      truncated: result.truncated,
      durationMs: result.executionTimeMs ?? 0,
      provenanceId,
      answerCard,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      status: /timed out/i.test(message) ? 408 : 500,
      code: /timed out/i.test(message) ? "QUERY_TIMEOUT" : "SQL_RUN_FAILED",
      message,
    };
  }
}

export function createSqlRunnerRouter(deps: DashboardDependencies): Router {
  const router = Router();

  router.post("/api/sql/run", writeTokenGuard, async (req: Request, res: Response) => {
    const scope = scopeOf(res, fallbackScope(deps));
    const body = (req.body ?? {}) as SqlRunParams;
    const outcome = await runReadOnlySql(scope, deps, body);

    if (!outcome.ok) {
      res.status(outcome.status).json({
        error: { code: outcome.code, message: outcome.message },
        meta: { requestId: randomUUID() },
      });
      return;
    }

    res.json({
      data: {
        columns: outcome.columns,
        rows: outcome.rows,
        rowCount: outcome.rowCount,
        totalRowCount: outcome.totalRowCount,
        truncated: outcome.truncated,
        durationMs: outcome.durationMs,
        provenanceId: outcome.provenanceId ?? null,
        answerCard: outcome.answerCard ?? null,
      },
      meta: { requestId: randomUUID() },
    });
  });

  return router;
}
