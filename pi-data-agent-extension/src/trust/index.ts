/**
 * v0.21 Trust Pipeline — 入口
 */

export * from "./types.js";
export { resolveAnalysisContext, modelCaliber, CALIBER_KIND_LABELS } from "./resolve.js";
export { runDeterministicChecks } from "./checks.js";
export type { CheckInput, CheckResultView } from "./checks.js";
export { ProvenanceStore, hashSql, MAX_PROVENANCE_ENTRIES } from "./provenance.js";
export {
  buildAnswerCard,
  summarizeResult,
  canonicalResultRows,
  deriveWindow,
  inferDataSources,
  MAX_PREVIEW_ROWS,
  DIGEST_SAMPLE_ROWS,
} from "./answer-card.js";
export type {
  AnswerCard,
  AnswerCardCaliber,
  AnswerCardWindow,
  AnswerCardSample,
  AnswerCardCheck,
  AnswerCardSource,
  BuildAnswerCardInput,
  ResultSummary,
} from "./answer-card.js";
export { renderAnswerCardMarkdown, MAX_MARKDOWN_BYTES } from "./answer-card-markdown.js";
export { isAnswerCard, readAnswerCard } from "./card-read.js";
export {
  detectUnsupportedCausality,
  isSpeculationGuardEnabled,
  splitSentences,
} from "./speculation.js";
export type { SpeculationResult } from "./speculation.js";

/**
 * Trust Pipeline 开关（默认开启）。
 *
 * `PI_DATA_AGENT_TRUST_PIPELINE=off|0|false` 时跳过确定性检查与 provenance 记录，
 * 口径解析仍使用同一实现（语义与旧 query_data 一致），便于出问题时快速降噪。
 */
export function isTrustPipelineEnabled(): boolean {
  const raw = process.env.PI_DATA_AGENT_TRUST_PIPELINE;
  if (raw === undefined) return true;
  return !["off", "0", "false"].includes(raw.trim().toLowerCase());
}
