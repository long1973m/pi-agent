/**
 * Dashboard — 已验证查询 Store（v0.15 VQ-6：口径管理页最小管理面）
 *
 * 数据住 .pi-data-agent/verified-queries.json（与会话内 VerifiedQueriesManager 共用）。
 * 设计（spec D-2）：只读列表 + 启用/停用 + 删除；编辑不进前端，走对话 verify_query。
 * 每次操作读盘写盘（与会话内工具共写同文件，避免缓存互相覆盖）。
 *
 * v0.21 P0-3：落盘统一走 RevisionedStore（schemaVersion + 原子写 + .bak 恢复）。
 */

import { join } from "node:path";
import type { VerifiedQueryEntry } from "../../types.js";
import { AtomicStore } from "./atomic-store.js";
import { isSelectOnlySql } from "../../hooks/verified-queries.js";
import { extractSqlTableNames } from "../../hooks/l2-injection.js";
import { normalizeSql } from "../../utils/sql-normalizer.js";

/** v0.23 W-2：从查询 Tab 入库的参数 */
export interface CreateVerifiedQueryInput {
  question: string;
  sql: string;
  datasets?: string[];
  note?: string;
  verifiedBy?: string;
  /** 表结构指纹（调用方有 engine 时计算；null 表示未知） */
  schemaFingerprint?: string | null;
}

export type CreateVerifiedQueryResult =
  | { ok: true; id: string; updated: boolean }
  | { ok: false; error: string };

/** 知识层容量上限（与 VerifiedQueriesManager 默认一致） */
const DEFAULT_MAX_ENTRIES = 200;

export class VerifiedQueryStore {
  private store: AtomicStore<VerifiedQueryEntry[]>;

  constructor(projectDir: string) {
    this.store = new AtomicStore<VerifiedQueryEntry[]>(join(projectDir, "verified-queries.json"));
  }

  /** 全量列表（含停用；新者优先） */
  list(): VerifiedQueryEntry[] {
    return [...(this.store.read()?.data ?? [])].sort((a, b) =>
      b.verifiedAt.localeCompare(a.verifiedAt),
    );
  }

  /** 启用/停用 */
  toggle(id: string, enabled: boolean): boolean {
    const current = this.store.read();
    if (!current) return false;
    const entry = current.data.find((e) => e.id === id);
    if (!entry) return false;
    entry.enabled = enabled;
    this.store.write(current.data, current.revision, `verified-query:${id}:toggle`);
    return true;
  }

  /** 删除（= revoke；知识层唯一的"淘汰"方式） */
  revoke(id: string): boolean {
    const current = this.store.read();
    if (!current) return false;
    const idx = current.data.findIndex((e) => e.id === id);
    if (idx < 0) return false;
    current.data.splice(idx, 1);
    this.store.write(current.data, current.revision, `verified-query:${id}:revoke`);
    return true;
  }

  /**
   * v0.23 W-2：从查询 Tab 显式入库（等价于 verify_query(confirm)，共用同一份文件）。
   *
   * - 只读校验：非 SELECT/WITH/SHOW/DESCRIBE/EXPLAIN 一律拒绝
   * - 幂等：同 normalized SQL + 同表集 → 更新原条目
   * - 容量上限内不驱逐，超限拒绝并提示先 revoke
   */
  create(input: CreateVerifiedQueryInput, maxEntries = DEFAULT_MAX_ENTRIES): CreateVerifiedQueryResult {
    const question = input.question?.trim();
    const sql = input.sql?.trim();
    if (!question) return { ok: false, error: "question 不能为空" };
    if (!sql) return { ok: false, error: "sql 不能为空" };
    if (question.length > 300) return { ok: false, error: "question 过长（上限 300 字符）" };
    if (!isSelectOnlySql(sql)) {
      return { ok: false, error: "仅允许 SELECT/WITH/SHOW/DESCRIBE/EXPLAIN 类只读 SQL 入库" };
    }

    const datasets = normalizeDatasets(input.datasets ?? extractSqlTableNames(sql));
    const normalizedSql = normalizeSql(sql);
    const current = this.store.read();
    const entries = current ? [...current.data] : [];

    const existing = entries.find(
      (entry) => normalizeSql(entry.sql) === normalizedSql && sameDatasets(entry.datasets, datasets),
    );
    if (existing) {
      const previousQuestion = existing.question;
      existing.question = question;
      existing.questionVariants = [
        ...new Set([...(existing.questionVariants ?? []), previousQuestion]),
      ].filter((value) => value && value !== question);
      if (input.schemaFingerprint !== undefined) existing.schemaFingerprint = input.schemaFingerprint;
      if (input.note !== undefined) existing.note = input.note;
      existing.verifiedBy = input.verifiedBy?.trim() || existing.verifiedBy || "dashboard";
      existing.verifiedAt = new Date().toISOString();
      existing.enabled = true;
      this.store.write(entries, current?.revision ?? 0, `verified-query:${existing.id}:update`);
      return { ok: true, id: existing.id, updated: true };
    }

    if (entries.length >= maxEntries) {
      return {
        ok: false,
        error: `已验证查询已达上限 ${maxEntries} 条（知识层不自动淘汰），请先撤销不再需要的条目`,
      };
    }

    const entry: VerifiedQueryEntry = {
      id: `vq_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      question,
      questionVariants: [],
      sql,
      datasets,
      schemaFingerprint: input.schemaFingerprint ?? null,
      metricIds: [],
      verifiedBy: input.verifiedBy?.trim() || "dashboard",
      verifiedAt: new Date().toISOString(),
      enabled: true,
      hitCount: 0,
      note: input.note,
    };
    entries.push(entry);
    this.store.write(entries, current?.revision ?? 0, `verified-query:${entry.id}:create`);
    return { ok: true, id: entry.id, updated: false };
  }
}

function normalizeDatasets(datasets: string[]): string[] {
  return [...new Set(datasets.map((item) => item.trim().toLowerCase()).filter(Boolean))];
}

function sameDatasets(a: string[], b: string[]): boolean {
  const left = normalizeDatasets(a).sort();
  const right = normalizeDatasets(b).sort();
  return left.length === right.length && left.every((value, index) => value === right[index]);
}
