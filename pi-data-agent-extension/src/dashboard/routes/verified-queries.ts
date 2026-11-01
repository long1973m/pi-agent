/**
 * Dashboard — 已验证查询路由（v0.15 VQ-6）
 *
 * GET    /api/verified-queries            → { data: { verified }, meta }
 * POST   /api/verified-queries/:id/toggle  启用/停用（body: { enabled }）
 * DELETE /api/verified-queries/:id         删除（= revoke）
 */

import { Router } from "express";
import type { Request, Response } from "express";
import { randomUUID } from "node:crypto";
import { VerifiedQueryStore } from "../services/verified-query-store.js";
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
