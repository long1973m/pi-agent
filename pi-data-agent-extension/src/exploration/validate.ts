/**
 * v0.20 — 看板卡片确定性校验
 *
 * AI 只提议；下列检查全部通过才允许落盘：
 * 1. 只读（SecurityChecker 判定 allow：读操作、无 ATTACH、无越界路径）
 * 2. 单条 SELECT，可包进子查询
 * 3. 引用的表/CTE 在 schema 内
 * 4. 实跑一次（LIMIT 内），列名与 x/y 对得上
 * 5. 维度来自 time/dimension，指标为数值列
 */

import type { QueryResult } from "../types.js";
import type { SecurityChecker } from "../security.js";
import { validateWrappableSql } from "../security.js";
import { isNumericType } from "./roles.js";
import type { CardType, ExplorationTable, ProposedCard } from "./types.js";

/** 单卡最大行数 */
export const MAX_CARD_LIMIT = 1000;

/** 默认行数 */
export const DEFAULT_CARD_LIMIT = 500;

const CARD_TYPES: CardType[] = ["kpi", "line", "bar", "pie", "scatter", "table"];

const MAX_TITLE = 80;
const MAX_RATIONALE = 240;

export interface ValidateContext {
  security: SecurityChecker;
  tables: ExplorationTable[];
  runSql: (sql: string) => Promise<QueryResult>;
}

export interface ValidateResult {
  ok: boolean;
  /** 通过校验后的规范化卡片（limit 已夹紧、sql 已去尾分号） */
  card?: ProposedCard & { limit: number };
  rows?: unknown[][];
  columns?: string[];
  reason?: string;
}

/** 去尾分号（允许模型习惯性加分号，不允许中间多语句） */
function normalizeSql(sql: string): string {
  let text = sql.trim();
  while (text.endsWith(";")) text = text.slice(0, -1).trim();
  return text;
}

function referencedTables(sql: string): string[] {
  const found: string[] = [];
  for (const match of sql.matchAll(/\b(?:from|join)\s+("?[A-Za-z_][\w.]*"?)/gi)) {
    found.push(match[1].replace(/"/g, "").toLowerCase());
  }
  return found;
}

function cteNames(sql: string): Set<string> {
  const names = new Set<string>();
  for (const match of sql.matchAll(/(?:with|,)\s+("?[A-Za-z_][\w]*"?)\s+as\s*\(/gi)) {
    names.add(match[1].replace(/"/g, "").toLowerCase());
  }
  return names;
}

function knownTables(tables: ExplorationTable[]): Set<string> {
  const known = new Set<string>();
  for (const table of tables) {
    known.add(table.displayName.toLowerCase());
    known.add(`${table.catalog}.${table.displayName}`.toLowerCase());
  }
  return known;
}

/** 列角色：在 schema 中查找同名列（跨表重名时取并集） */
function columnRoles(tables: ExplorationTable[], columnName: string): string[] {
  const roles: string[] = [];
  for (const table of tables) {
    for (const column of table.columns) {
      if (column.name.toLowerCase() === columnName.toLowerCase()) roles.push(column.role);
    }
  }
  return roles;
}

function columnType(result: QueryResult, columnName: string): string | undefined {
  const column = result.columns.find((item) => item.name.toLowerCase() === columnName.toLowerCase());
  return column ? column.type : undefined;
}

function safeMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text
    .replace(/\/(?:Users|home|tmp|var)\/[^\s'"]*/g, ".../")
    .replace(/\n/g, " ")
    .slice(0, 180);
}

/** 校验单张卡（会实际执行一次 SQL 验证可运行性） */
export async function validateCard(
  candidate: ProposedCard & { limit?: number },
  ctx: ValidateContext,
): Promise<ValidateResult> {
  const title = String(candidate.title ?? "").trim();
  const rationale = String(candidate.rationale ?? "").trim();
  const type = candidate.type as CardType;
  const sql = normalizeSql(String(candidate.sql ?? ""));

  if (!CARD_TYPES.includes(type)) {
    return { ok: false, reason: `未知图表类型: ${String(candidate.type)}` };
  }
  if (!title || title.length > MAX_TITLE) {
    return { ok: false, reason: "标题为空或过长" };
  }
  if (!rationale || rationale.length > MAX_RATIONALE) {
    return { ok: false, reason: "生成理由为空或过长" };
  }
  if (!sql) {
    return { ok: false, reason: "SQL 为空" };
  }
  if (sql.includes(";")) {
    return { ok: false, reason: "只允许单条 SQL 语句" };
  }
  const structureError = validateWrappableSql(sql);
  if (structureError) {
    return { ok: false, reason: structureError };
  }

  const security = ctx.security.checkSql(sql);
  if (security.action !== "allow") {
    return { ok: false, reason: security.reason ?? security.confirmMessage ?? "SQL 未通过只读安全校验" };
  }

  // 引用存在性（CTE 名称视为已知）
  const known = knownTables(ctx.tables);
  const ctes = cteNames(sql);
  for (const ref of referencedTables(sql)) {
    const last = ref.split(".").pop() ?? ref;
    if (known.has(ref) || known.has(last) || ctes.has(ref) || ctes.has(last)) continue;
    return { ok: false, reason: `引用了不存在的表: ${ref}` };
  }

  const limit = Math.max(1, Math.min(MAX_CARD_LIMIT, Number(candidate.limit ?? DEFAULT_CARD_LIMIT) | 0));
  const wrapped = `SELECT * FROM (${sql}) AS __explore_card LIMIT ${limit}`;

  let result: QueryResult;
  try {
    result = await ctx.runSql(wrapped);
  } catch (err) {
    return { ok: false, reason: `SQL 执行失败: ${safeMessage(err)}` };
  }

  const columns = result.columns.map((column) => column.name);
  const x = candidate.x?.trim();
  const y = candidate.y?.trim();

  const findColumn = (name: string | undefined): string | undefined => {
    if (!name) return undefined;
    return columns.find((column) => column.toLowerCase() === name.toLowerCase());
  };

  if (type === "kpi") {
    if (result.rows.length !== 1) {
      return { ok: false, reason: `KPI 需要恰好 1 行结果，实际 ${result.rows.length} 行` };
    }
    const valueColumn = findColumn(y) ?? (columns.length === 1 ? columns[0] : undefined);
    if (!valueColumn) {
      return { ok: false, reason: "KPI 需要单列结果，或在 y 中指定指标列" };
    }
  } else if (type === "line" || type === "bar" || type === "pie") {
    const xColumn = findColumn(x);
    const yColumn = findColumn(y);
    if (!xColumn) return { ok: false, reason: `维度列 ${x ?? "(未指定)"} 不在结果集中` };
    if (!yColumn) return { ok: false, reason: `指标列 ${y ?? "(未指定)"} 不在结果集中` };

    const roles = columnRoles(ctx.tables, xColumn);
    if (roles.length > 0 && !roles.some((role) => role === "time" || role === "dimension")) {
      return { ok: false, reason: `维度列 ${xColumn} 不是时间/维度列（推断为 ${roles.join("/")}）` };
    }

    const yType = columnType(result, yColumn);
    if (yType && !isNumericType(yType)) {
      return { ok: false, reason: `指标列 ${yColumn} 不是数值类型（${yType}）` };
    }
  } else if (type === "scatter") {
    const xColumn = findColumn(x);
    const yColumn = findColumn(y);
    if (!xColumn || !yColumn) {
      return { ok: false, reason: "散点图需要 x 与 y 都指向结果列" };
    }
    const xType = columnType(result, xColumn);
    const yType = columnType(result, yColumn);
    if ((xType && !isNumericType(xType)) || (yType && !isNumericType(yType))) {
      return { ok: false, reason: "散点图的 x/y 必须是数值列" };
    }
  }

  return {
    ok: true,
    card: {
      title,
      rationale,
      type,
      sql,
      x: findColumn(x),
      y: findColumn(y),
      unit: typeof candidate.unit === "string" ? candidate.unit.trim().slice(0, 12) : undefined,
      limit,
    },
    rows: result.rows,
    columns,
  };
}

/** 执行一张已落盘卡片的 SQL（带 LIMIT，供看板按需加载数据） */
export async function runCardSql(
  card: { sql: string; limit: number },
  runSql: (sql: string) => Promise<QueryResult>,
  security?: SecurityChecker,
): Promise<{ result?: QueryResult; error?: string }> {
  const limit = Math.max(1, Math.min(MAX_CARD_LIMIT, Number(card.limit) || DEFAULT_CARD_LIMIT));
  // 落盘文件可能被手改：执行前再做一次结构校验与只读/路径检查
  const structureError = validateWrappableSql(card.sql);
  if (structureError) {
    return { error: structureError };
  }
  if (security) {
    const check = security.checkSql(card.sql);
    if (check.action !== "allow") {
      return { error: check.reason ?? check.confirmMessage ?? "SQL 未通过安全校验" };
    }
  }
  try {
    const result = await runSql(`SELECT * FROM (${normalizeSql(card.sql)}) AS __explore_card LIMIT ${limit}`);
    return { result };
  } catch (err) {
    return { error: safeMessage(err) };
  }
}
