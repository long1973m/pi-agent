/**
 * v0.21 Trust Pipeline — provenance 存储
 *
 * 位置：`<projectDir>/provenance/index.json`（revisioned，原子写，保留最近 1000 条）。
 * 每条记录包含：执行出口、intent、实际 SQL + hash、表、口径、检查、行数、耗时。
 * 报告/图表后续只存 provenanceId，避免重复存全量 SQL。
 */

import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { AtomicStore } from "../dashboard/services/atomic-store.js";
import type { Provenance, ProvenanceInput } from "./types.js";

/** 索引最多保留条数 */
export const MAX_PROVENANCE_ENTRIES = 1000;

/** 生成 provenance id：prov-YYYYMMDD-xxxxxx */
function makeId(now = new Date()): string {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  const d = String(now.getUTCDate()).padStart(2, "0");
  return `prov-${y}${m}${d}-${randomBytes(3).toString("hex")}`;
}

/** 计算 SQL hash */
export function hashSql(sql: string): string {
  return `sha256:${createHash("sha256").update(sql).digest("hex")}`;
}

export class ProvenanceStore {
  private store: AtomicStore<Provenance[]>;

  constructor(projectDir: string) {
    this.store = new AtomicStore<Provenance[]>(join(projectDir, "provenance", "index.json"));
  }

  /** 追加一条 provenance（自动裁剪到最近 1000 条） */
  record(input: ProvenanceInput): Provenance {
    const entry: Provenance = {
      ...input,
      id: makeId(),
      createdAt: new Date().toISOString(),
      sqlHash: hashSql(input.sql),
    };
    const current = this.store.read();
    const entries = [...(current?.data ?? []), entry].slice(-MAX_PROVENANCE_ENTRIES);
    this.store.write(entries, -1, `provenance:${entry.id}`);
    return entry;
  }

  /** 最近 N 条（新 → 旧） */
  list(limit = 50): Provenance[] {
    const entries = this.store.read()?.data ?? [];
    return entries.slice(-Math.max(1, limit)).reverse();
  }

  /** 按 id 查 */
  get(id: string): Provenance | null {
    const entries = this.store.read()?.data ?? [];
    return entries.find((entry) => entry.id === id) ?? null;
  }

  /** 当前条数 */
  size(): number {
    return this.store.read()?.data.length ?? 0;
  }
}
