/**
 * v0.26 P1-1 — ATTACH 之后的表/schema 枚举与别名规则
 *
 * 这三件事原先分散在 `tools/connect-database.ts` 里（枚举、归一化、别名推导），
 * v0.26 起「表单建项目」「池内重连」「工具」三条路径都要用同一份实现：
 *
 *   同一台库从表单连进来和从对话连进来，别名必须一样，
 *   否则 `shop.orders` 与 `shop_10_0_0_5.orders` 会指向同一张表却互相看不见。
 *
 * 因此抽到这里，由三处共同导入，规则只有一处可改。
 */

import type { DuckDBEngine } from "./duckdb.js";

/** 枚举结果：远程库中的一张表 */
export interface AttachedTable {
  name: string;
  columns: Array<{ name: string; type: string }>;
}

/** 整个枚举过程的总截止时间（v0.21 P0-5：一张坏表不能卡死整个连接枚举） */
export const ENUMERATE_DEADLINE_MS = 60_000;

/**
 * attach 后枚举表与 schema（sqlite/mysql 共用的三级 fallback，v0.12 M-5）。
 *
 * 逻辑逐字搬自 `connect-database.ts`：行为、SQL、fallback 顺序都不改——
 * 它是「连上了但 information_schema 读不到」这类 DuckDB 方言差异的兜底，
 * 改动一次就要把三种库重新验一遍。
 *
 * 60 秒总截止：超时不视为失败，返回已经枚举到的部分。
 */
export async function enumerateAttachedTables(
  engine: DuckDBEngine,
  alias: string,
): Promise<AttachedTable[]> {
  const deadline = Date.now() + ENUMERATE_DEADLINE_MS;
  const remaining = () => Math.max(1_000, deadline - Date.now());

  let tableNames: string[] = [];
  try {
    const r1 = await engine.executeQueryWithLimit(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = '${alias.replace(/'/g, "''")}' ORDER BY table_name`,
      remaining(),
    );
    tableNames = r1.rows.map((r) => String(r[0]));
  } catch {
    tableNames = [];
  }
  if (tableNames.length === 0) {
    try {
      const r2 = await engine.executeQueryWithLimit(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = 'main' AND table_catalog = '${alias.replace(/'/g, "''")}' ORDER BY table_name`,
        remaining(),
      );
      tableNames = r2.rows.map((r) => String(r[0]));
    } catch {
      tableNames = [];
    }
  }
  if (tableNames.length === 0) {
    try {
      const r3 = await engine.executeQueryWithLimit(
        `SHOW TABLES FROM ${engine.quoteIdentifier(alias)}`,
        remaining(),
      );
      tableNames = r3.rows.map((r) => String(r[0]));
    } catch {
      tableNames = [];
    }
  }

  const tableSchemas: AttachedTable[] = [];
  for (const tableName of tableNames) {
    if (Date.now() >= deadline) {
      tableSchemas.push({
        name: tableName,
        columns: [{ name: "<error>", type: "schema enumeration timeout" }],
      });
      continue;
    }
    try {
      const schema = await engine.getSchema(`${alias}.${tableName}`, remaining());
      tableSchemas.push({
        name: tableName,
        columns: schema.map((c) => ({ name: c.name, type: c.type })),
      });
    } catch (schemaErr) {
      tableSchemas.push({
        name: tableName,
        columns: [{ name: "<error>", type: String(schemaErr) }],
      });
    }
  }
  return tableSchemas;
}

/**
 * 归一化 schema 别名：仅字母数字下划线，不以数字开头。
 *
 * 「不以数字开头」不在这里补前缀——调用方需要知道原始意图是否合法，
 * 补前缀是 deriveAlias 的策略，不是归一化的职责。
 */
export function normalizeAlias(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_]/g, "_");
}

/**
 * 由连接信息推导稳定别名：显式 alias > `${database}_${host}`。
 *
 * 首字符为数字时加 `db_` 前缀：`warehouse_10.0.0.5` 归一化后是 `warehouse_10_0_0_5`，
 * 但如果数据库名本身以数字开头（`123shop_10.0.0.5`），原样使用会被 SQL 解析成
 * 数字字面量。前缀是唯一不引入歧义的修法。
 *
 * 兜底规则必须与 `connect_database` 工具完全一致——两边算出的别名不同，
 * 同一台库会出现两个 schema。
 */
export function deriveAlias(explicit: string | undefined, database: string, host: string): string {
  const base = (explicit && normalizeAlias(explicit)) || normalizeAlias(`${database}_${host}`);
  if (!base) return "";
  return /^[0-9]/.test(base) ? `db_${base}` : base;
}
