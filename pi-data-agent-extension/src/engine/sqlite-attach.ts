/**
 * v0.28 — 本地 SQLite 文件只读挂载（ATTACH）
 *
 * 供给器（建项目时）与项目池（重开项目时）必须用同一条 SQL 与同一套
 * INSTALL/LOAD 顺序，否则会出现「第一次连得上、切走再切回来就空库」。
 *
 * 安全约定：
 * - 固定 READ_ONLY，工具与面板都不允许写回用户的原始 SQLite 文件
 * - 路径白名单不在这里做：调用方在进来之前已经校验过（fail-closed）
 */

import type { DuckDBEngine } from "./duckdb.js";
import { ensureExtensionLoaded } from "./remote-dialect.js";

/** SQL 字符串字面量转义（' → ''） */
function escapeSqlString(value: string): string {
  return value.replace(/'/g, "''");
}

/**
 * 挂载一个 SQLite 文件。
 *
 * 显式 INSTALL + LOAD sqlite（与 connect_database 工具一致），失败时不硬阻断：
 * DuckDB 的 ATTACH 仍可能自动加载扩展。两条路都失败时，把预置扩展的降级指引
 * 附在错误信息里，调用方据 "Failed to install/load" 判定为 EXTENSION_UNAVAILABLE。
 *
 * @returns 实际使用的别名（当前实现原样返回，保留返回值便于将来归一化）
 */
export async function attachSqliteFile(
  engine: DuckDBEngine,
  input: { filePath: string; alias: string },
): Promise<{ alias: string; type: "sqlite"; endpoint: string }> {
  const ext = await ensureExtensionLoaded(engine, "sqlite");
  const guidance = ext.ok ? null : ext.guidance;

  const sql =
    `ATTACH DATABASE '${escapeSqlString(input.filePath)}' ` +
    `AS ${engine.quoteIdentifier(input.alias)} (TYPE SQLITE, READ_ONLY)`;

  try {
    await engine.exec(sql);
  } catch (attachErr) {
    const base = `Failed to attach database: ${attachErr instanceof Error ? attachErr.message : String(attachErr)}`;
    throw new Error(guidance ? `${base}\n${guidance}` : base);
  }

  return { alias: input.alias, type: "sqlite", endpoint: input.filePath };
}
