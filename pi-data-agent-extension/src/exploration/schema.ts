/**
 * v0.20 — Schema 收集
 *
 * 一次收集：表清单、列、本地行数、前 3 行样例、schema 指纹。
 * - 本地表（current_database() 所在 catalog）拿 estimated_size，避免全表 COUNT
 * - 附加库（SQLite/MySQL）跳过行数，样例照常（LIMIT 3）
 * - 样例字符串过 PII 脱敏后再进 LLM 提示词
 */

import { createHash } from "node:crypto";
import type { DuckDBEngine } from "../engine/duckdb.js";
import { quoteSqlIdentifier } from "../utils/sql.js";
import { maskPII } from "../pii-guard.js";
import { createLogger } from "../utils/logger.js";
import { inferColumnRoles, normalizeType } from "./roles.js";
import type { ExplorationTable } from "./types.js";

const logger = createLogger("exploration-schema");

/** 送入提示词的最大表数 */
export const MAX_PROMPT_TABLES = 20;

/** 样例行数 */
const SAMPLE_ROWS = 3;

/** 样例查询超时（毫秒）：样例只是提示词辅助，不能拖死共享连接 */
const SAMPLE_TIMEOUT_MS = 10_000;

/** 系统 schema 排除 */
const SYSTEM_SCHEMAS = new Set(["information_schema", "pg_catalog", "system", "temp"]);

interface TableRef {
  catalog: string;
  schema: string;
  table: string;
  type: string;
}

function qualifiedName(ref: TableRef, localCatalog: string): string {
  const parts: string[] = [];
  if (ref.catalog !== localCatalog) parts.push(ref.catalog);
  if (ref.schema !== "main") parts.push(ref.schema);
  parts.push(ref.table);
  return parts.map((part) => quoteSqlIdentifier(part)).join(".");
}

function displayName(ref: TableRef): string {
  return ref.table;
}

function maskCell(value: unknown): unknown {
  if (typeof value === "string") return maskPII(value).masked;
  return value;
}

/** 收集 schema（失败时返回空数组，由调用方决定降级） */
export async function collectSchema(
  engine: DuckDBEngine,
  options: { maxTables?: number; samples?: boolean } = {},
): Promise<ExplorationTable[]> {
  const maxTables = options.maxTables ?? 200;
  const withSamples = options.samples ?? true;

  const localCatalog = String(
    (await engine.query("SELECT current_database() AS db")).rows[0]?.[0] ?? "",
  );

  const tableRows = (await engine.query(
    `SELECT table_catalog, table_schema, table_name, table_type
     FROM information_schema.tables
     WHERE table_type = 'BASE TABLE'
     ORDER BY table_catalog, table_schema, table_name`,
  )).rows;

  const refs: TableRef[] = [];
  for (const row of tableRows) {
    const ref: TableRef = {
      catalog: String(row[0] ?? ""),
      schema: String(row[1] ?? ""),
      table: String(row[2] ?? ""),
      type: String(row[3] ?? ""),
    };
    if (SYSTEM_SCHEMAS.has(ref.schema)) continue;
    if (!ref.table) continue;
    refs.push(ref);
  }
  const limited = refs.slice(0, maxTables);

  const columnRows = (await engine.query(
    `SELECT table_catalog, table_schema, table_name, column_name, data_type, is_nullable
     FROM information_schema.columns
     ORDER BY table_catalog, table_schema, table_name, ordinal_position`,
  )).rows;

  const columnsByTable = new Map<string, Array<{ name: string; type: string; nullable?: boolean }>>();
  for (const row of columnRows) {
    const key = `${row[0]}\u0000${row[1]}\u0000${row[2]}`;
    const list = columnsByTable.get(key) ?? [];
    list.push({
      name: String(row[3] ?? ""),
      type: normalizeType(String(row[4] ?? "")),
      nullable: String(row[5] ?? "YES").toUpperCase() === "YES",
    });
    columnsByTable.set(key, list);
  }

  const tables: ExplorationTable[] = [];
  for (const ref of limited) {
    const key = `${ref.catalog}\u0000${ref.schema}\u0000${ref.table}`;
    const rawColumns = columnsByTable.get(key) ?? [];
    if (rawColumns.length === 0) continue;

    const columns = inferColumnRoles(rawColumns);
    const qName = qualifiedName(ref, localCatalog);

    let rowCount: number | undefined;
    if (ref.catalog === localCatalog && ref.schema === "main") {
      try {
        const estimate = (await engine.query(
          `SELECT estimated_size FROM duckdb_tables() WHERE table_name = ${
            `'${ref.table.replace(/'/g, "''")}'`
          } AND schema_name = 'main'`,
        )).rows[0]?.[0];
        const parsed = estimate == null ? 0 : Number(estimate);
        if (Number.isFinite(parsed) && parsed > 0) rowCount = parsed;
      } catch {
        // estimated_size 不可用时忽略（行数仅用于提示词与指纹，不阻断探索）
      }
    }

    let sample: Array<Record<string, unknown>> | undefined;
    if (withSamples) {
      try {
        const sampleResult = await engine.query(`SELECT * FROM ${qName} LIMIT ${SAMPLE_ROWS}`, SAMPLE_TIMEOUT_MS);
        sample = sampleResult.rows.map((row) => {
          const record: Record<string, unknown> = {};
          sampleResult.columns.forEach((column, index) => {
            record[column.name] = maskCell(row[index]);
          });
          return record;
        });
      } catch (err) {
        logger.debug(`样例读取失败 ${qName}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    tables.push({
      name: qName,
      displayName: displayName(ref),
      catalog: ref.catalog,
      schema: ref.schema,
      rowCount,
      columns,
      sample,
    });
  }

  return tables;
}

/** schema 指纹：表/列结构 + 本地行数（远程行数未知则不参与） */
export function schemaFingerprint(tables: ExplorationTable[]): string {
  const stable = tables
    .map((table) => ({
      table: table.displayName,
      columns: table.columns.map((column) => `${column.name}:${column.type}:${column.role}`),
      rowCount: table.rowCount ?? null,
    }))
    .sort((a, b) => a.table.localeCompare(b.table));
  return createHash("sha256").update(JSON.stringify(stable)).digest("hex").slice(0, 32);
}

/** 选择进入 LLM 提示词的表（有指标列优先，其次按列数，最多 20 张） */
export function selectPromptTables(tables: ExplorationTable[]): ExplorationTable[] {
  const scored = tables.map((table) => ({
    table,
    score: (table.columns.some((column) => column.role === "measure") ? 100 : 0)
      + (table.columns.some((column) => column.role === "time") ? 20 : 0)
      + Math.min(table.columns.length, 30),
  }));
  scored.sort((a, b) => b.score - a.score || a.table.displayName.localeCompare(b.table.displayName));
  return scored.slice(0, MAX_PROMPT_TABLES).map((item) => item.table);
}

/** 生成紧凑 schema digest（JSON 文本） */
export function buildSchemaDigest(tables: ExplorationTable[]): string {
  const digest = tables.map((table) => ({
    table: table.displayName,
    queryName: table.name,
    rowCount: table.rowCount ?? null,
    columns: table.columns.map((column) => ({
      name: column.name,
      type: column.type,
      role: column.role,
    })),
    sample: table.sample ?? [],
  }));
  return JSON.stringify(digest);
}
