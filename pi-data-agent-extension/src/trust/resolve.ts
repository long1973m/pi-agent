/**
 * v0.21 Trust Pipeline — 统一口径解析
 *
 * 优先级（高 → 低）：
 * 1. 用户显式指定口径（intent 中出现「口径/不含退货/按这个口径」等）
 * 2. 已验证口径（verified-queries；指纹漂移或用户显式口径时不复用）
 * 3. 默认口径（metrics.json kind=default-caliber）
 * 4. 字典语义（用户确认/修正过的字段）
 * 5. 模型自造（兜底，必须标注“未命中口径”）
 *
 * 纯函数 + 可选异步指纹计算；不做 I/O、不执行 SQL，便于单测与多出口复用。
 */

import type { MetricEntry } from "../dashboard/types.js";
import type { VerifiedMatch } from "../hooks/verified-queries.js";
import {
  hasExplicitCaliberOverride,
  matchDefaultCalibers,
} from "../metrics/default-calibers.js";
import type {
  AnalysisContext,
  CaliberKind,
  ResolvedCaliber,
  ResolveInput,
  ResolveOptions,
  VerifiedDecision,
} from "./types.js";

/** 从字典条目里找时间列（DATE/TIMESTAMP 或列名含 date/time/日期/时间） */
function collectTimeColumns(
  tables: string[],
  dictionary: ResolveOptions["dictionary"],
): Array<{ table: string; column: string }> {
  if (!dictionary) return [];
  const result: Array<{ table: string; column: string }> = [];
  for (const table of tables) {
    const entry = dictionary.get(table);
    if (!entry) continue;
    for (const column of entry.columns) {
      const type = String(column.type).toUpperCase();
      if (
        type.includes("DATE") ||
        type.includes("TIMESTAMP") ||
        /(^|_)(date|time)($|_)|日期|时间|年月/i.test(column.name)
      ) {
        result.push({ table: table, column: column.name });
        break;
      }
    }
  }
  return result;
}

/** 字典兜底口径：只使用用户确认/修正过的字段语义 */
function dictionaryCaliber(
  tables: string[],
  dictionary: ResolveOptions["dictionary"],
): ResolvedCaliber | null {
  if (!dictionary) return null;
  for (const table of tables) {
    const entry = dictionary.get(table);
    if (!entry) continue;
    const confirmed = entry.columns.filter(
      (c) => c.status === "user-confirmed" || c.status === "user-corrected",
    );
    if (confirmed.length === 0) continue;
    return {
      kind: "dictionary",
      id: entry.tableName,
      name: `${entry.tableName} 字段语义`,
      definition: confirmed
        .map((c) => `${c.name}=${c.userMeaning ?? c.inferredMeaning}`)
        .join("; "),
      filters: [],
    };
  }
  return null;
}

function defaultCaliberOf(metric: MetricEntry): ResolvedCaliber {
  return {
    kind: "default",
    id: metric.id,
    name: metric.name,
    definition: metric.definition,
    granularity: metric.granularity,
    denominator: metric.denominator,
    filters: metric.includeReturns === false ? ["不含退货"] : [],
  };
}

function verifiedCaliber(match: VerifiedMatch, stale: boolean): ResolvedCaliber {
  const entry = match.entry;
  return {
    kind: "verified",
    id: entry.id,
    name: entry.question,
    definition: entry.sql,
    verifiedAt: entry.verifiedAt,
    verifiedBy: entry.verifiedBy,
    score: match.score,
    stale,
    filters: [],
  };
}

/**
 * 解析一次分析的口径上下文。
 *
 * 不抛错：任何单个来源失败（findMatch / 指纹计算 / 字典）都降级为“未命中”，
 * 由调用方决定如何提示；只有安全层与指纹漂移可以阻止已验证 SQL 复用。
 */
export async function resolveAnalysisContext(
  input: ResolveInput,
  options: ResolveOptions = {},
): Promise<AnalysisContext> {
  const explicitOverride = input.explicitOverride ?? hasExplicitCaliberOverride(input.intent);
  const tables = [...new Set(input.tables.map((t) => t.trim()).filter(Boolean))];

  // 2) 已验证口径
  let verifiedMatch: VerifiedMatch | null = null;
  if (options.verifiedQueries) {
    try {
      verifiedMatch = options.verifiedQueries.findMatch({
        question: input.intent,
        datasets: tables,
      });
    } catch {
      verifiedMatch = null;
    }
  }

  // 指纹漂移：只阻止复用，不阻止本次查询
  let drift = false;
  if (verifiedMatch && verifiedMatch.entry.schemaFingerprint !== null && options.computeFingerprint) {
    try {
      const current = await options.computeFingerprint(verifiedMatch.entry.datasets);
      drift = current !== null && current !== verifiedMatch.entry.schemaFingerprint;
    } catch {
      drift = false;
    }
  }

  let verifiedDecision: VerifiedDecision = "none";
  if (verifiedMatch) {
    if (drift) verifiedDecision = "drift";
    else if (options.useVerified === false) verifiedDecision = "skipped";
    // 用户显式口径优先级最高：不自动替换成已验证 SQL
    else if (explicitOverride) verifiedDecision = "skipped";
    else verifiedDecision = "reused";
  }

  // 3) 默认口径
  let defaultMatches: MetricEntry[] = [];
  try {
    defaultMatches = options.defaultCalibers?.length
      ? matchDefaultCalibers(input.intent, input.sql, options.defaultCalibers)
      : [];
  } catch {
    defaultMatches = [];
  }

  // 组装口径列表（按优先级）
  const calibers: ResolvedCaliber[] = [];
  if (explicitOverride) {
    calibers.push({
      kind: "user",
      name: "用户显式口径",
      definition: input.intent,
      filters: [],
    });
  }
  if (verifiedMatch) {
    calibers.push(verifiedCaliber(verifiedMatch, verifiedDecision !== "reused"));
  }
  for (const metric of defaultMatches) {
    calibers.push(defaultCaliberOf(metric));
  }
  if (!verifiedMatch && defaultMatches.length === 0) {
    const dict = dictionaryCaliber(tables, options.dictionary);
    if (dict) calibers.push(dict);
  }
  if (calibers.length === 0) {
    calibers.push(modelCaliber());
  }

  const sql =
    verifiedDecision === "reused" && verifiedMatch ? verifiedMatch.entry.sql : input.sql;

  return {
    input: { ...input, tables },
    submittedSql: input.sql,
    sql,
    tables,
    calibers,
    defaultMatches,
    verifiedMatch,
    verifiedDecision,
    explicitOverride,
    timeColumns: collectTimeColumns(tables, options.dictionary),
  };
}

/** 模型自造口径（兜底） */
export function modelCaliber(): ResolvedCaliber {
  return {
    kind: "model",
    name: "模型自定口径",
    definition: "未命中已验证/默认/字典口径",
    filters: [],
  };
}

/** 口径类型的中文标签（输出/日志用） */
export const CALIBER_KIND_LABELS: Record<CaliberKind, string> = {
  user: "用户显式口径",
  verified: "已验证口径",
  default: "默认口径",
  dictionary: "字典语义",
  model: "模型自定口径",
};
