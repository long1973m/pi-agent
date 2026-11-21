/**
 * v0.18 PJ-1 — 全局项目注册表
 *
 * 数据住 ~/.config/pi-data-agent/projects.json（跨项目共享，不属于任何项目目录）。
 * 一个项目 = 一个 <cwd>/.pi-data-agent/ 目录，项目内资产天然隔离，本表只维护
 * 「有哪些项目、各自的数据源类型是什么、最近什么时候打开过」。
 *
 * 设计（spec D-3）：
 * - id 由 projectDir 哈希生成，稳定可重建（目录不变则 id 不变）
 * - 损坏时降级为空列表 + 告警，不阻断 Dashboard 启动
 * - 当前 Pi 会话所在项目在 Dashboard 启动时自动注册（ensureActive）
 */

import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

/** 同类备份最多保留份数（prune 前的 projects.json 快照） */
const MAX_BACKUPS = 3;

/** 项目数据源类型 */
export type ProjectKind = "local" | "mysql" | "sqlite";

/** 数据源描述（不含任何凭据） */
export interface ProjectSource {
  dialect?: string;
  host?: string;
  port?: number;
  database?: string;
  user?: string;
  /** sqlite 文件路径（相对 / 绝对均可） */
  filePath?: string;
}

/** 一条项目注册记录 */
export interface ProjectRecord {
  id: string;
  name: string;
  /** 项目数据目录绝对路径（<cwd>/.pi-data-agent） */
  projectDir: string;
  /** 项目工作目录绝对路径 */
  cwd: string;
  kind: ProjectKind;
  source?: ProjectSource;
  createdAt: string;
  lastOpenedAt: string;
}

/** 注册表文件结构 */
interface RegistryFile {
  revision: number;
  projects: ProjectRecord[];
}

/** 由 projectDir 生成稳定 id */
export function makeProjectId(projectDir: string): string {
  const h = createHash("sha1").update(resolve(projectDir)).digest("hex");
  return `prj_${h.slice(0, 12)}`;
}

/**
 * 项目注册表
 *
 * 写入方：Dashboard 启动（活跃项目自动注册）、POST /api/projects/register
 * 读取方：GET /api/projects、project-context 中间件
 */
export class ProjectRegistry {
  private filePath: string;
  /** 内存缓存（避免每个请求都读盘；写入或文件 mtime 变化后失效） */
  private cache: RegistryFile | null = null;
  /** 缓存对应的文件 mtime（跨进程写入后据此重新加载） */
  private cacheMtimeMs = -1;

  constructor(globalConfigDir: string) {
    this.filePath = join(globalConfigDir, "projects.json");
  }

  /** 列出全部项目，最近打开的排前面 */
  list(): ProjectRecord[] {
    const data = this.read();
    return [...data.projects].sort((a, b) =>
      b.lastOpenedAt.localeCompare(a.lastOpenedAt)
    );
  }

  /** 按 id 查（不存在返回 null） */
  get(id: string): ProjectRecord | null {
    return this.read().projects.find((p) => p.id === id) ?? null;
  }

  /** 按 projectDir 查（不存在返回 null） */
  getByDir(projectDir: string): ProjectRecord | null {
    const target = resolve(projectDir);
    return this.read().projects.find((p) => resolve(p.projectDir) === target) ?? null;
  }

  /**
   * 注册或更新项目（按 projectDir 去重）。
   *
   * 已存在时保留原 createdAt，更新 name/kind/source 并刷新 lastOpenedAt。
   */
  upsert(input: {
    projectDir: string;
    cwd?: string;
    name?: string;
    kind?: ProjectKind;
    source?: ProjectSource;
  }): ProjectRecord {
    const data = this.read();
    const projectDir = resolve(input.projectDir);
    const id = makeProjectId(projectDir);
    const now = new Date().toISOString();

    const existing = data.projects.find((p) => p.id === id);
    if (existing) {
      if (input.name) existing.name = input.name;
      if (input.kind) existing.kind = input.kind;
      if (input.source) existing.source = input.source;
      if (input.cwd) existing.cwd = resolve(input.cwd);
      existing.lastOpenedAt = now;
      this.write(data);
      return existing;
    }

    const record: ProjectRecord = {
      id,
      name: input.name || defaultProjectName(input.cwd || dirname(projectDir)),
      projectDir,
      cwd: resolve(input.cwd || dirname(projectDir)),
      kind: input.kind || "local",
      source: input.source,
      createdAt: now,
      lastOpenedAt: now,
    };
    data.projects.push(record);
    this.write(data);
    return record;
  }

  /** 刷新最近打开时间（不改变其它字段） */
  touch(id: string): boolean {
    const data = this.read();
    const p = data.projects.find((x) => x.id === id);
    if (!p) return false;
    p.lastOpenedAt = new Date().toISOString();
    this.write(data);
    return true;
  }

  /** 从列表移除（只移除注册记录，不动项目内的任何数据文件） */
  remove(id: string): boolean {
    const data = this.read();
    const idx = data.projects.findIndex((p) => p.id === id);
    if (idx < 0) return false;
    data.projects.splice(idx, 1);
    this.write(data);
    return true;
  }

  /**
   * 移除 cwd 已不存在的记录（v0.26 P0-1）。
   *
   * - `excludeIds` 里的记录永不移除（活跃项目即便目录没了也要留着，否则会话上下文会丢）
   * - 一次性写盘：逐条 write() 会让 333 条脏数据触发 333 次临时文件改名
   * - 只从索引里拿掉，不碰任何数据目录（D-3）
   */
  pruneDead(excludeIds: string[]): { removed: string[]; kept: number } {
    const exclude = new Set(excludeIds);
    const data = this.read();
    const keep: ProjectRecord[] = [];
    const removed: string[] = [];

    for (const p of data.projects) {
      if (exclude.has(p.id)) {
        keep.push(p);
        continue;
      }
      let alive = false;
      try {
        alive = existsSync(p.cwd);
      } catch {
        alive = false;
      }
      if (alive) keep.push(p);
      else removed.push(p.id);
    }

    if (removed.length > 0) {
      data.projects = keep;
      this.write(data);
    }
    return { removed, kept: keep.length };
  }

  /**
   * 写一份带标签的备份副本，返回备份路径（保留最近 3 份）。
   *
   * 备份文件名 `projects.json.pre-prune-<ISO>`：ISO 时间戳字典序即时间序，
   * 所以「按文件名排序后取最后 3 个」等价于「保留最新 3 份」，不需要读 mtime。
   */
  backupSnapshot(tag: string): string {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const target = `${this.filePath}.${tag}-${stamp}`;
    if (!existsSync(this.filePath)) {
      return "";
    }
    mkdirSync(dirname(this.filePath), { recursive: true });
    copyFileSync(this.filePath, target);
    this.trimBackups(tag);
    return target;
  }

  /** 删除同名标签下超出保留份数的旧备份 */
  private trimBackups(tag: string): void {
    const dir = dirname(this.filePath);
    const prefix = `${basename(this.filePath)}.${tag}-`;
    try {
      const files = readdirSync(dir)
        .filter((f) => f.startsWith(prefix))
        .sort(); // ISO 时间戳 → 字典序 = 时间序
      const excess = files.length - MAX_BACKUPS;
      for (let i = 0; i < excess; i++) {
        try { unlinkSync(join(dir, files[i])); } catch { /* 单个清理失败不影响备份有效性 */ }
      }
    } catch {
      // 目录不可读：备份已写成功，保留多于 3 份也无害
    }
  }

  /** 当前 revision（供前端乐观锁） */
  revision(): number {
    return this.read().revision;
  }

  private read(): RegistryFile {
    if (this.cache) {
      try {
        const mtime = statSync(this.filePath).mtimeMs;
        if (mtime === this.cacheMtimeMs) return this.cache;
      } catch {
        // 文件被删除/不可读 → 走下面的重新加载路径
      }
    }

    const main = this.parseFile(this.filePath);
    if (main.ok) {
      this.cache = main.value;
      try { this.cacheMtimeMs = statSync(this.filePath).mtimeMs; } catch { this.cacheMtimeMs = 0; }
      return this.cache;
    }

    if (main.reason === "corrupt") {
      this.isolate(this.filePath);
    }

    // 主文件缺失/损坏：尝试 .bak，避免一次写操作就用“空 + 当前项目”覆盖旧注册表
    const bak = this.parseFile(`${this.filePath}.bak`);
    if (bak.ok) {
      try {
        writeFileSync(this.filePath, JSON.stringify(bak.value, null, 2), "utf-8");
        this.cacheMtimeMs = statSync(this.filePath).mtimeMs;
      } catch {
        this.cacheMtimeMs = 0;
      }
      this.cache = bak.value;
      console.warn(`[ProjectRegistry] 已从备份恢复注册表: ${this.filePath}`);
      return this.cache;
    }

    if (!bak.ok && bak.reason === "corrupt") {
      this.isolate(`${this.filePath}.bak`);
    }

    this.cache = { revision: 0, projects: [] };
    this.cacheMtimeMs = 0;
    return this.cache;
  }

  private parseFile(
    path: string,
  ): { ok: true; value: RegistryFile } | { ok: false; reason: "missing" | "corrupt" } {
    if (!existsSync(path)) return { ok: false, reason: "missing" };
    try {
      const parsed = JSON.parse(readFileSync(path, "utf-8")) as unknown;
      if (
        parsed && typeof parsed === "object" &&
        Array.isArray((parsed as RegistryFile).projects)
      ) {
        const f = parsed as RegistryFile;
        return {
          ok: true,
          value: {
            revision: typeof f.revision === "number" ? f.revision : 0,
            projects: f.projects.filter(isValidRecord),
          },
        };
      }
      return { ok: false, reason: "corrupt" };
    } catch (err) {
      console.warn(`[ProjectRegistry] 注册表解析失败: ${path}`, err);
      return { ok: false, reason: "corrupt" };
    }
  }

  /** 损坏文件隔离（重命名，不删除） */
  private isolate(path: string): void {
    try {
      if (!existsSync(path)) return;
      renameSync(path, `${path}.corrupt-${Date.now()}`);
      console.warn(`[ProjectRegistry] 损坏的注册表已隔离: ${path}.corrupt-<ts>`);
    } catch {
      // 隔离失败不阻塞
    }
  }

  private write(data: RegistryFile): void {
    data.revision += 1;
    const next: RegistryFile = { revision: data.revision, projects: data.projects };
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp-${process.pid}-${Date.now()}`;
    try {
      writeFileSync(tmp, JSON.stringify(next, null, 2), "utf-8");
      // 保留上一版，供损坏时恢复
      if (existsSync(this.filePath)) {
        renameSync(this.filePath, `${this.filePath}.bak`);
      }
      renameSync(tmp, this.filePath);
      this.cache = next;
      try { this.cacheMtimeMs = statSync(this.filePath).mtimeMs; } catch { this.cacheMtimeMs = 0; }
    } catch (err) {
      try { unlinkSync(tmp); } catch { /* 清理失败忽略 */ }
      throw err;
    }
  }
}

/** 校验单条记录结构（跳过残缺条目，不让一条坏数据拖垮全表） */
function isValidRecord(value: unknown): value is ProjectRecord {
  if (!value || typeof value !== "object") return false;
  const v = value as Partial<ProjectRecord>;
  return (
    typeof v.id === "string" && v.id.length > 0 &&
    typeof v.projectDir === "string" && v.projectDir.length > 0 &&
    typeof v.cwd === "string" &&
    typeof v.name === "string"
  );
}

/** 目录名 → 默认项目名（取其父目录名，比 .pi-data-agent 更有辨识度） */
function defaultProjectName(cwd: string): string {
  const parts = resolve(cwd).split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || "未命名项目";
}
