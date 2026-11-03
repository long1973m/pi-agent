/**
 * v0.22 R-6 — 异常哨兵：阈值/空结果/失败 + 静默期/有效期/去重/自暂停（假时钟）
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runAlertTask, compareThreshold, isMuted } from "../scheduler/alerts.js";
import type { ScheduledTask } from "../scheduler/task-store.js";
import { loadConfig, toSecurityConfig } from "../config.js";
import { SecurityChecker } from "../security.js";
import { PersistenceManager } from "../persistence.js";
import { createScheduleReportTool } from "../tools/schedule-report.js";
import { CURRENT_SCHEMA_VERSION } from "../store/revisioned-store.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "v022-alert-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function makeTask(over: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: "alert-1",
    name: "日销售额跌破阈值",
    kind: "alert",
    cron: "*/30 * * * *",
    queries: [{ title: "总额", sql: "SELECT SUM(amount) AS v FROM orders" }],
    alert: {
      type: "threshold",
      comparator: "gt",
      threshold: 100,
      minIntervalMinutes: 60,
      maxConsecutiveFailures: 3,
    },
    enabled: true,
    maxConsecutiveFailures: 3,
    consecutiveFailures: 0,
    minIntervalMinutes: 60,
    createdAt: "2026-11-01T00:00:00Z",
    ...over,
  };
}

function engineReturning(value: number | null, rowCount = 1) {
  return {
    executeQueryWithLimit: async () => ({
      columns: [{ name: "v", type: "DOUBLE" }],
      rows: rowCount === 0 || value === null ? [] : [[value]],
      totalRowCount: rowCount,
      returnedRowCount: rowCount,
      truncated: false,
    }),
  };
}

function engineFailing(message: string) {
  return {
    executeQueryWithLimit: async () => {
      throw new Error(message);
    },
  };
}

function events(): Array<Record<string, unknown>> {
  const path = join(dir, "alerts", "events.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf-8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("R-6 阈值与去重", () => {
  it("越界只触发一次；minInterval 内抑制；窗口后再次触发", async () => {
    const task = makeTask();
    const deps = { engine: engineReturning(120), alertsDir: join(dir, "alerts") };
    const t0 = new Date("2026-11-02T10:00:00Z");

    const first = await runAlertTask(task, deps, { now: t0 });
    expect(first.fired).toBe(true);
    expect(first.event?.message).toContain("当前值 120");

    const second = await runAlertTask(task, deps, {
      now: new Date(t0.getTime() + 10 * 60_000),
    });
    expect(second.fired).toBe(false);
    expect(second.suppressed).toBe("min-interval");

    const third = await runAlertTask(task, deps, {
      now: new Date(t0.getTime() + 61 * 60_000),
    });
    expect(third.fired).toBe(true);

    const list = events();
    expect(list).toHaveLength(2);
    expect(list[0].alertId).toBe("alert-1");
  });

  it("abs_change_pct 需要上期值", async () => {
    const task = makeTask({
      alert: { type: "threshold", comparator: "abs_change_pct", threshold: 0.2, minIntervalMinutes: 1 },
    });
    const t0 = new Date("2026-11-02T10:00:00Z");
    const first = await runAlertTask(
      task,
      { engine: engineReturning(120), alertsDir: join(dir, "alerts") },
      { now: t0 },
    );
    expect(first.fired).toBe(false);

    const second = await runAlertTask(
      task,
      { engine: engineReturning(160), alertsDir: join(dir, "alerts") },
      { now: new Date(t0.getTime() + 2 * 60_000) },
    );
    expect(second.fired).toBe(true);
  });

  it("compareThreshold 边界", () => {
    expect(compareThreshold(100, null, "gt", 100)).toBe(false);
    expect(compareThreshold(101, null, "gt", 100)).toBe(true);
    expect(compareThreshold(100, null, "gte", 100)).toBe(true);
    expect(compareThreshold(100, 80, "abs_change_pct", 0.2)).toBe(true);
    expect(compareThreshold(100, 0, "abs_change_pct", 0.2)).toBe(false);
  });
});

describe("R-6 静默期 / 有效期 / 空结果", () => {
  it("静默期只记录不推送，窗口结束后可触发", async () => {
    const task = makeTask({
      alert: {
        type: "threshold",
        comparator: "gt",
        threshold: 100,
        minIntervalMinutes: 1,
        muteWindows: [{ start: "22:00", end: "08:00" }],
      },
    });
    const deps = { engine: engineReturning(120), alertsDir: join(dir, "alerts") };

    const night = new Date(2026, 10, 2, 23, 30);
    const muted = await runAlertTask(task, deps, { now: night });
    expect(muted.fired).toBe(false);
    expect(muted.suppressed).toBe("mute-window");
    expect(muted.state.lastFiredAt).toBeUndefined();

    const list = events();
    expect(list).toHaveLength(1);
    expect(list[0].suppressed).toBe("mute-window");

    const morning = new Date(2026, 10, 3, 9, 0);
    const fired = await runAlertTask(task, deps, { now: morning });
    expect(fired.fired).toBe(true);
  });

  it("isMuted 支持跨夜窗口", () => {
    const windows = [{ start: "22:00", end: "08:00" }];
    expect(isMuted(new Date(2026, 10, 2, 23, 0), windows)).toBe(true);
    expect(isMuted(new Date(2026, 10, 3, 3, 0), windows)).toBe(true);
    expect(isMuted(new Date(2026, 10, 3, 9, 0), windows)).toBe(false);
    expect(isMuted(new Date(2026, 10, 2, 21, 59), windows)).toBe(false);
  });

  it("有效期外不运行、不写事件", async () => {
    const task = makeTask({
      alert: {
        type: "threshold",
        comparator: "gt",
        threshold: 100,
        effectiveTo: "2026-11-02T00:00:00Z",
      },
    });
    const r = await runAlertTask(
      task,
      { engine: engineReturning(120), alertsDir: join(dir, "alerts") },
      { now: new Date("2026-11-15T00:00:00Z") },
    );
    expect(r.fired).toBe(false);
    expect(r.suppressed).toBe("not-effective");
    expect(events()).toHaveLength(0);
  });

  it("empty 类型在 0 行时触发", async () => {
    const task = makeTask({ alert: { type: "empty", minIntervalMinutes: 1 } });
    const r = await runAlertTask(
      task,
      { engine: engineReturning(null, 0), alertsDir: join(dir, "alerts") },
      { now: new Date("2026-11-02T10:00:00Z") },
    );
    expect(r.fired).toBe(true);
    expect(r.event?.type).toBe("empty");
  });
});

describe("R-6 连续失败自暂停", () => {
  it("失败 3 次后 enabled=false 且错误带自暂停说明", async () => {
    const task = makeTask({
      alert: { type: "failure", minIntervalMinutes: 1, maxConsecutiveFailures: 3 },
    });
    const deps = { engine: engineFailing("connection refused"), alertsDir: join(dir, "alerts") };
    const t0 = new Date("2026-11-02T10:00:00Z");

    for (let i = 0; i < 3; i++) {
      await runAlertTask(task, deps, { now: new Date(t0.getTime() + i * 2 * 60_000) });
    }
    expect(task.enabled).toBe(false);
    expect(task.alert?.maxConsecutiveFailures).toBe(3);
    expect(task.consecutiveFailures).toBeGreaterThanOrEqual(0);

    const state = JSON.parse(readFileSync(join(dir, "alerts", "state.json"), "utf-8"));
    expect(state.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
    expect(state.data["alert-1"].consecutiveFailures).toBe(3);
    expect(state.data["alert-1"].lastError).toContain("自动暂停");
    expect(events().length).toBeGreaterThanOrEqual(1);
  });
});

describe("R-6 schedule_report 创建与 run_now", () => {
  it("创建 alert 任务并能立即运行触发", async () => {
    const config = loadConfig({ cwd: dir, allowedPaths: [dir], autoConfirmWrite: true });
    const persistence = new PersistenceManager(config.globalConfigDir, config.projectConfigDir);
    const engine = engineReturning(250);
    const tool = createScheduleReportTool({
      getRuntime: () => ({
        engine,
        security: new SecurityChecker(toSecurityConfig(config)),
        persistence,
        cwd: dir,
        config,
        dataDictionary: { getAllDictionaries: () => [] } as never,
        queryMemory: { getCurrentDatasetFingerprint: () => null } as never,
        verifiedQueries: { findMatch: () => null } as never,
      }) as never,
    });

    const created = await tool.execute(
      "c1",
      {
        action: "create",
        task_id: "alert-sales",
        name: "销售额阈值",
        kind: "alert",
        cron: "*/30 * * * *",
        queries: [{ title: "总额", sql: "SELECT SUM(amount) AS v FROM orders" }],
        alert: { type: "threshold", comparator: "gt", threshold: 100, min_interval_minutes: 30 },
      },
      undefined,
      undefined,
      { ui: null } as never,
    );
    expect((created.details as { error?: string }).error).toBeUndefined();
    expect((created.details as { kind?: string }).kind).toBe("alert");

    const run = await tool.execute(
      "r1",
      { action: "run_now", task_id: "alert-sales" },
      undefined,
      undefined,
      { ui: null } as never,
    );
    const details = run.details as Record<string, unknown>;
    expect(details.ok).toBe(true);
    expect(details.fired).toBe(true);
    expect(details.value).toBe(250);
    expect((run.content[0] as { text: string }).text).toContain("🚨");
  });
});
