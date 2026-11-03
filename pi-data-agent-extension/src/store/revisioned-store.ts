/**
 * 统一 revisioned JSON 落盘存储（v0.21 P0-3）
 *
 * 所有分析状态文件（字典 / 查询记忆 / 已验证口径 / 指标 / 表卡片 / 报告索引 …）
 * 只允许经过这里读写，避免 Agent 写裸数组、Dashboard 写 revisioned 造成的双写覆盖。
 *
 * 格式：`{ data, revision, updatedAt, schemaVersion }`
 *
 * 可靠性保证：
 * 1. 写入 tmp → fsync → 校验 → rename，进程崩溃不会留下半截主文件
 * 2. 主文件先 rename 为 `.bak` 再替换；`.bak` 保留为上一版
 * 3. 主文件缺失或损坏时回退 `.bak`，并把损坏文件隔离为 `*.corrupt-<ts>`
 * 4. 写前重新读盘取 revision，跨进程写入不会被静默覆盖
 * 5. 读取兼容裸数组 / 旧 revisioned / `{entries}` 三种历史格式
 */

import {
  existsSync,
  readFileSync,
  writeFileSync,
  renameSync,
  unlinkSync,
  mkdirSync,
  openSync,
  fsyncSync,
  closeSync,
} from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";

/** 当前落盘 schema 版本；v0.22 起包含字典 role 字段 */
export const CURRENT_SCHEMA_VERSION = 2;

/** 带版本的数据包装（兼容旧字段，新增 schemaVersion） */
export interface RevisionedData<T> {
  /** 数据内容 */
  data: T;
  /** 版本号（每次写入递增） */
  revision: number;
  /** 最后更新时间 */
  updatedAt: string;
  /** 落盘结构版本 */
  schemaVersion: number;
}

/** revision 冲突（客户端/其他 writer 已更新） */
export class RevisionConflictError extends Error {
  readonly code = "REVISION_CONFLICT";
  constructor(message: string) {
    super(message);
    this.name = "RevisionConflictError";
  }
}

/** 存储层错误（写入失败、版本不兼容等） */
export class AtomicStoreError extends Error {
  readonly code = "ATOMIC_STORE_ERROR";
  constructor(message: string) {
    super(message);
    this.name = "AtomicStoreError";
  }
}

/** 审计日志写入回调（注入外部 AuditLogManager） */
export type AuditLogWriter = (entry: {
  action: string;
  target: string;
  field?: string;
  before?: string;
  after?: string;
}) => void;

/** 旧格式解码钩子：返回 undefined 表示不是该格式 */
export type LegacyDecoder<T> = (parsed: unknown) => T | undefined;

interface ParsedResult<T> {
  ok: true;
  value: RevisionedData<T>;
}

type ReadOutcome<T> =
  | ParsedResult<T>
  | { ok: false; reason: "missing" | "corrupt" };

/**
 * 原子 revisioned 存储。
 *
 * @template T — 业务数据类型（文件内 `data` 字段）
 */
export class RevisionedStore<T> {
  private readonly filePath: string;
  private readonly auditWriter?: AuditLogWriter;
  private readonly decodeLegacy?: LegacyDecoder<T>;
  private currentRevision = 0;
  /** 磁盘上读到的 schemaVersion（用于拒绝未知高版本写入） */
  private diskSchemaVersion = CURRENT_SCHEMA_VERSION;

  constructor(filePath: string, auditWriter?: AuditLogWriter, decodeLegacy?: LegacyDecoder<T>) {
    this.filePath = filePath;
    this.auditWriter = auditWriter;
    this.decodeLegacy = decodeLegacy;
    try {
      mkdirSync(dirname(filePath), { recursive: true });
    } catch {
      // 目录不可创建时由后续读写抛错
    }
    this.read();
  }

  /**
   * 读取数据。主文件缺失/损坏时回退 `.bak`；都不可用返回 null。
   */
  read(): RevisionedData<T> | null {
    const main = this.readFile(this.filePath);

    if (main.ok) {
      this.currentRevision = main.value.revision;
      this.diskSchemaVersion = main.value.schemaVersion;
      return main.value;
    }

    if (main.reason === "corrupt") {
      this.isolate(this.filePath, "corrupt");
    }

    const bak = this.readFile(`${this.filePath}.bak`);
    if (bak.ok) {
      // 主文件缺失或损坏：用备份复原主文件（备份保留，不删除）
      this.writeRawAtomic(this.filePath, JSON.stringify(bak.value, null, 2));
      this.currentRevision = bak.value.revision;
      this.diskSchemaVersion = bak.value.schemaVersion;
      if (main.reason === "corrupt") {
        console.warn(`[RevisionedStore] 已从备份恢复 ${this.filePath}`);
      }
      return bak.value;
    }

    if (!bak.ok && bak.reason === "corrupt") {
      this.isolate(`${this.filePath}.bak`, "corrupt-bak");
    }

    this.currentRevision = 0;
    this.diskSchemaVersion = CURRENT_SCHEMA_VERSION;
    return null;
  }

  /**
   * 原子写入。
   *
   * @param data 新数据
   * @param expectedRevision 期望版本；-1 表示跳过检查（仍会重新读盘递增）
   * @param auditTarget 审计目标
   * @param auditBefore 变更前摘要
   */
  write(
    data: T,
    expectedRevision: number,
    auditTarget: string,
    auditBefore?: string,
  ): RevisionedData<T> {
    // 写前重新读盘：内存 revision 可能落后于其他 writer
    const disk = this.read();

    if (this.diskSchemaVersion > CURRENT_SCHEMA_VERSION) {
      throw new AtomicStoreError(
        `数据版本 ${this.diskSchemaVersion} 高于当前支持的 ${CURRENT_SCHEMA_VERSION}，拒绝写入（请升级 pi-data-agent）`,
      );
    }

    const diskRevision = disk?.revision ?? 0;
    if (expectedRevision !== -1 && expectedRevision !== diskRevision) {
      throw new RevisionConflictError(
        `数据已被其他进程更新（当前版本: ${diskRevision}，期望版本: ${expectedRevision}），请刷新后重试`,
      );
    }

    const newRevision = diskRevision + 1;
    const wrapped: RevisionedData<T> = {
      data,
      revision: newRevision,
      updatedAt: new Date().toISOString(),
      schemaVersion: CURRENT_SCHEMA_VERSION,
    };

    const content = JSON.stringify(wrapped, null, 2);
    const tmpPath = `${this.filePath}.tmp_${randomUUID()}`;

    this.writeTmpWithSync(tmpPath, content);
    try {
      JSON.parse(readFileSync(tmpPath, "utf-8"));
    } catch {
      this.safeUnlink(tmpPath);
      throw new AtomicStoreError("写入校验失败，数据未保存");
    }

    try {
      if (existsSync(this.filePath)) {
        // 保留上一版为 .bak（POSIX rename 覆盖旧 .bak）
        renameSync(this.filePath, `${this.filePath}.bak`);
      }
      renameSync(tmpPath, this.filePath);
    } catch (err) {
      // 回滚：主文件缺失时从 .bak 恢复
      try {
        if (!existsSync(this.filePath) && existsSync(`${this.filePath}.bak`)) {
          renameSync(`${this.filePath}.bak`, this.filePath);
        }
      } catch {
        // 回滚失败不掩盖原始错误
      }
      this.safeUnlink(tmpPath);
      throw new AtomicStoreError(
        `原子替换失败: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    this.currentRevision = newRevision;
    this.diskSchemaVersion = CURRENT_SCHEMA_VERSION;

    if (this.auditWriter) {
      this.auditWriter({
        action: "write",
        target: auditTarget,
        before: auditBefore,
        after: JSON.stringify(data).slice(0, 200),
      });
    }

    return wrapped;
  }

  /** 当前内存中的 revision（不读盘） */
  getRevision(): number {
    return this.currentRevision;
  }

  // =========================================================================
  // Private
  // =========================================================================

  private readFile(path: string): ReadOutcome<T> {
    if (!existsSync(path)) return { ok: false, reason: "missing" };
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(path, "utf-8"));
    } catch {
      return { ok: false, reason: "corrupt" };
    }
    try {
      return { ok: true, value: this.normalize(parsed) };
    } catch {
      return { ok: false, reason: "corrupt" };
    }
  }

  /** 把历史格式归一化为 RevisionedData */
  private normalize(parsed: unknown): RevisionedData<T> {
    const now = new Date().toISOString();

    // 裸数组（v0.6 之前的字典 / 查询记忆 / 已验证口径）
    if (Array.isArray(parsed)) {
      return {
        data: parsed as unknown as T,
        revision: 1,
        updatedAt: now,
        schemaVersion: CURRENT_SCHEMA_VERSION,
      };
    }

    if (parsed && typeof parsed === "object") {
      const obj = parsed as Record<string, unknown>;

      // 旧 revisioned：{ data, revision, updatedAt }
      if (typeof obj.revision === "number" && "data" in obj) {
        return {
          data: obj.data as T,
          revision: obj.revision,
          updatedAt: typeof obj.updatedAt === "string" ? obj.updatedAt : now,
          schemaVersion:
            typeof obj.schemaVersion === "number" ? obj.schemaVersion : CURRENT_SCHEMA_VERSION,
        };
      }

      // 旧 query-memory：{ entries, maxEntries }
      if (Array.isArray(obj.entries)) {
        return {
          data: parsed as T,
          revision: 1,
          updatedAt: now,
          schemaVersion: CURRENT_SCHEMA_VERSION,
        };
      }

      // 各 Store 自定义的历史结构
      if (this.decodeLegacy) {
        const decoded = this.decodeLegacy(parsed);
        if (decoded !== undefined) {
          return {
            data: decoded,
            revision: 1,
            updatedAt: now,
            schemaVersion: CURRENT_SCHEMA_VERSION,
          };
        }
      }
    }

    throw new Error("unrecognized JSON shape");
  }

  /** 损坏文件隔离（重命名，不删除） */
  private isolate(path: string, kind: string): void {
    try {
      if (!existsSync(path)) return;
      renameSync(path, `${path}.${kind}-${Date.now()}`);
      console.warn(`[RevisionedStore] 损坏文件已隔离: ${path}.${kind}-<ts>`);
    } catch {
      // 隔离失败不阻塞读取
    }
  }

  private writeTmpWithSync(path: string, content: string): void {
    writeFileSync(path, content, "utf-8");
    try {
      const fd = openSync(path, "r+");
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    } catch {
      // fsync 在部分文件系统不可用；写已成功即可
    }
  }

  private writeRawAtomic(path: string, content: string): void {
    const tmp = `${path}.tmp_${randomUUID()}`;
    this.writeTmpWithSync(tmp, content);
    try {
      renameSync(tmp, path);
    } catch (err) {
      this.safeUnlink(tmp);
      console.warn(`[RevisionedStore] 备份复原失败 ${path}:`, err);
    }
  }

  private safeUnlink(path: string): void {
    try {
      unlinkSync(path);
    } catch {
      // 清理失败忽略
    }
  }
}
