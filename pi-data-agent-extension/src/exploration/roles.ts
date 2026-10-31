/**
 * v0.20 — 列语义角色轻量推断
 *
 * 规则优先、纯确定性：类型为主，列名关键词补充。
 * 这是看板校验的前置（指标只能用 measure，维度只能用 time/dimension），
 * 不是用户确认后的最终语义（完整角色体系仍在 BACKLOG）。
 */

import type { ColumnRole, ExplorationColumn } from "./types.js";

/** 数值类型集合（归一化后的类型名） */
const NUMERIC_TYPES = new Set([
  "TINYINT", "SMALLINT", "INTEGER", "BIGINT", "HUGEINT", "UHUGEINT",
  "UTINYINT", "USMALLINT", "UINTEGER", "UBIGINT",
  "FLOAT", "DOUBLE", "DECIMAL", "REAL", "NUMERIC",
]);

/** 时间类型集合 */
const TIME_TYPES = new Set(["DATE", "TIME", "TIMESTAMP", "TIMESTAMP_S", "TIMESTAMP_MS", "TIMESTAMP_NS"]);

/** 复杂类型：既不计量也不适合做维度 */
const COMPLEX_TYPES = new Set(["BLOB", "ARRAY", "LIST", "MAP", "STRUCT", "UNION", "INTERVAL"]);

/** 时间列名关键词（前后需是单词边界） */
const TIME_NAME = /(^|_)(date|time|dt|ds|day|month|year|ts|timestamp|created|updated)(_|$)/i;

/** 键列名 */
const KEY_NAME = /(^id$)|(_id$)|(^id_)|(_key$)|(^key$)/i;

/** 归一化类型名：去括号与参数、转大写 */
export function normalizeType(type: string): string {
  const parenIndex = type.indexOf("(");
  const base = parenIndex >= 0 ? type.slice(0, parenIndex) : type;
  return base.trim().toUpperCase();
}

export function isNumericType(type: string): boolean {
  return NUMERIC_TYPES.has(normalizeType(type));
}

export function isTimeType(type: string): boolean {
  return TIME_TYPES.has(normalizeType(type));
}

export function isComplexType(type: string): boolean {
  return COMPLEX_TYPES.has(normalizeType(type));
}

/** 判断列角色 */
export function inferRole(name: string, type: string): ColumnRole {
  const normalized = normalizeType(type);
  if (COMPLEX_TYPES.has(normalized)) return "unknown";

  // 时间优先：`year` 这类数值列也必须当时时间轴
  if (isTimeType(normalized) || TIME_NAME.test(name)) return "time";
  if (KEY_NAME.test(name)) return "key";

  if (NUMERIC_TYPES.has(normalized)) return "measure";
  if (normalized === "BOOLEAN" || normalized === "VARCHAR" || normalized === "UUID" || normalized === "JSON") {
    // JSON 作为维度通常不可聚合，但可以作为分组键；保守归为 unknown
    return normalized === "JSON" ? "unknown" : "dimension";
  }
  return "dimension";
}

/** 为整表推断角色并返回新对象（不改入参） */
export function inferColumnRoles(columns: Array<{ name: string; type: string; nullable?: boolean }>): ExplorationColumn[] {
  return columns.map((column) => ({
    name: column.name,
    type: normalizeType(column.type),
    role: inferRole(column.name, column.type),
    nullable: column.nullable,
  }));
}

/** 候选主键：id → xxx_id 顺序，取第一个 key 角色列 */
export function pickPrimaryKey(columns: ExplorationColumn[]): string[] {
  const exactId = columns.find((column) => column.name.toLowerCase() === "id");
  if (exactId) return [exactId.name];
  const keyColumn = columns.find((column) => column.role === "key");
  return keyColumn ? [keyColumn.name] : [];
}

/** 是否存在可用指标列 */
export function hasMeasure(columns: ExplorationColumn[]): boolean {
  return columns.some((column) => column.role === "measure");
}
