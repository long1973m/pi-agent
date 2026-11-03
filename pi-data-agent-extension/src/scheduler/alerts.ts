/**
 * v0.22 R-6 — 异常哨兵
 *
 * 复用 scheduler 任务模型，新增 kind="alert"：
 * - 检测类型：threshold（阈值 / 百分比变化）、empty（0 行）、failure（查询失败）
 * - 规则：minInterval 去重、静默期只记录不推送、有效期外不运行、连续失败自暂停
 * - 状态：<project>/alerts/state.json（revisioned）
 * - 事件：<project>/alerts/events.jsonl（append-only）
 *
 * 时间通过 opts.now 注入，便于假时钟测试。
 */

import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { AtomicStore } from "../dashboard/services/atomic-store.js";
import type { ScheduledTask } from "./task-store.js";

export type AlertType = "threshold" | "empty" | "failure";
export type AlertComparator = "gt" | "lt" | "gte" | "lte" | "abs_change_pct";

export interface AlertMuteWindow {
  /** HH:MM（本地时间） */
  start: string;
  /** HH:MM；end < start 表示跨夜 */
  end: string;
}

export interface AlertConfig {
  type: AlertType;
  comparator?: AlertComparator;
  threshold?: number;
  /** 去重窗口（分钟，默认 60） */
  minIntervalMinutes?: number;
  muteWindows?: AlertMuteWindow[];
  /** ISO 时间；有效期外不运行 */
  effectiveFrom?: string;
  effectiveTo?: string;
  maxConsecutiveFailures?: number;
}

export interface AlertState {
  lastValue?: number | null;
  lastFiredAt?: string;
  lastRunAt?: string;
  consecutiveFailures: number;
  lastError?: string;
}

export interface AlertEvent {
  id: string;
  alertId: string;
  firedAt: string;
  type: AlertType;
  value: number | null;
  comparator?: AlertComparator;
  threshold?: number;
  message: string;
  /** 被抑制时不为推送事件（仅留痕） */
  suppressed?: "mute-window" | "min-interval";
}

export interface AlertRunDeps {
  engine: {
    executeQueryWithLimit(
      sql: string,
      timeoutMs?: number,
    ): Promise<{
      columns: Array<{ name: string; type?: string }>;
      rows: unknown[][];
      totalRowCount: number;
      returnedRowCount: number;
      truncated: boolean;
      executionTimeMs?: number;
    }>;
  };
  /** <project>/alerts */
  alertsDir: string;
  queryTimeoutMs?: number;
}

export interface AlertRunResult {
  taskId: string;
  ok: boolean;
  fired: boolean;
  suppressed?: "mute-window" | "min-interval" | "not-effective" | "disabled";
  value?: number | null;
  rowCount?: number;
  error?: string;
  event?: AlertEvent;
  state: AlertState;
}

const DEFAULT_MIN_INTERVAL_MINUTES = 60;
const DEFAULT_MAX_FAILURES = 3;

class AlertStateStore {
  private store: AtomicStore<Record<string, AlertState>>;

  constructor(alertsDir: string) {
    this.store = new AtomicStore<Record<string, AlertState>>(join(alertsDir, "state.json"));
  }

  get(alertId: string): AlertState {
    return this.store.read()?.data?.[alertId] ?? { consecutiveFailures: 0 };
  }

  set(alertId: string, state: AlertState): void {
    const all = this.store.read()?.data ?? {};
    all[alertId] = state;
    this.store.write(all, -1, `alert:${alertId}`);
  }
}

/** HH:MM → 当日分钟数 */
function parseHm(value: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return hour * 60 + minute;
}

/** 当前是否在静默期（支持跨夜窗口，本地时间） */
export function isMuted(now: Date, windows: AlertMuteWindow[] = []): boolean {
  const current = now.getHours() * 60 + now.getMinutes();
  for (const window of windows) {
    const start = parseHm(window.start);
    const end = parseHm(window.end);
    if (start === null || end === null) continue;
    if (start <= end) {
      if (current >= start && current < end) return true;
    } else if (current >= start || current < end) {
      // 跨夜：22:00 ~ 08:00
      return true;
    }
  }
  return false;
}

/** 当前是否在有效期内 */
export function isEffective(now: Date, config: AlertConfig): boolean {
  if (config.effectiveFrom) {
    const from = new Date(config.effectiveFrom);
    if (!Number.isNaN(from.getTime()) && now < from) return false;
  }
  if (config.effectiveTo) {
    const to = new Date(config.effectiveTo);
    if (!Number.isNaN(to.getTime()) && now > to) return false;
  }
  return true;
}

/** 阈值比较 */
export function compareThreshold(
  value: number,
  previous: number | null | undefined,
  comparator: AlertComparator,
  threshold: number,
): boolean {
  switch (comparator) {
    case "gt":
      return value > threshold;
    case "lt":
      return value < threshold;
    case "gte":
      return value >= threshold;
    case "lte":
      return value <= threshold;
    case "abs_change_pct":
      if (previous === null || previous === undefined || previous === 0) return false;
      return Math.abs((value - previous) / previous) >= threshold;
    default:
      return false;
  }
}

function writeEvent(alertsDir: string, event: AlertEvent): void {
  try {
    mkdirSync(alertsDir, { recursive: true });
    appendFileSync(join(alertsDir, "events.jsonl"), `${JSON.stringify(event)}\n`, "utf-8");
  } catch {
    // 事件落盘失败不影响状态更新
  }
}

/**
 * 执行一个告警任务。
 *
 * 调用方负责把 task 的 enabled/consecutiveFailures/lastError 回写任务存储。
 */
export async function runAlertTask(
  task: ScheduledTask,
  deps: AlertRunDeps,
  opts: { now?: Date } = {},
): Promise<AlertRunResult> {
  const now = opts.now ?? new Date();
  const nowIso = now.toISOString();
  const config = task.alert;
  const stateStore = new AlertStateStore(deps.alertsDir);
  const state = stateStore.get(task.id);

  if (!config) {
    return {
      taskId: task.id,
      ok: false,
      fired: false,
      error: "任务不是告警类型（缺少 alert 配置）",
      state,
    };
  }

  if (!task.enabled) {
    return { taskId: task.id, ok: true, fired: false, suppressed: "disabled", state };
  }

  if (!isEffective(now, config)) {
    return { taskId: task.id, ok: true, fired: false, suppressed: "not-effective", state };
  }

  const sql = task.queries[0]?.sql;
  if (!sql) {
    return { taskId: task.id, ok: false, fired: false, error: "告警任务缺少 SQL", state };
  }

  const maxFailures = config.maxConsecutiveFailures ?? task.maxConsecutiveFailures ?? DEFAULT_MAX_FAILURES;
  const minInterval = config.minIntervalMinutes ?? task.minIntervalMinutes ?? DEFAULT_MIN_INTERVAL_MINUTES;

  let rowCount = 0;
  let value: number | null = null;
  let queryError: string | null = null;

  try {
    const result = await deps.engine.executeQueryWithLimit(sql, deps.queryTimeoutMs);
    rowCount = result.totalRowCount;
    const raw = result.rows[0]?.[0];
    value = raw === null || raw === undefined ? null : Number(raw);
    if (value !== null && !Number.isFinite(value)) value = null;
  } catch (err) {
    queryError = err instanceof Error ? err.message : String(err);
  }

  state.lastRunAt = nowIso;

  // 查询失败
  if (queryError !== null) {
    state.consecutiveFailures += 1;
    state.lastError = queryError;
    if (state.consecutiveFailures >= maxFailures) {
      state.lastError = `${queryError}（连续失败 ${state.consecutiveFailures} 次，已自动暂停）`;
      task.enabled = false;
    }
    stateStore.set(task.id, state);

    if (config.type !== "failure") {
      return { taskId: task.id, ok: false, fired: false, error: queryError, state };
    }
    return fireOrSuppress(task, config, state, stateStore, deps.alertsDir, now, {
      value: null,
      rowCount,
      message: `告警「${task.name}」查询失败：${queryError}`,
      minInterval,
    });
  }

  // 查询成功：失败计数清零
  state.consecutiveFailures = 0;
  state.lastError = undefined;

  const previous = state.lastValue ?? null;
  state.lastValue = value;

  let shouldFire = false;
  let message = "";

  if (config.type === "empty") {
    shouldFire = rowCount === 0 || resultRowsEmpty(rowCount);
    message = `告警「${task.name}」查询返回 0 行`;
  } else if (config.type === "threshold") {
    if (config.comparator === undefined || config.threshold === undefined || value === null) {
      stateStore.set(task.id, state);
      return {
        taskId: task.id,
        ok: false,
        fired: false,
        error: "threshold 告警需要 comparator 与 threshold，且查询需返回数值",
        state,
      };
    }
    shouldFire = compareThreshold(value, previous, config.comparator, config.threshold);
    message =
      `告警「${task.name}」触发：当前值 ${value}` +
      `，${config.comparator} ${config.threshold}` +
      (config.comparator === "abs_change_pct" && previous !== null ? `（上期 ${previous}）` : "");
  } else {
    // type=failure：查询成功即不触发
    shouldFire = false;
  }

  if (!shouldFire) {
    stateStore.set(task.id, state);
    return { taskId: task.id, ok: true, fired: false, value, rowCount, state };
  }

  return fireOrSuppress(task, config, state, stateStore, deps.alertsDir, now, {
    value,
    rowCount,
    message,
    minInterval,
  });
}

function resultRowsEmpty(rowCount: number): boolean {
  return rowCount === 0;
}

function fireOrSuppress(
  task: ScheduledTask,
  config: AlertConfig,
  state: AlertState,
  stateStore: AlertStateStore,
  alertsDir: string,
  now: Date,
  input: { value: number | null; rowCount: number; message: string; minInterval: number },
): AlertRunResult {
  const nowIso = now.toISOString();

  // 静默期：只记录，不推送，也不更新 lastFiredAt（窗口结束后仍可触发）
  if (isMuted(now, config.muteWindows)) {
    const event: AlertEvent = {
      id: `alert_evt_${randomUUID()}`,
      alertId: task.id,
      firedAt: nowIso,
      type: config.type,
      value: input.value,
      comparator: config.comparator,
      threshold: config.threshold,
      message: input.message,
      suppressed: "mute-window",
    };
    writeEvent(alertsDir, event);
    stateStore.set(task.id, state);
    return {
      taskId: task.id,
      ok: true,
      fired: false,
      suppressed: "mute-window",
      value: input.value,
      rowCount: input.rowCount,
      event,
      state,
    };
  }

  // 去重窗口
  if (state.lastFiredAt) {
    const elapsedMinutes = (now.getTime() - new Date(state.lastFiredAt).getTime()) / 60_000;
    if (elapsedMinutes < input.minInterval) {
      stateStore.set(task.id, state);
      return {
        taskId: task.id,
        ok: true,
        fired: false,
        suppressed: "min-interval",
        value: input.value,
        rowCount: input.rowCount,
        state,
      };
    }
  }

  const event: AlertEvent = {
    id: `alert_evt_${randomUUID()}`,
    alertId: task.id,
    firedAt: nowIso,
    type: config.type,
    value: input.value,
    comparator: config.comparator,
    threshold: config.threshold,
    message: input.message,
  };
  writeEvent(alertsDir, event);
  state.lastFiredAt = nowIso;
  stateStore.set(task.id, state);

  return {
    taskId: task.id,
    ok: true,
    fired: true,
    value: input.value,
    rowCount: input.rowCount,
    event,
    state,
  };
}
