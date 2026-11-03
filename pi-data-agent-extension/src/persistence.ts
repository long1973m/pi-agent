/**
 * Pi Data Agent — 三层持久化读写
 *
 * 层级：
 * - Global:  ~/.config/pi-data-agent/          (跨项目共享)
 * - Project: ./.pi-data-agent/                 (项目级)
 * - Session: 内存（session 生命周期内）         (运行时)
 *
 * v0.21 P0-3：
 * - 所有落盘走 `RevisionedStore`（Agent 与 Dashboard 共用同一个 writer 实现）
 * - 写前重新读盘，`merge` 模式合并 Dashboard 会话期间的编辑，不静默覆盖
 * - 读取兼容裸数组 / 旧 revisioned / `{entries}` 格式
 */

import { mkdirSync, existsSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type {
  DataDictionaryEntry,
  ColumnSemantic,
  QueryMemory,
  PersistableData,
  PersistenceLevel,
  CaliberEntry,
  VerifiedQueryEntry,
} from "./types.js";
import { RevisionedStore } from "./store/revisioned-store.js";

/** 保存选项 */
export interface SaveOptions {
  /**
   * 是否与磁盘上的并发修改合并（默认 false = 整份替换）。
   *
   * 合并用于“Agent 持有长生命周期缓存”的字典/查询记忆；
   * 显式删除（removeDictionary / revoke）必须用替换模式。
   */
  merge?: boolean;
}

/** 持久化管理器 */
export class PersistenceManager {
  private globalDir: string;
  private projectDir: string;
  private sessionCache: PersistableData = {};
  /** 按文件路径缓存 store（共享 revision 视图） */
  private stores = new Map<string, RevisionedStore<unknown>>();
  /** 最近一次读取的 revision（用于乐观锁写入） */
  private loadedRevisions = new Map<string, number>();

  constructor(globalDir: string, projectDir: string) {
    this.globalDir = globalDir;
    this.projectDir = projectDir;
    this.ensureDirs();
  }

  /** 项目数据目录（.pi-data-agent 绝对路径），用于 provenance / 来源标注 */
  getProjectDir(): string {
    return this.projectDir;
  }

  /** 确保目录存在 */
  private ensureDirs(): void {
    mkdirSync(this.globalDir, { recursive: true });
    mkdirSync(this.projectDir, { recursive: true });
  }

  /** 获取某层级的文件路径 */
  private getFilePath(level: PersistenceLevel, filename: string): string {
    switch (level) {
      case "global":
        return join(this.globalDir, filename);
      case "project":
        return join(this.projectDir, filename);
      case "session":
        // session 层只存内存，不存文件
        throw new Error("Session level does not support file paths");
      default:
        throw new Error(`Unknown persistence level: ${level}`);
    }
  }

  /** 取（并缓存）某文件的 revisioned store */
  private storeFor<T>(level: PersistenceLevel, filename: string): RevisionedStore<T> {
    const path = this.getFilePath(level, filename);
    let store = this.stores.get(path);
    if (!store) {
      store = new RevisionedStore<unknown>(path);
      this.stores.set(path, store);
    }
    return store as RevisionedStore<T>;
  }

  /** 记录一次读取的 revision */
  private rememberRevision(level: PersistenceLevel, filename: string, revision: number): void {
    this.loadedRevisions.set(this.getFilePath(level, filename), revision);
  }

  private revisionOf(level: PersistenceLevel, filename: string): number {
    return this.loadedRevisions.get(this.getFilePath(level, filename)) ?? -1;
  }

  // ============================================================================
  // 数据字典
  // ============================================================================

  /** 保存数据字典 */
  saveDataDictionary(
    entries: DataDictionaryEntry[],
    level: PersistenceLevel = "project",
    opts: SaveOptions = {},
  ): void {
    if (level === "session") {
      this.sessionCache.dataDictionary = entries;
      return;
    }
    const store = this.storeFor<DataDictionaryEntry[]>(level, "data-dictionary.json");
    let toWrite = entries;
    if (opts.merge) {
      const disk = store.read();
      if (disk) toWrite = mergeDictionaryEntries(disk.data, entries);
    }
    // 写入内部会重新读盘递增 revision；字典的并发修改由 merge 负责吸收
    store.write(toWrite, -1, "dictionary");
  }

  /** 读取数据字典 */
  loadDataDictionary(level: PersistenceLevel = "project"): DataDictionaryEntry[] | undefined {
    if (level === "session") {
      return this.sessionCache.dataDictionary;
    }
    const store = this.storeFor<DataDictionaryEntry[]>(level, "data-dictionary.json");
    const data = store.read();
    if (!data) return undefined;
    this.rememberRevision(level, "data-dictionary.json", data.revision);
    return data.data;
  }

  /** 合并所有层级的数据字典（session > project > global） */
  loadMergedDataDictionary(): Map<string, DataDictionaryEntry> {
    const result = new Map<string, DataDictionaryEntry>();

    // 优先级从低到高
    const levels: PersistenceLevel[] = ["global", "project", "session"];
    for (const level of levels) {
      const entries = this.loadDataDictionary(level);
      if (entries === undefined) continue;
      // 空数组表示该级别已明确清空数据，覆盖低级别结果
      if (entries.length === 0) {
        result.clear();
        continue;
      }
      for (const entry of entries) {
        result.set(entry.tableName, entry);
      }
    }

    return result;
  }

  // ============================================================================
  // 查询记忆
  // ============================================================================

  /** 保存查询记忆 */
  saveQueryMemory(
    memory: QueryMemory,
    level: PersistenceLevel = "project",
    opts: SaveOptions = {},
  ): void {
    if (level === "session") {
      this.sessionCache.queryMemory = memory;
      return;
    }
    const store = this.storeFor<QueryMemory>(level, "query-memory.json");
    let toWrite = memory;
    if (opts.merge) {
      const disk = store.read();
      if (disk) toWrite = mergeQueryMemory(disk.data, memory);
    }
    // 写入内部会重新读盘递增 revision；Dashboard 的编辑由 merge 负责吸收
    store.write(toWrite, -1, "query-memory");
  }

  /** 读取查询记忆 */
  loadQueryMemory(level: PersistenceLevel = "project"): QueryMemory | undefined {
    if (level === "session") {
      return this.sessionCache.queryMemory;
    }
    const store = this.storeFor<QueryMemory>(level, "query-memory.json");
    const data = store.read();
    if (!data) return undefined;
    this.rememberRevision(level, "query-memory.json", data.revision);
    return data.data;
  }

  /** 合并所有层级的查询记忆 */
  loadMergedQueryMemory(): QueryMemory {
    const merged: QueryMemory = { maxEntries: 5, entries: [] };
    const seen = new Set<string>();

    for (const level of ["global", "project", "session"] as PersistenceLevel[]) {
      const memory = this.loadQueryMemory(level);
      if (!memory) continue;
      merged.maxEntries = Math.max(merged.maxEntries, memory.maxEntries);
      for (const entry of memory.entries) {
        if (seen.has(entry.id)) continue;
        seen.add(entry.id);
        merged.entries.push(entry);
      }
    }

    return merged;
  }

  // ============================================================================
  // 已验证查询（v0.15 VQ-1：知识层，project 层）
  // ============================================================================

  /** 保存已验证查询（替换模式 + 读盘 revision 乐观锁） */
  saveVerifiedQueries(entries: VerifiedQueryEntry[]): void {
    const store = this.storeFor<VerifiedQueryEntry[]>("project", "verified-queries.json");
    const result = store.write(
      entries,
      this.revisionOf("project", "verified-queries.json"),
      "verified-queries",
    );
    this.rememberRevision("project", "verified-queries.json", result.revision);
  }

  /** 读取已验证查询（兼容数组 / RevisionedData / {entries} 三种落盘格式） */
  loadVerifiedQueries(): VerifiedQueryEntry[] {
    const store = this.storeFor<VerifiedQueryEntry[]>("project", "verified-queries.json");
    const data = store.read();
    if (!data) return [];
    this.rememberRevision("project", "verified-queries.json", data.revision);
    return data.data;
  }

  // ============================================================================
  // Session 数据恢复
  // ============================================================================

  /** 保存完整的 session 状态 */
  saveSessionState(data: PersistableData): void {
    this.sessionCache = { ...data };
    // 同时持久化到 project 层，用于崩溃恢复
    this.sessionStateStore().write(data, -1, "session-state");
  }

  /** 恢复 session 状态 */
  restoreSessionState(): PersistableData {
    // 优先从内存恢复
    if (this.sessionCache.dataDictionary || this.sessionCache.queryMemory) {
      return { ...this.sessionCache };
    }
    // 内存无数据，从 project 层恢复
    const saved = this.sessionStateStore().read()?.data;
    if (saved) {
      this.sessionCache = saved;
    }
    return saved ?? {};
  }

  /** session-state 兼容旧版裸对象格式（{dataDictionary, queryMemory}） */
  private sessionStateStore(): RevisionedStore<PersistableData> {
    const path = this.getFilePath("project", "session-state.json");
    let store = this.stores.get(path);
    if (!store) {
      store = new RevisionedStore<PersistableData>(path, undefined, (parsed) => {
        if (
          parsed &&
          typeof parsed === "object" &&
          ("dataDictionary" in parsed || "queryMemory" in parsed || "config" in parsed)
        ) {
          return parsed as PersistableData;
        }
        return undefined;
      });
      this.stores.set(path, store);
    }
    return store as RevisionedStore<PersistableData>;
  }

  /** 清理 session 状态 */
  clearSessionState(): void {
    this.sessionCache = {};
    const path = this.getFilePath("project", "session-state.json");
    if (existsSync(path)) {
      rmSync(path);
    }
  }

  // ============================================================================
  // 通用配置读写
  // ============================================================================

  /** 读取配置 */
  readConfig<T>(key: string, level: PersistenceLevel = "project"): T | undefined {
    if (level === "session") {
      return this.sessionCache.config?.[key] as T | undefined;
    }
    const path = this.getFilePath(level, "config.json");
    if (!existsSync(path)) return undefined;
    try {
      const parsed = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
      return parsed?.[key] as T | undefined;
    } catch {
      return undefined;
    }
  }

  /** 写入配置 */
  writeConfig<T>(key: string, value: T, level: PersistenceLevel = "project"): void {
    if (level === "session") {
      this.sessionCache.config = { ...this.sessionCache.config, [key]: value };
      return;
    }
    const path = this.getFilePath(level, "config.json");
    const existing = existsSync(path)
      ? (JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>)
      : {};
    existing[key] = value;
    writeFileSync(path, JSON.stringify(existing, null, 2), "utf-8");
  }

  // ============================================================================
  // 口径记忆（agent.md）
  // ============================================================================

  /** 口径最大保留条数 */
  private static readonly MAX_CALIBER_ENTRIES = 10;

  /** 获取 agent.md 文件路径（project 级） */
  private getAgentMdPath(): string {
    return join(this.projectDir, "agent.md");
  }

  /** 读取所有口径条目 */
  loadCalibers(): CaliberEntry[] {
    const path = this.getAgentMdPath();
    if (!existsSync(path)) return [];
    try {
      const raw = readFileSync(path, "utf-8");
      return JSON.parse(raw) as CaliberEntry[];
    } catch {
      console.warn(`[Persistence] Failed to read agent.md at ${path}`);
      return [];
    }
  }

  /** 写入单条口径（追加或更新，按 question 去重，截断到 MAX_CALIBER_ENTRIES） */
  saveCaliber(entry: CaliberEntry): void {
    try {
      const existing = this.loadCalibers();
      // 按 question 去重：如果已存在相同 question，更新为新选择
      const idx = existing.findIndex((e) => e.question === entry.question);
      if (idx >= 0) {
        existing[idx] = entry;
      } else {
        existing.push(entry);
      }
      // 截断：保留最近 MAX_CALIBER_ENTRIES 条
      const trimmed = existing.slice(-PersistenceManager.MAX_CALIBER_ENTRIES);
      writeFileSync(this.getAgentMdPath(), JSON.stringify(trimmed, null, 2), "utf-8");
    } catch (err) {
      console.warn(`[Persistence] Failed to write agent.md:`, err);
    }
  }

  /** 检查某个 question 是否已有确认过的口径 */
  hasCaliberForQuestion(question: string): boolean {
    const calibers = this.loadCalibers();
    return calibers.some((e) => e.question === question && e.status === "confirmed");
  }

  /** 获取最近 N 条口径（用于注入 system prompt） */
  getRecentCalibers(count: number = 10): CaliberEntry[] {
    const calibers = this.loadCalibers();
    return calibers.slice(-count);
  }
}

// ============================================================================
// 合并策略（Agent 缓存 vs Dashboard 并发编辑）
// ============================================================================

function isUserConfirmed(status: ColumnSemantic["status"] | undefined): boolean {
  return status === "user-confirmed" || status === "user-corrected";
}

/** 字典列可能带 Dashboard 扩展字段（notes） */
type ColumnWithNotes = ColumnSemantic & { notes?: string };

/** 合并单列：用户确认/修正优先，其次确认时间较新者，其余以 Agent 推断为准 */
function mergeColumn(disk: ColumnSemantic, memory: ColumnSemantic): ColumnSemantic {
  const d = disk as ColumnWithNotes;
  const m = memory as ColumnWithNotes;
  const dUser = isUserConfirmed(d.status);
  const mUser = isUserConfirmed(m.status);

  if (dUser && !mUser) return { ...m, ...d };
  if (mUser && !dUser) return { ...d, ...m };
  if (dUser && mUser) {
    const dAt = d.confirmedAt ?? "";
    const mAt = m.confirmedAt ?? "";
    return dAt > mAt ? { ...m, ...d } : { ...d, ...m };
  }
  // 双方都未确认：最新推断（内存）优先，但保留 Dashboard 写的 notes
  const merged: ColumnWithNotes = { ...d, ...m, notes: d.notes ?? m.notes };
  return merged;
}

/** 合并单表字典 */
function mergeDictionaryEntry(
  disk: DataDictionaryEntry,
  memory: DataDictionaryEntry,
): DataDictionaryEntry {
  const mergedColumns: ColumnSemantic[] = [];
  const byName = new Map(disk.columns.map((c) => [c.name, c]));
  for (const memCol of memory.columns) {
    const diskCol = byName.get(memCol.name);
    if (!diskCol) {
      mergedColumns.push(memCol);
      continue;
    }
    byName.delete(memCol.name);
    mergedColumns.push(mergeColumn(diskCol, memCol));
  }
  // 磁盘独有列（Dashboard 侧新增/旧版本字段）保留
  mergedColumns.push(...byName.values());

  const diskValidated = disk.status === "validated" || disk.status === "user-corrected";
  const memValidated = memory.status === "validated" || memory.status === "user-corrected";

  return {
    ...disk,
    ...memory,
    columns: mergedColumns,
    // 表级验证状态：用户侧确认优先
    status: diskValidated && !memValidated ? disk.status : memory.status,
    validatedAt: diskValidated && !memValidated ? disk.validatedAt : memory.validatedAt,
    schemaFingerprint: memory.schemaFingerprint ?? disk.schemaFingerprint,
  };
}

/** 合并字典文件：内存顺序优先，磁盘独有表追加在后 */
function mergeDictionaryEntries(
  disk: DataDictionaryEntry[],
  memory: DataDictionaryEntry[],
): DataDictionaryEntry[] {
  const byTable = new Map(disk.map((e) => [e.tableName, e]));
  const merged: DataDictionaryEntry[] = [];
  for (const memEntry of memory) {
    const diskEntry = byTable.get(memEntry.tableName);
    if (diskEntry) {
      byTable.delete(memEntry.tableName);
      merged.push(mergeDictionaryEntry(diskEntry, memEntry));
    } else {
      merged.push(memEntry);
    }
  }
  merged.push(...byTable.values());
  return merged;
}

/**
 * 合并查询记忆：按 id 取并集。
 *
 * Dashboard 可编辑的字段（pinned / status / notes / naturalLanguageQuery）以磁盘为准，
 * 因为会话侧只追加查询与累加 useCount，不会主动改这些字段。
 */
function mergeQueryMemory(disk: QueryMemory, memory: QueryMemory): QueryMemory {
  const byId = new Map(disk.entries.map((e) => [e.id, e]));
  const merged: QueryMemory["entries"] = [];

  for (const memEntry of memory.entries) {
    const diskEntry = byId.get(memEntry.id);
    if (!diskEntry) {
      merged.push(memEntry);
      continue;
    }
    byId.delete(memEntry.id);
    merged.push({
      ...memEntry,
      naturalLanguageQuery: diskEntry.naturalLanguageQuery || memEntry.naturalLanguageQuery,
      notes: diskEntry.notes ?? memEntry.notes,
      status: diskEntry.status ?? memEntry.status,
      pinned: diskEntry.pinned ?? memEntry.pinned,
    });
  }
  // 磁盘独有的条目只保留用户固定的（pinned）：会话侧负责容量淘汰，
  // 若无条件保留磁盘独有条目，淘汰会被下一次 save 撤销。
  for (const diskEntry of byId.values()) {
    if (diskEntry.pinned) merged.push(diskEntry);
  }

  return {
    maxEntries: Math.max(disk.maxEntries || 0, memory.maxEntries || 0) || memory.maxEntries || 5,
    entries: merged,
  };
}
