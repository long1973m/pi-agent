/**
 * Dashboard — 自动化（定时报告 / 异常哨兵）
 *
 * GET    /api/scheduled-tasks               列表 + 最近运行 / 告警状态
 * POST   /api/scheduled-tasks               创建（report | alert）
 * PATCH  /api/scheduled-tasks/:id           更新
 * DELETE /api/scheduled-tasks/:id           删除
 * POST   /api/scheduled-tasks/:id/run       立即执行
 * POST   /api/scheduled-tasks/:id/pause     暂停
 * POST   /api/scheduled-tasks/:id/resume    恢复
 * GET    /api/scheduled-tasks/:id/events    告警事件历史
 *
 * v0.23 W-5：从只读路由升级为 CRUD；写接口统一 writeTokenGuard。
 */

import { Router } from "express";
import type { Request, Response } from "express";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import {
  SchedulerTaskStore,
  type ScheduledQuery,
  type ScheduledTask,
} from "../../scheduler/task-store.js";
import { runScheduledTask } from "../../scheduler/runner.js";
import { runAlertTask, type AlertComparator } from "../../scheduler/alerts.js";
import { isSelectOnlySql } from "../../hooks/verified-queries.js";
import { SecurityChecker } from "../../security.js";
import { loadConfig, toSecurityConfig } from "../../config.js";
import { PersistenceManager } from "../../persistence.js";
import { writeTokenGuard } from "../middleware/write-token.js";
import { scopeOf, fallbackScope } from "../middleware/project-context.js";
import type { DashboardDependencies } from "../server.js";

const CRON_RE = /^(\S+\s+){4}\S+$/;
const MAX_TASKS = 50;
const MAX_NAME_LENGTH = 80;

interface LastRunSummary {
  ranAt: string;
  queries: Array<{ title: string; ok: boolean; rowCount?: number; error?: string }>;
}

interface CreateBody {
  id?: string;
  name?: string;
  kind?: "report" | "alert";
  cron?: string;
  queries?: ScheduledQuery[];
  note?: string;
  enabled?: boolean;
  alert?: ScheduledTask["alert"];
  minIntervalMinutes?: number;
}

function fail(res: Response, status: number, code: string, message: string): void {
  res.status(status).json({
    error: { code, message },
    meta: { requestId: randomUUID() },
  });
}

function validateId(value: string | undefined): string | null {
  if (value === undefined) return `task_${Date.now()}`;
  return /^[\w-]+$/.test(value) ? value : null;
}

function validateQueries(
  queries: unknown,
  kind: "report" | "alert",
): { ok: true; queries: ScheduledQuery[] } | { ok: false; message: string } {
  if (!Array.isArray(queries) || queries.length === 0) {
    return { ok: false, message: "queries 必填（1~10 条）" };
  }
  if (kind === "alert" && queries.length !== 1) {
    return { ok: false, message: "告警任务只允许 1 条查询" };
  }
  if (queries.length > 10) return { ok: false, message: "queries 最多 10 条" };
  const normalized: ScheduledQuery[] = [];
  for (const item of queries) {
    const q = item as { title?: unknown; sql?: unknown };
    if (typeof q.title !== "string" || !q.title.trim() || typeof q.sql !== "string" || !q.sql.trim()) {
      return { ok: false, message: "每条 query 需要 title 与 sql" };
    }
    const sql = q.sql.trim();
    if (!isSelectOnlySql(sql)) {
      return { ok: false, message: `安全拦截：「${q.title}」不是 SELECT-only SQL` };
    }
    normalized.push({ title: q.title.trim(), sql });
  }
  return { ok: true, queries: normalized };
}

function validateAlert(alert: unknown): { ok: true; alert: NonNullable<ScheduledTask["alert"]> } | { ok: false; message: string } {
  if (!alert || typeof alert !== "object") return { ok: false, message: "kind=alert 时必须提供 alert 配置" };
  const a = alert as Record<string, unknown>;
  if (a.type !== "threshold" && a.type !== "empty" && a.type !== "failure") {
    return { ok: false, message: "alert.type 只允许 threshold / empty / failure" };
  }
  if (a.type === "threshold") {
    if (!["gt", "lt", "gte", "lte", "abs_change_pct"].includes(String(a.comparator))) {
      return { ok: false, message: "threshold 告警需要 comparator" };
    }
    if (typeof a.threshold !== "number" || !Number.isFinite(a.threshold)) {
      return { ok: false, message: "threshold 告警需要数值 threshold" };
    }
  }
  if (a.minIntervalMinutes !== undefined && (!Number.isFinite(Number(a.minIntervalMinutes)) || Number(a.minIntervalMinutes) <= 0)) {
    return { ok: false, message: "minIntervalMinutes 必须是正数" };
  }
  return {
    ok: true,
    alert: {
      type: a.type,
      comparator: a.comparator as AlertComparator | undefined,
      threshold: typeof a.threshold === "number" ? a.threshold : undefined,
      minIntervalMinutes: a.minIntervalMinutes === undefined ? undefined : Number(a.minIntervalMinutes),
      muteWindows: Array.isArray(a.muteWindows) ? (a.muteWindows as Array<{ start: string; end: string }>) : undefined,
      effectiveFrom: typeof a.effectiveFrom === "string" ? a.effectiveFrom : undefined,
      effectiveTo: typeof a.effectiveTo === "string" ? a.effectiveTo : undefined,
      maxConsecutiveFailures: typeof a.maxConsecutiveFailures === "number" ? a.maxConsecutiveFailures : undefined,
    } as NonNullable<ScheduledTask["alert"]>,
  };
}

function taskView(task: ScheduledTask, projectDir: string) {
  const runsDir = join(projectDir, "scheduler", "runs");
  let lastRun: LastRunSummary | null = null;
  try {
    const p = join(runsDir, `${task.id}.json`);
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

  let alertState: unknown;
  if (task.kind === "alert") {
    try {
      const path = join(projectDir, "alerts", "state.json");
      if (existsSync(path)) {
        const parsed = JSON.parse(readFileSync(path, "utf-8")) as { data?: Record<string, unknown> };
        alertState = parsed.data?.[task.id];
      }
    } catch {
      alertState = undefined;
    }
  }

  return {
    id: task.id,
    name: task.name,
    kind: task.kind ?? "report",
    cron: task.cron,
    queryCount: task.queries.length,
    queries: task.queries.map((q) => ({ title: q.title, sql: q.sql })),
    note: task.note,
    enabled: task.enabled,
    alert: task.alert,
    alertState,
    consecutiveFailures: task.consecutiveFailures,
    maxConsecutiveFailures: task.maxConsecutiveFailures,
    lastRunAt: task.lastRunAt,
    lastError: task.lastError,
    lastReportPath: task.lastReportPath,
    createdAt: task.createdAt,
    lastRun,
  };
}

export function createScheduledTasksRouter(deps: DashboardDependencies): Router {
  const router = Router();
  const scopeFor = (res: Response) => scopeOf(res, fallbackScope(deps));

  router.get("/api/scheduled-tasks", (_req: Request, res: Response) => {
    try {
      const projectDir = scopeFor(res).projectDir;
      const tasks = new SchedulerTaskStore(projectDir).list().map((t) => taskView(t, projectDir));
      res.json({
        data: {
          tasks,
          total: tasks.length,
          enabled: tasks.filter((t) => t.enabled).length,
        },
        meta: { requestId: randomUUID() },
      });
    } catch (err) {
      fail(res, 500, "SCHEDULED_TASKS_ERROR", err instanceof Error ? err.message : "获取定时任务失败");
    }
  });

  router.post("/api/scheduled-tasks", writeTokenGuard, (req: Request, res: Response) => {
    try {
      const projectDir = scopeFor(res).projectDir;
      const store = new SchedulerTaskStore(projectDir);
      if (store.list().length >= MAX_TASKS) {
        fail(res, 400, "TASK_LIMIT_EXCEEDED", `任务数量已达上限 ${MAX_TASKS}`);
        return;
      }

      const body = (req.body ?? {}) as CreateBody;
      const id = validateId(body.id);
      if (!id) {
        fail(res, 400, "INVALID_TASK_ID", "id 只能是英文/数字/下划线/连字符");
        return;
      }
      if (store.get(id)) {
        fail(res, 409, "TASK_EXISTS", `任务已存在: ${id}`);
        return;
      }
      if (typeof body.name !== "string" || !body.name.trim() || body.name.length > MAX_NAME_LENGTH) {
        fail(res, 400, "INVALID_NAME", `name 必填且不超过 ${MAX_NAME_LENGTH} 字符`);
        return;
      }
      if (typeof body.cron !== "string" || !CRON_RE.test(body.cron.trim())) {
        fail(res, 400, "INVALID_CRON", "cron 必须是标准 5 段表达式");
        return;
      }

      const kind = body.kind === "alert" ? "alert" : "report";
      const queriesResult = validateQueries(body.queries, kind);
      if (!queriesResult.ok) {
        fail(res, 400, "INVALID_QUERIES", queriesResult.message);
        return;
      }
      let alertConfig: ScheduledTask["alert"];
      if (kind === "alert") {
        const alertResult = validateAlert(body.alert);
        if (!alertResult.ok) {
          fail(res, 400, "INVALID_ALERT", alertResult.message);
          return;
        }
        alertConfig = alertResult.alert;
      }

      const task: ScheduledTask = {
        id,
        name: body.name.trim(),
        kind,
        alert: alertConfig,
        cron: body.cron.trim(),
        queries: queriesResult.queries,
        note: typeof body.note === "string" ? body.note : undefined,
        enabled: body.enabled !== false,
        maxConsecutiveFailures: alertConfig?.maxConsecutiveFailures ?? 3,
        consecutiveFailures: 0,
        minIntervalMinutes:
          body.minIntervalMinutes && body.minIntervalMinutes > 0
            ? body.minIntervalMinutes
            : alertConfig?.minIntervalMinutes ?? 10,
        createdAt: new Date().toISOString(),
      };
      store.upsert(task);
      res.status(201).json({ data: taskView(task, projectDir), meta: { requestId: randomUUID() } });
    } catch (err) {
      fail(res, 500, "SCHEDULED_TASK_CREATE_ERROR", err instanceof Error ? err.message : "创建任务失败");
    }
  });

  router.patch("/api/scheduled-tasks/:id", writeTokenGuard, (req: Request, res: Response) => {
    try {
      const projectDir = scopeFor(res).projectDir;
      const store = new SchedulerTaskStore(projectDir);
      const task = store.get(req.params.id as string);
      if (!task) {
        fail(res, 404, "TASK_NOT_FOUND", "任务不存在");
        return;
      }
      const body = (req.body ?? {}) as Partial<CreateBody>;
      if (body.name !== undefined) {
        if (typeof body.name !== "string" || !body.name.trim() || body.name.length > MAX_NAME_LENGTH) {
          fail(res, 400, "INVALID_NAME", `name 必填且不超过 ${MAX_NAME_LENGTH} 字符`);
          return;
        }
        task.name = body.name.trim();
      }
      if (body.cron !== undefined) {
        if (typeof body.cron !== "string" || !CRON_RE.test(body.cron.trim())) {
          fail(res, 400, "INVALID_CRON", "cron 必须是标准 5 段表达式");
          return;
        }
        task.cron = body.cron.trim();
      }
      if (body.note !== undefined) task.note = typeof body.note === "string" ? body.note : undefined;
      if (body.enabled !== undefined) task.enabled = Boolean(body.enabled);
      if (body.minIntervalMinutes !== undefined) {
        if (!Number.isFinite(body.minIntervalMinutes) || body.minIntervalMinutes <= 0) {
          fail(res, 400, "INVALID_INTERVAL", "minIntervalMinutes 必须是正数");
          return;
        }
        task.minIntervalMinutes = body.minIntervalMinutes;
      }
      if (body.queries !== undefined) {
        const queriesResult = validateQueries(body.queries, task.kind === "alert" ? "alert" : "report");
        if (!queriesResult.ok) {
          fail(res, 400, "INVALID_QUERIES", queriesResult.message);
          return;
        }
        task.queries = queriesResult.queries;
        // SQL 变更后旧口径快照失效
        task.caliberSnapshot = undefined;
      }
      if (body.alert !== undefined) {
        const alertResult = validateAlert(body.alert);
        if (!alertResult.ok) {
          fail(res, 400, "INVALID_ALERT", alertResult.message);
          return;
        }
        task.alert = alertResult.alert;
        task.kind = "alert";
      }

      store.upsert(task);
      res.json({ data: taskView(task, projectDir), meta: { requestId: randomUUID() } });
    } catch (err) {
      fail(res, 500, "SCHEDULED_TASK_UPDATE_ERROR", err instanceof Error ? err.message : "更新任务失败");
    }
  });

  router.delete("/api/scheduled-tasks/:id", writeTokenGuard, (req: Request, res: Response) => {
    try {
      const projectDir = scopeFor(res).projectDir;
      const removed = new SchedulerTaskStore(projectDir).remove(req.params.id as string);
      if (!removed) {
        fail(res, 404, "TASK_NOT_FOUND", "任务不存在");
        return;
      }
      res.json({ data: { deleted: true, id: req.params.id }, meta: { requestId: randomUUID() } });
    } catch (err) {
      fail(res, 500, "SCHEDULED_TASK_DELETE_ERROR", err instanceof Error ? err.message : "删除任务失败");
    }
  });

  router.post("/api/scheduled-tasks/:id/pause", writeTokenGuard, (req: Request, res: Response) => {
    toggleTask(req, res, false);
  });
  router.post("/api/scheduled-tasks/:id/resume", writeTokenGuard, (req: Request, res: Response) => {
    toggleTask(req, res, true);
  });

  function toggleTask(req: Request, res: Response, enabled: boolean): void {
    try {
      const projectDir = scopeFor(res).projectDir;
      const store = new SchedulerTaskStore(projectDir);
      const task = store.get(req.params.id as string);
      if (!task) {
        fail(res, 404, "TASK_NOT_FOUND", "任务不存在");
        return;
      }
      task.enabled = enabled;
      if (enabled) {
        task.consecutiveFailures = 0;
        task.lastError = undefined;
      }
      store.upsert(task);
      res.json({ data: taskView(task, projectDir), meta: { requestId: randomUUID() } });
    } catch (err) {
      fail(res, 500, "SCHEDULED_TASK_TOGGLE_ERROR", err instanceof Error ? err.message : "更新任务状态失败");
    }
  }

  router.post("/api/scheduled-tasks/:id/run", writeTokenGuard, async (req: Request, res: Response) => {
    const scope = scopeFor(res);
    if (!scope.engine) {
      fail(res, 503, "PROJECT_ENGINE_UNAVAILABLE", scope.degradedMessage ?? "该项目数据库暂不可用");
      return;
    }
    try {
      const store = new SchedulerTaskStore(scope.projectDir);
      const task = store.get(req.params.id as string);
      if (!task) {
        fail(res, 404, "TASK_NOT_FOUND", "任务不存在");
        return;
      }
      const config = deps.runtimeConfig ?? loadConfig({ cwd: scope.cwd });
      const security = deps.security ?? new SecurityChecker(toSecurityConfig(loadConfig({ cwd: scope.cwd })));
      const persistence = new PersistenceManager(config.globalConfigDir, scope.projectDir);

      if (task.kind === "alert") {
        const result = await runAlertTask(task, {
          engine: scope.engine,
          alertsDir: join(scope.projectDir, "alerts"),
          queryTimeoutMs: config.localQueryTimeoutMs,
        });
        store.upsert(task);
        res.json({
          data: {
            kind: "alert",
            taskId: task.id,
            ok: result.ok,
            fired: result.fired,
            suppressed: result.suppressed,
            value: result.value,
            rowCount: result.rowCount,
            error: result.error,
            event: result.event,
            state: result.state,
          },
          meta: { requestId: randomUUID() },
        });
        return;
      }

      const result = await runScheduledTask(
        task,
        {
          engine: scope.engine,
          reportsDir: join(scope.projectDir, "reports"),
          runsDir: join(scope.projectDir, "scheduler", "runs"),
          security,
          queryTimeoutMs: config.localQueryTimeoutMs,
          loadVerifiedQueries: () => persistence.loadVerifiedQueries(),
        },
        { force: true },
      );
      store.upsert(task);
      res.json({
        data: {
          kind: "report",
          taskId: task.id,
          ok: result.ok,
          error: result.error,
          reportPath: result.reportPath,
          queryResults: result.queryResults.map((q) => ({
            title: q.title,
            ok: q.ok,
            rowCount: q.rowCount,
            error: q.error,
          })),
        },
        meta: { requestId: randomUUID() },
      });
    } catch (err) {
      fail(res, 500, "SCHEDULED_TASK_RUN_ERROR", err instanceof Error ? err.message : "执行任务失败");
    }
  });

  router.get("/api/scheduled-tasks/:id/events", (req: Request, res: Response) => {
    try {
      const projectDir = scopeFor(res).projectDir;
      const limit = Math.min(200, Math.max(1, Number(req.query.limit ?? 50) || 50));
      const path = join(projectDir, "alerts", "events.jsonl");
      if (!existsSync(path)) {
        res.json({ data: { events: [] }, meta: { requestId: randomUUID() } });
        return;
      }
      const events = readFileSync(path, "utf-8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          try {
            return JSON.parse(line) as Record<string, unknown>;
          } catch {
            return null;
          }
        })
        .filter((event): event is Record<string, unknown> => event !== null)
        .filter((event) => event.alertId === req.params.id)
        .slice(-limit)
        .reverse();
      res.json({ data: { events }, meta: { requestId: randomUUID() } });
    } catch (err) {
      fail(res, 500, "ALERT_EVENTS_ERROR", err instanceof Error ? err.message : "读取告警事件失败");
    }
  });

  return router;
}
