/**
 * v0.33 KC-1 / KC-2 — 口径中心路由
 *
 * GET  /api/calibers                              四类口径定义聚合（只读）
 * GET  /api/calibers/:id/impact?limit=20          影响面：用过该口径的答案
 * POST /api/calibers/:id/impact/replay            回放选中答案（写令牌）
 *
 * 回放是只读动作（只跑 SELECT），但会批量占用引擎，因此仍要写令牌。
 */

import { Router } from "express";
import type { Request, Response } from "express";
import { randomUUID } from "node:crypto";

import { scopeOf, fallbackScope } from "../middleware/project-context.js";
import type { DashboardDependencies } from "../server.js";
import { listCalibers, CALIBER_KIND_LABELS } from "../services/caliber-center.js";
import {
  listCaliberImpact,
  replayCaliberImpact,
  REPLAY_MAX_ITEMS,
  IMPACT_DEFAULT_LIMIT,
} from "../services/caliber-impact.js";
import { SecurityChecker } from "../../security.js";
import { loadConfig, toSecurityConfig } from "../../config.js";

function fail(res: Response, status: number, code: string, message: string): void {
  res.status(status).json({ error: { code, message }, meta: { requestId: randomUUID() } });
}

/** 口径 id 允许的形式：指标/已验证用 word 字符，字典用 `dict:表.列` */
const CALIBER_ID_RE = /^[\w:.-]{1,200}$/;

export function createCalibersRouter(deps: DashboardDependencies): Router {
  const router = Router();
  const scopeFor = (res: Response) => scopeOf(res, fallbackScope(deps));

  router.get("/api/calibers", (_req: Request, res: Response) => {
    try {
      const view = listCalibers(scopeFor(res).projectDir);
      res.json({
        data: { ...view, labels: CALIBER_KIND_LABELS },
        meta: { requestId: randomUUID() },
      });
    } catch (err) {
      res.status(500).json({
        error: {
          code: "CALIBERS_LIST_ERROR",
          message: err instanceof Error ? err.message : "获取口径列表失败",
        },
        meta: { requestId: randomUUID() },
      });
    }
  });

  router.get("/api/calibers/:id/impact", (req: Request, res: Response) => {
    const caliberId = String(req.params.id);
    if (!CALIBER_ID_RE.test(caliberId)) {
      fail(res, 400, "INVALID_CALIBER_ID", "口径 ID 不合法");
      return;
    }
    const parsed = Number(req.query.limit);
    const limit = Number.isFinite(parsed) && parsed > 0 ? parsed : IMPACT_DEFAULT_LIMIT;
    try {
      const items = listCaliberImpact(scopeFor(res).projectDir, caliberId, limit);
      res.json({ data: { caliberId, items }, meta: { requestId: randomUUID() } });
    } catch (err) {
      fail(res, 500, "IMPACT_ERROR", err instanceof Error ? err.message : "获取影响面失败");
    }
  });

  router.post("/api/calibers/:id/impact/replay", async (req: Request, res: Response) => {
    const caliberId = String(req.params.id);
    if (!CALIBER_ID_RE.test(caliberId)) {
      fail(res, 400, "INVALID_CALIBER_ID", "口径 ID 不合法");
      return;
    }
    const scope = scopeFor(res);
    if (!scope.engine) {
      fail(res, 503, "PROJECT_ENGINE_UNAVAILABLE", scope.degradedMessage ?? "该项目数据库暂不可用");
      return;
    }

    const body = (req.body ?? {}) as Record<string, unknown>;
    const ids = Array.isArray(body.provenanceIds)
      ? body.provenanceIds.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      : [];
    if (ids.length === 0) {
      fail(res, 400, "NO_PROVENANCE_IDS", "provenanceIds 不能为空");
      return;
    }
    if (ids.length > REPLAY_MAX_ITEMS) {
      fail(res, 400, "REPLAY_TOO_MANY", `一次最多回放 ${REPLAY_MAX_ITEMS} 条`);
      return;
    }

    try {
      const config = deps.runtimeConfig ?? loadConfig({ cwd: scope.cwd });
      const security =
        deps.security ?? new SecurityChecker(toSecurityConfig(loadConfig({ cwd: scope.cwd })));

      const results = await replayCaliberImpact({
        projectDir: scope.projectDir,
        caliberId,
        provenanceIds: ids,
        engine: scope.engine,
        security,
      });
      res.json({ data: { caliberId, results }, meta: { requestId: randomUUID() } });
    } catch (err) {
      fail(res, 500, "REPLAY_ERROR", err instanceof Error ? err.message : "回放失败");
    }
  });

  return router;
}
