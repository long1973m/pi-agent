/**
 * Dashboard — 概览聚合路由
 *
 * GET /api/overview
 *
 * 一次请求返回项目级状态快照，供首页「概览」渲染：
 * 数据集 / 知识资产（字典、指标、已验证口径）/ 产物（报告、图表、本地副本）
 * / 自动化（定时任务）/ 最近查询 / 待办提醒。
 *
 * 设计：全部为只读聚合，单块失败降级为该项 null，不影响整体响应。
 */

import { Router } from "express";
import type { Request, Response } from "express";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { DatasetReader } from "../services/dataset-reader.js";
import { scopeOf, fallbackScope } from "../middleware/project-context.js";
import { DictionaryStore } from "../services/dictionary-store.js";
import { MetricStore } from "../services/metric-store.js";
import { VerifiedQueryStore } from "../services/verified-query-store.js";
import { ReportIndexService } from "../services/report-index.js";
import { ChartIndexService } from "../services/chart-index.js";
import { QueryMemoryReader } from "../services/query-memory-reader.js";
import { MaterializationStore } from "../../materialization-store.js";
import { SchedulerTaskStore } from "../../scheduler/task-store.js";
import type { DashboardDependencies } from "../server.js";
import type { DatasetItem } from "../types.js";

/** 概览中的一条提醒（首页「待办」区） */
export interface OverviewAttention {
  kind: "dictionary" | "stale-schema" | "scheduler" | "materialization" | "drift";
  severity: "high" | "medium" | "low";
  title: string;
  detail: string;
  /** 点击后跳转的 Tab（前端路由用） */
  targetTab: string;
}

export function createOverviewRouter(deps: DashboardDependencies): Router {
  const router = Router();
  // v0.18: 请求级作用域；未挂载中间件时（单测直接挂 router）回落到构造期 deps
  const scopeFor = (res: Response) => scopeOf(res, fallbackScope(deps));

  router.get("/api/overview", async (_req: Request, res: Response) => {
    // v0.18: 全部依赖改按请求解析（切项目即换目录与 engine）
    const scope = scopeFor(res);
    const datasetReader = new DatasetReader(scope.engine);
    const dictionaryStore = new DictionaryStore(scope.projectDir, scope.engine);
    const metricStore = new MetricStore(scope.projectDir);
    const verifiedStore = new VerifiedQueryStore(scope.projectDir);
    const reportService = new ReportIndexService(scope.projectDir);
    const chartService = new ChartIndexService(scope.projectDir);
    const memoryReader = new QueryMemoryReader(scope.projectDir, scope.engine);
    const materializations = new MaterializationStore(join(scope.projectDir, "materializations.json"));
    const scheduler = new SchedulerTaskStore(scope.projectDir);

    const attention: OverviewAttention[] = [];

    // ---- 数据集 ----
    // v0.27：远程表带 `rowCount: null`（懒统计），前端显示 `—` 并跳过求和
    let datasets: DatasetItem[] | null = null;
    try {
      datasets = await datasetReader.listDatasets();
    } catch {
      datasets = null;
    }

    // ---- 知识资产 ----
    let dictionaries: { tables: number; totalColumns: number; pendingColumns: number } | null = null;
    try {
      const { tables } = await dictionaryStore.getTableList();
      dictionaries = {
        tables: tables.length,
        totalColumns: tables.reduce((s, t) => s + t.columnCount, 0),
        // 未确认 = ai-guessed + uncertain（DictionaryStore 合并计数）
        pendingColumns: tables.reduce((s, t) => s + t.uncertainCount, 0),
      };
      const needConfirm = tables.filter((t) => t.uncertainCount > 0);
      if (needConfirm.length > 0) {
        const total = needConfirm.reduce((s, t) => s + t.uncertainCount, 0);
        attention.push({
          kind: "dictionary",
          severity: "medium",
          title: `${total} 个字段待确认口径`,
          detail: needConfirm.slice(0, 3).map((t) => `${t.name}（${t.uncertainCount}）`).join("、")
            + (needConfirm.length > 3 ? ` 等 ${needConfirm.length} 张表` : ""),
          targetTab: "knowledge",
        });
      }
    } catch {
      dictionaries = null;
    }

    let metrics: { active: number; legacy: number } | null = null;
    try {
      const active = metricStore.list();
      const legacy = metricStore.listLegacy();
      metrics = { active: active.metrics.length, legacy: legacy.legacy.length };
    } catch {
      metrics = null;
    }

    let verified: { total: number; enabled: number; hits: number } | null = null;
    try {
      const list = verifiedStore.list();
      verified = {
        total: list.length,
        enabled: list.filter((v) => v.enabled).length,
        hits: list.reduce((s, v) => s + (v.hitCount ?? 0), 0),
      };
    } catch {
      verified = null;
    }

    // ---- 产物 ----
    let reports: { total: number; analysis: number; session: number; latestAt: string | null } | null = null;
    try {
      const analysis = reportService.listByType("analysis");
      const session = reportService.listByType("session");
      const times = [...analysis, ...session].map((r) => r.createdAt).filter(Boolean).sort();
      reports = {
        total: analysis.length + session.length,
        analysis: analysis.length,
        session: session.length,
        latestAt: times.length > 0 ? times[times.length - 1] : null,
      };
    } catch {
      reports = null;
    }

    let charts: { total: number } | null = null;
    try {
      charts = { total: chartService.list({ page: 1, size: 1 }).total };
    } catch {
      charts = null;
    }

    let mats: { total: number; driftCount: number } | null = null;
    try {
      const list = materializations.list();
      let driftCount = 0;
      if (scope.engine) {
        for (const rec of list) {
          try {
            const cnt = await scope.engine.query(
              `SELECT COUNT(*) FROM main."${rec.targetTable.replace(/"/g, '""')}"`
            );
            const current = Number(cnt.rows[0]?.[0] ?? 0);
            if (current !== rec.sourceRowCount) driftCount++;
          } catch {
            driftCount++;
          }
        }
      }
      mats = { total: list.length, driftCount };
      if (driftCount > 0) {
        attention.push({
          kind: "drift",
          severity: "low",
          title: `${driftCount} 个本地副本已过期`,
          detail: "行数与物化时不一致，建议重新物化或回到对话中确认",
          targetTab: "assets",
        });
      }
    } catch {
      mats = null;
    }

    // ---- 自动化 ----
    let scheduled: {
      total: number;
      enabled: number;
      paused: number;
      failing: Array<{ id: string; name: string; lastError: string }>;
    } | null = null;
    try {
      const tasks = scheduler.list();
      const failing = tasks
        .filter((t) => t.consecutiveFailures > 0 || !t.enabled)
        .map((t) => ({
          id: t.id,
          name: t.name,
          lastError: t.lastError ?? (t.enabled ? "" : "已暂停"),
        }));
      scheduled = {
        total: tasks.length,
        enabled: tasks.filter((t) => t.enabled).length,
        paused: tasks.filter((t) => !t.enabled).length,
        failing,
      };
      if (failing.length > 0) {
        attention.push({
          kind: "scheduler",
          severity: failing.some((f) => f.lastError.includes("自动暂停")) ? "high" : "medium",
          title: `${failing.length} 个定时任务异常`,
          detail: failing.slice(0, 2).map((f) => `${f.name}：${f.lastError || "未运行"}`).join("；"),
          targetTab: "automation",
        });
      }
    } catch {
      scheduled = null;
    }

    // ---- 最近查询 ----
    let recentQueries: Array<{
      id: string;
      intent: string;
      sql: string;
      timestamp: string;
      success: boolean;
    }> | null = null;
    try {
      const page = await memoryReader.list({ page: 1, size: 5, sort: "recent" });
      recentQueries = page.items.map((e) => ({
        id: e.id,
        intent: e.naturalLanguageQuery,
        sql: e.sql,
        timestamp: e.timestamp,
        success: e.success,
      }));
    } catch {
      recentQueries = null;
    }

    // ---- 运行环境 ----
    const env = {
      engine: scope.engine ? "ready" : "unavailable",
      cwd: scope.cwd,
      cronInstalled: cronHintPresent(scope.projectDir),
    };
    if (!scope.engine) {
      attention.unshift({
        kind: "stale-schema",
        severity: "high",
        title: "DuckDB 引擎未就绪",
        detail: "数据浏览与查询不可用，请在终端重开 /dashboard",
        targetTab: "overview",
      });
    }

    res.json({
      data: {
        datasets,
        knowledge: { dictionaries, metrics, verified },
        assets: { reports, charts, materializations: mats },
        automation: { scheduled },
        recentQueries,
        attention,
        env,
        generatedAt: new Date().toISOString(),
      },
      meta: { requestId: randomUUID() },
    });
  });

  return router;
}

/** cron 指引文件是否已生成（schedule_report 写出的安装指引） */
function cronHintPresent(projectDir: string): boolean {
  try {
    return existsSync(join(projectDir, "scheduler", "cron.log"));
  } catch {
    return false;
  }
}
