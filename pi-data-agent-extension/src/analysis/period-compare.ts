/**
 * v0.22 R-8 — 周期对比（环比 / 同比）
 *
 * - 当前窗口 vs 等长上一窗口（previous_period）或去年同期（same_period_last_year）
 * - 同一套过滤条件与口径
 * - 输出当前/上一期/绝对变化/百分比变化/可选维度拆分
 * - 部分期护栏：时间列 max < current_end 时标注“不完整”，并给截至同一日期的可比口径
 */

import { quoteSqlIdentifier } from "../utils/sql.js";
import { TemplateParamError } from "./pm-templates.js";
import { assertSafeExpression, requireAggregate, requireDate, requireString } from "./attribution.js";

export type ComparisonMode = "previous_period" | "same_period_last_year";

export interface PeriodCompareParams {
  metric_sql: string;
  time_column: string;
  current_start: string;
  current_end: string;
  comparison: ComparisonMode;
  dimension?: string;
  where?: string;
  /** 由 comparison 推导出的对比窗口（只读） */
  previous_start: string;
  previous_end: string;
}

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const asDate = (value: string): Date => new Date(`${value}T00:00:00Z`);
const asIsoDate = (date: Date): string => date.toISOString().slice(0, 10);

function addDays(date: Date, days: number): Date {
  const next = new Date(date);
  next.setUTCDate(next.getUTCDate() + days);
  return next;
}

function inclusiveDays(start: string, end: string): number {
  return Math.round((asDate(end).getTime() - asDate(start).getTime()) / 86_400_000) + 1;
}

/** 去年同期；2/29 在非闰年回退到 2/28 */
function shiftYear(date: Date): Date {
  const year = date.getUTCFullYear() - 1;
  const month = date.getUTCMonth();
  const day = date.getUTCDate();
  const candidate = new Date(Date.UTC(year, month, day));
  if (candidate.getUTCMonth() !== month) {
    return new Date(Date.UTC(year, month + 1, 0));
  }
  return candidate;
}

export function comparisonWindow(
  currentStart: string,
  currentEnd: string,
  comparison: ComparisonMode,
): { start: string; end: string } {
  if (comparison === "same_period_last_year") {
    return {
      start: asIsoDate(shiftYear(asDate(currentStart))),
      end: asIsoDate(shiftYear(asDate(currentEnd))),
    };
  }
  const length = inclusiveDays(currentStart, currentEnd);
  const end = addDays(asDate(currentStart), -1);
  const start = addDays(end, -(length - 1));
  return { start: asIsoDate(start), end: asIsoDate(end) };
}

export function validatePeriodCompareParams(params: Record<string, unknown>): PeriodCompareParams {
  const metric_sql = requireAggregate(params, "metric_sql");
  const time_column = requireString(params, "time_column");
  if (!IDENT_RE.test(time_column)) throw new TemplateParamError("time_column", "time_column 必须是合法列名");
  const current_start = requireDate(params, "current_start");
  const current_end = requireDate(params, "current_end");
  if (current_start > current_end) throw new TemplateParamError("current_start", "当前窗口开始晚于结束");

  const comparison = requireString(params, "comparison") as ComparisonMode;
  if (comparison !== "previous_period" && comparison !== "same_period_last_year") {
    throw new TemplateParamError("comparison", "comparison 只允许 previous_period / same_period_last_year");
  }

  let dimension: string | undefined;
  if (params.dimension !== undefined) {
    if (typeof params.dimension !== "string" || !IDENT_RE.test(params.dimension.trim())) {
      throw new TemplateParamError("dimension", "dimension 必须是合法列名");
    }
    dimension = params.dimension.trim();
  }

  let where: string | undefined;
  if (params.where !== undefined) {
    if (typeof params.where !== "string") throw new TemplateParamError("where", "where 必须是字符串");
    where = params.where.trim();
    if (where) assertSafeExpression(where, "where");
  }

  const previous = comparisonWindow(current_start, current_end, comparison);
  return {
    metric_sql,
    time_column,
    current_start,
    current_end,
    comparison,
    dimension,
    where,
    previous_start: previous.start,
    previous_end: previous.end,
  };
}

function windowWhere(params: PeriodCompareParams, start: string, end: string): string {
  const time = quoteSqlIdentifier(params.time_column);
  const where = params.where ? ` AND (${params.where})` : "";
  return `${time} >= DATE '${start}' AND ${time} <= DATE '${end}'${where}`;
}

export function buildPeriodCompareSqls(
  table: string,
  params: PeriodCompareParams,
): {
  currentSql: string;
  previousSql: string;
  currentDimensionSql?: string;
  previousDimensionSql?: string;
} {
  const tableRef = quoteSqlIdentifier(table);
  const buildTotal = (start: string, end: string) =>
    `SELECT (${params.metric_sql}) AS value FROM ${tableRef} WHERE ${windowWhere(params, start, end)}`;
  const buildDimension = (start: string, end: string) => {
    const dim = quoteSqlIdentifier(params.dimension!);
    return `SELECT CAST(${dim} AS VARCHAR) AS factor, (${params.metric_sql}) AS value ` +
      `FROM ${tableRef} WHERE ${windowWhere(params, start, end)} GROUP BY 1`;
  };

  const result: {
    currentSql: string;
    previousSql: string;
    currentDimensionSql?: string;
    previousDimensionSql?: string;
  } = {
    currentSql: buildTotal(params.current_start, params.current_end),
    previousSql: buildTotal(params.previous_start, params.previous_end),
  };
  if (params.dimension) {
    result.currentDimensionSql = buildDimension(params.current_start, params.current_end);
    result.previousDimensionSql = buildDimension(params.previous_start, params.previous_end);
  }
  return result;
}

/** 查询时间列最大值（部分期护栏） */
export function buildMaxTimeSql(table: string, timeColumn: string): string {
  return `SELECT MAX(${quoteSqlIdentifier(timeColumn)}) FROM ${quoteSqlIdentifier(table)}`;
}

export interface PeriodBreakdownItem {
  factor: string;
  current: number;
  previous: number;
  delta: number;
  deltaPct?: number;
}

export interface PeriodCompareResult {
  current: number;
  previous: number;
  delta: number;
  deltaPct?: number;
  breakdown?: PeriodBreakdownItem[];
}

function pctChange(current: number, previous: number): number | undefined {
  return previous === 0 ? undefined : (current - previous) / previous;
}

function toNumber(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

export function computePeriodCompare(
  currentTotal: unknown,
  previousTotal: unknown,
  currentRows?: Array<{ factor: unknown; value: unknown }>,
  previousRows?: Array<{ factor: unknown; value: unknown }>,
): PeriodCompareResult {
  const current = toNumber(currentTotal);
  const previous = toNumber(previousTotal);
  const delta = current - previous;

  const result: PeriodCompareResult = {
    current,
    previous,
    delta,
    deltaPct: pctChange(current, previous),
  };

  if (currentRows && previousRows) {
    const cur = new Map<string, number>();
    const prev = new Map<string, number>();
    for (const row of currentRows) {
      const key = row.factor == null ? "(null)" : String(row.factor);
      cur.set(key, (cur.get(key) ?? 0) + toNumber(row.value));
    }
    for (const row of previousRows) {
      const key = row.factor == null ? "(null)" : String(row.factor);
      prev.set(key, (prev.get(key) ?? 0) + toNumber(row.value));
    }
    const factors = new Set([...cur.keys(), ...prev.keys()]);
    const breakdown: PeriodBreakdownItem[] = [];
    for (const factor of factors) {
      const c = cur.get(factor) ?? 0;
      const p = prev.get(factor) ?? 0;
      breakdown.push({
        factor,
        current: c,
        previous: p,
        delta: c - p,
        deltaPct: pctChange(c, p),
      });
    }
    breakdown.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
    result.breakdown = breakdown;
  }

  return result;
}

/** 部分期：把当前窗口截到数据可用日期，并给出等长对比窗口的可比口径 */
export interface PartialPeriodInfo {
  availableEnd: string;
  comparableCurrent: number;
  comparablePrevious: number;
  comparableDelta: number;
  comparableDeltaPct?: number;
}

export function computePartialPeriod(
  availableEnd: string,
  comparableCurrent: unknown,
  comparablePrevious: unknown,
): PartialPeriodInfo {
  const current = toNumber(comparableCurrent);
  const previous = toNumber(comparablePrevious);
  return {
    availableEnd,
    comparableCurrent: current,
    comparablePrevious: previous,
    comparableDelta: current - previous,
    comparableDeltaPct: pctChange(current, previous),
  };
}

/** 可比窗口：当前期 [start, availableEnd]，对比期从 previous_start 起等长 */
export function comparableWindows(
  params: PeriodCompareParams,
  availableEnd: string,
): { currentStart: string; currentEnd: string; previousStart: string; previousEnd: string } {
  const days = inclusiveDays(params.current_start, availableEnd) - 1;
  return {
    currentStart: params.current_start,
    currentEnd: availableEnd,
    previousStart: params.previous_start,
    previousEnd: asIsoDate(addDays(asDate(params.previous_start), days)),
  };
}

export function formatPeriodCompare(
  params: PeriodCompareParams,
  result: PeriodCompareResult,
  partial?: PartialPeriodInfo,
): string {
  const sign = (n: number) => `${n >= 0 ? "+" : ""}${n}`;
  const pct = (v?: number) => (v === undefined ? "—" : `${(v * 100).toFixed(2)}%`);
  const lines = [
    `📊 周期对比`,
    `指标：${params.metric_sql}｜时间列：${params.time_column}`,
    `当前期：${params.current_start} ~ ${params.current_end}；对比期：${params.previous_start} ~ ${params.previous_end}（${params.comparison}）`,
    ``,
    `当前：${result.current}`,
    `对比：${result.previous}`,
    `变化：${sign(result.delta)}（${pct(result.deltaPct)}）`,
  ];

  if (result.breakdown && result.breakdown.length > 0) {
    lines.push("", "维度拆分：");
    for (const item of result.breakdown.slice(0, 10)) {
      lines.push(`  - ${item.factor}: ${sign(item.delta)}（${pct(item.deltaPct)}）｜${item.previous} → ${item.current}`);
    }
  }

  if (partial) {
    lines.push(
      "",
      `⚠ 当前期不完整：数据截止 ${partial.availableEnd}，晚于该日期的对比不可比。`,
      `可比口径（截至 ${partial.availableEnd}）：当前 ${partial.comparableCurrent} / 对比 ${partial.comparablePrevious}` +
        `，变化 ${sign(partial.comparableDelta)}（${pct(partial.comparableDeltaPct)}）。`,
    );
  }

  lines.push(
    "",
    `📌 方法：两期使用同一过滤条件与同一指标表达式；previous_period 取等长上一窗口，same_period_last_year 取去年同期。`,
    `⚠ 局限：只做确定性对比，不做因果推断；部分期已给可比口径，仍需人工确认业务事件。`,
  );
  return lines.join("\n");
}
