/**
 * v0.18 PJ-3 — 请求级项目作用域 + 非活跃项目 engine 池
 *
 * 背景（spec §0 实测结论）：
 * - DuckDB 文件跨进程不可并发打开，access_mode=read_only 同样被拒绝
 * - 同一进程内可对同一文件再开实例
 *
 * 因此：
 * - 活跃项目（Pi 会话所在）直接复用运行时 engine，不新建
 * - 其它项目用独立 engine 独占打开；同一时刻最多 1 个非活跃 engine，空闲自动关闭
 * - 打开失败（被别的 Pi 会话占用）→ degraded="locked"，降级为元数据模式
 *
 * 降级语义（spec D-4）：
 * - 允许：读 JSON 文件的全部能力（报告/字典/指标/口径/SQL 历史/定时任务）
 * - 拒绝：需要 engine 的能力（数据集列表/预览/统计/结构树/上传）
 */

import { DuckDBInstance } from "@duckdb/node-api";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DuckDBEngine } from "../../engine/duckdb.js";
import type { ProjectRecord } from "./project-registry.js";
import { createLogger } from "../../utils/logger.js";

const logger = createLogger("project-scope");

/** 非活跃项目 engine 空闲关闭时长（毫秒） */
export const IDLE_CLOSE_MS = 10 * 60 * 1000;

/** 降级原因 */
export type DegradedReason = "locked" | "missing" | "init-failed";

/** 请求级项目作用域 */
export interface ProjectScope {
  /** 项目注册信息 */
  project: ProjectRecord;
  /** 项目数据目录（.pi-data-agent 绝对路径） */
  projectDir: string;
  /** 项目工作目录 */
  cwd: string;
  /** 上传目录 */
  uploadsDir: string;
  /** DuckDB engine；null = 降级模式 */
  engine: DuckDBEngine | null;
  /** 是否是 Pi 会话当前项目 */
  isActive: boolean;
  /** engine 为 null 时的原因 */
  degraded?: DegradedReason;
  /** 给用户看的降级说明 */
  degradedMessage?: string;
}

/** 池中一个非活跃项目的 engine 条目 */
interface PoolEntry {
  projectId: string;
  engine: DuckDBEngine;
  lastUsedAt: number;
  timer: NodeJS.Timeout;
  /** 在途请求数：>0 时不能关闭 engine（否则会掐断正在跑的查询） */
  inUse: number;
}

/**
 * 非活跃项目 engine 池（同一时刻最多 1 个）
 *
 * 为什么只留 1 个：DuckDB 每个实例有独立内存与线程池，多留没有收益；
 * 而用户在前端来回切项目的频率远低于查询，重开成本（<100ms 量级）可接受。
 */
export class ProjectEnginePool {
  private current: PoolEntry | null = null;
  private opening: Promise<PoolEntry | null> | null = null;
  private openingId: string | null = null;
  /** acquire 串行队列（见 acquire 注释） */
  private acquireQueue: Promise<void> = Promise.resolve();
  /** 已换下但仍有在途请求的 engine，最后一个 release 时关闭 */
  private retired = new Set<PoolEntry>();

  constructor(
    private readonly activeProjectId: string,
    private readonly activeEngine: DuckDBEngine | null,
    private readonly idleMs: number = IDLE_CLOSE_MS,
  ) {}

  /**
   * 获取某项目的 engine。
   *
   * 所有 acquire 串行执行：并发请求不同项目时，若两个请求都走「换项目」分支，
   * 后完成的会覆盖 this.current，先打开的 engine 变成孤儿（空闲回调也不会关闭它），
   * DuckDB 文件锁一直留到进程退出。串行化保证同一时刻只有一个换项目事务。
   *
   * - 活跃项目 → 直接返回运行时 engine（不归池管，不关闭）
   * - 非活跃项目 → 池内命中则复用，否则独占打开
   */
  async acquire(project: ProjectRecord): Promise<{
    engine: DuckDBEngine | null;
    degraded?: DegradedReason;
    degradedMessage?: string;
  }> {
    const run = () => this.acquireInner(project);
    const result = this.acquireQueue.then(run, run);
    this.acquireQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  private async acquireInner(project: ProjectRecord): Promise<{
    engine: DuckDBEngine | null;
    degraded?: DegradedReason;
    degradedMessage?: string;
  }> {
    if (project.id === this.activeProjectId) {
      // v0.18: 回到活跃项目即释放池内的其它项目——否则它会一直占着 DuckDB 文件锁，
      // 让真正的「另一个 Pi 会话」永远打不开那个库。必须 await（关闭是异步的，
      // 不等待会出现「已调用 close 但文件锁仍在」的窗口）。
      await this.closeCurrentAsync();
      if (!this.activeEngine) {
        return {
          engine: null,
          degraded: "init-failed",
          degradedMessage: "当前会话的 DuckDB 引擎未就绪，请在终端重开 /dashboard",
        };
      }
      return { engine: this.activeEngine };
    }

    const dbPath = join(project.projectDir, "session.duckdb");
    if (!existsSync(dbPath)) {
      return {
        engine: null,
        degraded: "missing",
        degradedMessage: `该项目还没有本地数据库文件（${dbPath}），先在终端进入该项目加载数据`,
      };
    }

    // 池内命中：同一项目直接复用并续期
    if (this.current && this.current.projectId === project.id) {
      this.current.lastUsedAt = Date.now();
      this.current.inUse += 1;
      this.resetTimer(this.current);
      return { engine: this.current.engine };
    }

    // 已换下但还有在途请求的同一项目：复用旧 engine，避免同库开出第二个实例
    const retiredEntry = [...this.retired].find((entry) => entry.projectId === project.id);
    if (retiredEntry) {
      retiredEntry.inUse += 1;
      retiredEntry.lastUsedAt = Date.now();
      return { engine: retiredEntry.engine };
    }

    // 同一项目的并发打开合并为一次
    if (this.opening && this.openingId === project.id) {
      const entry = await this.opening;
      if (!entry) {
        return { engine: null, degraded: "init-failed", degradedMessage: "打开该项目数据库失败" };
      }
      entry.inUse += 1;
      return { engine: entry.engine };
    }

    // 换项目：先释放旧的（必须等待关闭完成，否则新库打开时可能撞上旧锁）
    await this.closeCurrentAsync();

    this.openingId = project.id;
    this.opening = this.openEngine(project, dbPath);
    try {
      const entry = await this.opening;
      if (!entry) {
        return {
          engine: null,
          degraded: "locked",
          degradedMessage:
            "该项目数据库正被其它 Pi 会话占用（DuckDB 单写者锁）。关闭那个终端窗口后刷新即可浏览数据。",
        };
      }
      this.current = entry;
      entry.inUse += 1;
      return { engine: entry.engine };
    } finally {
      this.opening = null;
      this.openingId = null;
    }
  }

  /** 请求结束时释放一次在途引用（由中间件在 response finish/close 时调用） */
  release(projectId: string): void {
    const entry = this.findInUseEntry(projectId);
    if (!entry) return;
    entry.inUse = Math.max(0, entry.inUse - 1);
    if (entry.inUse > 0) return;
    if (this.current === entry) {
      // 当前条目已无在途请求，交由空闲计时器正常关闭（不在这里强制关）
      return;
    }
    if (this.retired.has(entry)) {
      this.retired.delete(entry);
      clearTimeout(entry.timer);
      void entry.engine.close().catch((err) => {
        logger.warn(`关闭退役项目 engine 失败: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
  }

  private findInUseEntry(projectId: string): PoolEntry | null {
    if (this.current && this.current.projectId === projectId && this.current.inUse > 0) {
      return this.current;
    }
    for (const entry of this.retired) {
      if (entry.projectId === projectId && entry.inUse > 0) return entry;
    }
    return null;
  }

  /** 关闭当前池内 engine（幂等） */
  closeCurrent(): void {
    void this.closeCurrentAsync();
  }

  /** 关闭当前池内 engine 并等待文件锁真正释放（切项目路径必须用这个） */
  async closeCurrentAsync(): Promise<void> {
    if (!this.current) return;
    const entry = this.current;
    this.current = null;
    clearTimeout(entry.timer);
    if (entry.inUse > 0) {
      // 还有请求在跑：先退役，等最后一个 release 再真正 close
      this.retired.add(entry);
      return;
    }
    try {
      await entry.engine.close();
    } catch (err) {
      logger.warn(`关闭项目 engine 失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** 关闭全部（Dashboard 停止时调用） */
  async dispose(): Promise<void> {
    const entries = [...this.retired];
    if (this.current) entries.push(this.current);
    this.current = null;
    this.retired.clear();
    for (const entry of entries) {
      clearTimeout(entry.timer);
      try {
        await entry.engine.close();
      } catch {
        // 停止时不阻断
      }
    }
  }

  /** 当前池内项目 id（无则 null） */
  currentProjectId(): string | null {
    return this.current?.projectId ?? null;
  }

  /** 诊断/测试：某项目当前在途引用数 */
  inUseCount(projectId: string): number {
    if (this.current?.projectId === projectId) return this.current.inUse;
    for (const entry of this.retired) {
      if (entry.projectId === projectId) return entry.inUse;
    }
    return 0;
  }

  private async openEngine(project: ProjectRecord, dbPath: string): Promise<PoolEntry | null> {
    let instance: DuckDBInstance | null = null;
    try {
      // 先用底层 API 探测锁，避免 DuckDBEngine.init 抛出难读的错误
      instance = await DuckDBInstance.create(dbPath);
      instance.closeSync();
      instance = null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // 锁冲突是预期分支，不打 error；其它错误打 warn 便于排查
      if (!/Conflicting lock/i.test(msg)) {
        logger.warn(`探测项目数据库失败 ${dbPath}: ${msg.slice(0, 200)}`);
      }
      return null;
    }

    const engine = new DuckDBEngine({
      dbPath,
      previewLimit: 100,
      outputDir: join(project.projectDir, "output"),
    });
    try {
      await engine.init();
    } catch (err) {
      logger.warn(`初始化项目 engine 失败 ${dbPath}: ${err instanceof Error ? err.message : String(err)}`);
      await engine.close().catch(() => undefined);
      return null;
    }

    const entry: PoolEntry = {
      projectId: project.id,
      engine,
      lastUsedAt: Date.now(),
      inUse: 0,
      timer: setTimeout(() => undefined, this.idleMs),
    };
    this.resetTimer(entry);
    return entry;
  }

  private resetTimer(entry: PoolEntry): void {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      if (this.current !== entry) return;
      if (entry.inUse > 0) {
        // 仍有在途请求：推迟关闭，等 release 后再由空闲计时器处理
        this.resetTimer(entry);
        return;
      }
      logger.debug(`项目 ${entry.projectId} engine 空闲超时，关闭`);
      this.closeCurrent();
    }, this.idleMs);
    // 不阻止进程退出
    entry.timer.unref?.();
  }
}

/** acquire 结果（供 withProjectEngine 回调使用） */
export interface AcquiredProjectEngine {
  engine: DuckDBEngine | null;
  degraded?: DegradedReason;
  degradedMessage?: string;
}

/**
 * 在项目 engine 上执行一段逻辑，保证 release。
 *
 * v0.21 P0-2：路由里直接 `pool.acquire()` 而忘记 release 会让 `inUse` 永远 > 0，
 * 空闲计时器无法关闭 engine，DuckDB 文件锁留到进程退出。
 * 活跃项目的 acquire 不增加引用，release 为 no-op，可安全统一调用。
 */
export async function withProjectEngine<T>(
  pool: ProjectEnginePool,
  project: ProjectRecord,
  fn: (acquired: AcquiredProjectEngine) => Promise<T>,
): Promise<T> {
  const acquired = await pool.acquire(project);
  try {
    return await fn(acquired);
  } finally {
    pool.release(project.id);
  }
}
