/**
 * v0.22 R-1 — 字段语义角色（唯一规则实现）
 *
 * role：dimension | measure | time | entity_key | unknown
 *
 * 规则确定性、可解释：
 * - 类型优先（时间/数值/复杂类型）
 * - 列名关键词补充（中英文）
 * - 有样本统计时用唯一率/基数提升置信度
 *
 * `src/exploration/roles.ts` 也委托本模块（entity_key → key 做值映射），
 * 避免看板与字典维护两套推断。
 */

export type DictionaryColumnRole = "dimension" | "measure" | "time" | "entity_key" | "unknown";

export const DICTIONARY_COLUMN_ROLES: DictionaryColumnRole[] = [
  "dimension",
  "measure",
  "time",
  "entity_key",
  "unknown",
];

const NUMERIC_TYPES = new Set([
  "TINYINT", "SMALLINT", "INTEGER", "BIGINT", "HUGEINT", "UHUGEINT",
  "UTINYINT", "USMALLINT", "UINTEGER", "UBIGINT",
  "FLOAT", "DOUBLE", "DECIMAL", "REAL", "NUMERIC",
]);

const TIME_TYPES = new Set([
  "DATE", "TIME", "TIMESTAMP", "TIMESTAMP_S", "TIMESTAMP_MS", "TIMESTAMP_NS",
]);

const COMPLEX_TYPES = new Set([
  "BLOB", "ARRAY", "LIST", "MAP", "STRUCT", "UNION", "INTERVAL", "JSON",
]);

/** 时间列名（英文单词边界 + 中文关键词） */
const TIME_NAME =
  /(^|_)(date|time|dt|ds|day|month|year|ts|timestamp|created|updated)(_|$)|日期|时间|年月|月份/i;

/** 实体键列名（id 类 + 业务单号 + 用户/客户） */
const KEY_NAME =
  /(^id$)|(_id$)|(^id_)|(_key$)|(^key$)|invoice|order_?(no|id)|stock_?code|sku|编号|用户|客户|(^|_)(user|customer|client|member)(_|$)/i;

/** camelCase 主键：userId / movieId / CustomerID */
const CAMEL_KEY = /[a-z](Id|ID)$/;

/** 度量列名（金额/数量/次数） */
const MEASURE_NAME =
  /amount|price|revenue|qty|quantity|count|sum|total|cost|fee|rating|score|金额|价格|数量|销售额|销售|成本|费用|保费|理赔|人数|次数/i;

/** 归一化类型名：去括号与参数、转大写 */
export function normalizeRoleType(type: string): string {
  const parenIndex = type.indexOf("(");
  const base = parenIndex >= 0 ? type.slice(0, parenIndex) : type;
  return base.trim().toUpperCase();
}

export interface RoleInferenceInput {
  name: string;
  type: string;
  /** 非空值唯一率（0-1）；有样本时可提供 */
  uniqueRate?: number;
  /** 去重后的非空值个数；有样本时可提供 */
  distinctCount?: number;
}

export interface RoleInferenceResult {
  role: DictionaryColumnRole;
  confidence: number;
  evidence: string[];
}

/**
 * 推断单列角色。
 *
 * 注意：`CustomerID` 这类在明细表中重复出现的业务键仍归为 entity_key
 * （名称命中即足够，唯一率只影响置信度），否则归因/关联会把它当维度。
 */
export function inferDictionaryRole(input: RoleInferenceInput): RoleInferenceResult {
  const type = normalizeRoleType(input.type);
  const evidence: string[] = [];

  if (COMPLEX_TYPES.has(type)) {
    return { role: "unknown", confidence: 0.6, evidence: [`复杂类型 ${type}`] };
  }

  // 1) time：类型优先，其次列名
  if (TIME_TYPES.has(type)) {
    return { role: "time", confidence: 0.95, evidence: [`类型 ${type}`] };
  }
  if (TIME_NAME.test(input.name)) {
    evidence.push(`列名匹配时间关键词`);
    return { role: "time", confidence: 0.82, evidence };
  }

  // 2) entity_key：名称命中 id/单号/用户（含 camelCase）
  if (KEY_NAME.test(input.name) || CAMEL_KEY.test(input.name)) {
    let confidence = 0.82;
    if (input.uniqueRate !== undefined) {
      evidence.push(`唯一率 ${(input.uniqueRate * 100).toFixed(1)}%`);
      if (input.uniqueRate > 0.95) confidence = 0.95;
      else if (input.uniqueRate < 0.05) confidence = 0.7;
    } else {
      evidence.push("列名匹配键关键词");
    }
    return { role: "entity_key", confidence, evidence };
  }

  // 3) measure：数值 + 名称，或数值 + 高基数
  if (NUMERIC_TYPES.has(type)) {
    if (MEASURE_NAME.test(input.name)) {
      evidence.push(`数值类型 ${type} + 度量关键词`);
      return { role: "measure", confidence: 0.86, evidence };
    }
    if (
      input.uniqueRate !== undefined &&
      input.uniqueRate > 0.5 &&
      (input.distinctCount ?? 0) > 20
    ) {
      evidence.push(`数值类型 ${type} + 高基数（唯一率 ${(input.uniqueRate * 100).toFixed(1)}%）`);
      return { role: "measure", confidence: 0.58, evidence };
    }
    evidence.push(`数值类型 ${type}`);
    return { role: "unknown", confidence: 0.4, evidence };
  }

  // 4) dimension：字符串/布尔/低基数数值
  if (type === "BOOLEAN" || type === "VARCHAR" || type === "UUID") {
    evidence.push(`类型 ${type}`);
    if (input.uniqueRate !== undefined && input.uniqueRate >= 0.05) {
      evidence.push(`唯一率 ${(input.uniqueRate * 100).toFixed(1)}%`);
    }
    return { role: "dimension", confidence: 0.7, evidence };
  }

  // 其它数值/未知类型已在上方处理；这里兜底为维度
  return { role: "dimension", confidence: 0.5, evidence: [`未识别类型 ${type}`] };
}

/** 是否合法 role（用于 confirm_dictionary / Dashboard 校验） */
export function isDictionaryColumnRole(value: unknown): value is DictionaryColumnRole {
  return typeof value === "string" && (DICTIONARY_COLUMN_ROLES as string[]).includes(value);
}
