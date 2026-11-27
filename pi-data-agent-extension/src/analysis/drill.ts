/**
 * v0.32 CT-2 — 下钻（drill）
 *
 * 一句话：对上一轮的结果「再切一刀」。**不解析**原 SQL——把它整段包成子查询，
 * 外层只做聚合 / 排序 / 分桶。这样任何合法只读查询都能下钻，也不存在"改写错语义"。
 *
 * 三条红线：
 * 1. **fail-closed**：包不了的结构（CTE / 集合运算 / 窗口 / 子查询 FROM / 多表）直接
 *    返回不可下钻的原因，绝不猜着改。上层把原因写进答案卡的 caveats 即可。
 * 2. **参数只认白名单**：列名走标识符正则 + `quoteSqlIdentifier`，日期走 `YYYY-MM-DD`，
 *    数字走范围校验；不接受任意表达式（那是 run_analysis_template 的职责）。
 * 3. **本模块只产出 SQL 文本，不执行**。调用方必须先过
 *    `SecurityChecker.checkSql` + `isReadOnly` + `validateWrappableSql` 再跑。
 */

import { validateWrappableSql, sqlCodeSkeleton } from "../security.js";
import { comparisonWindow, type ComparisonMode } from "./period-compare.js";
import { quoteSqlIdentifier } from "../utils/sql.js";

export type DrillAction =
  | "split_by"
  | "top_n"
  | "change_granularity"
  | "compare_previous"
  | "distribution"
  | "attribute";

export const DRILL_ACTIONS: readonly DrillAction[] = [
  "split_by",
  "top_n",
  "change_granularity",
  "compare_previous",
  "distribution",
  "attribute",
];

export interface DrillRequest {
  baseSql: string;
  action: DrillAction;
  params?: Record<string, unknown>;
}

export type DrillResult =
  | { ok: true; action: DrillAction; sqls: string[]; description: string }
  | { ok: false; action: DrillAction; reason: string };

/** 子查询别名（外层引用统一走它，避免和原 SQL 里的别名撞车） */
const BASE_ALIAS = "__drill";

/** 结果行上限：下钻是"看一眼分布"，不是导出 */
const MAX_ROWS = 200;

/** top_n 允许的行数区间 */
const TOP_N_RANGE = { min: 1, max: 1000 } as const;

/** 数值分桶区间 */
const BINS_RANGE = { min: 2, max: 50 } as const;

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const GRANULARITY_UNITS = ["day", "week", "month", "quarter", "year"] as const;
type GranularityUnit = (typeof GRANULARITY_UNITS)[number];

const AGGREGATES = ["sum", "avg", "count", "min", "max"] as const;
type Aggregate = (typeof AGGREGATES)[number];

// ============================================================================
// 结构护栏
// ============================================================================

/** 基础 SQL 里出现这些结构就不下钻（按顺序判定，先命中先报） */
const UNWRAPPABLE_PATTERNS: ReadonlyArray<{ re: RegExp; reason: string }> = [
  { re: /\bwith\b/i, reason: "基础 SQL 含 CTE（WITH），包裹后列来源不确定" },
  { re: /\b(union|intersect|except)\b/i, reason: "基础 SQL 含集合运算（UNION/INTERSECT/EXCEPT），列语义不确定" },
  { re: /\bover\s*\(/i, reason: "基础 SQL 含窗口函数（OVER），外层聚合语义不确定" },
  { re: /\bfrom\s*\(/i, reason: "基础 SQL 的 FROM 已是子查询，暂不支持再嵌一层" },
  { re: /\bjoin\b/i, reason: "基础 SQL 含 JOIN，多表列来源不确定" },
];

/**
 * 结构校验：返回 null 表示可以包裹。
 *
 * 只对「代码骨架」做判断——字符串字面量里的 `join`、注释里的 `union` 不会误伤。
 */
export function checkWrappableBaseSql(sql: string): string | null {
  const trimmed = String(sql ?? "").trim();
  if (!trimmed) return "基础 SQL 为空";

  // 括号配平 / 单语句：与 export、看板卡片共用同一套判定
  const structural = validateWrappableSql(trimmed);
  if (structural) return structural;

  const skeleton = sqlCodeSkeleton(trimmed);

  for (const { re, reason } of UNWRAPPABLE_PATTERNS) {
    if (re.test(skeleton)) return reason;
  }

  const tables = topLevelTableRefs(skeleton);
  // 顶层 FROM 里出现逗号 = 至少两张表（逗号连接没有 JOIN 关键字）
  if (tables.commaTables >= 1) {
    return "基础 SQL 的 FROM 逗号连接了多张表，列来源不确定";
  }
  if (tables.aliases.size >= 2) {
    return `基础 SQL 引用了多个远程库别名（${[...tables.aliases].join(", ")}），暂不支持下钻`;
  }
  return null;
}

/**
 * 取最外层 FROM 子句里的表引用信息。
 *
 * 只看 paren-depth 0 的区间：子查询、函数参数里的逗号不算。
 */
function topLevelTableRefs(skeleton: string): { commaTables: number; aliases: Set<string> } {
  const aliases = new Set<string>();
  const lower = skeleton.toLowerCase();

  // 找最外层 FROM
  let depth = 0;
  let fromIdx = -1;
  for (let i = 0; i < skeleton.length; i++) {
    const ch = skeleton[i];
    if (ch === "(") {
      depth += 1;
      continue;
    }
    if (ch === ")") {
      depth -= 1;
      continue;
    }
    if (depth !== 0) continue;
    if (lower.startsWith("from", i) && !/[A-Za-z0-9_]/.test(skeleton[i - 1] ?? " ") && !/[A-Za-z0-9_]/.test(skeleton[i + 4] ?? " ")) {
      fromIdx = i;
      break;
    }
  }
  if (fromIdx < 0) return { commaTables: 0, aliases };

  // 从 FROM 到下一个顶层子句为止
  const stopWords = ["where", "group", "order", "limit", "having", "qualify", "window", "offset"];
  depth = 0;
  let end = skeleton.length;
  for (let i = fromIdx + 4; i < skeleton.length; i++) {
    const ch = skeleton[i];
    if (ch === "(") {
      depth += 1;
      continue;
    }
    if (ch === ")") {
      depth -= 1;
      if (depth < 0) break;
      continue;
    }
    if (depth !== 0) continue;
    const word = /^[a-z]+/.exec(lower.slice(i));
    if (word && stopWords.includes(word[0])) {
      // 只认整词
      if (!/[A-Za-z0-9_]/.test(skeleton[i - 1] ?? " ")) {
        end = i;
        break;
      }
    }
  }

  const clause = skeleton.slice(fromIdx + 4, end);
  let commaTables = 0;
  depth = 0;
  for (const ch of clause) {
    if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
    else if (ch === "," && depth === 0) commaTables += 1;
  }

  // 限定名前缀 = 远程库别名
  for (const m of clause.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
    aliases.add(m[1]);
  }
  return { commaTables, aliases };
}

// ============================================================================
// 参数校验
// ============================================================================

class DrillParamError extends Error {}

function requireIdent(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  if (typeof value !== "string" || !IDENT_RE.test(value.trim())) {
    throw new DrillParamError(`${key} 必须是合法列名`);
  }
  return value.trim();
}

function optionalInt(
  params: Record<string, unknown>,
  key: string,
  fallback: number,
  range: { min: number; max: number },
): number {
  const value = params[key];
  if (value === undefined) return fallback;
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(num) || num < range.min || num > range.max) {
    throw new DrillParamError(`${key} 必须是 ${range.min}~${range.max} 的整数`);
  }
  return num;
}

function requireDate(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  if (typeof value !== "string" || !DATE_RE.test(value)) {
    throw new DrillParamError(`${key} 必须是 YYYY-MM-DD`);
  }
  return value;
}

function optionalEnum<T extends string>(
  params: Record<string, unknown>,
  key: string,
  allowed: readonly T[],
  fallback: T,
): T {
  const value = params[key];
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    throw new DrillParamError(`${key} 只允许 ${allowed.join(" / ")}`);
  }
  return value as T;
}

/** 聚合函数名 → SQL 片段（列名已 quote） */
function aggregateOf(agg: Aggregate, column: string): string {
  const col = quoteSqlIdentifier(column);
  return agg === "count" ? `count(${col})` : `${agg}(${col})`;
}

// ============================================================================
// 六个动作
// ============================================================================

function stripTrailingSemicolon(sql: string): string {
  return sql.trim().replace(/;\s*$/, "");
}

function buildSplitBy(base: string, params: Record<string, unknown>): { sqls: string[]; description: string } {
  const column = requireIdent(params, "column");
  const col = quoteSqlIdentifier(column);
  const sql =
    `SELECT CAST(${col} AS VARCHAR) AS dimension, count(*) AS row_count ` +
    `FROM (${base}) AS ${BASE_ALIAS} GROUP BY 1 ORDER BY 2 DESC LIMIT ${MAX_ROWS}`;
  return { sqls: [sql], description: `按「${column}」拆分明细` };
}

function buildTopN(base: string, params: Record<string, unknown>): { sqls: string[]; description: string } {
  const column = requireIdent(params, "column");
  const n = optionalInt(params, "n", 20, TOP_N_RANGE);
  const order = optionalEnum(params, "order", ["desc", "asc"] as const, "desc");
  const col = quoteSqlIdentifier(column);
  const sql = `SELECT * FROM (${base}) AS ${BASE_ALIAS} ORDER BY ${col} ${order.toUpperCase()} LIMIT ${n}`;
  return { sqls: [sql], description: `按「${column}」取${order === "desc" ? "前" : "后"} ${n} 行` };
}

function buildChangeGranularity(base: string, params: Record<string, unknown>): { sqls: string[]; description: string } {
  const column = requireIdent(params, "column");
  const unit = optionalEnum(params, "unit", GRANULARITY_UNITS, "month" as GranularityUnit);
  const col = quoteSqlIdentifier(column);
  const sql =
    `SELECT date_trunc('${unit}', CAST(${col} AS TIMESTAMP)) AS bucket, count(*) AS row_count ` +
    `FROM (${base}) AS ${BASE_ALIAS} GROUP BY 1 ORDER BY 1 LIMIT ${MAX_ROWS}`;
  return { sqls: [sql], description: `把「${column}」的时间粒度改为${unit}` };
}

function buildComparePrevious(base: string, params: Record<string, unknown>): { sqls: string[]; description: string } {
  const timeColumn = requireIdent(params, "column");
  const metric = requireIdent(params, "metric");
  const agg = optionalEnum(params, "aggregate", AGGREGATES, "sum" as Aggregate);
  const currentStart = requireDate(params, "current_start");
  const currentEnd = requireDate(params, "current_end");
  if (currentStart > currentEnd) throw new DrillParamError("current_start 晚于 current_end");
  const mode = optionalEnum(
    params,
    "comparison",
    ["previous_period", "same_period_last_year"] as const,
    "previous_period" as ComparisonMode,
  );

  const previous = comparisonWindow(currentStart, currentEnd, mode as ComparisonMode);
  const time = quoteSqlIdentifier(timeColumn);
  const metricSql = aggregateOf(agg, metric);

  const build = (start: string, end: string) =>
    `SELECT ${metricSql} AS value FROM (${base}) AS ${BASE_ALIAS} ` +
    `WHERE ${time} >= DATE '${start}' AND ${time} <= DATE '${end}'`;

  return {
    sqls: [build(currentStart, currentEnd), build(previous.start, previous.end)],
    description: mode === "previous_period"
      ? `对比上一等长窗口（${previous.start}~${previous.end}）`
      : `对比去年同期（${previous.start}~${previous.end}）`,
  };
}

function buildDistribution(base: string, params: Record<string, unknown>): { sqls: string[]; description: string } {
  const column = requireIdent(params, "column");
  const col = quoteSqlIdentifier(column);
  const bins = params.bins === undefined ? undefined : optionalInt(params, "bins", 10, BINS_RANGE);

  if (bins === undefined) {
    // 类别分布：占比用窗口函数算，单条 SQL 完成
    const sql =
      `SELECT CAST(${col} AS VARCHAR) AS bucket, count(*) AS n, ` +
      `round(100.0 * count(*) / sum(count(*)) OVER (), 2) AS pct ` +
      `FROM (${base}) AS ${BASE_ALIAS} GROUP BY 1 ORDER BY 2 DESC LIMIT ${MAX_ROWS}`;
    return { sqls: [sql], description: `「${column}」的类别分布与占比` };
  }

  // 数值分桶：min/max 也来自同一个包裹结果，保证口径一致
  const sql =
    `WITH __drill_base AS (${base}), ` +
    `__drill_mm AS (SELECT min(CAST(${col} AS DOUBLE)) AS lo, max(CAST(${col} AS DOUBLE)) AS hi FROM __drill_base) ` +
    `SELECT width_bucket(CAST(${col} AS DOUBLE), lo, hi, ${bins}) AS bucket, count(*) AS n ` +
    `FROM __drill_base, __drill_mm GROUP BY 1 ORDER BY 1`;
  return { sqls: [sql], description: `「${column}」按 ${bins} 个分桶的数值分布` };
}

function buildAttribute(base: string, params: Record<string, unknown>): { sqls: string[]; description: string } {
  const dimension = requireIdent(params, "dimension");
  const metric = requireIdent(params, "metric");
  const agg = optionalEnum(params, "aggregate", AGGREGATES, "sum" as Aggregate);
  const dim = quoteSqlIdentifier(dimension);
  const sql =
    `SELECT CAST(${dim} AS VARCHAR) AS factor, ${aggregateOf(agg, metric)} AS value ` +
    `FROM (${base}) AS ${BASE_ALIAS} GROUP BY 1 ORDER BY 2 DESC LIMIT ${MAX_ROWS}`;
  return { sqls: [sql], description: `按「${dimension}」归因，看各分组对「${metric}」的贡献` };
}

// ============================================================================
// 入口
// ============================================================================

/**
 * 生成下钻 SQL。
 *
 * 不执行、不碰引擎。任何结构或参数问题都返回 `ok: false` + 原因，
 * 让调用方决定是提示用户换一种问法，还是把原因写进答案卡。
 */
export function buildDrillSql(request: DrillRequest): DrillResult {
  const action = request.action;
  if (!DRILL_ACTIONS.includes(action)) {
    return { ok: false, action, reason: `未知下钻动作: ${String(action)}` };
  }

  const structural = checkWrappableBaseSql(request.baseSql);
  if (structural) return { ok: false, action, reason: structural };

  const base = stripTrailingSemicolon(request.baseSql);
  const params = (request.params ?? {}) as Record<string, unknown>;

  try {
    let built: { sqls: string[]; description: string };
    switch (action) {
      case "split_by":
        built = buildSplitBy(base, params);
        break;
      case "top_n":
        built = buildTopN(base, params);
        break;
      case "change_granularity":
        built = buildChangeGranularity(base, params);
        break;
      case "compare_previous":
        built = buildComparePrevious(base, params);
        break;
      case "distribution":
        built = buildDistribution(base, params);
        break;
      case "attribute":
        built = buildAttribute(base, params);
        break;
    }
    // 自检：生成物必须仍是单语句、括号配平。失败说明本模块有 bug，
    // 宁可这次不下钻也不能把半成品 SQL 交给执行层。
    for (const sql of built.sqls) {
      const bad = validateWrappableSql(sql);
      if (bad) return { ok: false, action, reason: `下钻 SQL 未通过结构校验：${bad}` };
    }
    return { ok: true, action, sqls: built.sqls, description: built.description };
  } catch (err) {
    if (err instanceof DrillParamError) {
      return { ok: false, action, reason: err.message };
    }
    throw err;
  }
}

/** 便捷：只判断能否下钻（前端禁用按钮用） */
export function canDrill(baseSql: string): { ok: true } | { ok: false; reason: string } {
  const reason = checkWrappableBaseSql(baseSql);
  return reason ? { ok: false, reason } : { ok: true };
}
