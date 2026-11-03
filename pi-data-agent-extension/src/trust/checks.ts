/**
 * v0.21 Trust Pipeline — 确定性检查
 *
 * 红线：只有安全问题与「已验证口径指纹漂移」可以 fail 并阻止复用；
 * 其余检查一律 warn/info，不拦截查询。
 *
 * Step 1 实现的检查：verified_drift / granularity / filter_consistency /
 * partial_period / result_sanity。join_fanout 与 null_impact 因成本较高，
 * 留到 Step 2/3（接口已保留 id）。
 */

import { checkGranularity } from "../metrics/default-calibers.js";
import type { AnalysisContext, DeterministicCheck } from "./types.js";

/** 检查所需的最小查询结果形状 */
export interface CheckResultView {
  columns: Array<{ name: string; type?: string }>;
  rows: unknown[][];
  totalRowCount: number;
  truncated: boolean;
}

export interface CheckInput {
  context: AnalysisContext;
  /** 执行结果；未执行/执行失败时不传（跳过结果类检查） */
  result?: CheckResultView;
  /** 查询某表某时间列的最大值（ISO 字符串）；不提供则跳过分期检查 */
  lookupMaxTime?: (table: string, column: string) => Promise<string | null>;
}

const MONTH_RE = /(?:^|[^\d])(1[0-2]|0?[1-9])\s*月/;
const YEAR_RE = /(20\d{2})\s*年/;
const NEGATIVE_METRIC_COLUMN_RE = /amount|price|revenue|qty|quantity|金额|价格|数量|销售额|成本/i;

/**
 * 执行确定性检查（async：partial_period 可能需要查一次 MAX）。
 */
export async function runDeterministicChecks(input: CheckInput): Promise<DeterministicCheck[]> {
  const checks: DeterministicCheck[] = [];
  const { context } = input;

  // 1) 已验证口径指纹漂移：fail（不执行复用）
  if (context.verifiedDecision === "drift" && context.verifiedMatch) {
    checks.push({
      id: "verified_drift",
      status: "fail",
      severity: "error",
      message: `已验证口径 ${context.verifiedMatch.entry.id} 入库后的表结构已变更，本次未复用。`,
      evidence: {
        verifiedId: context.verifiedMatch.entry.id,
        schemaFingerprint: context.verifiedMatch.entry.schemaFingerprint,
      },
    });
  }

  // 2) 粒度检查（复用 v0.16 默认口径粒度规则）
  if (context.defaultMatches.length > 0) {
    try {
      const warning = checkGranularity(
        context.defaultMatches[0],
        context.input.intent,
        context.sql,
      );
      if (warning) {
        checks.push({
          id: "granularity",
          status: "warn",
          severity: "warning",
          message: warning.message,
          evidence: { metricId: context.defaultMatches[0].id },
        });
      }
    } catch {
      // 粒度检查失败不阻断
    }
  }

  // 3) 口径声明与 SQL 过滤一致性
  const filterCheck = checkFilterConsistency(context);
  if (filterCheck) checks.push(filterCheck);

  // 4) 部分期检查（仅在意图明确提到月份且能定位时间列时）
  if (input.lookupMaxTime) {
    const partial = await checkPartialPeriod(context, input.lookupMaxTime);
    if (partial) checks.push(partial);
  }

  // 5) 结果合理性
  if (input.result) {
    checks.push(...checkResultSanity(input.result));
  }

  return checks;
}

function checkFilterConsistency(context: AnalysisContext): DeterministicCheck | null {
  const intent = context.input.intent;
  const sql = context.sql;
  // 只在用户/口径明确声明“不含退货/剔除取消”时检查
  const declaresExclusion = /(不含退货|剔除退货|不含取消|剔除取消|排除退货|排除取消)/.test(intent);
  if (!declaresExclusion) return null;
  const hasFilter = /(return|refund|退货|退款|cancel|取消|status\s*(?:!=|<>|=)\s*'?(?:cancelled|returned))/i.test(sql);
  if (hasFilter) return null;
  return {
    id: "filter_consistency",
    status: "warn",
    severity: "warning",
    message: "口径声明不含退货/取消，但 SQL 中未见对应过滤条件。",
    evidence: { intent },
  };
}

async function checkPartialPeriod(
  context: AnalysisContext,
  lookupMaxTime: (table: string, column: string) => Promise<string | null>,
): Promise<DeterministicCheck | null> {
  const monthMatch = context.input.intent.match(MONTH_RE);
  if (!monthMatch) return null;
  const timeColumn = context.timeColumns[0];
  if (!timeColumn) return null;

  const month = Number(monthMatch[1]);
  let maxValue: string | null = null;
  try {
    maxValue = await lookupMaxTime(timeColumn.table, timeColumn.column);
  } catch {
    return null;
  }
  if (!maxValue) return null;

  const maxDate = new Date(maxValue);
  if (Number.isNaN(maxDate.getTime())) return null;

  const yearMatch = context.input.intent.match(YEAR_RE);
  const year = yearMatch ? Number(yearMatch[1]) : maxDate.getUTCFullYear();
  const periodStart = Date.UTC(year, month - 1, 1);
  // 目标月最后一天 23:59:59
  const periodEnd = Date.UTC(year, month, 0, 23, 59, 59);
  const maxMs = maxDate.getTime();

  // 只有数据落在目标月内但没到月底时才提示“不完整”
  if (maxMs < periodStart || maxMs >= periodEnd) return null;

  const cutoff = maxValue.slice(0, 10);
  return {
    id: "partial_period",
    status: "warn",
    severity: "warning",
    message: `数据截止 ${cutoff}，${month} 月的数据不完整；同比/环比请使用截至同一日期的可比口径。`,
    evidence: {
      table: timeColumn.table,
      column: timeColumn.column,
      maxValue,
      targetMonth: `${year}-${String(month).padStart(2, "0")}`,
    },
  };
}

function checkResultSanity(result: CheckResultView): DeterministicCheck[] {
  const checks: DeterministicCheck[] = [];

  if (result.totalRowCount === 0) {
    checks.push({
      id: "result_sanity",
      status: "warn",
      severity: "warning",
      message: "查询返回 0 行，请确认过滤条件或数据范围。",
      evidence: { totalRowCount: 0 },
    });
    return checks;
  }

  if (result.rows.length > 0 && result.rows.every((row) => row.every((v) => v === null))) {
    checks.push({
      id: "result_sanity",
      status: "warn",
      severity: "warning",
      message: "查询结果所有单元格均为 NULL。",
      evidence: { rowCount: result.rows.length },
    });
    return checks;
  }

  // 金额/数量类列出现负数
  const numericColumns = result.columns
    .map((column, index) => ({ column, index }))
    .filter(({ column }) => NEGATIVE_METRIC_COLUMN_RE.test(column.name));

  for (const { column, index } of numericColumns) {
    const negative = result.rows.some((row) => {
      const value = row[index];
      if (typeof value === "number") return value < 0;
      if (typeof value === "bigint") return value < 0n;
      if (typeof value === "string" && value.trim() !== "") {
        const n = Number(value);
        return Number.isFinite(n) && n < 0;
      }
      return false;
    });
    if (negative) {
      checks.push({
        id: "result_sanity",
        status: "warn",
        severity: "warning",
        message: `金额/数量列 ${column.name} 出现负值，可能包含退货、冲正或录入异常。`,
        evidence: { column: column.name },
      });
      break;
    }
  }

  return checks;
}
