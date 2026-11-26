/**
 * v0.21 Trust Pipeline — 类型定义
 *
 * 目标：所有会执行 SQL 的出口共享同一套口径解析、确定性检查与来源记录。
 * Step 1 先接入 `query_data`；Step 2/3 再推广到 export/visualize/report。
 */

import type { MetricEntry, MetricGranularity } from "../dashboard/types.js";
import type { VerifiedMatch } from "../hooks/verified-queries.js";

/** 执行 SQL 的出口 */
export type ExecutedBy =
  | "query_data"
  | "export_result"
  | "visualize"
  | "run_analysis_template"
  | "schedule_report"
  | "generate_report"
  | "sql_runner";

/** 解析输入 */
export interface ResolveInput {
  /** 用户原始问题 */
  intent: string;
  /** 本次提交执行的 SQL */
  sql: string;
  /** 从 SQL 提取的表名 */
  tables: string[];
  /** 哪个出口在执行 */
  executedBy: ExecutedBy;
  /** 用户是否在 intent 中显式指定口径（不传则自动检测） */
  explicitOverride?: boolean;
}

/** 口径来源（优先级从高到低） */
export type CaliberKind = "user" | "verified" | "default" | "dictionary" | "model";

/** 解析后的单条口径 */
export interface ResolvedCaliber {
  kind: CaliberKind;
  /** verified / default / dictionary 的条目 id */
  id?: string;
  name: string;
  /** 口径定义（SQL / 计算规则 / 字段语义） */
  definition: string;
  granularity?: MetricGranularity | string;
  denominator?: string;
  filters?: string[];
  verifiedAt?: string;
  verifiedBy?: string;
  /** 已验证口径命中但指纹漂移 / 安全检查未通过：不可复用 */
  stale?: boolean;
  /** 命中分数（verified / default） */
  score?: number;
}

/** 已验证口径的处理决定 */
export type VerifiedDecision = "reused" | "drift" | "skipped" | "blocked" | "none";

/** 口径解析依赖 */
export interface ResolveOptions {
  /** 已验证口径管理器（知识层） */
  verifiedQueries?: {
    findMatch: (params: {
      question: string;
      datasets?: string[];
      schemaFingerprint?: string | null;
    }) => VerifiedMatch | null;
  } | null;
  /** 已激活的默认口径 */
  defaultCalibers?: MetricEntry[];
  /** 数据字典（按表名索引） */
  dictionary?: Map<string, {
    tableName: string;
    columns: Array<{
      name: string;
      type: string;
      inferredMeaning: string;
      userMeaning?: string;
      status: string;
    }>;
  }> | null;
  /** 计算表结构指纹（用于 verified drift）；不提供则视为指纹未知 */
  computeFingerprint?: (datasets: string[]) => Promise<string | null>;
  /** 是否允许复用已验证 SQL（use_verified=off 时为 false） */
  useVerified?: boolean;
}

/** 一次分析的可追溯上下文 */
export interface AnalysisContext {
  input: ResolveInput;
  /** 实际应执行的 SQL（复用已验证口径时为其规范 SQL） */
  submittedSql: string;
  /** 实际执行 SQL */
  sql: string;
  tables: string[];
  /** 命中的口径列表（按优先级排列，至少含 model 兜底） */
  calibers: ResolvedCaliber[];
  /** 命中的默认口径原始条目（供输出格式化与粒度检查） */
  defaultMatches: MetricEntry[];
  verifiedMatch: VerifiedMatch | null;
  verifiedDecision: VerifiedDecision;
  explicitOverride: boolean;
  /** 字典里识别出的时间列（供部分期检查） */
  timeColumns: Array<{ table: string; column: string }>;
}

/** 确定性检查 */
export type CheckId =
  | "granularity"
  | "partial_period"
  | "join_fanout"
  | "null_impact"
  | "filter_consistency"
  | "result_sanity"
  | "verified_drift";

export interface DeterministicCheck {
  id: CheckId;
  status: "pass" | "warn" | "fail";
  severity: "info" | "warning" | "error";
  message: string;
  evidence?: Record<string, unknown>;
}

/** 结果摘要（v0.31 AC-1）：只用于「同一条 SQL 重跑前后是否变了」 */
export interface ProvenanceResultSummary {
  rowCount: number;
  /** 前 1000 行规范序列化（单元格按字符串）的 sha256 */
  digest: string;
  sampledRows: number;
}

/** provenance 记录 */
export interface Provenance {
  id: string;
  createdAt: string;
  executedBy: ExecutedBy;
  intent: string;
  sql: string;
  sqlHash: string;
  tables: string[];
  datasetFingerprint?: string;
  calibers: ResolvedCaliber[];
  checks: DeterministicCheck[];
  rowCount?: number;
  durationMs?: number;
  /**
   * v0.31：结果摘要。旧记录没有该字段 → 影响面回放显示「无历史结果摘要，仅能重跑」，
   * 不要回填、不要猜。
   */
  resultSummary?: ProvenanceResultSummary;
}

/** provenance 写入输入 */
export type ProvenanceInput = Omit<Provenance, "id" | "createdAt" | "sqlHash">;
