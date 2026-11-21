/**
 * Dashboard — v0.25 上下文注入检查器（只读）
 *
 * 五个 GET，全部不做任何写操作、不需要写令牌：
 *
 * | 方法 | 路径 | 返回 |
 * |------|------|------|
 * | GET | /api/context/latest          | 最新快照（每段 text 截到 4000 字）；无快照 data:null |
 * | GET | /api/context/sections/:id    | 最新快照中该段全文；未知 id → 404 |
 * | GET | /api/context/estimated       | 预估上下文（未注册 assembler → data:null） |
 * | GET | /api/context/catalog         | 九段元数据 + 硬约束清单（不含文本） |
 * | GET | /api/context/history         | 最近 20 条摘要（不含 sections） |
 *
 * 数据来源是 `src/prompt/snapshot-store.ts`（进程内单例），与扩展写快照是同一份模块。
 */

import { Router } from "express";
import type { Request, Response } from "express";
import { randomUUID } from "node:crypto";

import {
  assembleEstimatedSnapshot,
  getLatestRuntimeSnapshot,
  getLatestSnapshot,
  listSnapshotSummaries,
} from "../../prompt/snapshot-store.js";
import { PROMPT_SECTION_SPECS, buildHardConstraintCatalog } from "../../prompt/catalog.js";
import { isTrustPipelineEnabled } from "../../trust/index.js";
import { loadConfig } from "../../config.js";
import type { ContextSnapshot } from "../../prompt/types.js";
import { scopeOf, fallbackScope } from "../middleware/project-context.js";
import type { DashboardDependencies } from "../server.js";

/** 单段经 API 返回的最大字符数（防止单段撑爆响应） */
export const API_TEXT_LIMIT = 4000;

/** 带 API 截断的视图 */
function toView(snapshot: ContextSnapshot): ContextSnapshot {
  return {
    ...snapshot,
    sections: snapshot.sections.map((s) =>
      s.text.length > API_TEXT_LIMIT
        ? { ...s, text: s.text.slice(0, API_TEXT_LIMIT - 1) + "…", textTruncated: true }
        : s,
    ),
  };
}

function ok(res: Response, data: unknown): void {
  res.json({ data, meta: { requestId: randomUUID() } });
}

export function createContextRouter(deps: DashboardDependencies): Router {
  const router = Router();

  /** 硬约束取值来自运行时配置；deps 未注入时按项目配置重建（与 sql-runner 一致） */
  const resolveConfig = (res: Response) => {
    if (deps.runtimeConfig) return deps.runtimeConfig;
    try {
      return loadConfig({ cwd: scopeOf(res, fallbackScope(deps)).cwd });
    } catch {
      return null;
    }
  };

  // 最新快照（优先 runtime；没有 runtime 时也返回 estimated，由前端按 mode 标注）
  router.get("/api/context/latest", (_req: Request, res: Response) => {
    const snapshot = getLatestRuntimeSnapshot() ?? getLatestSnapshot();
    ok(res, snapshot ? toView(snapshot) : null);
  });

  // 单段全文（不受 API_TEXT_LIMIT 限制）
  router.get("/api/context/sections/:id", (req: Request, res: Response) => {
    const id = String(req.params.id ?? "");
    const snapshot = getLatestRuntimeSnapshot() ?? getLatestSnapshot();
    const section = snapshot?.sections.find((s) => s.id === id);
    if (!snapshot || !section) {
      res.status(404).json({
        error: { code: "CONTEXT_SECTION_NOT_FOUND", message: `上下文中没有 ${id} 段` },
        meta: { requestId: randomUUID() },
      });
      return;
    }
    ok(res, { ...section, seq: snapshot.seq, mode: snapshot.mode });
  });

  // 预估上下文（未提问时的兜底；assembler 未注册 → null）
  router.get("/api/context/estimated", async (_req: Request, res: Response) => {
    try {
      const snapshot = await assembleEstimatedSnapshot();
      ok(res, snapshot ? toView(snapshot) : null);
    } catch {
      ok(res, null);
    }
  });

  // 九段元数据（不含文本）+ 硬约束清单
  router.get("/api/context/catalog", (_req: Request, res: Response) => {
    const config = resolveConfig(res);
    const sections = PROMPT_SECTION_SPECS.map((spec) => ({
      id: spec.id,
      title: spec.title,
      source: spec.source,
      layer: "soft" as const,
      alwaysOn: spec.alwaysOn,
      budget: spec.budget,
      limit: spec.limit,
      editRoute: spec.editRoute,
      emptyReason: spec.emptyReason,
      group: spec.group,
      editable: false,
    }));

    const hardConstraints = config
      ? buildHardConstraintCatalog({
          allowedPaths: config.allowedPaths,
          maxResultRows: config.maxResultRows,
          maxResultBytes: config.maxResultBytes,
          duckdbMemoryLimit: config.duckdbMemoryLimit,
          trustPipelineEnabled: isTrustPipelineEnabled(),
        })
      : buildHardConstraintCatalog({ trustPipelineEnabled: isTrustPipelineEnabled() });

    ok(res, { sections, hardConstraints });
  });

  // 历史摘要（v1 界面不展示；P2 做对比时再接）
  router.get("/api/context/history", (_req: Request, res: Response) => {
    ok(res, listSnapshotSummaries());
  });

  return router;
}
