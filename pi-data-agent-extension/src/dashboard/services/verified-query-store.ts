/**
 * Dashboard — 已验证查询 Store（v0.15 VQ-6：口径管理页最小管理面）
 *
 * 数据住 .pi-data-agent/verified-queries.json（与会话内 VerifiedQueriesManager 共用）。
 * 设计（spec D-2）：只读列表 + 启用/停用 + 删除；编辑不进前端，走对话 verify_query。
 * 每次操作读盘写盘（与会话内工具共写同文件，避免缓存互相覆盖）。
 */

import { join } from "node:path";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { VerifiedQueryEntry } from "../../types.js";

export class VerifiedQueryStore {
  private path: string;

  constructor(projectDir: string) {
    this.path = join(projectDir, "verified-queries.json");
  }

  /** 全量列表（含停用；新者优先） */
  list(): VerifiedQueryEntry[] {
    return this.read().sort((a, b) => b.verifiedAt.localeCompare(a.verifiedAt));
  }

  /** 启用/停用 */
  toggle(id: string, enabled: boolean): boolean {
    const entries = this.read();
    const entry = entries.find((e) => e.id === id);
    if (!entry) return false;
    entry.enabled = enabled;
    this.write(entries);
    return true;
  }

  /** 删除（= revoke；知识层唯一的"淘汰"方式） */
  revoke(id: string): boolean {
    const entries = this.read();
    const idx = entries.findIndex((e) => e.id === id);
    if (idx < 0) return false;
    entries.splice(idx, 1);
    this.write(entries);
    return true;
  }

  private read(): VerifiedQueryEntry[] {
    if (!existsSync(this.path)) return [];
    try {
      const raw = readFileSync(this.path, "utf-8");
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) return parsed as VerifiedQueryEntry[];
      if (parsed && typeof parsed === "object") {
        const obj = parsed as { data?: unknown; entries?: unknown };
        if (Array.isArray(obj.data)) return obj.data as VerifiedQueryEntry[];
        if (Array.isArray(obj.entries)) return obj.entries as VerifiedQueryEntry[];
      }
      return [];
    } catch {
      return [];
    }
  }

  private write(entries: VerifiedQueryEntry[]): void {
    writeFileSync(this.path, JSON.stringify(entries, null, 2), "utf-8");
  }
}
