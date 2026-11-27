/**
 * v0.20 — 探索路由
 *
 * GET  /api/explore/status          状态（生成中 / pending / 产物 revision）
 * GET  /api/explore/relations       关系 + Mermaid 文本
 * POST /api/explore/relations/regenerate   只重算关系（不调 LLM）
 * POST /api/explore/relations/feedback     确认 / 删除一条关系
 * POST /api/explore/cancel          取消进行中的生成
 * GET  /api/dashboard               看板卡片（不含数据）
 * GET  /api/dashboard/cards/:id/data       按需执行卡片 SQL
 * POST /api/dashboard/regenerate    重新生成看板（后台）
 * POST /api/dashboard/cards         从查询 Tab 固定一张卡片（v0.23 W-2）
 * PATCH  /api/dashboard/cards/:id   编辑卡片（会重新校验）
 * DELETE /api/dashboard/cards/:id   删除卡片
 *
 * 全部按当前项目作用域（X-Project-Id）读写，engine 来自项目池。
 */

import { Router } from "express";
import type { Request, Response } from "express";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

import { scopeOf, fallbackScope } from "../middleware/project-context.js";
import type { DashboardDependencies } from "../server.js";
import { getExploreService, ExploreError } from "../../exploration/service.js";
import type { CardPatch } from "../../exploration/service.js";
import type { CardType } from "../../exploration/types.js";
import { createSnapshot, readSnapshot } from "../services/board-snapshot-store.js";
import { SnapshotError } from "../services/board-snapshot.js";

function fail(res: Response, status: number, code: string, message: string): void {
  res.status(status).json({ error: { code, message }, meta: { requestId: randomUUID() } });
}

function handleError(res: Response, err: unknown): void {
  if (err instanceof ExploreError) {
    fail(res, err.status, err.code, err.message);
    return;
  }
  const code = (err as { code?: string })?.code;
  if (code === "REVISION_CONFLICT") {
    fail(res, 409, "REVISION_CONFLICT", err instanceof Error ? err.message : "版本冲突");
    return;
  }
  fail(res, 500, "EXPLORE_ERROR", err instanceof Error ? err.message : "探索操作失败");
}

function parseRevision(value: unknown): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : -1;
}

export function createExploreRouter(deps: DashboardDependencies): Router {
  const router = Router();
  const scopeFor = (res: Response) => scopeOf(res, fallbackScope(deps));

  const serviceFor = (res: Response) => {
    const scope = scopeFor(res);
    return getExploreService({
      projectDir: scope.projectDir,
      cwd: scope.cwd,
      callLLM: deps.callLLM,
    });
  };

  router.get("/api/explore/status", async (_req: Request, res: Response) => {
    try {
      const scope = scopeFor(res);
      const service = serviceFor(res);
      res.json({ data: await service.status(scope.engine), meta: { requestId: randomUUID() } });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get("/api/explore/relations", (_req: Request, res: Response) => {
    try {
      const service = serviceFor(res);
      res.json({ data: service.getRelations(), meta: { requestId: randomUUID() } });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post("/api/explore/relations/regenerate", async (_req: Request, res: Response) => {
    try {
      const scope = scopeFor(res);
      const service = serviceFor(res);
      res.json({ data: await service.regenerateRelations(scope.engine), meta: { requestId: randomUUID() } });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post("/api/explore/relations/feedback", (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const id = typeof body.id === "string" ? body.id : "";
      const action = body.action === "confirm" || body.action === "reject" ? body.action : null;
      if (!id || !action) {
        fail(res, 400, "INVALID_FEEDBACK", "需要 id 与 action（confirm/reject）");
        return;
      }
      const service = serviceFor(res);
      const view = service.feedbackRelation(id, action, parseRevision(body.expectedRevision));
      res.json({ data: view, meta: { requestId: randomUUID() } });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post("/api/explore/cancel", (_req: Request, res: Response) => {
    const service = serviceFor(res);
    service.cancel();
    res.json({ data: { cancelled: true }, meta: { requestId: randomUUID() } });
  });

  router.get("/api/dashboard", async (_req: Request, res: Response) => {
    try {
      const scope = scopeFor(res);
      const service = serviceFor(res);
      res.json({ data: await service.getDashboard(scope.engine), meta: { requestId: randomUUID() } });
    } catch (err) {
      handleError(res, err);
    }
  });

  // v0.33 EX-3：导出看板快照（写令牌由全局中间件把关）
  router.post("/api/dashboard/snapshot", async (_req: Request, res: Response) => {
    try {
      const scope = scopeFor(res);
      if (!scope.engine) {
        fail(res, 503, "ENGINE_UNAVAILABLE", scope.degradedMessage ?? "该项目数据库暂不可用");
        return;
      }
      const service = serviceFor(res);
      const dashboard = await service.getDashboard(scope.engine);
      if (!dashboard || dashboard.cards.length === 0) {
        fail(res, 400, "DASHBOARD_EMPTY", "看板还没有卡片，先点「重新生成」再导出快照");
        return;
      }

      // 5s/卡：导出是批量动作，一张卡不能拖住整页
      const results = await service.snapshotCards(scope.engine, { timeoutMs: 5_000 });
      const saved = createSnapshot({
        projectDir: scope.projectDir,
        projectName: scope.project.name || "未命名项目",
        staticDir: join(import.meta.dirname, "..", "static"),
        cards: results,
      });

      res.json({
        data: {
          id: saved.id,
          path: saved.relativePath,
          bytes: saved.bytes,
          cardCount: results.length,
          failedCards: results.filter((item) => item.error).map((item) => item.card.id),
          // 相对 API_BASE（/api）的路径；前端统一拼 `${API_BASE}${url}`，带上 /api 会拼成 /api/api
          url: `/board/snapshots/${saved.id}`,
        },
        meta: { requestId: randomUUID() },
      });
    } catch (err) {
      if (err instanceof SnapshotError) {
        fail(res, err.code === "ECHARTS_MISSING" ? 500 : 400, err.code, err.message);
        return;
      }
      handleError(res, err);
    }
  });

  // v0.33 EX-3：取回已生成的快照（只认自己写的命名，路径不外扩）
  router.get("/api/board/snapshots/:id", (req: Request, res: Response) => {
    const scope = scopeFor(res);
    const snapshot = readSnapshot(scope.projectDir, String(req.params.id));
    if (!snapshot) {
      fail(res, 404, "SNAPSHOT_NOT_FOUND", "快照不存在或已被删除");
      return;
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'");
    res.end(snapshot.html);
  });

  router.get("/api/dashboard/cards/:id/data", async (req: Request, res: Response) => {
    try {
      const scope = scopeFor(res);
      if (!scope.engine) {
        fail(res, 503, "ENGINE_UNAVAILABLE", scope.degradedMessage ?? "该项目数据库暂不可用");
        return;
      }
      const service = serviceFor(res);
      const data = await service.cardData(scope.engine, String(req.params.id));
      res.json({ data, meta: { requestId: randomUUID() } });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post("/api/dashboard/regenerate", (_req: Request, res: Response) => {
    try {
      const scope = scopeFor(res);
      if (!scope.engine) {
        fail(res, 503, "ENGINE_UNAVAILABLE", scope.degradedMessage ?? "该项目数据库暂不可用");
        return;
      }
      const service = serviceFor(res);
      void service.generate(scope.engine);
      res.json({ data: { started: true }, meta: { requestId: randomUUID() } });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post("/api/dashboard/cards", async (req: Request, res: Response) => {
    try {
      const scope = scopeFor(res);
      if (!scope.engine) {
        fail(res, 503, "ENGINE_UNAVAILABLE", scope.degradedMessage ?? "该项目数据库暂不可用");
        return;
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const title = typeof body.title === "string" ? body.title.trim() : "";
      const sql = typeof body.sql === "string" ? body.sql.trim() : "";
      const type = typeof body.type === "string" ? body.type : "table";
      if (!title || !sql) {
        fail(res, 400, "INVALID_CARD", "title 与 sql 不能为空");
        return;
      }
      const allowedTypes = ["kpi", "line", "bar", "pie", "scatter", "table"];
      if (!allowedTypes.includes(type)) {
        fail(res, 400, "INVALID_CARD_TYPE", `不支持的卡片类型: ${type}`);
        return;
      }

      const service = serviceFor(res);
      const view = await service.addCard(scope.engine, {
        title,
        type: type as CardType,
        sql,
        x: typeof body.x === "string" ? body.x : undefined,
        y: typeof body.y === "string" ? body.y : undefined,
        unit: typeof body.unit === "string" ? body.unit : undefined,
        rationale: typeof body.rationale === "string" ? body.rationale : undefined,
      });
      res.json({ data: view, meta: { requestId: randomUUID() } });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.patch("/api/dashboard/cards/:id", async (req: Request, res: Response) => {
    try {
      const scope = scopeFor(res);
      if (!scope.engine) {
        fail(res, 503, "ENGINE_UNAVAILABLE", scope.degradedMessage ?? "该项目数据库暂不可用");
        return;
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const patch: CardPatch = {};
      if (typeof body.title === "string") patch.title = body.title;
      if (typeof body.type === "string") patch.type = body.type as CardPatch["type"];
      if (typeof body.x === "string") patch.x = body.x;
      if (typeof body.y === "string") patch.y = body.y;
      if (typeof body.unit === "string") patch.unit = body.unit;

      const service = serviceFor(res);
      const view = await service.updateCard(
        scope.engine,
        String(req.params.id),
        patch,
        parseRevision(body.expectedRevision),
      );
      res.json({ data: view, meta: { requestId: randomUUID() } });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.delete("/api/dashboard/cards/:id", (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const expectedRevision = parseRevision(body.expectedRevision ?? req.query.expectedRevision);
      const service = serviceFor(res);
      const view = service.deleteCard(String(req.params.id), expectedRevision);
      res.json({ data: view, meta: { requestId: randomUUID() } });
    } catch (err) {
      handleError(res, err);
    }
  });

  return router;
}
