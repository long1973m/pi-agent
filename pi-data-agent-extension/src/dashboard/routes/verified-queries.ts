/**
 * Dashboard — 已验证查询路由（v0.15 VQ-6；v0.23 W-2 增加入库）
 *
 * GET    /api/verified-queries            → { data: { verified }, meta }
 * POST   /api/verified-queries             从查询 Tab 入库（只读 SQL）
 * POST   /api/verified-queries/:id/toggle  启用/停用（body: { enabled }）
 * DELETE /api/verified-queries/:id         删除（= revoke）
 */

import { Router } from "express";
import type { Request, Response } from "express";
import { randomUUID } from "node:crypto";
import { VerifiedQueryStore } from "../services/verified-query-store.js";
import { computeVerifiedFingerprint } from "../../hooks/verified-queries.js";
import { extractSqlTableNames } from "../../hooks/l2-injection.js";
import { scopeOf, fallbackScope } from "../middleware/project-context.js";
import type { DashboardDependencies } from "../server.js";

export function createVerifiedQueriesRouter(deps: DashboardDependencies): Router {
  const router = Router();
  // v0.18: 请求级作用域；未挂载中间件时（单测直接挂 router）回落到构造期 deps
  const scopeFor = (res: Response) => scopeOf(res, fallbackScope(deps));

  /** 已验证查询列表 */
  router.get("/api/verified-queries", (_req: Request, res: Response) => {
    try {
      const verified = new VerifiedQueryStore(scopeFor(res).projectDir).list();
      res.json({
        data: {
          verified: verified.map((e) => ({
            id: e.id,
            question: e.question,
            questionVariants: e.questionVariants,
            sql: e.sql,
            datasets: e.datasets,
            metricIds: e.metricIds,
            note: e.note,
            verifiedBy: e.verifiedBy,
            verifiedAt: e.verifiedAt,
            enabled: e.enabled,
            hitCount: e.hitCount,
            lastUsedAt: e.lastUsedAt,
          })),
        },
        meta: { requestId: randomUUID() },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "获取已验证查询失败";
      res.status(500).json({ error: { code: "VERIFIED_QUERIES_LIST_ERROR", message: msg }, meta: { requestId: randomUUID() } });
    }
  });

  /**
   * v0.23 W-2：从查询 Tab 显式存入知识层。
   *
   * body: { question, sql, datasets?, note?, verifiedBy? }
   * 写令牌由全局中间件校验；SQL 再过一次只读安全链，防止绕过 /api/sql/run。
   */
  router.post("/api/verified-queries", async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const question = typeof body.question === "string" ? body.question.trim() : "";
    const sql = typeof body.sql === "string" ? body.sql.trim() : "";
    if (!question || !sql) {
      res.status(400).json({
        error: { code: "INVALID_VERIFIED_QUERY", message: "question 与 sql 不能为空" },
        meta: { requestId: randomUUID() },
      });
      return;
    }
    if (sql.length > 100_000) {
      res.status(400).json({
        error: { code: "SQL_TOO_LONG", message: "SQL 超过 100KB 上限" },
        meta: { requestId: randomUUID() },
      });
      return;
    }
    if (deps.security) {
      const check = deps.security.checkSql(sql);
      if (check.action !== "allow") {
        res.status(400).json({
          error: {
            code: "SQL_BLOCKED",
            message: check.reason ?? check.confirmMessage ?? "SQL 未通过只读安全校验",
          },
          meta: { requestId: randomUUID() },
        });
        return;
      }
    }
    const rawDatasets = Array.isArray(body.datasets)
      ? body.datasets.filter((item): item is string => typeof item === "string").slice(0, 50)
      : undefined;
    const note = typeof body.note === "string" ? body.note.slice(0, 500) : undefined;
    const verifiedBy = typeof body.verifiedBy === "string" ? body.verifiedBy.slice(0, 60) : undefined;

    try {
      const scope = scopeFor(res);
      const datasets = rawDatasets ?? extractSqlTableNames(sql);
      let schemaFingerprint: string | null = null;
      if (scope.engine && datasets.length > 0) {
        try {
          schemaFingerprint = await computeVerifiedFingerprint(
            (tableName) => scope.engine!.getSchema(tableName),
            datasets,
          );
        } catch {
          schemaFingerprint = null;
        }
      }

      const result = new VerifiedQueryStore(scope.projectDir).create({
        question,
        sql,
        datasets,
        note,
        verifiedBy,
        schemaFingerprint,
      });
      if (!result.ok) {
        res.status(400).json({
          error: { code: "VERIFIED_QUERY_REJECTED", message: result.error },
          meta: { requestId: randomUUID() },
        });
        return;
      }
      res.json({
        data: { id: result.id, updated: result.updated, datasets },
        meta: { requestId: randomUUID() },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "保存已验证查询失败";
      res.status(500).json({ error: { code: "VERIFIED_QUERY_CREATE_ERROR", message: msg }, meta: { requestId: randomUUID() } });
    }
  });

  /** 启用/停用 */
  router.post("/api/verified-queries/:id/toggle", (req: Request, res: Response) => {
    const id = req.params.id as string;
    const enabled = req.body?.enabled;
    if (typeof enabled !== "boolean") {
      res.status(400).json({ error: { code: "INVALID_TOGGLE", message: "enabled 必须为 boolean" }, meta: { requestId: randomUUID() } });
      return;
    }
    try {
      const ok = new VerifiedQueryStore(scopeFor(res).projectDir).toggle(id, enabled);
      if (!ok) {
        res.status(404).json({ error: { code: "VERIFIED_QUERY_NOT_FOUND", message: `已验证条目不存在: ${id}` }, meta: { requestId: randomUUID() } });
        return;
      }
      res.json({ data: { id, enabled }, meta: { requestId: randomUUID() } });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "更新已验证查询失败";
      res.status(500).json({ error: { code: "VERIFIED_QUERY_TOGGLE_ERROR", message: msg }, meta: { requestId: randomUUID() } });
    }
  });

  /** 删除（= revoke） */
  router.delete("/api/verified-queries/:id", (req: Request, res: Response) => {
    const id = req.params.id as string;
    try {
      const store = new VerifiedQueryStore(scopeFor(res).projectDir);
      // 先区分「条目不存在」与「存在但落盘失败」
      if (!store.list().some((entry) => entry.id === id)) {
        res.status(404).json({ error: { code: "VERIFIED_QUERY_NOT_FOUND", message: `已验证条目不存在: ${id}` }, meta: { requestId: randomUUID() } });
        return;
      }
      const ok = store.revoke(id);
      if (!ok) {
        res.status(500).json({ error: { code: "VERIFIED_QUERY_REVOKE_FAILED", message: "撤销已执行，但落盘失败，请检查磁盘权限后重试" }, meta: { requestId: randomUUID() } });
        return;
      }
      res.json({ data: { id, revoked: true }, meta: { requestId: randomUUID() } });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "删除已验证查询失败";
      res.status(500).json({ error: { code: "VERIFIED_QUERY_REVOKE_ERROR", message: msg }, meta: { requestId: randomUUID() } });
    }
  });

  return router;
}
