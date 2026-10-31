/**
 * Dashboard — 自动化（定时任务）只读路由
 *
 * GET /api/scheduled-tasks
 *
 * 返回 .pi-data-agent/scheduler/tasks.json 的任务清单 + 最近一次运行摘要。
 * 只读：创建/编辑/暂停仍走对话中的 schedule_report 工具（保持单一写入方，
 * 避免 Dashboard 与 Agent 共写同一文件产生冲突）。
 */

import { Router } from "express";
import type { Request, Response } from "express";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { SchedulerTaskStore } from "../../scheduler/task-store.js";
import { scopeOf, fallbackScope } from "../middleware/project-context.js";
import type { DashboardDependencies } from "../server.js";

/** 最近一次运行的摘要（来自 scheduler/runs/{taskId}.json） */
interface LastRunSummary {
  ranAt: string;
  queries: Array<{ title: string; ok: boolean; rowCount?: number; error?: string }>;
}

export function createScheduledTasksRouter(deps: DashboardDependencies): Router {
  const router = Router();
  // v0.18: 请求级作用域；未挂载中间件时（单测直接挂 router）回落到构造期 deps
  const scopeFor = (res: Response) => scopeOf(res, fallbackScope(deps));

  router.get("/api/scheduled-tasks", (_req: Request, res: Response) => {
    try {
      const projectDir = scopeFor(res).projectDir;
      const store = new SchedulerTaskStore(projectDir);
      const runsDir = join(projectDir, "scheduler", "runs");
      const tasks = store.list().map((t) => {
        let lastRun: LastRunSummary | null = null;
        try {
          const p = join(runsDir, `${t.id}.json`);
          if (existsSync(p)) {
            const parsed = JSON.parse(readFileSync(p, "utf-8")) as {
              ranAt?: string;
              queryResults?: Array<{ title: string; ok: boolean; rowCount?: number; error?: string }>;
            };
            if (parsed.ranAt) {
              lastRun = {
                ranAt: parsed.ranAt,
                queries: (parsed.queryResults ?? []).map((q) => ({
                  title: q.title,
                  ok: q.ok,
                  rowCount: q.rowCount,
                  error: q.error,
                })),
              };
            }
          }
        } catch {
          lastRun = null;
        }

        return {
          id: t.id,
          name: t.name,
          cron: t.cron,
          queryCount: t.queries.length,
          queries: t.queries.map((q) => ({ title: q.title, sql: q.sql })),
          note: t.note,
          enabled: t.enabled,
          consecutiveFailures: t.consecutiveFailures,
          maxConsecutiveFailures: t.maxConsecutiveFailures,
          lastRunAt: t.lastRunAt,
          lastError: t.lastError,
          lastReportPath: t.lastReportPath,
          createdAt: t.createdAt,
          lastRun,
        };
      });

      res.json({
        data: {
          tasks,
          total: tasks.length,
          enabled: tasks.filter((t) => t.enabled).length,
        },
        meta: { requestId: randomUUID() },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "获取定时任务失败";
      res.status(500).json({
        error: { code: "SCHEDULED_TASKS_ERROR", message: msg },
        meta: { requestId: randomUUID() },
      });
    }
  });

  return router;
}
