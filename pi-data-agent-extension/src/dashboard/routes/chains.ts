/**
 * v0.32 CT-3 — 分析链路由
 *
 * GET    /api/chains                  链清单（含每链步数，不含步骤详情）
 * POST   /api/chains                  新建链 { title }
 * GET    /api/chains/:id              单条链（含全部步骤与卡片快照）
 * PATCH  /api/chains/:id              改名 { title }
 * DELETE /api/chains/:id              删除整条链
 * POST   /api/chains/:id/items        入链 { question?, sql?, card?, note? }
 * DELETE /api/chains/:id/items/:itemId 删一步
 * GET    /api/chains/:id/draft        确定性 Markdown 草稿（text/markdown）
 *
 * 卡片快照在这里做深拷贝：钉进去的那一步此后不再变化。
 */

import { Router } from "express";
import type { Request, Response } from "express";
import { randomUUID } from "node:crypto";

import {
  ChainInvalidError,
  ChainLimitError,
  ChainNotFoundError,
  ChainStore,
  renderChainMarkdown,
} from "../../chains/chain-store.js";
import { scopeOf, fallbackScope } from "../middleware/project-context.js";
import type { DashboardDependencies } from "../server.js";
import { RevisionConflictError } from "../../store/revisioned-store.js";

function fail(res: Response, status: number, code: string, message: string): void {
  res.status(status).json({ error: { code, message }, meta: { requestId: randomUUID() } });
}

/** 统一的 store 层错误 → HTTP 映射 */
function handleStoreError(res: Response, err: unknown): void {
  if (err instanceof ChainNotFoundError) {
    fail(res, 404, err.code, err.message);
    return;
  }
  if (err instanceof ChainInvalidError || err instanceof ChainLimitError) {
    fail(res, 400, err.code, err.message);
    return;
  }
  if (err instanceof RevisionConflictError) {
    fail(res, 409, err.code, err.message);
    return;
  }
  fail(res, 500, "CHAIN_STORE_ERROR", err instanceof Error ? err.message : "分析链操作失败");
}

function expectedRevisionOf(body: unknown): number {
  const value = (body as { expectedRevision?: unknown } | undefined)?.expectedRevision;
  return typeof value === "number" && Number.isInteger(value) ? value : -1;
}

export function createChainsRouter(deps: DashboardDependencies): Router {
  const router = Router();
  const scopeFor = (res: Response) => scopeOf(res, fallbackScope(deps));
  const storeFor = (res: Response) => new ChainStore(scopeFor(res).projectDir);

  /** 清单：只给元信息，步骤详情按需拉 */
  router.get("/api/chains", (_req: Request, res: Response) => {
    try {
      const { chains, revision } = storeFor(res).list();
      res.json({
        data: {
          chains: chains.map((c) => ({
            id: c.id,
            title: c.title,
            createdAt: c.createdAt,
            updatedAt: c.updatedAt,
            itemCount: c.items.length,
          })),
          revision,
        },
        meta: { requestId: randomUUID() },
      });
    } catch (err) {
      handleStoreError(res, err);
    }
  });

  router.post("/api/chains", (req: Request, res: Response) => {
    try {
      const result = storeFor(res).create(req.body?.title, expectedRevisionOf(req.body));
      res.status(201).json({ data: result, meta: { requestId: randomUUID() } });
    } catch (err) {
      handleStoreError(res, err);
    }
  });

  router.get("/api/chains/:id", (req: Request, res: Response) => {
    try {
      const store = storeFor(res);
      const chain = store.get(String(req.params.id));
      if (!chain) {
        fail(res, 404, "CHAIN_NOT_FOUND", "分析链不存在");
        return;
      }
      res.json({ data: { chain, revision: store.revision() }, meta: { requestId: randomUUID() } });
    } catch (err) {
      handleStoreError(res, err);
    }
  });

  router.patch("/api/chains/:id", (req: Request, res: Response) => {
    try {
      const result = storeFor(res).rename(String(req.params.id), req.body?.title, expectedRevisionOf(req.body));
      res.json({ data: result, meta: { requestId: randomUUID() } });
    } catch (err) {
      handleStoreError(res, err);
    }
  });

  router.delete("/api/chains/:id", (req: Request, res: Response) => {
    try {
      const result = storeFor(res).remove(String(req.params.id), expectedRevisionOf(req.body));
      res.json({ data: result, meta: { requestId: randomUUID() } });
    } catch (err) {
      handleStoreError(res, err);
    }
  });

  router.post("/api/chains/:id/items", (req: Request, res: Response) => {
    try {
      const result = storeFor(res).addItem(String(req.params.id), {
        question: req.body?.question,
        sql: req.body?.sql,
        card: req.body?.card,
        note: req.body?.note,
      }, expectedRevisionOf(req.body));
      res.status(201).json({ data: result, meta: { requestId: randomUUID() } });
    } catch (err) {
      handleStoreError(res, err);
    }
  });

  router.delete("/api/chains/:id/items/:itemId", (req: Request, res: Response) => {
    try {
      const result = storeFor(res).removeItem(
        String(req.params.id),
        String(req.params.itemId),
        expectedRevisionOf(req.body),
      );
      res.json({ data: result, meta: { requestId: randomUUID() } });
    } catch (err) {
      handleStoreError(res, err);
    }
  });

  /** 确定性草稿：同一条链任何时候导出都是同一段文字 */
  router.get("/api/chains/:id/draft", (req: Request, res: Response) => {
    try {
      const chain = storeFor(res).get(String(req.params.id));
      if (!chain) {
        fail(res, 404, "CHAIN_NOT_FOUND", "分析链不存在");
        return;
      }
      res.json({
        data: {
          chainId: chain.id,
          title: chain.title,
          markdown: renderChainMarkdown(chain),
          itemCount: chain.items.length,
        },
        meta: { requestId: randomUUID() },
      });
    } catch (err) {
      handleStoreError(res, err);
    }
  });

  return router;
}
