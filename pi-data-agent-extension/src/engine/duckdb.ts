/**
 * Pi Data Agent — DuckDB 引擎
 *
 * 职责：
 * 1. 连接/初始化 DuckDB 实例（文件模式，支持持久化）
 * 2. 执行查询（只读）和命令（写操作）
 * 3. 大结果处理：COUNT → 预览 N 行 → 落盘 CSV
 * 4. Schema  introspection：表列表、表结构、样本数据
 * 5. WAL 事务安全 + 崩溃自恢复
 *
 * 验收标准：
 * - 创建 session.duckdb，执行 SELECT 1 返回正确结果
 * - 查询 1000+ 行只返回前 100 行 + 总行数 + 落盘路径
 * - 进程重启后重新连接，数据仍在
 */

import {
  DuckDBInstance,
  DuckDBConnection,
  DuckDBResultReader,
} from "@duckdb/node-api";
import { mkdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir, totalmem } from "node:os";
import { createLogger } from "../utils/logger.js";
import { quoteQualifiedIdentifier, quoteSqlIdentifier } from "../utils/sql.js";
import type {
  QueryResult,
  ColumnInfo,
  TableOverview,
  DuckDBColumnType,
} from "../types.js";

/**
 * 规范化 DuckDB 类型名：去掉括号及之后的部分再转大写。
 * 例：DECIMAL(9,2) → DECIMAL、VARCHAR(10) → VARCHAR、Timestamp → TIMESTAMP
 */
export function normalizeDuckDBTypeName(duckdbType: string): string {
  const parenIndex = duckdbType.indexOf("(");
  const base = parenIndex >= 0 ? duckdbType.slice(0, parenIndex) : duckdbType;
  return base.trim().toUpperCase();
}

/** DuckDB 引擎配置 */
export interface DuckDBEngineConfig {
  /** 数据库文件路径 */
  dbPath: string;
  /** 大结果预览行数限制 */
  previewLimit: number;
  /** 查询结果落盘目录 */
  outputDir: string;
  /** v0.21 P0-4: 单次查询最大返回行数（0/未设置 = 200k 默认；负数 = 不限） */
  maxResultRows?: number;
  /** v0.21 P0-4: 单次查询最大字节估算（0/未设置 = 256MB 默认；负数 = 不限） */
  maxResultBytes?: number;
  /** v0.21 P0-4: DuckDB memory_limit（如 "2GB"）；未设置按物理内存 60% 且不超过 2GB */
  memoryLimit?: string;
  /** v0.21 P0-4: DuckDB temp_directory；未设置用 <dbDir>/tmp */
  tempDirectory?: string;
  /** v0.21 P0-4: DuckDB 线程数；默认 4 */
  threads?: number;
  /** v0.21 P0-5: schema/元数据读取超时；默认 30s */
  metadataTimeoutMs?: number;
}

/** 默认结果上限 */
const DEFAULT_MAX_RESULT_ROWS = 200_000;
const DEFAULT_MAX_RESULT_BYTES = 256 * 1024 * 1024;
const DEFAULT_METADATA_TIMEOUT_MS = 30_000;
const DEFAULT_THREADS = 4;

/**
 * DuckDB 扩展缓存目录（v0.28 任务 3）。
 *
 * 为什么要有：引擎把 `home_directory` 指到项目目录，DuckDB 于是把扩展装进
 * `<项目目录>/.duckdb/extensions/`。每个新项目都是空目录，`INSTALL sqlite/mysql`
 * 会重新联网下载（实测 6~10 秒，第二个项目一样慢）。
 *
 * 取值：`PI_DATA_AGENT_EXTENSION_DIR`（环境变量，测试与高级用户可覆盖）
 * → 否则 `~/.pi-data-agent/extensions`。
 * 目录不存在则创建；创建失败返回 null，调用方不设置该参数（退回旧行为）。
 */
export function resolveExtensionDirectory(): string | null {
  try {
    const fromEnv = process.env.PI_DATA_AGENT_EXTENSION_DIR?.trim();
    const dir = fromEnv || join(homedir(), ".pi-data-agent", "extensions");
    mkdirSync(dir, { recursive: true });
    return dir;
  } catch {
    return null;
  }
}

/** 单次查询的可选上限 */
export interface QueryLimitOptions {
  /** 最大返回行数；0 = 使用引擎默认，负数 = 不限 */
  maxRows?: number;
  /** 最大字节估算；0 = 使用引擎默认，负数 = 不限 */
  maxBytes?: number;
}

/** DuckDB 引擎 */
const logger = createLogger("duckdb");

/**
 * 通过 ATTACH 挂进来的表（v0.27 P0）
 *
 * 与 `getTables()` 刻意分开：后者语义固定为「本地 main 表」，有 17 个调用点
 * （prompt 注入、字典、指纹、删除白名单……），改它会把影响面扩散到全系统。
 */
export interface AttachedTableRef {
  /** DuckDB 连接别名（远程库的 catalog 名） */
  catalog: string;
  /** 远程库内部的 schema（MySQL 的 database 名 / SQLite 的 "main"） */
  schema: string;
  /** 裸表名 */
  table: string;
  /** 可直接写进 SQL 的限定名：`${catalog}.${table}` */
  qualified: string;
}

export class DuckDBEngine {
  private config: DuckDBEngineConfig;
  private instance: DuckDBInstance | null = null;
  private connection: DuckDBConnection | null = null;
  private initialized = false;
  /** 互斥锁：确保同一时间只有一个查询使用 connection */
  private queryQueue: Promise<unknown> = Promise.resolve();

  constructor(config: DuckDBEngineConfig) {
    this.config = config;
  }

  /**
   * 串行执行：将操作排入队列，确保同一时间只有一个查询在 connection 上运行
   *
   * 这解决了单连接并发查询结果错乱的问题。
   */
  private runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.queryQueue.then(fn, fn); // 无论前一个成功/失败都继续
    // 更新队列为当前操作的结果（忽略错误，避免一个失败阻塞后续所有查询）
    this.queryQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  // ==========================================================================
  // 生命周期
  // ==========================================================================

  /** 初始化：创建目录、连接数据库、启用 WAL */
  async init(): Promise<void> {
    if (this.initialized) return;

    // 确保目录存在
    mkdirSync(dirname(this.config.dbPath), { recursive: true });
    mkdirSync(this.config.outputDir, { recursive: true });

    const settings = this.resolveRuntimeSettings();
    mkdirSync(settings.tempDirectory, { recursive: true });

    // v0.21 P0-4：把资源上限交给 DuckDB 自身管理，避免大查询吃光内存/线程。
    // 某些 DuckDB 版本/构建可能不认识某个 config key，失败时退回无配置创建，
    // 再逐个 SET（同样单条失败不阻断启动）。
    const options: Record<string, string> = {
      memory_limit: settings.memoryLimit,
      threads: String(settings.threads),
      temp_directory: settings.tempDirectory,
    };
    try {
      this.instance = await DuckDBInstance.create(this.config.dbPath, options);
    } catch (err) {
      logger.warn(
        `DuckDB config 应用失败，退回默认设置: ${err instanceof Error ? err.message : String(err)}`,
      );
      this.instance = await DuckDBInstance.create(this.config.dbPath);
    }
    this.connection = await this.instance.connect();

    // 设置 DuckDB home 目录到项目目录（避免沙箱中 ~/.duckdb 权限问题）
    const homeDir = dirname(this.config.dbPath);
    try {
      await this.connection.run(`SET home_directory = '${homeDir.replace(/'/g, "''")}'`);
    } catch {
      // 某些 DuckDB 版本可能不支持此设置，忽略
    }

    // v0.28 任务 3：扩展装到共享缓存目录，避免每个新项目都重新联网 INSTALL。
    // 目录创建失败 / SET 不被支持时静默退回旧行为（home_directory 下的 .duckdb），
    // 绝不能因为这条优化让引擎起不来。
    const extDir = resolveExtensionDirectory();
    if (extDir) {
      try {
        await this.connection.run(`SET extension_directory = '${extDir.replace(/'/g, "''")}'`);
      } catch {
        // 旧版本 DuckDB 或目录不可写：保持默认查找路径
      }
    }

    await this.applyRuntimeSettings(settings);

    // DuckDB 文件模式天然持久化，无需显式 WAL 配置
    this.initialized = true;
    logger.debug(`Connected to ${this.config.dbPath}`);
  }

  /** 计算并兜底运行时资源设置 */
  private resolveRuntimeSettings(): {
    memoryLimit: string;
    tempDirectory: string;
    threads: number;
  } {
    const totalGB = totalmem() / 1024 ** 3;
    const defaultMemoryLimit = `${Math.max(0.5, Math.min(2, Math.round(totalGB * 0.6 * 10) / 10))}GB`;
    const memoryLimit =
      typeof this.config.memoryLimit === "string" && this.config.memoryLimit.trim()
        ? this.config.memoryLimit.trim()
        : defaultMemoryLimit;
    const tempDirectory =
      this.config.tempDirectory?.trim() || join(dirname(this.config.dbPath), "tmp");
    const threads =
      Number.isFinite(this.config.threads) && (this.config.threads ?? 0) > 0
        ? Math.floor(this.config.threads as number)
        : DEFAULT_THREADS;
    return { memoryLimit, tempDirectory, threads };
  }

  /** 逐条应用 SET；单条失败只告警，不阻断启动 */
  private async applyRuntimeSettings(settings: {
    memoryLimit: string;
    tempDirectory: string;
    threads: number;
  }): Promise<void> {
    const statements = [
      `SET temp_directory = '${settings.tempDirectory.replace(/'/g, "''")}'`,
      `SET memory_limit = '${settings.memoryLimit.replace(/'/g, "''")}'`,
      `SET threads = ${settings.threads}`,
    ];
    for (const statement of statements) {
      try {
        await this.connection!.run(statement);
      } catch (err) {
        logger.warn(`应用 ${statement} 失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  /** 关闭连接 */
  async close(): Promise<void> {
    if (this.connection) {
      this.connection.disconnectSync();
      this.connection = null;
    }
    // v0.18: 必须显式关闭 instance，否则 DuckDB 文件锁要等 GC 才释放。
    // 项目制下这会表现为「切回别的项目后，那个库仍被本进程锁着」，
    // 导致真正的另一个 Pi 会话永远打不开它。
    if (this.instance) {
      try {
        this.instance.closeSync();
      } catch {
        // 已关闭或内部已释放时忽略
      }
      this.instance = null;
    }
    this.initialized = false;
    logger.debug("Disconnected");
  }

  /** 重新连接（崩溃恢复） */
  async reconnect(): Promise<void> {
    // 等待队列中所有操作完成后再重连
    await this.queryQueue.catch(() => {});
    await this.close();
    await this.init();
  }

  /** 确保已初始化 */
  private ensureInitialized(): void {
    if (!this.initialized || !this.connection) {
      throw new Error("DuckDBEngine not initialized. Call init() first.");
    }
  }

  // ==========================================================================
  // 核心查询
  // ==========================================================================

  /**
   * 在超时后中断当前查询。
   *
   * DuckDB 是单连接串行队列：一条失控查询会同时卡住看板、探索和对话，
   * 因此所有对外执行入口（query / executeQueryWithLimit / exec）都支持超时。
   */
  private async runWithTimeout<T>(timeoutMs: number | undefined, fn: () => Promise<T>): Promise<T> {
    if (!timeoutMs || timeoutMs <= 0) return fn();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        this.connection?.interrupt();
      } catch {
        // 连接已关闭/中断失败兜底
      }
    }, timeoutMs);
    try {
      return await fn();
    } catch (err) {
      if (timedOut) throw new Error(`Query timed out after ${timeoutMs}ms`);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 执行只读查询，返回结果（默认带行/字节上限）
   *
   * 适用：已知结果行数较少的查询（如 COUNT、DESCRIBE），或明确需要截断的读路径。
   *
   * @param timeoutMs 可选超时（毫秒）。超时后调用 DuckDB 的 interrupt 中断当前查询，
   *   避免一张慢卡占住单连接队列（看板、探索、对话共用同一连接）。
   * @param limits 可选行列上限；未传时使用引擎配置（默认 20 万行 / 256MB）。
   */
  async query(
    sql: string,
    timeoutMs?: number,
    limits?: QueryLimitOptions,
  ): Promise<QueryResult> {
    this.ensureInitialized();
    return this.runExclusive(async () => {
      const start = Date.now();
      const maxRows = resolveLimit(
        limits?.maxRows,
        this.config.maxResultRows,
        DEFAULT_MAX_RESULT_ROWS,
      );
      const maxBytes = resolveLimit(
        limits?.maxBytes,
        this.config.maxResultBytes,
        DEFAULT_MAX_RESULT_BYTES,
      );

      return this.runWithTimeout(timeoutMs, async () => {
        // runAndReadUntil 只读到目标行数附近，不会先物化全表
        const reader =
          maxRows > 0
            ? await this.connection!.runAndReadUntil(sql, maxRows + 1)
            : await this.connection!.runAndReadAll(sql);
        const columns = this.extractColumns(reader);
        const truncatedByRows = maxRows > 0 && !reader.done;
        let rows = reader.getRowsJson();
        if (maxRows > 0 && rows.length > maxRows) {
          rows = rows.slice(0, maxRows);
        }
        const capped = this.capRowsByBytes(rows, maxBytes);

        return {
          columns,
          rows: capped.rows,
          totalRowCount: capped.rows.length,
          returnedRowCount: capped.rows.length,
          truncated: truncatedByRows || capped.truncated,
          executionTimeMs: Date.now() - start,
        };
      });
    });
  }

  /** 按字节上限截断结果行（估算使用 JSON 字节数） */
  private capRowsByBytes(
    rows: unknown[][],
    maxBytes: number,
  ): { rows: unknown[][]; truncated: boolean } {
    if (maxBytes <= 0) return { rows, truncated: false };
    let bytes = 0;
    const kept: unknown[][] = [];
    for (const row of rows) {
      const size = Buffer.byteLength(JSON.stringify(row) ?? "", "utf8");
      if (bytes + size > maxBytes && kept.length > 0) {
        return { rows: kept, truncated: true };
      }
      kept.push(row);
      bytes += size;
    }
    return { rows: kept, truncated: false };
  }

  /**
   * 执行写操作（INSERT/UPDATE/CREATE 等）
   *
   * 返回影响行数（如适用）
   */
  async exec(sql: string, timeoutMs?: number): Promise<{ rowCount: number }> {
    this.ensureInitialized();
    return this.runExclusive(async () => {
      try {
        return await this.runWithTimeout(timeoutMs, async () => {
          await this.connection!.run(sql);

          // DuckDB 不直接返回 affected rows，尝试用 changes() 获取
          try {
            const changes = await this.connection!.runAndReadAll("SELECT changes() AS cnt");
            const rows = changes.getRowsJson();
            const cnt = rows.length > 0 ? Number(rows[0][0]) : 0;
            return { rowCount: cnt };
          } catch {
            return { rowCount: 0 };
          }
        });
      } catch (err) {
        // 超时可能中断在 BEGIN/COMMIT 之间：尽力回滚，避免事务悬挂
        if (err instanceof Error && err.message.startsWith("Query timed out")) {
          try {
            await this.connection!.run("ROLLBACK;");
          } catch {
            // 没有活动事务时 ROLLBACK 会失败，忽略
          }
        }
        throw err;
      }
    });
  }

  // ==========================================================================
  // 大结果处理
  // ==========================================================================

  /**
   * 执行查询并处理大结果集
   *
   * 流程（v0.21 P0-4 调整）：
   * 1. 用户 SQL 自带小 LIMIT（≤ previewLimit）→ 直接执行，不做全表 COUNT
   * 2. 否则先读到 previewLimit+1 行判断大小，只有确实是大结果才 COUNT + 落盘 CSV
   *
   * 返回：预览行 + 总行数 + 落盘路径（如有）
   */
  async executeQueryWithLimit(sql: string, timeoutMs?: number): Promise<QueryResult> {
    this.ensureInitialized();
    return this.runExclusive(async () => {
      const start = Date.now();
      return this.runWithTimeout(timeoutMs, async () => {
        // 1. 用户自带小 LIMIT：保留原语义，不触发全表 COUNT（旧实现会剥掉 LIMIT）
        const userLimit = this.parseTrailingLimit(sql);
        if (userLimit !== null && userLimit <= this.config.previewLimit) {
          const reader = await this.connection!.runAndReadAll(sql);
          const columns = this.extractColumns(reader);
          const rows = reader.getRowsJson();
          return {
            columns,
            rows,
            totalRowCount: rows.length,
            returnedRowCount: rows.length,
            truncated: false,
            limitApplied: true,
            executionTimeMs: Date.now() - start,
          };
        }

        // 2. 先读预览，避免在判断大小前就做全表 COUNT
        const previewReader = await this.connection!.runAndReadUntil(
          sql,
          this.config.previewLimit + 1,
        );
        const columns = this.extractColumns(previewReader);
        const readRows = previewReader.getRowsJson();
        const isLarge = !previewReader.done || readRows.length > this.config.previewLimit;

        // 3. 小结果集：直接返回
        if (!isLarge) {
          return {
            columns,
            rows: readRows,
            totalRowCount: readRows.length,
            returnedRowCount: readRows.length,
            truncated: false,
            executionTimeMs: Date.now() - start,
          };
        }

        // 4. 大结果集：需要精确总数才 COUNT；预览 + 落盘
        const countResult = await this.connection!.runAndReadAll(this.buildCountSql(sql));
        const countRows = countResult.getRowsJson();
        const totalRowCount = countRows.length > 0 ? Number(countRows[0][0]) : 0;
        const previewRows = readRows.slice(0, this.config.previewLimit);

        const csvPath = join(this.config.outputDir, `query_${Date.now()}.csv`);
        await this.exportToCsv(sql, csvPath);

        return {
          columns,
          rows: previewRows,
          totalRowCount,
          returnedRowCount: previewRows.length,
          truncated: true,
          csvPath,
          executionTimeMs: Date.now() - start,
        };
      });
    });
  }

  /** 解析 SQL 末尾的 LIMIT（无则 null） */
  private parseTrailingLimit(sql: string): number | null {
    const match = sql.trim().match(/\bLIMIT\s+(\d+)(?:\s+OFFSET\s+\d+)?\s*;?\s*$/i);
    if (!match) return null;
    const value = parseInt(match[1], 10);
    return Number.isFinite(value) ? value : null;
  }

  /** 导出查询结果为 CSV */
  private async exportToCsv(sql: string, csvPath: string): Promise<void> {
    const exportSql = `COPY (${sql}) TO '${csvPath}' (HEADER, DELIMITER ',');`;
    await this.connection!.run(exportSql);
  }

  /** 构造 COUNT SQL */
  private buildCountSql(sql: string): string {
    const trimmed = sql.trim();
    // 大结果分支才调用：用户 LIMIT 不参与总数统计
    const withoutLimit = trimmed.replace(/\s+LIMIT\s+\d+(\s+OFFSET\s+\d+)?\s*;?\s*$/i, "");
    return `SELECT COUNT(*) FROM (${withoutLimit}) AS _count_subquery_`;
  }

  // ==========================================================================
  // Schema Introspection
  // ==========================================================================

  /** 元数据读取默认超时 */
  private metadataTimeout(timeoutMs?: number): number {
    return timeoutMs && timeoutMs > 0
      ? timeoutMs
      : this.config.metadataTimeoutMs ?? DEFAULT_METADATA_TIMEOUT_MS;
  }

  /** 获取所有表名 */
  async getTables(timeoutMs?: number): Promise<string[]> {
    this.ensureInitialized();
    return this.runExclusive(async () => {
      return this.runWithTimeout(this.metadataTimeout(timeoutMs), async () => {
        const reader = await this.connection!.runAndReadAll(
          "SELECT table_name FROM information_schema.tables WHERE table_schema = 'main' ORDER BY table_name"
        );
        const rows = reader.getRowsJson();
        return rows.map((r) => String(r[0]));
      });
    });
  }

  /**
   * 列出所有 ATTACH 进来的表（v0.27 P0，不改 getTables 的语义）
   *
   * 口径说明（实测，见 spec §3.2）：
   * - ATTACH 之后远程表的 `table_catalog` = 连接别名，`table_schema` = 远程库内部的
   *   数据库名（MySQL 是库名，SQLite 是 "main"），与本地 main 表完全不同；
   * - 每个 MySQL catalog 都自带一整套 `information_schema`（84 张），必须显式排除，
   *   「放宽 filter」是不够的；
   * - `system` / `temp` 是 DuckDB 内部 catalog，`current_database()` 是本地库文件名，
   *   三者一起排除后剩下的才是用户真正挂上的远程表。
   *
   * 不用 `duckdb_tables()`：它同样会把 84 张系统表吐出来，还得再过滤一遍。
   */
  async listAttachedTables(timeoutMs?: number): Promise<AttachedTableRef[]> {
    this.ensureInitialized();
    return this.runExclusive(async () => {
      return this.runWithTimeout(this.metadataTimeout(timeoutMs), async () => {
        const reader = await this.connection!.runAndReadAll(
          `SELECT table_catalog, table_schema, table_name
             FROM information_schema.tables
            WHERE table_schema <> 'information_schema'
              AND table_catalog NOT IN ('system', 'temp', current_database())
            ORDER BY table_catalog, table_name`,
        );
        return reader.getRowsJson().map((row) => {
          const catalog = String(row[0]);
          const schema = String(row[1]);
          const table = String(row[2]);
          return { catalog, schema, table, qualified: `${catalog}.${table}` };
        });
      });
    });
  }

  /** 获取表结构 */
  async getSchema(tableName: string, timeoutMs?: number): Promise<ColumnInfo[]> {
    this.ensureInitialized();
    return this.runExclusive(async () => {
      return this.runWithTimeout(this.metadataTimeout(timeoutMs), async () => {
        return this.getSchemaInternal(tableName);
      });
    });
  }

  /** 获取表样本数据 */
  async getSample(tableName: string, limit = 5, timeoutMs?: number): Promise<unknown[][]> {
    this.ensureInitialized();
    return this.runExclusive(async () => {
      return this.runWithTimeout(this.metadataTimeout(timeoutMs), async () => {
        const reader = await this.connection!.runAndReadAll(
          `SELECT * FROM ${quoteQualifiedIdentifier(tableName)} LIMIT ${limit}`
        );
        return reader.getRowsJson();
      });
    });
  }

  /**
   * 快速加载数据 — 不执行全表 COUNT(*)
   *
   * 显著快于 getTableOverview，适用于大文件加载场景：
   * - 用 PRAGMA table_info 获取列信息（毫秒级，读元数据）
   * - 用 SELECT * LIMIT N 获取样本同时估算总行数
   * - 不执行 SELECT COUNT(*)（避免全表扫描，对大文件节省数秒到数分钟）
   *
   * @param tableName 表名
   * @param sampleSize 采样行数（默认 100）
   * @returns TableOverview，rowCount 为 -1 表示"未统计精确值"
   */
  async loadTableFast(
    tableName: string,
    sampleSize: number = 100,
    timeoutMs?: number,
  ): Promise<TableOverview> {
    this.ensureInitialized();
    return this.runExclusive(async () => {
      return this.runWithTimeout(this.metadataTimeout(timeoutMs), async () => {
      // 1. 获取列信息（PRAGMA 是元数据操作，极快）
      const columns = await this.getSchemaInternal(tableName);

      // 2. 使用 DuckDB 内置 estimated_size 快速获取行数
      //    注：DuckDB v1.5.x 中 estimated_size 直接返回 BIGINT 行数，无需额外 COUNT(*)
      //    对于旧版 DuckDB 若 estimated_size 不可用，回退到精确 COUNT(*)
      let rowCount = -1;
      let estimated = false;
      try {
        const result = await this.connection!.runAndReadAll(
          `SELECT estimated_size FROM duckdb_tables() WHERE table_name = '${tableName.replace(/'/g, "''")}'`
        );
        const rows = result.getRowsJson();
        if (rows.length > 0 && rows[0][0] != null && rows[0][0] !== 0) {
          // estimated_size 是可用的快速行数来源
          rowCount = typeof rows[0][0] === "bigint" ? Number(rows[0][0]) : parseInt(String(rows[0][0]), 10);
          estimated = true; // F-1（v0.11）：行数来自估算路径时正确标记，load-data 的 "~N" 显示依赖此标记
        } else {
          // 回退到精确 COUNT(*)
          const countResult = await this.connection!.runAndReadAll(
            `SELECT COUNT(*)::BIGINT FROM ${quoteQualifiedIdentifier(tableName)}`
          );
          rowCount = Number(countResult.getRowsJson()[0][0]);
        }
      } catch {
        // 若 estimated_size 不可用，回退到精确 COUNT(*)
        try {
          const countResult = await this.connection!.runAndReadAll(
            `SELECT COUNT(*)::BIGINT FROM ${quoteQualifiedIdentifier(tableName)}`
          );
          rowCount = Number(countResult.getRowsJson()[0][0]);
        } catch {
          // 完全失败则保持 -1
        }
      }

      return {
        name: tableName,
        rowCount,
        columnCount: columns.length,
        columns,
        rowCountEstimated: estimated,
      } as TableOverview & { rowCountEstimated: boolean };
      });
    });
  }

  /** 获取表概览（行数、列数、列信息） */
  async getTableOverview(tableName: string, timeoutMs?: number): Promise<TableOverview> {
    this.ensureInitialized();
    return this.runExclusive(async () => {
      return this.runWithTimeout(this.metadataTimeout(timeoutMs), async () => {
        const schema = await this.getSchemaInternal(tableName);
        const countResult = await this.connection!.runAndReadAll(
          `SELECT COUNT(*) FROM ${quoteQualifiedIdentifier(tableName)}`
        );

        const countRows = countResult.getRowsJson();
        const rowCount = countRows.length > 0 ? Number(countRows[0][0]) : 0;

        return {
          name: tableName,
          rowCount,
          columnCount: schema.length,
          columns: schema,
        };
      });
    });
  }

  /** getSchema 的内部实现（不加锁，由调用方加锁） */
  private async getSchemaInternal(tableName: string): Promise<ColumnInfo[]> {
    // 支持 schema.table 格式（如 sqlite attach 后的表）
    const parts = tableName.split(".");
    const pragmaArg = parts.length === 2
      ? `${this.quoteIdentifier(parts[0])}.${this.quoteIdentifier(parts[1])}`
      : this.quoteIdentifier(tableName);
    const reader = await this.connection!.runAndReadAll(
      `PRAGMA table_info(${pragmaArg})`
    );
    const rows = reader.getRowsJson();
    return rows.map((row) => ({
      name: String(row[1]),
      type: this.mapDuckDBType(String(row[2])),
      nullable: !row[3],
    }));
  }

  // ==========================================================================
  // 辅助方法
  // ==========================================================================

  /** 从 ResultReader 提取列信息 */
  private extractColumns(reader: DuckDBResultReader): ColumnInfo[] {
    const columns: ColumnInfo[] = [];
    const columnNames = reader.columnNames();
    const columnTypes = reader.columnTypes();

    for (let i = 0; i < columnNames.length; i++) {
      columns.push({
        name: columnNames[i],
        type: this.mapDuckDBType(columnTypes[i].toString()),
        nullable: true, // DuckDB DESCRIBE 不直接返回 nullable，默认 true
      });
    }

    return columns;
  }

  /** 映射 DuckDB 类型到我们的类型 */
  private mapDuckDBType(duckdbType: string): DuckDBColumnType {
    // 带精度/参数的类型（如 DECIMAL(9,2)、VARCHAR(10)）先规范化为裸类型名再查表
    const upper = normalizeDuckDBTypeName(duckdbType);

    // 直接映射
    const directMap: Record<string, DuckDBColumnType> = {
      BOOLEAN: "BOOLEAN",
      TINYINT: "TINYINT",
      SMALLINT: "SMALLINT",
      INTEGER: "INTEGER",
      BIGINT: "BIGINT",
      HUGEINT: "HUGEINT",
      UHUGEINT: "UHUGEINT",
      UTINYINT: "UTINYINT",
      USMALLINT: "USMALLINT",
      UINTEGER: "UINTEGER",
      UBIGINT: "UBIGINT",
      FLOAT: "FLOAT",
      DOUBLE: "DOUBLE",
      DECIMAL: "DECIMAL",
      VARCHAR: "VARCHAR",
      DATE: "DATE",
      TIME: "TIME",
      TIMESTAMP: "TIMESTAMP",
      TIMESTAMP_S: "TIMESTAMP_S",
      TIMESTAMP_MS: "TIMESTAMP_MS",
      TIMESTAMP_NS: "TIMESTAMP_NS",
      INTERVAL: "INTERVAL",
      BLOB: "BLOB",
      UUID: "UUID",
      JSON: "JSON",
    };

    if (directMap[upper]) return directMap[upper];

    // 复合类型前缀匹配
    if (upper.startsWith("ARRAY")) return "ARRAY";
    if (upper.startsWith("LIST")) return "LIST";
    if (upper.startsWith("MAP")) return "MAP";
    if (upper.startsWith("STRUCT")) return "STRUCT";
    if (upper.startsWith("UNION")) return "UNION";

    // 常见别名
    if (upper === "INT") return "INTEGER";
    if (upper === "INT8") return "BIGINT";
    if (upper === "INT4") return "INTEGER";
    if (upper === "INT2") return "SMALLINT";
    if (upper === "INT1") return "TINYINT";
    if (upper === "STRING") return "VARCHAR";
    if (upper === "TEXT") return "VARCHAR";
    if (upper === "DATETIME") return "TIMESTAMP";
    if (upper === "NUMERIC") return "DECIMAL";

    // 未知类型，保守返回 VARCHAR
    console.warn(`[DuckDBEngine] Unknown DuckDB type: ${duckdbType}, defaulting to VARCHAR`);
    return "VARCHAR";
  }

  /**
   * 安全地引用标识符（R-1 收敛：实现见 utils/sql.ts 的 quoteSqlIdentifier）。
   * 语义由"白名单正则 + 抛异常"统一为 `""` 转义（DuckDB 标准，可承载含引号/
   * 连字符等合法名称），保留控制字符（NUL/CR/LF）拒绝防护。
   */
  quoteIdentifier(name: string): string {
    return quoteSqlIdentifier(name);
  }
}

/**
 * 解析结果上限：未传/0 用配置或默认值；负数 = 不限（0）。
 * 返回 0 表示不限制。
 */
function resolveLimit(
  explicit: number | undefined,
  configured: number | undefined,
  fallback: number,
): number {
  const raw = explicit ?? configured;
  if (raw === undefined) return fallback;
  if (!Number.isFinite(raw)) return fallback;
  if (raw <= 0) return 0;
  return Math.floor(raw);
}

/** 创建默认引擎（基于当前 cwd） */
export function createDefaultEngine(cwd?: string): DuckDBEngine {
  const resolvedCwd = cwd ?? process.cwd();
  return new DuckDBEngine({
    dbPath: join(resolvedCwd, ".pi-data-agent", "session.duckdb"),
    previewLimit: 100,
    outputDir: join(resolvedCwd, ".pi-data-agent", "output"),
  });
}
