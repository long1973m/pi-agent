/**
 * v0.22 R-3 — 维度贡献度归因（加和型指标）
 *
 * ΔM = M1 - M0；对每个维度值 ΔM_d = M1_d - M0_d；
 * share_d = ΔM_d / ΔM（ΔM=0 时不给 share）。
 * 新出现/消失的分类标注 new / disappeared；Top N 之外的分类合并为 other，
 * 保证 Σ contributions = ΔM。
 *
 * 纯确定性计算，不做因果推断；LLM 只能解释本结果。
 */

import { quoteSqlIdentifier } from "../utils/sql.js";
import { TemplateParamError } from "./pm-templates.js";

export interface AttributionDimensionParams {
  metric_sql: string;
  dimension: string;
  time_column: string;
  current_start: string;
  current_end: string;
  previous_start: string;
  previous_end: string;
  where?: string;
  top_n?: number;
}

export interface DimensionContribution {
  factor: string;
  delta: number;
  share?: number;
  note?: "new" | "disappeared" | "other";
  current: number;
  previous: number;
}

export interface DimensionAttributionResult {
  currentTotal: number;
  previousTotal: number;
  delta: number;
  contributions: DimensionContribution[];
  /** Top N 之外的合并桶（如有） */
  other?: DimensionContribution;
  topN: number;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const AGGREGATE_RE = /\b(?:sum|count|avg|min|max|median|quantile|approx_count_distinct|stddev|var_)\s*\(/i;
const FORBIDDEN_KEYWORDS =
  /\b(?:select|from|where|group\s+by|order\s+by|having|union|intersect|except|join|attach|detach|copy|pragma|create|insert|update|delete|drop|alter|grant|revoke|install|load|export|import)\b/i;

/** 去掉字符串字面量后检查表达式结构，防止注入第二条语句/子查询 */
export function assertSafeExpression(value: string, param: string): void {
  const stripped = value
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/--[^\n]*/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "");

  if (/;/.test(stripped)) throw new TemplateParamError(param, "不允许包含分号（只接受单个表达式）");
  if (/--|\/\*|\*\//.test(value)) throw new TemplateParamError(param, "不允许包含 SQL 注释");
  if (FORBIDDEN_KEYWORDS.test(stripped)) {
    throw new TemplateParamError(param, "不允许包含子查询/语句关键字");
  }
  let depth = 0;
  for (const ch of stripped) {
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth < 0) throw new TemplateParamError(param, "括号不配对");
    }
  }
  if (depth !== 0) throw new TemplateParamError(param, "括号不配对");
}

export function requireString(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw new TemplateParamError(key, `${key} 必填且为非空字符串`);
  }
  return value.trim();
}

export function requireDate(params: Record<string, unknown>, key: string): string {
  const value = requireString(params, key);
  if (!DATE_RE.test(value)) throw new TemplateParamError(key, `${key} 必须是 YYYY-MM-DD`);
  const date = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new TemplateParamError(key, `${key} 不是合法日期`);
  }
  return value;
}

/** 校验 attribution_dimension 参数 */
export function validateAttributionDimensionParams(
  params: Record<string, unknown>,
): AttributionDimensionParams {
  const metric_sql = requireString(params, "metric_sql");
  assertSafeExpression(metric_sql, "metric_sql");
  if (!AGGREGATE_RE.test(metric_sql)) {
    throw new TemplateParamError("metric_sql", "metric_sql 必须是聚合表达式（如 SUM(amount)）");
  }

  const dimension = requireString(params, "dimension");
  if (!IDENT_RE.test(dimension)) throw new TemplateParamError("dimension", "dimension 必须是合法列名");
  const time_column = requireString(params, "time_column");
  if (!IDENT_RE.test(time_column)) throw new TemplateParamError("time_column", "time_column 必须是合法列名");

  const current_start = requireDate(params, "current_start");
  const current_end = requireDate(params, "current_end");
  const previous_start = requireDate(params, "previous_start");
  const previous_end = requireDate(params, "previous_end");
  if (current_start > current_end) throw new TemplateParamError("current_start", "当前窗口开始晚于结束");
  if (previous_start > previous_end) throw new TemplateParamError("previous_start", "对比窗口开始晚于结束");

  let where: string | undefined;
  if (params.where !== undefined) {
    if (typeof params.where !== "string") throw new TemplateParamError("where", "where 必须是字符串");
    where = params.where.trim();
    if (where) assertSafeExpression(where, "where");
  }

  let top_n = 10;
  if (params.top_n !== undefined) {
    const n = Number(params.top_n);
    if (!Number.isFinite(n) || n < 1 || n > 100) {
      throw new TemplateParamError("top_n", "top_n 必须是 1~100 的整数");
    }
    top_n = Math.floor(n);
  }

  return {
    metric_sql,
    dimension,
    time_column,
    current_start,
    current_end,
    previous_start,
    previous_end,
    where,
    top_n,
  };
}

/** 生成当前期/对比期的两条聚合 SQL（按维度分组） */
export function buildDimensionAttributionSqls(
  table: string,
  params: AttributionDimensionParams,
): { currentSql: string; previousSql: string } {
  const tableRef = quoteSqlIdentifier(table);
  const dim = quoteSqlIdentifier(params.dimension);
  const time = quoteSqlIdentifier(params.time_column);
  const where = params.where ? ` AND (${params.where})` : "";

  const build = (start: string, end: string) =>
    `SELECT CAST(${dim} AS VARCHAR) AS factor, ${params.metric_sql} AS value ` +
    `FROM ${tableRef} ` +
    `WHERE ${time} >= DATE '${start}' AND ${time} <= DATE '${end}'${where} ` +
    `GROUP BY 1`;

  return {
    currentSql: build(params.current_start, params.current_end),
    previousSql: build(params.previous_start, params.previous_end),
  };
}

export interface AttributionValueRow {
  factor: unknown;
  value: unknown;
}

/**
 * 计算维度贡献度。
 *
 * @param currentRows 当前期分组结果（factor/value）
 * @param previousRows 对比期分组结果
 */
export function computeDimensionAttribution(
  currentRows: AttributionValueRow[],
  previousRows: AttributionValueRow[],
  opts: { topN?: number } = {},
): DimensionAttributionResult {
  const topN = opts.topN && opts.topN > 0 ? Math.floor(opts.topN) : 10;

  const current = new Map<string, number>();
  const previous = new Map<string, number>();
  for (const row of currentRows) {
    const key = row.factor == null ? "(null)" : String(row.factor);
    current.set(key, (current.get(key) ?? 0) + (Number(row.value) || 0));
  }
  for (const row of previousRows) {
    const key = row.factor == null ? "(null)" : String(row.factor);
    previous.set(key, (previous.get(key) ?? 0) + (Number(row.value) || 0));
  }

  const currentTotal = [...current.values()].reduce((sum, value) => sum + value, 0);
  const previousTotal = [...previous.values()].reduce((sum, value) => sum + value, 0);
  const delta = currentTotal - previousTotal;
  const shareOf = (value: number): number | undefined =>
    delta === 0 ? undefined : value / delta;

  const factors = new Set([...current.keys(), ...previous.keys()]);
  const all: DimensionContribution[] = [];
  for (const factor of factors) {
    const cur = current.get(factor) ?? 0;
    const prev = previous.get(factor) ?? 0;
    const note = !previous.has(factor) ? "new" : !current.has(factor) ? "disappeared" : undefined;
    all.push({
      factor,
      delta: cur - prev,
      share: shareOf(cur - prev),
      note,
      current: cur,
      previous: prev,
    });
  }

  all.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));

  if (all.length <= topN) {
    return { currentTotal, previousTotal, delta, contributions: all, topN };
  }

  const top = all.slice(0, topN);
  const rest = all.slice(topN);
  const otherDelta = rest.reduce((sum, item) => sum + item.delta, 0);
  const other: DimensionContribution = {
    factor: "other",
    delta: otherDelta,
    share: shareOf(otherDelta),
    note: "other",
    current: rest.reduce((sum, item) => sum + item.current, 0),
    previous: rest.reduce((sum, item) => sum + item.previous, 0),
  };

  return { currentTotal, previousTotal, delta, contributions: top, other, topN };
}

/** 归因结果 → 人读文本 */
export function formatDimensionAttribution(
  table: string,
  params: AttributionDimensionParams,
  result: DimensionAttributionResult,
): string {
  const pct = (share?: number) =>
    share === undefined ? "占比 —" : `占比 ${(share * 100).toFixed(1)}%`;
  const sign = (n: number) => (n >= 0 ? `+${n}` : `${n}`);
  const noteLabel = (note?: string) =>
    note === "new" ? "【新增】" : note === "disappeared" ? "【消失】" : note === "other" ? "【其余合并】" : "";

  const lines = result.contributions.map(
    (item, index) =>
      `  ${index + 1}. ${item.factor}: ${sign(item.delta)}（${pct(item.share)}）${noteLabel(item.note)}`,
  );
  if (result.other) {
    lines.push(`  other（其余分类合并）: ${sign(result.other.delta)}（${pct(result.other.share)}）`);
  }

  return [
    `📊 维度贡献度归因 — 表 ${table}`,
    `指标：${params.metric_sql}｜维度：${params.dimension}｜时间列：${params.time_column}`,
    `当前期：${params.current_start} ~ ${params.current_end}；对比期：${params.previous_start} ~ ${params.previous_end}`,
    ``,
    `总变化：${sign(result.delta)}（当前 ${result.currentTotal} / 对比 ${result.previousTotal}）`,
    `Top 贡献：`,
    ...lines,
    ``,
    `📌 方法：加和型指标，ΔM_d = M1_d - M0_d；贡献之和等于总变化（Top N 之外合并为 other）。`,
    `⚠ 局限：只做贡献分解，不做因果推断；维度值缺失/口径变化可能导致分类漂移。`,
  ].join("\n");
}

// ============================================================================
// R-4 双因素拆解（比率型指标）
// ============================================================================

export interface AttributionWindowParams {
  time_column: string;
  current_start: string;
  current_end: string;
  previous_start: string;
  previous_end: string;
  where?: string;
}

export interface AttributionTwoFactorParams extends AttributionWindowParams {
  numerator_sql: string;
  denominator_sql: string;
}

export function validateWindow(params: Record<string, unknown>): AttributionWindowParams {
  const time_column = requireString(params, "time_column");
  if (!IDENT_RE.test(time_column)) throw new TemplateParamError("time_column", "time_column 必须是合法列名");
  const current_start = requireDate(params, "current_start");
  const current_end = requireDate(params, "current_end");
  const previous_start = requireDate(params, "previous_start");
  const previous_end = requireDate(params, "previous_end");
  if (current_start > current_end) throw new TemplateParamError("current_start", "当前窗口开始晚于结束");
  if (previous_start > previous_end) throw new TemplateParamError("previous_start", "对比窗口开始晚于结束");

  let where: string | undefined;
  if (params.where !== undefined) {
    if (typeof params.where !== "string") throw new TemplateParamError("where", "where 必须是字符串");
    where = params.where.trim();
    if (where) assertSafeExpression(where, "where");
  }
  return { time_column, current_start, current_end, previous_start, previous_end, where };
}

export function requireAggregate(params: Record<string, unknown>, key: string): string {
  const sql = requireString(params, key);
  assertSafeExpression(sql, key);
  if (!AGGREGATE_RE.test(sql)) {
    throw new TemplateParamError(key, `${key} 必须是聚合表达式（如 SUM(amount)）`);
  }
  return sql;
}

export function validateAttributionTwoFactorParams(
  params: Record<string, unknown>,
): AttributionTwoFactorParams {
  return {
    ...validateWindow(params),
    numerator_sql: requireAggregate(params, "numerator_sql"),
    denominator_sql: requireAggregate(params, "denominator_sql"),
  };
}

export function buildTwoFactorSqls(
  table: string,
  params: AttributionTwoFactorParams,
): { currentSql: string; previousSql: string } {
  const tableRef = quoteSqlIdentifier(table);
  const time = quoteSqlIdentifier(params.time_column);
  const where = params.where ? ` AND (${params.where})` : "";
  const build = (start: string, end: string) =>
    `SELECT (${params.numerator_sql}) AS n, (${params.denominator_sql}) AS d ` +
    `FROM ${tableRef} WHERE ${time} >= DATE '${start}' AND ${time} <= DATE '${end}'${where}`;
  return {
    currentSql: build(params.current_start, params.current_end),
    previousSql: build(params.previous_start, params.previous_end),
  };
}

export interface TwoFactorContribution {
  factor: string;
  delta: number;
  share?: number;
}

export type TwoFactorResult =
  | {
      ok: true;
      current: { n: number; d: number; rate: number };
      previous: { n: number; d: number; rate: number };
      delta: number;
      contributions: TwoFactorContribution[];
      convention: "current-period-denominator";
    }
  | { ok: false; reason: string };

/**
 * 双因素拆解：R = N/D。
 * R1-R0 = (N1-N0)/D1 + N0*(1/D1 - 1/D0)（当前期分母约定）。
 */
export function computeTwoFactorAttribution(
  current: { n: unknown; d: unknown },
  previous: { n: unknown; d: unknown },
): TwoFactorResult {
  const n1 = Number(current.n) || 0;
  const d1 = Number(current.d);
  const n0 = Number(previous.n) || 0;
  const d0 = Number(previous.d);

  if (!Number.isFinite(d1) || !Number.isFinite(d0) || d1 === 0 || d0 === 0) {
    return { ok: false, reason: "分母为 0，无法计算比率型指标（不做 epsilon 近似）" };
  }

  const r1 = n1 / d1;
  const r0 = n0 / d0;
  const delta = r1 - r0;
  const numeratorEffect = (n1 - n0) / d1;
  const denominatorEffect = n0 * (1 / d1 - 1 / d0);
  const shareOf = (value: number) => (delta === 0 ? undefined : value / delta);

  return {
    ok: true,
    current: { n: n1, d: d1, rate: r1 },
    previous: { n: n0, d: d0, rate: r0 },
    delta,
    convention: "current-period-denominator",
    contributions: [
      { factor: "分子（N）", delta: numeratorEffect, share: shareOf(numeratorEffect) },
      { factor: "分母（D）", delta: denominatorEffect, share: shareOf(denominatorEffect) },
    ],
  };
}

export function formatTwoFactorAttribution(
  params: AttributionTwoFactorParams,
  result: Extract<TwoFactorResult, { ok: true }>,
): string {
  const pct = (value: number) => `${value >= 0 ? "+" : ""}${(value * 100).toFixed(4)}pp`;
  const share = (value?: number) => (value === undefined ? "占比 —" : `占比 ${(value * 100).toFixed(1)}%`);
  return [
    `📊 双因素拆解 — 比率型指标`,
    `分子：${params.numerator_sql}｜分母：${params.denominator_sql}`,
    `当前期：${params.current_start} ~ ${params.current_end}；对比期：${params.previous_start} ~ ${params.previous_end}`,
    ``,
    `当前：${result.current.rate.toFixed(6)}（N=${result.current.n}, D=${result.current.d}）`,
    `对比：${result.previous.rate.toFixed(6)}（N=${result.previous.n}, D=${result.previous.d}）`,
    `总变化：${pct(result.delta)}`,
    ``,
    `贡献：`,
    ...result.contributions.map(
      (c) => `  - ${c.factor}: ${pct(c.delta)}（${share(c.share)}）`,
    ),
    ``,
    `📌 方法：R1-R0 = (N1-N0)/D1 + N0*(1/D1-1/D0)，采用当前期分母约定；两项之和严格等于 ΔR。`,
    `⚠ 局限：只做确定性拆解，不做因果推断；分子/分母口径变化需分别核对。`,
  ].join("\n");
}

// ============================================================================
// R-5 LMDI（乘法结构）
// ============================================================================

export interface LmdiFactor {
  name: string;
  sql: string;
}

export interface AttributionLmdiParams extends AttributionWindowParams {
  factors: LmdiFactor[];
}

export function validateAttributionLmdiParams(
  params: Record<string, unknown>,
): AttributionLmdiParams {
  const window = validateWindow(params);
  const raw = params.factors;
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 6) {
    throw new TemplateParamError("factors", "factors 必填，1~6 个因子");
  }
  const factors: LmdiFactor[] = raw.map((item, index) => {
    if (!item || typeof item !== "object") {
      throw new TemplateParamError(`factors[${index}]`, "每个因子需要 name 与 sql");
    }
    const factor = item as { name?: unknown; sql?: unknown };
    const name = typeof factor.name === "string" ? factor.name.trim() : "";
    if (!name) throw new TemplateParamError(`factors[${index}].name`, "因子名不能为空");
    if (typeof factor.sql !== "string" || factor.sql.trim() === "") {
      throw new TemplateParamError(`factors[${index}].sql`, "因子 sql 不能为空");
    }
    const sql = factor.sql.trim();
    assertSafeExpression(sql, `factors[${index}].sql`);
    if (!AGGREGATE_RE.test(sql)) {
      throw new TemplateParamError(`factors[${index}].sql`, "因子 sql 必须是聚合表达式");
    }
    return { name, sql };
  });
  const names = new Set(factors.map((f) => f.name));
  if (names.size !== factors.length) {
    throw new TemplateParamError("factors", "因子名不能重复");
  }
  return { ...window, factors };
}

export function buildLmdiSqls(
  table: string,
  params: AttributionLmdiParams,
): { currentSql: string; previousSql: string } {
  const tableRef = quoteSqlIdentifier(table);
  const time = quoteSqlIdentifier(params.time_column);
  const where = params.where ? ` AND (${params.where})` : "";
  const select = params.factors
    .map((factor, index) => `(${factor.sql}) AS f${index}`)
    .join(", ");
  const build = (start: string, end: string) =>
    `SELECT ${select} FROM ${tableRef} ` +
    `WHERE ${time} >= DATE '${start}' AND ${time} <= DATE '${end}'${where}`;
  return {
    currentSql: build(params.current_start, params.current_end),
    previousSql: build(params.previous_start, params.previous_end),
  };
}

export interface LmdiContribution {
  factor: string;
  delta: number;
  share?: number;
  current: number;
  previous: number;
}

export type LmdiResult =
  | {
      ok: true;
      current: { value: number; factors: Record<string, number> };
      previous: { value: number; factors: Record<string, number> };
      delta: number;
      contributions: LmdiContribution[];
    }
  | { ok: false; reason: string };

/**
 * 单总体 LMDI-I 加法分解：V = ∏ x_j，ΔV = Σ L(V1,V0)·ln(x1_j/x0_j)。
 * 任一因子在任一期 ≤0 → unsupported（fail-closed，不用 epsilon 硬凑）。
 */
export function computeLmdiAttribution(
  current: Record<string, unknown>,
  previous: Record<string, unknown>,
  factors: LmdiFactor[],
): LmdiResult {
  const x1: Record<string, number> = {};
  const x0: Record<string, number> = {};
  for (let i = 0; i < factors.length; i++) {
    const key = `f${i}`;
    const v1 = Number(current[key]);
    const v0 = Number(previous[key]);
    if (!Number.isFinite(v1) || !Number.isFinite(v0)) {
      return { ok: false, reason: `因子 ${factors[i].name} 取值不是有限数值` };
    }
    if (v1 <= 0 || v0 <= 0) {
      return {
        ok: false,
        reason: `因子 ${factors[i].name} 在某一期为 ${v1 <= 0 ? v1 : v0}（≤0），LMDI 不支持，已 fail-closed`,
      };
    }
    x1[factors[i].name] = v1;
    x0[factors[i].name] = v0;
  }

  const product = (values: Record<string, number>) =>
    factors.reduce((acc, factor) => acc * values[factor.name], 1);
  const v1 = product(x1);
  const v0 = product(x0);
  const delta = v1 - v0;

  if (v1 === v0) {
    const L = v1;
    return {
      ok: true,
      current: { value: v1, factors: x1 },
      previous: { value: v0, factors: x0 },
      delta: 0,
      contributions: factors.map((factor) => ({
        factor: factor.name,
        delta: L * Math.log(x1[factor.name] / x0[factor.name]),
        share: undefined,
        current: x1[factor.name],
        previous: x0[factor.name],
      })),
    };
  }

  const L = (v1 - v0) / (Math.log(v1) - Math.log(v0));
  const contributions = factors.map((factor) => {
    const value = L * Math.log(x1[factor.name] / x0[factor.name]);
    return {
      factor: factor.name,
      delta: value,
      share: delta === 0 ? undefined : value / delta,
      current: x1[factor.name],
      previous: x0[factor.name],
    };
  });

  return {
    ok: true,
    current: { value: v1, factors: x1 },
    previous: { value: v0, factors: x0 },
    delta,
    contributions,
  };
}

export function formatLmdiAttribution(
  params: AttributionLmdiParams,
  result: Extract<LmdiResult, { ok: true }>,
): string {
  const sign = (value: number) => `${value >= 0 ? "+" : ""}${value.toFixed(6)}`;
  return [
    `📊 LMDI 乘法结构归因`,
    `因子：${params.factors.map((f) => f.name).join(" × ")}`,
    `当前期：${params.current_start} ~ ${params.current_end}；对比期：${params.previous_start} ~ ${params.previous_end}`,
    ``,
    `当前 V=${result.current.value}；对比 V=${result.previous.value}；总变化 ΔV=${sign(result.delta)}`,
    `贡献：`,
    ...result.contributions.map(
      (c) =>
        `  - ${c.factor}: ${sign(c.delta)}` +
        (c.share === undefined ? "" : `（占比 ${(c.share * 100).toFixed(1)}%）`) +
        `｜${c.previous} → ${c.current}`,
    ),
    ``,
    `📌 方法：LMDI-I，ΔV = Σ L(V1,V0)·ln(x1/x0)，L=(a-b)/(ln a-ln b)；Σ 贡献 = ΔV。`,
    `⚠ 局限：任一因子 ≤0 时 fail-closed；只做确定性分解，不做因果推断。`,
  ].join("\n");
}
