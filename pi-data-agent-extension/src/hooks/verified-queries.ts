/**
 * v0.15 VQ-1 — 已验证查询（知识层：口径定论资产）
 *
 * 两层模型（spec D-1）：
 * - 记忆层（query-memory）：自动沉淀的线索，容量淘汰
 * - 知识层（本模块）：人审入库（verify_query 一次显式确认）的定论口径，不驱逐、显式 revoke
 *
 * 命中规则（spec §3.1）：问法/改写词法匹配（权重 0.7）+ 涉及表交集（权重 0.3），
 * Top-1 过阈值即命中；宁可漏命中、不可误命中（阈值偏保守）。
 * 漂移检测：入库时表结构指纹与当前不一致 → 不复用，由调用方降级提示。
 *
 * 入库校验（安全红线 3）：SQL 必须 SELECT-only；本模块不做驱逐，超容量拒绝新入库。
 */

import type { PersistenceManager } from "../persistence.js";
import type { VerifiedQueryEntry, ColumnInfo } from "../types.js";
import { normalizeSql } from "../utils/sql-normalizer.js";
import { extractSqlTableNames } from "./l2-injection.js";
import { computeTableSchemaFingerprint } from "../table-cards/store.js";

/** 命中总分阈值（0.7*问法 + 0.3*表） */
export const MATCH_THRESHOLD = 0.55;

/** 问法分单独门槛（防纯表命中误复用） */
export const QUESTION_MIN_SCORE = 0.35;

/** 问法相似度算法：Dice 系数（中文按字符二元组，英文按词） */
const QUESTION_WEIGHT = 0.7;
const DATASET_WEIGHT = 0.3;

/** SELECT-only 白名单开头（CTE/查询类语句） */
const SELECT_ONLY_HEAD = /^\s*(select|with|show|describe|desc|explain)\b/i;

/** 写/DDL/会话级关键字（词边界，剥离字符串与注释后检查） */
const WRITE_KEYWORDS =
  /\b(insert|update|delete|merge|create|drop|alter|truncate|copy|attach|detach|pragma|call|set|load|export|import|grant|revoke|vacuum|checkpoint|install|force)\b/i;

/**
 * SELECT-only 校验：知识层资产与定时执行共用的安全底线。
 * 失败即拒绝（fail-closed）；注释与字符串字面量先剥离避免误报/漏报。
 */
export function isSelectOnlySql(sql: string): boolean {
  const stripped = sql
    .replace(/--.*$/gm, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/"(?:[^"]|"")*"/g, '""')
    .trim();
  if (!stripped) return false;
  if (!SELECT_ONLY_HEAD.test(stripped)) return false;
  return !WRITE_KEYWORDS.test(stripped);
}

/** 词法分词：ASCII 按词，CJK 按字符二元组（中文无空格也能匹配） */
export function tokenize(text: string): Set<string> {
  const tokens = new Set<string>();
  const lower = text.toLowerCase();
  for (const m of lower.matchAll(/[a-z0-9_]+/g)) {
    tokens.add(m[0]);
  }
  const cjk = lower.replace(/[^一-鿿]/g, " ");
  for (const seg of cjk.split(/\s+/)) {
    if (seg.length === 1) {
      tokens.add(seg);
    } else {
      for (let i = 0; i < seg.length - 1; i++) {
        tokens.add(seg.slice(i, i + 2));
      }
    }
  }
  return tokens;
}

/** Dice 系数：2|A∩B| / (|A|+|B|) */
export function diceScore(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const t of a) {
    if (b.has(t)) shared++;
  }
  return (2 * shared) / (a.size + b.size);
}

/** 命中结果 */
export interface VerifiedMatch {
  entry: VerifiedQueryEntry;
  score: number;
  questionScore: number;
  /** 入库指纹存在且与当前一致 */
  fingerprintOk: boolean;
}

/** confirm 结果 */
export type ConfirmResult =
  | { ok: true; id: string; updated: boolean }
  | { ok: false; error: string };

/** 已验证查询管理器（知识层） */
export class VerifiedQueriesManager {
  private persistence: PersistenceManager;
  private maxEntries: number;

  constructor(persistence: PersistenceManager, maxEntries?: number) {
    this.persistence = persistence;
    this.maxEntries =
      maxEntries !== undefined && Number.isFinite(maxEntries) && maxEntries > 0
        ? Math.floor(maxEntries)
        : 200;
  }

  /** 每次操作读盘（Dashboard 与会话内工具共写同文件，避免缓存互相覆盖） */
  private getEntries(): VerifiedQueryEntry[] {
    return this.persistence.loadVerifiedQueries();
  }

  private save(entries: VerifiedQueryEntry[]): void {
    this.persistence.saveVerifiedQueries(entries);
  }

  /** 落盘失败时返回错误文本，成功返回 null */
  private persistOrError(entries: VerifiedQueryEntry[]): string | null {
    try {
      this.save(entries);
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }

  // ==========================================================================
  // 入库 / 更新 / 撤销
  // ==========================================================================

  /**
   * 显式确认晋升（= 知识层入库的唯一入口，spec 安全红线 2）。
   * 幂等：同 normalized SQL + 同表集 → 更新原条目（verifiedAt/question/变体），不产生副本。
   * SELECT-only 与容量是硬校验：非 SELECT 拒绝；超容量拒绝（提示 revoke，不驱逐）。
   */
  confirm(params: {
    question: string;
    sql: string;
    questionVariants?: string[];
    datasets?: string[];
    schemaFingerprint?: string | null;
    metricIds?: string[];
    verifiedBy?: string;
    note?: string;
  }): ConfirmResult {
    const question = params.question?.trim();
    const sql = params.sql?.trim();
    if (!question) return { ok: false, error: "question 不能为空" };
    if (!sql) return { ok: false, error: "sql 不能为空" };
    if (!isSelectOnlySql(sql)) {
      return { ok: false, error: "仅允许 SELECT/WITH/SHOW/DESCRIBE/EXPLAIN 类只读 SQL 入库（知识层资产必须可安全复跑）" };
    }

    const datasets = this.normalizeDatasets(params.datasets ?? extractSqlTableNames(sql));
    const normalizedSql = normalizeSql(sql);
    const entries = this.getEntries();

    // 幂等：同 SQL + 同表集 → 更新
    const existing = entries.find(
      (e) => normalizeSql(e.sql) === normalizedSql && this.sameDatasets(e.datasets, datasets)
    );
    if (existing) {
      existing.question = question;
      existing.questionVariants = this.mergeVariants(existing.questionVariants, params.questionVariants ?? [], question);
      if (params.schemaFingerprint !== undefined) existing.schemaFingerprint = params.schemaFingerprint;
      if (params.metricIds) existing.metricIds = [...params.metricIds];
      if (params.note !== undefined) existing.note = params.note;
      if (params.verifiedBy) existing.verifiedBy = params.verifiedBy;
      existing.verifiedAt = new Date().toISOString();
      existing.enabled = true;
      const saveError = this.persistOrError(entries);
      if (saveError) return { ok: false, error: `知识层写入失败：${saveError}` };
      return { ok: true, id: existing.id, updated: true };
    }

    if (entries.length >= this.maxEntries) {
      return {
        ok: false,
        error: `已验证查询已达上限 ${this.maxEntries} 条（知识层不自动淘汰）。请用 verify_query(action=revoke) 撤销不再需要的条目后重试。`,
      };
    }

    const entry: VerifiedQueryEntry = {
      id: `vq_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      question,
      questionVariants: this.mergeVariants([], params.questionVariants ?? [], question),
      sql,
      datasets,
      schemaFingerprint: params.schemaFingerprint ?? null,
      metricIds: [...(params.metricIds ?? [])],
      verifiedBy: params.verifiedBy ?? "user",
      verifiedAt: new Date().toISOString(),
      enabled: true,
      hitCount: 0,
      note: params.note,
    };
    entries.push(entry);
    const saveError = this.persistOrError(entries);
    if (saveError) return { ok: false, error: `知识层写入失败：${saveError}` };
    return { ok: true, id: entry.id, updated: false };
  }

  /** 更新已验证条目（口径变更后的重确认走这里） */
  update(
    id: string,
    patch: {
      question?: string;
      questionVariants?: string[];
      sql?: string;
      metricIds?: string[];
      note?: string;
      schemaFingerprint?: string | null;
      enabled?: boolean;
      verifiedBy?: string;
    }
  ): ConfirmResult {
    const entries = this.getEntries();
    const entry = entries.find((e) => e.id === id);
    if (!entry) return { ok: false, error: `已验证条目不存在: ${id}` };

    if (patch.sql !== undefined) {
      const sql = patch.sql.trim();
      if (!isSelectOnlySql(sql)) {
        return { ok: false, error: "仅允许 SELECT/WITH/SHOW/DESCRIBE/EXPLAIN 类只读 SQL" };
      }
      entry.sql = sql;
      entry.datasets = this.normalizeDatasets(extractSqlTableNames(sql));
    }
    if (patch.question !== undefined && patch.question.trim()) entry.question = patch.question.trim();
    if (patch.questionVariants !== undefined) {
      entry.questionVariants = this.mergeVariants(entry.questionVariants, patch.questionVariants, entry.question);
    }
    if (patch.metricIds !== undefined) entry.metricIds = [...patch.metricIds];
    if (patch.note !== undefined) entry.note = patch.note;
    if (patch.schemaFingerprint !== undefined) entry.schemaFingerprint = patch.schemaFingerprint;
    if (patch.enabled !== undefined) entry.enabled = patch.enabled;
    if (patch.verifiedBy !== undefined) entry.verifiedBy = patch.verifiedBy;
    entry.verifiedAt = new Date().toISOString();
    const saveError = this.persistOrError(entries);
    if (saveError) return { ok: false, error: `知识层写入失败：${saveError}` };
    return { ok: true, id: entry.id, updated: true };
  }

  /** 撤销（知识层的唯一"淘汰"方式） */
  revoke(id: string): boolean {
    const entries = this.getEntries();
    const idx = entries.findIndex((e) => e.id === id);
    if (idx < 0) return false;
    entries.splice(idx, 1);
    const saveError = this.persistOrError(entries);
    if (saveError) {
      console.warn(`[VerifiedQueries] 撤销落盘失败: ${saveError}`);
      return false;
    }
    return true;
  }

  // ==========================================================================
  // 查询
  // ==========================================================================

  /** 全量列表（含停用） */
  list(): VerifiedQueryEntry[] {
    return [...this.getEntries()];
  }

  /** Top-N（VQ-7 开场摘要用：新者优先） */
  getTop(limit = 5): VerifiedQueryEntry[] {
    return this.getEntries()
      .filter((e) => e.enabled)
      .sort((a, b) => b.verifiedAt.localeCompare(a.verifiedAt))
      .slice(0, limit);
  }

  /** 是否已被某条 SQL 覆盖（晋升推荐去重用） */
  hasSql(sql: string): boolean {
    const normalized = normalizeSql(sql);
    return this.getEntries().some((e) => normalizeSql(e.sql) === normalized);
  }

  // ==========================================================================
  // 命中检索（spec §3.1）
  // ==========================================================================

  /**
   * Top-1 命中：0.7×问法 Dice（对 question/variants 取最优）+ 0.3×表交集（Jaccard）。
   * 门槛：总分 ≥ MATCH_THRESHOLD 且问法分 ≥ QUESTION_MIN_SCORE（防纯表命中）。
   */
  findMatch(params: {
    question: string;
    datasets?: string[];
    schemaFingerprint?: string | null;
  }): VerifiedMatch | null {
    const questionTokens = tokenize(params.question ?? "");
    const datasets = this.normalizeDatasets(params.datasets ?? []);
    if (questionTokens.size === 0) return null;

    let best: VerifiedMatch | null = null;
    for (const entry of this.getEntries()) {
      if (!entry.enabled) continue;

      let questionScore = diceScore(questionTokens, tokenize(entry.question));
      for (const variant of entry.questionVariants) {
        questionScore = Math.max(questionScore, diceScore(questionTokens, tokenize(variant)));
      }
      if (questionScore < QUESTION_MIN_SCORE) continue;

      const datasetScore =
        datasets.length === 0 || entry.datasets.length === 0
          ? 0.5
          : jaccard(datasets, entry.datasets);

      const score = QUESTION_WEIGHT * questionScore + DATASET_WEIGHT * datasetScore;
      if (score < MATCH_THRESHOLD) continue;
      if (!best || score > best.score) {
        best = {
          entry,
          score,
          questionScore,
          fingerprintOk:
            entry.schemaFingerprint === null ||
            params.schemaFingerprint == null ||
            entry.schemaFingerprint === params.schemaFingerprint,
        };
      }
    }
    return best;
  }

  /** 记录一次命中（统计与新近度） */
  recordHit(id: string): void {
    const entries = this.getEntries();
    const entry = entries.find((e) => e.id === id);
    if (!entry) return;
    entry.hitCount++;
    entry.lastUsedAt = new Date().toISOString();
    this.save(entries);
  }

  // ==========================================================================
  // 内部
  // ==========================================================================

  private normalizeDatasets(datasets: string[]): string[] {
    return [...new Set(datasets.map((d) => d.trim().toLowerCase()).filter(Boolean))];
  }

  private sameDatasets(a: string[], b: string[]): boolean {
    if (a.length !== b.length) return false;
    const setA = new Set(a);
    return b.every((d) => setA.has(d));
  }

  private mergeVariants(existing: string[], incoming: string[], question: string): string[] {
    const questionLower = question.trim().toLowerCase();
    const merged = new Set<string>();
    for (const v of [...existing, ...incoming]) {
      const t = v.trim();
      if (t && t.toLowerCase() !== questionLower) merged.add(t);
    }
    return [...merged];
  }
}

/** Jaccard 相似度 */
function jaccard(a: string[], b: string[]): number {
  const setA = new Set(a);
  const setB = new Set(b);
  let shared = 0;
  for (const t of setA) {
    if (setB.has(t)) shared++;
  }
  const union = setA.size + setB.size - shared;
  return union === 0 ? 0 : shared / union;
}

/**
 * 计算一组表的结构指纹（漂移检测用）。
 * 逐表 fingerprint 拼接排序后哈希语义（顺序无关）；任一表 getSchema 失败返回 null（视为未知，不判漂移）。
 */
export async function computeVerifiedFingerprint(
  getSchema: (tableName: string) => Promise<ColumnInfo[]>,
  datasets: string[]
): Promise<string | null> {
  // 指纹必须在统一的表名归一化下计算：入库时 datasets 会转小写，
  // 若这里保留原始大小写，同一张表在复现时会算出不同指纹，导致「疑似过期」误报。
  const normalizedDatasets = [...new Set(datasets.map((d) => d.trim().toLowerCase()).filter(Boolean))];
  if (normalizedDatasets.length === 0) return null;
  try {
    const parts = await Promise.all(
      normalizedDatasets.map(async (t) => `${t}:${computeTableSchemaFingerprint(t, await getSchema(t))}`)
    );
    return [...parts].sort().join("|");
  } catch {
    return null;
  }
}
