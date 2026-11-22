/**
 * Dashboard — 数据集 Reader
 *
 * 通过 DuckDB 只读连接提供：
 * 1. 表列表
 * 2. 数据预览（前 N 行）
 * 3. Schema 信息
 * 4. 列统计（full / approximate / sample）
 */

import type { DuckDBEngine } from "../../engine/duckdb.js";
import type { DatasetItem, ColumnStatsInfo } from "../types.js";
import { PREVIEW_DEFAULT_ROWS, PREVIEW_MAX_ROWS, STATS_TIMEOUT_MS, STATS_MAX_COLUMNS, DASHBOARD_QUERY_TIMEOUT_MS } from "../config.js";
import { quoteQualifiedIdentifier, quoteSqlIdentifier } from "../../utils/sql.js";

/**
 * 远程表 COUNT(*) 超时（v0.27 D-4）
 *
 * `estimated_size` 对远程表恒为 0（实测），唯一可信行数来源是真 COUNT，
 * 而它在大表上就是全表扫描。8 秒拿不到答案就按「未知」返回，不阻塞请求。
 */
const REMOTE_COUNT_TIMEOUT_MS = 8000;

/**
 * 数据集 Reader
 */
export class DatasetReader {
  private engine: DuckDBEngine | null;

  constructor(engine: DuckDBEngine | null) {
    this.engine = engine;
  }

  /**
   * 获取数据集列表（v0.27：本地表 + ATTACH 远程表）
   *
   * 本地在前、远程在后，各自按名字排序。远程表 `rowCount: null`（懒统计）——
   * 一次性 COUNT 一个几千张表的库会把页面卡死。
   */
  async listDatasets(): Promise<DatasetItem[]> {
    if (!this.engine) throw new Error("DuckDB 引擎未初始化");

    const tables = await this.engine.getTables();
    const items: DatasetItem[] = [];

    for (const tableName of [...tables].sort()) {
      try {
        const overview = await this.engine.getTableOverview(tableName);
        items.push({
          name: tableName,
          rowCount: overview.rowCount,
          columnCount: overview.columnCount,
        });
      } catch {
        items.push({ name: tableName, rowCount: -1, columnCount: -1 });
      }
    }

    // 远程表：列数走 PRAGMA（毫秒级），行数留给点开时再算
    let attached: Array<{ catalog: string; schema: string; table: string; qualified: string }> = [];
    try {
      attached = await this.engine.listAttachedTables();
    } catch {
      // 远程库掉线不该让整个数据页空掉：本地部分照常返回
      attached = [];
    }
    for (const ref of [...attached].sort((a, b) => a.qualified.localeCompare(b.qualified))) {
      let columnCount = -1;
      try {
        columnCount = (await this.engine.getSchema(ref.qualified)).length;
      } catch {
        // 单表读不到结构只影响这一项
      }
      items.push({
        name: ref.qualified,
        rowCount: null,
        columnCount,
        remote: true,
        catalog: ref.catalog,
        schema: ref.schema,
      });
    }

    return items;
  }

  /**
   * 获取数据预览
   */
  async preview(tableName: string, rows: number = PREVIEW_DEFAULT_ROWS): Promise<{
    columns: Array<{ name: string; type: string }>;
    rows: unknown[][];
    totalRowCount: number;
    requestedRows: number;
    returnedRows: number;
    calculationMode: "full";
  }> {
    if (!this.engine) throw new Error("DuckDB 引擎未初始化");

    // 表名安全：只允许已索引的表（本地 main 或已 ATTACH 的远程表）
    const remote = await this.assertKnownTable(tableName);

    // 限制行数
    const safeRows = Math.min(Math.max(1, rows), PREVIEW_MAX_ROWS);

    // 获取 schema
    const schema = await this.engine.getSchema(tableName);

    // 执行预览查询（使用安全引用）
    const escapedTable = this.escapeQualified(tableName);
    const result = await this.engine.query(
      `SELECT * FROM ${escapedTable} LIMIT ${safeRows}`,
      DASHBOARD_QUERY_TIMEOUT_MS,
    );

    // 获取总行数：返回行数少于请求行数时已知总数，不必再 COUNT（避免每次预览全表扫描）
    let totalRowCount = result.rows.length;
    if (result.rows.length >= safeRows) {
      try {
        const countResult = await this.engine.query(
          `SELECT COUNT(*) AS cnt FROM ${escapedTable}`,
          remote ? REMOTE_COUNT_TIMEOUT_MS : DASHBOARD_QUERY_TIMEOUT_MS,
        );
        if (countResult.rows.length > 0) {
          totalRowCount = Number(countResult.rows[0][0]) || 0;
        }
      } catch {
        // count 失败不阻塞。远程表超时是预期分支：本页行数不是总数，
        // 用 -1 明确表示「未知」，避免前端显示一个看似精确、其实错误的总数。
        // 本地表保持原有降级（留在已返回行数）。
        if (remote) totalRowCount = -1;
      }
    }

    return {
      columns: schema.map((col) => ({ name: col.name, type: col.type })),
      rows: result.rows,
      totalRowCount,
      requestedRows: safeRows,
      returnedRows: result.rows.length,
      calculationMode: "full",
    };
  }

  /**
   * 获取表 Schema
   */
  async getSchema(tableName: string): Promise<Array<{ name: string; type: string; nullable: boolean }>> {
    if (!this.engine) throw new Error("DuckDB 引擎未初始化");

    await this.assertKnownTable(tableName);

    const schema = await this.engine.getSchema(tableName);
    return schema.map((col) => ({
      name: col.name,
      type: col.type,
      nullable: col.nullable,
    }));
  }

  /**
   * 获取列统计
   */
  async getStats(
    tableName: string,
    mode: "auto" | "full" | "approximate" | "sample" = "auto",
  ): Promise<{
    tableName: string;
    stats: ColumnStatsInfo[];
    calculationMode: "full" | "approximate" | "sample";
    timedOut: boolean;
  }> {
    if (!this.engine) throw new Error("DuckDB 引擎未初始化");

    const remote = await this.assertKnownTable(tableName);

    const schema = await this.engine.getSchema(tableName);

    // 超过 STATS_MAX_COLUMNS 时提示选择列
    if (schema.length > STATS_MAX_COLUMNS) {
      throw new Error(
        `表 "${tableName}" 有 ${schema.length} 列，超过最大列数 ${STATS_MAX_COLUMNS}。请选择部分列查看统计。`
      );
    }

    // 远程表没有可信的本地行数（estimated_size 恒为 0），full/approximate 都是
    // 真扫描；D-4 的懒路径在这里落实为「一律走 sample」。auto/full/approximate
    // 都降级——不管调用方传什么，远程表都不做全表统计。
    const effectiveMode = remote ? "sample" : mode;

    const escapedTable = this.escapeQualified(tableName);
    let calculationMode: "full" | "approximate" | "sample" = "full";
    let timedOut = false;

    const stats: ColumnStatsInfo[] = [];

    // 尝试带超时的统计计算
    try {
      const result = await this.withTimeout(
        this.computeStats(this.engine, escapedTable, schema, effectiveMode),
        STATS_TIMEOUT_MS
      );
      stats.push(...result);
      // 远程表一律走采样统计（生效模式就是 sample，见 effectiveMode），
      // 标签如实反映执行方式，不是「美化」
      if (remote) calculationMode = "sample";
      else if (effectiveMode === "approximate" || effectiveMode === "auto") calculationMode = "approximate";
    } catch (err) {
      if (err instanceof TimeoutError) {
        timedOut = true;
        // 降级为样本统计
        calculationMode = "sample";
        try {
          const sampleResult = await this.computeStats(
            this.engine,
            escapedTable,
            schema,
            "sample"
          );
          stats.push(...sampleResult);
        } catch {
          // 样本统计也失败，返回空统计
        }
      } else {
        throw err;
      }
    }

    return { tableName, stats, calculationMode, timedOut };
  }

  // =========================================================================
  // Private
  // =========================================================================

  /**
   * 校验表名并返回是否为远程表（v0.27）
   *
   * 白名单 = 本地 `getTables()` ∪ 远程 `listAttachedTables().qualified`。
   * 远程表用限定名（`alias.table`），本地表用裸名——两者不会互相覆盖，
   * 因为裸名解析到本地、限定名解析到远程（实测见 spec §3.4）。
   *
   * @returns true = 远程表
   */
  private async assertKnownTable(tableName: string): Promise<boolean> {
    const tables = await this.engine!.getTables();
    if (tables.includes(tableName)) return false;

    let attached: Array<{ qualified: string }> = [];
    try {
      attached = await this.engine!.listAttachedTables();
    } catch {
      attached = [];
    }
    if (attached.some((t) => t.qualified === tableName)) return true;

    throw new Error(`表 "${tableName}" 不存在`);
  }

  private async computeStats(
    engine: DuckDBEngine,
    escapedTable: string,
    schema: Array<{ name: string; type: string; nullable: boolean }>,
    mode: string,
  ): Promise<ColumnStatsInfo[]> {
    const stats: ColumnStatsInfo[] = [];

    for (const col of schema) {
      const colName = this.escapeIdentifier(col.name);
      const numericTypes = new Set([
        "INTEGER", "BIGINT", "SMALLINT", "TINYINT", "UBIGINT", "UINTEGER",
        "USMALLINT", "UTINYINT", "FLOAT", "DOUBLE", "DECIMAL",
      ]);

      try {
        let calcMode: "full" | "approximate" | "sample" = "full";

        if (mode === "sample") {
          calcMode = "sample";
        }

        // 构建统计 SQL
        let sql: string;
        if (numericTypes.has(col.type)) {
          if (mode === "approximate" || mode === "auto") {
            sql = `SELECT
              COUNT(*) AS total,
              SUM(CASE WHEN ${colName} IS NULL THEN 1 ELSE 0 END) AS null_count,
              APPROX_COUNT_DISTINCT(${colName}) AS unique_count,
              MIN(${colName}) AS min_val,
              MAX(${colName}) AS max_val,
              AVG(${colName}) AS avg_val
            FROM ${escapedTable}`;
            calcMode = "approximate";
          } else if (mode === "sample") {
            const sampleTable = `(SELECT * FROM ${escapedTable} USING SAMPLE 10000)`;
            sql = `SELECT
              COUNT(*) AS total,
              SUM(CASE WHEN ${colName} IS NULL THEN 1 ELSE 0 END) AS null_count,
              COUNT(DISTINCT ${colName}) AS unique_count,
              MIN(${colName}) AS min_val,
              MAX(${colName}) AS max_val,
              AVG(${colName}) AS avg_val
            FROM ${sampleTable} AS _sample`;
          } else {
            sql = `SELECT
              COUNT(*) AS total,
              SUM(CASE WHEN ${colName} IS NULL THEN 1 ELSE 0 END) AS null_count,
              COUNT(DISTINCT ${colName}) AS unique_count,
              MIN(${colName}) AS min_val,
              MAX(${colName}) AS max_val,
              AVG(${colName}) AS avg_val
            FROM ${escapedTable}`;
          }
        } else {
          if (mode === "sample") {
            const sampleTable = `(SELECT * FROM ${escapedTable} USING SAMPLE 10000)`;
            sql = `SELECT
              COUNT(*) AS total,
              SUM(CASE WHEN ${colName} IS NULL THEN 1 ELSE 0 END) AS null_count,
              COUNT(DISTINCT ${colName}) AS unique_count
            FROM ${sampleTable} AS _sample`;
          } else {
            sql = `SELECT
              COUNT(*) AS total,
              SUM(CASE WHEN ${colName} IS NULL THEN 1 ELSE 0 END) AS null_count,
              APPROX_COUNT_DISTINCT(${colName}) AS unique_count
            FROM ${escapedTable}`;
            calcMode = "approximate";
          }
        }

        // v0.21 P0-5：统计查询必须有 DuckDB 侧中断，而不是只在外层 Promise 赛跑
        const result = await engine.query(sql, STATS_TIMEOUT_MS);
        if (result.rows.length > 0) {
          const row = result.rows[0];
          const total = Number(row[0]) || 0;
          const nullCount = Number(row[1]) || 0;

          const stat: ColumnStatsInfo = {
            name: col.name,
            type: col.type,
            nullCount,
            nullRatio: total > 0 ? nullCount / total : 0,
            uniqueCount: Number(row[2]) || 0,
            calculationMode: calcMode,
          };

          if (numericTypes.has(col.type) && row.length >= 6) {
            stat.min = row[3] as number;
            stat.max = row[4] as number;
            stat.avg = typeof row[5] === "number" ? Math.round(row[5] * 100) / 100 : undefined;
          }

          stats.push(stat);
        }
      } catch (err) {
        // 单列统计失败不阻塞其他列
        console.warn(`[DatasetReader] Stats failed for ${col.name}:`, err);
        stats.push({
          name: col.name,
          type: col.type,
          nullCount: 0,
          nullRatio: 0,
          uniqueCount: -1,
          calculationMode: "full",
        });
      }
    }

    return stats;
  }

  /**
   * DuckDB 标识符安全引用（R-1 收敛：实现见 utils/sql.ts）
   *
   * v0.27：改为逐段 quote（`alias.table` → `"alias"."table"`）。对单段名与
   * quoteSqlIdentifier 完全等价，所以本地表行为零变化；远程表才真正可用。
   */
  private escapeQualified(name: string): string {
    return quoteQualifiedIdentifier(name);
  }

  /** 列名永远是单段，不需要走限定名路径 */
  private escapeIdentifier(name: string): string {
    return quoteSqlIdentifier(name);
  }

  /** 带超时的 Promise 包装 */
  private async withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
    return Promise.race([
      promise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new TimeoutError(`操作超时 (${ms}ms)`)), ms)
      ),
    ]);
  }
}

class TimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TimeoutError";
  }
}
