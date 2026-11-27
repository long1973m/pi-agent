/**
 * v0.33 KC-2 — 口径影响面与回放
 *
 * 影响面：这条口径到底被哪些答案用过？扫当前项目 provenance（最近 1000 条），
 * 匹配 `calibers[].id === caliberId`（verified / default 的条目 id 都在里面）。
 *
 * 回放：把当年的 SQL 重跑一遍，看结果是否还一致。定位是【发现问题】——
 * 不写历史、不改口径、不动 provenance。修订动作仍走 confirm_dictionary / verify_query / 指标编辑。
 *
 * 重跑走完整安全链（checkSql → 只读 → 结构可包装）+ 10s 超时 + ≤5000 行/2MB，
 * 与 SQL Runner 同一条通道，不因为"这是历史 SQL"而放宽。
 */

import { ProvenanceStore } from "../../trust/provenance.js";
import { summarizeResult } from "../../trust/answer-card.js";
import { validateWrappableSql } from "../../security.js";
import type { Provenance } from "../../trust/types.js";

/** 影响面扫描上限（provenance 本身最多保留 1000 条） */
export const IMPACT_SCAN_LIMIT = 1000;
/** 单次回放上限 */
export const REPLAY_MAX_ITEMS = 20;
/** 影响面默认返回条数 */
export const IMPACT_DEFAULT_LIMIT = 20;
export const IMPACT_MAX_LIMIT = 100;

export const REPLAY_MAX_ROWS = 5_000;
export const REPLAY_MAX_BYTES = 2 * 1024 * 1024;
export const REPLAY_TIMEOUT_MS = 10_000;

export interface CaliberImpactItem {
  provenanceId: string;
  createdAt: string;
  outlet: string;
  question: string;
  rowCount?: number;
  sql: string;
  hasDigest: boolean;
}

export type ReplayStatus = "same" | "changed" | "no_baseline" | "blocked" | "error";

export interface ReplayOutcome {
  provenanceId: string;
  /** 回放本身是否跑成功（blocked / error 为 false；no_baseline 表示跑成功但无从比对） */
  ok: boolean;
  status: ReplayStatus;
  newRowCount?: number;
  newDigest?: string;
  message?: string;
}

/** 回放执行所需的引擎（只用到 query 一个方法，便于单测注入） */
export interface ReplayEngine {
  query(
    sql: string,
    timeoutMs?: number,
    limits?: { maxRows?: number; maxBytes?: number },
  ): Promise<{
    columns: Array<{ name: string; type: string }>;
    rows: unknown[][];
    totalRowCount: number;
    returnedRowCount: number;
    truncated: boolean;
  }>;
}

/** 回放执行所需的安全层（只用到两个判定） */
export interface ReplaySecurity {
  checkSql(sql: string): { action: string; reason?: string };
  isReadOnly(sql: string): boolean;
}

export interface ReplayOptions {
  projectDir: string;
  caliberId: string;
  provenanceIds: string[];
  engine: ReplayEngine;
  security: ReplaySecurity;
  timeoutMs?: number;
}

/** 这条 provenance 是否用过该口径 */
export function usesCaliber(record: Provenance, caliberId: string): boolean {
  return (record.calibers ?? []).some((caliber) => caliber.id === caliberId);
}

/** 影响面：按时间倒序，最多 limit 条 */
export function listCaliberImpact(
  projectDir: string,
  caliberId: string,
  limit: number = IMPACT_DEFAULT_LIMIT,
): CaliberImpactItem[] {
  const capped = Math.min(IMPACT_MAX_LIMIT, Math.max(1, Math.floor(limit)));
  const records = new ProvenanceStore(projectDir).list(IMPACT_SCAN_LIMIT);
  return records
    .filter((record) => usesCaliber(record, caliberId))
    .slice(0, capped)
    .map((record) => ({
      provenanceId: record.id,
      createdAt: record.createdAt,
      outlet: record.executedBy,
      question: record.intent,
      rowCount: record.rowCount,
      sql: record.sql,
      hasDigest: Boolean(record.resultSummary?.digest),
    }));
}

/**
 * 回放一组 provenance。
 *
 * 逐条独立：某一条被拦或失败，不影响其余条目。
 * 不写任何文件——连审计都不写：回放是无副作用的只读动作。
 */
export async function replayCaliberImpact(options: ReplayOptions): Promise<ReplayOutcome[]> {
  const ids = Array.from(new Set(options.provenanceIds ?? [])).slice(0, REPLAY_MAX_ITEMS);
  const store = new ProvenanceStore(options.projectDir);
  const outcomes: ReplayOutcome[] = [];

  for (const provenanceId of ids) {
    outcomes.push(await replayOne(store, provenanceId, options));
  }
  return outcomes;
}

async function replayOne(
  store: ProvenanceStore,
  provenanceId: string,
  options: ReplayOptions,
): Promise<ReplayOutcome> {
  const record = store.get(provenanceId);
  if (!record) {
    return {
      provenanceId,
      ok: false,
      status: "error",
      message: "provenance 记录不存在（可能已被裁剪）",
    };
  }
  // fail-closed：只回放真正用过这条口径的答案，避免前端传错 id 变成任意 SQL 执行通道
  if (!usesCaliber(record, options.caliberId)) {
    return {
      provenanceId,
      ok: false,
      status: "error",
      message: "该记录未使用这条口径，拒绝回放",
    };
  }

  // 完整安全链：与运行期一致，历史 SQL 不享有豁免
  const check = options.security.checkSql(record.sql);
  if (check.action === "block") {
    return { provenanceId, ok: false, status: "blocked", message: check.reason ?? "SQL 被安全层拒绝" };
  }
  if (!options.security.isReadOnly(record.sql)) {
    return { provenanceId, ok: false, status: "blocked", message: "只允许回放只读查询" };
  }
  const structureError = validateWrappableSql(record.sql);
  if (structureError) {
    return { provenanceId, ok: false, status: "blocked", message: structureError };
  }

  let summary;
  try {
    const result = await options.engine.query(record.sql, options.timeoutMs ?? REPLAY_TIMEOUT_MS, {
      maxRows: REPLAY_MAX_ROWS,
      maxBytes: REPLAY_MAX_BYTES,
    });
    summary = summarizeResult(result);
  } catch (err) {
    return {
      provenanceId,
      ok: false,
      status: "error",
      message: err instanceof Error ? err.message : "重跑失败",
    };
  }

  const baseline = record.resultSummary;
  if (!baseline) {
    return {
      provenanceId,
      ok: true,
      status: "no_baseline",
      newRowCount: summary.rowCount,
      newDigest: summary.digest,
      message: "旧记录没有结果摘要，无法比对（仅重跑成功）",
    };
  }

  const same = baseline.digest === summary.digest && baseline.rowCount === summary.rowCount;
  return {
    provenanceId,
    ok: true,
    status: same ? "same" : "changed",
    newRowCount: summary.rowCount,
    newDigest: summary.digest,
    ...(same
      ? {}
      : { message: `结果已变化：行数 ${baseline.rowCount} → ${summary.rowCount}` }),
  };
}
