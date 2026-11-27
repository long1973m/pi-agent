/**
 * v0.34 MP-2 — 分析地图路由
 *
 * 路由只做三件事：参数校验、项目作用域、错误映射；业务都在 `map-store.ts` 与纯函数里。
 *
 * GET    /api/maps                       地图清单（含 indexRevision）
 * POST   /api/maps                       新建 { title }（写令牌）
 * GET    /api/maps/pinnable              可钉卡片（对话 + 链，只读）
 * GET    /api/maps/:id                   单张地图（含 revision）
 * PATCH  /api/maps/:id                   重命名 { title }（写令牌）
 * DELETE /api/maps/:id                   删除地图（写令牌）
 * POST   /api/maps/:id/nodes             钉节点（写令牌）
 * PATCH  /api/maps/:id/nodes/:nodeId     改标题/备注/位置/分组（写令牌）
 * DELETE /api/maps/:id/nodes/:nodeId     删节点及相连边（写令牌）
 * GET    /api/maps/:id/nodes/:nodeId/suggestions  建议边（纯计算，不落盘）
 * POST   /api/maps/:id/edges             建边（写令牌）
 * PATCH  /api/maps/:id/edges/:edgeId     改备注/类型（写令牌）
 * DELETE /api/maps/:id/edges/:edgeId     删边（写令牌）
 * POST   /api/maps/:id/groups            建分组（写令牌；v0.34 先有存储能力）
 * PATCH  /api/maps/:id/groups/:groupId   改组名/成员/折叠（写令牌）
 * DELETE /api/maps/:id/groups/:groupId   解散分组（写令牌）
 * PATCH  /api/maps/:id/positions         批量更新坐标（写令牌）
 * GET    /api/maps/:id/draft             确定性 Markdown
 *
 * 路由顺序注意：`/api/maps/pinnable` 必须注册在 `/api/maps/:id` 之前，否则会被当成地图 id。
 */

import { Router } from "express";
import type { Request, Response } from "express";
import { randomUUID } from "node:crypto";

import { scopeOf, fallbackScope } from "../middleware/project-context.js";
import type { DashboardDependencies } from "../server.js";
import { RevisionConflictError } from "../../store/revisioned-store.js";
import { ChainStore } from "../../chains/chain-store.js";
import { ProvenanceStore } from "../../trust/provenance.js";
import { snapshotAnswerCard } from "../../analysis/snapshot.js";
import { SecurityChecker } from "../../security.js";
import { loadConfig, toSecurityConfig } from "../../config.js";
import {
  AnalysisMapStore,
  EdgeCycleError,
  MapInvalidError,
  MapLimitError,
  MapNotFoundError,
  MapTooLargeError,
  NodeAlreadyPinnedError,
  VisualTooLargeError,
  assertValidMapId,
} from "../../maps/map-store.js";
import {
  buildVisualFromCard,
  buildVisualFromRows,
  sanitizeVisual,
  verifyVisualDigest,
} from "../../maps/capture-visual.js";
import { renderMapMarkdown } from "../../maps/render-map.js";
import type { AnalysisMap, MapNodeVisual } from "../../maps/types.js";

/** 重跑 SQL 取图表快照的超时与上限（与查询路径一致，另外更紧） */
const RERUN_TIMEOUT_MS = 5_000;
const RERUN_MAX_ROWS = 200;
const RERUN_MAX_BYTES = 2 * 1024 * 1024;

/** 可钉卡片最多返回多少条（列表是给人挑的，不需要全量） */
const PINNABLE_LIMIT = 50;

function fail(
  res: Response,
  status: number,
  code: string,
  message: string,
  extra?: Record<string, unknown>,
): void {
  res.status(status).json({
    error: { code, message, ...(extra ?? {}) },
    meta: { requestId: randomUUID() },
  });
}

/**
 * store / 纯函数错误 → HTTP。
 *
 * 与 `routes/chains.ts` 的 `handleStoreError` 同构，只是错误类更多：
 * 地图、节点、边、分组各有一组 code。
 */
function handleMapError(res: Response, err: unknown): void {
  if (err instanceof NodeAlreadyPinnedError) {
    fail(res, 409, err.code, err.message, { nodeId: err.nodeId });
    return;
  }
  if (err instanceof EdgeCycleError) {
    fail(res, 400, err.code, err.message);
    return;
  }
  if (err instanceof MapTooLargeError) {
    fail(res, 400, err.code, err.message);
    return;
  }
  if (err instanceof VisualTooLargeError) {
    fail(res, 400, err.code, err.message);
    return;
  }
  if (err instanceof MapNotFoundError) {
    fail(res, 404, err.code, err.message, err.extra);
    return;
  }
  if (err instanceof MapInvalidError || err instanceof MapLimitError) {
    fail(res, 400, err.code, err.message);
    return;
  }
  if (err instanceof RevisionConflictError) {
    fail(res, 409, "MAP_REVISION_CONFLICT", err.message);
    return;
  }
  fail(res, 500, "MAP_STORE_ERROR", err instanceof Error ? err.message : "分析地图操作失败");
}

/** expectedRevision 从 body 或 query 取；非法一律视为「不检查」 */
function expectedRevisionOf(req: Request): number {
  const body = (req.body ?? {}) as { expectedRevision?: unknown };
  const value = body.expectedRevision ?? req.query.expectedRevision;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : -1;
}

/** mapId 从 params 取并做路径校验（非法直接抛 MAP_INVALID → 400） */
function mapIdOf(req: Request): string {
  return assertValidMapId(req.params.id);
}

function paramOf(req: Request, name: string): string {
  const value = (req.params as Record<string, string>)[name];
  if (typeof value !== "string" || !value || value.includes("/") || value.includes("\\") || value.includes("..")) {
    throw new MapInvalidError("MAP_INVALID", `${name} 不合法`);
  }
  return value;
}

export function createMapsRouter(deps: DashboardDependencies): Router {
  const router = Router();
  const scopeFor = (res: Response) => scopeOf(res, fallbackScope(deps));
  const storeFor = (res: Response) => new AnalysisMapStore(scopeFor(res).projectDir);

  // ==========================================================================
  // 地图级
  // ==========================================================================

  router.get("/api/maps", (_req: Request, res: Response) => {
    try {
      const { maps, revision } = storeFor(res).list();
      res.json({ data: { maps, indexRevision: revision }, meta: { requestId: randomUUID() } });
    } catch (err) {
      handleMapError(res, err);
    }
  });

  router.post("/api/maps", (req: Request, res: Response) => {
    try {
      const result = storeFor(res).create(req.body?.title, expectedRevisionOf(req));
      res.status(201).json({ data: result, meta: { requestId: randomUUID() } });
    } catch (err) {
      handleMapError(res, err);
    }
  });

  /**
   * 可钉卡片：对话卡片 + 全部链的卡片快照。
   *
   * 必须注册在 `/api/maps/:id` 之前，否则 `pinnable` 会被当成地图 id。
   * 只读：不写盘、不创建目录。
   */
  router.get("/api/maps/pinnable", (_req: Request, res: Response) => {
    try {
      const scope = scopeFor(res);
      const seen = new Set<string>();
      const cards: Array<{
        card: unknown;
        sourceKind: "chat" | "chain";
        sourceRef?: string;
        at?: string;
      }> = [];

      const push = (card: unknown, sourceKind: "chat" | "chain", sourceRef?: string, at?: string) => {
        if (!card || typeof card !== "object") return;
        const id = (card as { id?: unknown }).id;
        if (typeof id !== "string" || seen.has(id)) return;
        seen.add(id);
        cards.push({ card, sourceKind, ...(sourceRef ? { sourceRef } : {}), ...(at ? { at } : {}) });
      };

      // 1) 对话：本轮工具卡挂在 items[].cards 上
      try {
        const snapshot = deps.chat?.snapshot();
        for (let i = (snapshot?.items.length ?? 0) - 1; i >= 0; i -= 1) {
          const item = snapshot!.items[i];
          for (const card of item.cards ?? []) {
            push(card, "chat", item.id, new Date(item.at).toISOString());
          }
        }
      } catch {
        // 对话读不到不影响链卡片
      }

      // 2) 链：先拿清单，再逐链读步骤里的卡片快照
      try {
        const chainStore = new ChainStore(scope.projectDir);
        for (const summary of chainStore.list().chains) {
          const chain = chainStore.get(summary.id);
          if (!chain) continue;
          for (let i = chain.items.length - 1; i >= 0; i -= 1) {
            const item = chain.items[i];
            if (item.card) push(item.card, "chain", chain.id, item.at);
          }
        }
      } catch {
        // 链目录损坏不影响对话卡片
      }

      res.json({
        data: { cards: cards.slice(0, PINNABLE_LIMIT) },
        meta: { requestId: randomUUID() },
      });
    } catch (err) {
      handleMapError(res, err);
    }
  });

  router.get("/api/maps/:id", (req: Request, res: Response) => {
    try {
      const id = mapIdOf(req);
      const found = storeFor(res).get(id);
      if (!found) {
        fail(res, 404, "MAP_NOT_FOUND", "分析地图不存在或已被删除");
        return;
      }
      res.json({ data: found, meta: { requestId: randomUUID() } });
    } catch (err) {
      handleMapError(res, err);
    }
  });

  router.patch("/api/maps/:id", (req: Request, res: Response) => {
    try {
      const id = mapIdOf(req);
      const result = storeFor(res).rename(id, req.body?.title, expectedRevisionOf(req));
      res.json({ data: result, meta: { requestId: randomUUID() } });
    } catch (err) {
      handleMapError(res, err);
    }
  });

  router.delete("/api/maps/:id", (req: Request, res: Response) => {
    try {
      const id = mapIdOf(req);
      const result = storeFor(res).remove(id, expectedRevisionOf(req));
      res.json({ data: result, meta: { requestId: randomUUID() } });
    } catch (err) {
      handleMapError(res, err);
    }
  });

  // ==========================================================================
  // 节点
  // ==========================================================================

  /**
   * 钉节点。处理顺序（spec §4.2）：
   * 1. 卡片校验（共享 snapshotAnswerCard，深拷贝）
   * 2. 去重（store 内，409 + 已有 nodeId）
   * 3. 图表快照三级：captured → rerun → preview，任一失败都降级，不阻塞钉入
   * 4. 建节点（可带 parentNodeId）
   * 5. 建议边随响应返回
   * 6. index 计数尽力更新（store 内）
   */
  router.post("/api/maps/:id/nodes", async (req: Request, res: Response) => {
    try {
      const id = mapIdOf(req);
      const scope = scopeFor(res);
      const store = storeFor(res);
      const body = (req.body ?? {}) as Record<string, unknown>;

      // 1) 卡片校验：先校验再取 visual，避免为一张非法卡跑重跑
      const card = snapshotAnswerCard(body.card);
      if (!card) {
        fail(res, 400, "CARD_INVALID", "答案卡不合法：需要 cardVersion 1 与字符串 sql");
        return;
      }
      if (!card.sql.trim()) {
        fail(res, 400, "CARD_INVALID", "答案卡缺少 sql，无法入图");
        return;
      }
      if (typeof card.rowCount !== "number" || !Number.isFinite(card.rowCount)) {
        fail(res, 400, "CARD_INVALID", "答案卡缺少 rowCount，无法入图");
        return;
      }

      // 2) 去重提前到重跑之前：重复钉入不该浪费一次 SQL
      const current = store.get(id);
      if (!current) {
        fail(res, 404, "MAP_NOT_FOUND", "分析地图不存在或已被删除");
        return;
      }
      const duplicate = current.map.nodes.find((node) => node.card?.id && node.card.id === card.id);
      if (duplicate && body.allowDuplicate !== true) {
        fail(res, 409, "NODE_ALREADY_PINNED", "这张卡片已经在这张地图里了", {
          nodeId: duplicate.id,
        });
        return;
      }

      // 3) 图表快照三级
      const captureMode = body.captureVisual === "rerun" ? "rerun" : "auto";
      const clientDigest = typeof body.visualDigest === "string"
        ? body.visualDigest
        : typeof body.digest === "string"
          ? body.digest
          : undefined;

      const provenanceDigest = (() => {
        if (!card.provenanceId) return undefined;
        try {
          return new ProvenanceStore(scope.projectDir).get(card.provenanceId)?.resultSummary?.digest;
        } catch {
          return undefined;
        }
      })();
      /** 客户端没给 digest 时，provenance 里的摘要可以顶上（同一份结果同一套规范化） */
      const expectedDigest = clientDigest ?? provenanceDigest;

      let visual: MapNodeVisual | undefined;
      let visualNote: string | undefined;
      /** captured 摘要不一致触发的降级：重跑成功也要标 stale */
      let capturedMismatch = false;
      /** 图表体积超限且无法截断：按 spec 丢弃 visual（保留卡片），不再兜底 */
      let discardVisual = false;

      // captured：客户端本来就有结果，零额外查询
      if (body.visual !== undefined && body.visual !== null && captureMode === "auto") {
        const sanitized = sanitizeVisual(body.visual);
        if (sanitized.ok) {
          // digest 校验（spec §4.2）：用同一套规范化对 visual.rows 重算 sha256，
          // 一致才接受 captured；对不上说明数据是旧的或被改过，降级 rerun。
          //
          // 拿不到任何期望摘要（客户端没给、卡片也没有 provenance）时**不信任** captured：
          // 否则任何人都能塞一份伪造的图表数据、标成「现场结果」落盘，校验形同虚设。
          // 未知就降级——重跑由服务端自己执行，digest 才有基准可比。
          if (expectedDigest === undefined) {
            visualNote = "缺少结果摘要，无法校验现场数据，已改为重新取数";
          } else if (verifyVisualDigest(sanitized.visual, expectedDigest)) {
            visual = { ...sanitized.visual, source: "captured" };
          } else {
            capturedMismatch = true;
            visualNote = "captured 数据与摘要不一致，已改为重新取数";
          }
        } else if (sanitized.reason === "too_large") {
          // 截断后仍超：不存图，保留卡片（spec §3.3「仍超则丢弃 visual」）
          discardVisual = true;
          visualNote = "图表数据超过 256KB，已丢弃缩略图";
        } else {
          // 形状不合法：当作没带，让后面的 rerun / preview 兜底
          visualNote = "captured 图表数据不合法，已跳过";
        }
      }

      // rerun：没有 captured、或 captured 校验失败、或显式要求重跑
      if (!visual && !discardVisual
        && (captureMode === "rerun" || body.visual === undefined || body.visual === null || visualNote)) {
        const rerun = await rerunVisual(scope, deps, card.sql);
        if (rerun) {
          // 与 provenance 摘要比对：不一致说明数据在钉入前后变了；
          // captured 校验失败导致的降级也必须标 stale（用户看到的是「这条数据要对一下」）
          const stale = capturedMismatch
            || (provenanceDigest !== undefined && !verifyVisualDigest(rerun, provenanceDigest));
          visual = stale ? { ...rerun, stale: true } : rerun;
        }
      }

      // preview：最后兜底（引擎不可用 / 安全拒绝 / 重跑失败）
      if (!visual && !discardVisual) {
        visual = buildVisualFromCard(card);
        if (visual) visual = { ...visual, source: "preview", truncated: true };
      }

      // 3.5) 父节点先校验：不在图上就别建节点（否则会留下一个「说有父节点其实没有」的节点）
      const parentNodeId = typeof body.parentNodeId === "string" && body.parentNodeId
        ? body.parentNodeId
        : undefined;
      if (parentNodeId && !current.map.nodes.some((node) => node.id === parentNodeId)) {
        fail(res, 400, "NODE_INVALID", "父节点不存在，未钉入");
        return;
      }

      // 4) 建节点
      const input: Record<string, unknown> = {
        card,
        title: body.title,
        question: body.question,
        note: body.note,
        position: body.position,
        source: body.source,
        allowDuplicate: body.allowDuplicate,
      };
      if (visual) input.visual = visual;

      const result = store.addNode(id, input, expectedRevisionOf(req));

      // 4b) parentNodeId：建 derived 边
      if (parentNodeId) {
        const action = typeof body.drillAction === "string" ? body.drillAction : undefined;
        try {
          store.addEdge(id, {
            from: parentNodeId,
            to: result.node.id,
            kind: "derived",
            origin: "user",
            basis: action ? `下钻:${action}` : "下钻/重新取数",
          });
        } catch (err) {
          // 连边失败不算钉入失败：节点已在图上（新节点没有出边，理论上不会成环）
          if (!(err instanceof MapInvalidError || err instanceof EdgeCycleError)) throw err;
        }
      }

      // 5) 建议边（纯计算，不落盘）
      let suggestions: unknown[] = [];
      try {
        suggestions = store.suggestions(id, result.node.id);
      } catch {
        suggestions = [];
      }

      const latest = store.get(id);
      res.status(201).json({
        data: {
          node: result.node,
          revision: latest?.revision ?? result.revision,
          suggestions,
          ...(visualNote ? { visualNote } : {}),
        },
        meta: { requestId: randomUUID() },
      });
    } catch (err) {
      handleMapError(res, err);
    }
  });

  router.patch("/api/maps/:id/nodes/:nodeId", (req: Request, res: Response) => {
    try {
      const id = mapIdOf(req);
      const nodeId = paramOf(req, "nodeId");
      const body = (req.body ?? {}) as Record<string, unknown>;
      // 只认四个可变字段；卡片 / 图表 / pinnedAt 传了也忽略
      const result = storeFor(res).updateNode(
        id,
        nodeId,
        {
          title: body.title,
          note: body.note,
          position: body.position,
          groupId: body.groupId,
        },
        expectedRevisionOf(req),
      );
      res.json({ data: result, meta: { requestId: randomUUID() } });
    } catch (err) {
      handleMapError(res, err);
    }
  });

  router.delete("/api/maps/:id/nodes/:nodeId", (req: Request, res: Response) => {
    try {
      const id = mapIdOf(req);
      const nodeId = paramOf(req, "nodeId");
      const result = storeFor(res).removeNode(id, nodeId, expectedRevisionOf(req));
      res.json({ data: result, meta: { requestId: randomUUID() } });
    } catch (err) {
      handleMapError(res, err);
    }
  });

  router.get("/api/maps/:id/nodes/:nodeId/suggestions", (req: Request, res: Response) => {
    try {
      const id = mapIdOf(req);
      const nodeId = paramOf(req, "nodeId");
      const suggestions = storeFor(res).suggestions(id, nodeId);
      res.json({ data: { nodeId, suggestions }, meta: { requestId: randomUUID() } });
    } catch (err) {
      handleMapError(res, err);
    }
  });

  // ==========================================================================
  // 边
  // ==========================================================================

  router.post("/api/maps/:id/edges", (req: Request, res: Response) => {
    try {
      const id = mapIdOf(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const result = storeFor(res).addEdge(
        id,
        {
          from: body.from,
          to: body.to,
          kind: body.kind,
          label: body.label,
          origin: body.origin,
          basis: body.basis,
        },
        expectedRevisionOf(req),
      );
      res.status(201).json({ data: result, meta: { requestId: randomUUID() } });
    } catch (err) {
      handleMapError(res, err);
    }
  });

  router.patch("/api/maps/:id/edges/:edgeId", (req: Request, res: Response) => {
    try {
      const id = mapIdOf(req);
      const edgeId = paramOf(req, "edgeId");
      const body = (req.body ?? {}) as Record<string, unknown>;
      const result = storeFor(res).updateEdge(
        id,
        edgeId,
        { kind: body.kind, label: body.label, basis: body.basis },
        expectedRevisionOf(req),
      );
      res.json({ data: result, meta: { requestId: randomUUID() } });
    } catch (err) {
      handleMapError(res, err);
    }
  });

  router.delete("/api/maps/:id/edges/:edgeId", (req: Request, res: Response) => {
    try {
      const id = mapIdOf(req);
      const edgeId = paramOf(req, "edgeId");
      const result = storeFor(res).removeEdge(id, edgeId, expectedRevisionOf(req));
      res.json({ data: result, meta: { requestId: randomUUID() } });
    } catch (err) {
      handleMapError(res, err);
    }
  });

  // ==========================================================================
  // 分组（v0.34 先有存储能力，UI 在 v0.35）
  // ==========================================================================

  router.post("/api/maps/:id/groups", (req: Request, res: Response) => {
    try {
      const id = mapIdOf(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const result = storeFor(res).createGroup(
        id,
        { title: body.title, nodeIds: body.nodeIds, collapsed: body.collapsed },
        expectedRevisionOf(req),
      );
      res.status(201).json({ data: result, meta: { requestId: randomUUID() } });
    } catch (err) {
      handleMapError(res, err);
    }
  });

  router.patch("/api/maps/:id/groups/:groupId", (req: Request, res: Response) => {
    try {
      const id = mapIdOf(req);
      const groupId = paramOf(req, "groupId");
      const body = (req.body ?? {}) as Record<string, unknown>;
      const result = storeFor(res).updateGroup(
        id,
        groupId,
        { title: body.title, nodeIds: body.nodeIds, collapsed: body.collapsed },
        expectedRevisionOf(req),
      );
      res.json({ data: result, meta: { requestId: randomUUID() } });
    } catch (err) {
      handleMapError(res, err);
    }
  });

  router.delete("/api/maps/:id/groups/:groupId", (req: Request, res: Response) => {
    try {
      const id = mapIdOf(req);
      const groupId = paramOf(req, "groupId");
      const result = storeFor(res).removeGroup(id, groupId, expectedRevisionOf(req));
      res.json({ data: result, meta: { requestId: randomUUID() } });
    } catch (err) {
      handleMapError(res, err);
    }
  });

  // ==========================================================================
  // 坐标与草稿
  // ==========================================================================

  router.patch("/api/maps/:id/positions", (req: Request, res: Response) => {
    try {
      const id = mapIdOf(req);
      const body = (req.body ?? {}) as { positions?: unknown };
      if (!Array.isArray(body.positions)) {
        fail(res, 400, "NODE_INVALID", "positions 必须是数组");
        return;
      }
      const result = storeFor(res).updatePositions(id, body.positions, expectedRevisionOf(req));
      res.json({ data: result, meta: { requestId: randomUUID() } });
    } catch (err) {
      handleMapError(res, err);
    }
  });

  router.get("/api/maps/:id/draft", (req: Request, res: Response) => {
    try {
      const id = mapIdOf(req);
      const found = storeFor(res).get(id);
      if (!found) {
        fail(res, 404, "MAP_NOT_FOUND", "分析地图不存在或已被删除");
        return;
      }
      res.json({
        data: {
          mapId: found.map.id,
          title: found.map.title,
          markdown: renderMapMarkdown(found.map),
          nodeCount: found.map.nodes.length,
          edgeCount: found.map.edges.length,
        },
        meta: { requestId: randomUUID() },
      });
    } catch (err) {
      handleMapError(res, err);
    }
  });

  return router;
}

// ============================================================================
// 重跑取图表快照
// ============================================================================

/**
 * 用节点 SQL 重跑一次，取 ≤200 行生成 `rerun` 图表快照。
 *
 * 返回 undefined 表示「重跑拿不到数据」——引擎不可用、SQL 被安全链拒绝、超时、
 * 执行失败都走这一条；调用方回退 preview，**不因此让钉入失败**。
 */
async function rerunVisual(
  scope: ReturnType<typeof fallbackScope>,
  deps: DashboardDependencies,
  sql: string,
): Promise<MapNodeVisual | undefined> {
  if (!scope.engine) return undefined;

  const security =
    deps.security ?? new SecurityChecker(toSecurityConfig(loadConfig({ cwd: scope.cwd })));

  // 与 SQL Runner 同一条安全链：只读、单语句、无危险模式
  const check = security.checkSql(sql);
  if (check.action === "block") return undefined;
  if (!security.isReadOnly(sql)) return undefined;

  try {
    const result = await scope.engine.query(sql, RERUN_TIMEOUT_MS, {
      maxRows: RERUN_MAX_ROWS,
      maxBytes: RERUN_MAX_BYTES,
    });

    // 空结果：图快照没有意义，返回 none（仍进图，节点只显示标题与口径）
    if (result.rows.length === 0) {
      return {
        kind: "none",
        columns: result.columns.map((column) => ({ name: column.name, type: column.type })),
        rows: [],
        truncated: false,
        capturedAt: new Date().toISOString(),
        source: "rerun",
      };
    }

    return buildVisualFromRows({
      columns: result.columns.map((column) => ({ name: column.name, type: column.type })),
      rows: result.rows,
      source: "rerun",
    });
  } catch {
    // 超时 / 执行失败：交给 preview 兜底
    return undefined;
  }
}

/** 供测试与后续前端类型引用；不改变 `createMapsRouter` 的主路径 */
export type { AnalysisMap };
