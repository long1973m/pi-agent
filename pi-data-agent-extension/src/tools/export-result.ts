/**
 * S2.6 export-result — 导出查询结果到文件
 *
 * 支持 CSV / JSON / Parquet / XLSX 导出，走安全层路径检查。
 * CSV/JSON/Parquet 利用 DuckDB COPY TO 原生导出能力，高效可靠；
 * XLSX 用 SheetJS 组装 workbook（data 单 sheet，可选 summary sheet）。
 *
 * 流程：
 * 1. 安全层检查 SQL 和输出路径
 * 2. 用户确认写操作（autoConfirmWrite=false 时）
 * 3. 执行 COPY (subquery) TO 输出路径（xlsx 时组装 workbook 写出）
 * 4. 返回导出路径、行数、文件大小
 */

import type { ToolDefinition, AgentToolResult, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { basename, join, resolve, normalize } from "node:path";
import { statSync } from "node:fs";
import * as XLSX from "xlsx";
import type { ToolContext, ToolRegisterParams } from "./tool-context.js";
import { executeWithRecovery, recoveryResultToToolResult } from "../error-recovery.js";
import { resolveConfirmGate, validateWrappableSql } from "../security.js";
import { formatFileSize } from "../utils/format.js";

/** export-result 参数 */
const ExportResultParams = Type.Object({
  sql: Type.String({
    description:
      "要导出的 SQL 查询语句（SELECT），结果将被导出到文件。字符串只允许标准单引号写法；" +
      "E'...' 与 $$...$$ 会被安全层拒绝。",
  }),
  output_path: Type.Optional(Type.String({
    description: "导出文件路径（默认: .pi-data-agent/output/export_<timestamp>.<format>）",
  })),
  format: Type.Optional(Type.String({
    description: "导出格式：csv / xlsx / json / parquet（默认: csv）",
    enum: ["csv", "xlsx", "json", "parquet"],
  })),
  summary: Type.Optional(Type.String({
    description: "可选的 KPI/汇总文本（仅 xlsx 生效）：逐行写入单独的 summary sheet",
  })),
  table_name: Type.Optional(Type.String({
    description: "关联的表名（用于安全检查上下文），可选",
  })),
});

export function createExportResultTool(params: ToolRegisterParams): ToolDefinition {
  return {
    name: "export_result",
    label: "Export Result",
    description:
      "Export query results to a file (CSV / XLSX / JSON / Parquet). " +
      "CSV/JSON/Parquet use DuckDB COPY TO; XLSX writes a workbook with a 'data' sheet " +
      "and an optional 'summary' sheet (from the summary parameter, one line per row). " +
      "Returns the exported file path, row count, and file size. " +
      "CSV is the default.",
    parameters: ExportResultParams,
    execute: async (
      toolCallId: string,
      args: {
        sql: string;
        output_path?: string;
        format?: string;
        summary?: string;
        table_name?: string;
      },
      signal: AbortSignal | undefined,
      onUpdate: ((partialResult: AgentToolResult<unknown>) => void) | undefined,
      ctx: ExtensionContext
    ): Promise<AgentToolResult<unknown>> => {
      const rt = params.getRuntime();
      if (!rt?.engine) {
        return {
          content: [{ type: "text", text: "Error: DuckDB engine not available." }],
          details: { toolName: "export_result", error: "engine not available" },
        };
      }

      // 1. SQL 安全检查
      const sqlCheck = rt.security.checkSql(args.sql);
      if (sqlCheck.action === "block") {
        return {
          content: [{ type: "text", text: `Security blocked: ${sqlCheck.reason}` }],
          details: { toolName: "export_result", blocked: true, reason: sqlCheck.reason },
        };
      }

      // 2. 确保 SQL 是只读查询（不允许导出写操作的结果）
      if (!rt.security.isReadOnly(args.sql)) {
        return {
          content: [{ type: "text", text: "Security blocked: Only SELECT queries can be exported." }],
          details: { toolName: "export_result", blocked: true, reason: "write_sql_in_export" },
        };
      }

      // 2.5 结构校验：SQL 会被拼进 COPY (${sql})，必须确认它是单条、括号配平的查询，
      // 否则 `SELECT 1) TO '/tmp/evil' ...` 这类输入可闭合外层括号注入第二条语句。
      const structureError = validateWrappableSql(args.sql);
      if (structureError) {
        return {
          content: [{ type: "text", text: `Security blocked: ${structureError}` }],
          details: { toolName: "export_result", blocked: true, reason: "unsafe_sql_structure", detail: structureError },
        };
      }
      const sql = args.sql.trim().replace(/;\s*$/, "");

      // 3. 确定输出路径和格式
      const format = (args.format ?? "csv").toLowerCase() as "csv" | "json" | "parquet" | "xlsx";
      const validFormats = ["csv", "xlsx", "json", "parquet"];
      if (!validFormats.includes(format)) {
        return {
          content: [{ type: "text", text: `Error: Unsupported format "${format}". Supported: csv, xlsx, json, parquet.` }],
          details: { toolName: "export_result", error: "unsupported_format", supportedFormats: validFormats },
        };
      }

      const defaultExt = format === "parquet" ? "parquet" : format;
      const outputPath = args.output_path
        ? resolve(args.output_path)
        : join(rt.config.outputDir, `export_${Date.now()}.${defaultExt}`);

      // 4. 路径安全检查（先检查再建目录：越界路径不应被 mkdirSync 创建出来）
      const pathCheck = rt.security.checkPath(outputPath);
      if (pathCheck.action === "block") {
        return {
          content: [{ type: "text", text: `Security blocked: ${pathCheck.reason}` }],
          details: { toolName: "export_result", blocked: true, reason: pathCheck.reason },
        };
      }

      // 确保输出目录存在
      const outputDir = outputPath.substring(0, outputPath.lastIndexOf("/"));
      const { mkdirSync } = await import("node:fs");
      mkdirSync(outputDir, { recursive: true });

      // 5. 确认写操作（fail-closed：无 UI 且未显式配置 autoConfirmWrite 时直接拒绝）
      const confirmMessage =
        `Export query results to: ${outputPath}\n` +
        `SQL: ${sql.length > 200 ? `${sql.slice(0, 200)}...` : sql}`;
      const gate = resolveConfirmGate(confirmMessage, {
        autoConfirmWrite: rt.config.autoConfirmWrite,
        hasUi: Boolean(ctx.ui),
      });
      if (gate.action === "block") {
        return {
          content: [{ type: "text", text: `Security blocked: ${gate.reason}` }],
          details: { toolName: "export_result", blocked: true, reason: gate.reason },
        };
      }
      if (gate.action === "confirm") {
        const confirmed = await ctx.ui.confirm("Export Result", gate.confirmMessage, { timeout: 30000 });
        if (!confirmed) {
          return {
            content: [{ type: "text", text: "Operation cancelled by user." }],
            details: { toolName: "export_result", cancelled: true },
          };
        }
      }

      // 6. 构建导出（CSV/JSON/Parquet 走 COPY TO；xlsx 用 SheetJS 组装 workbook）
      const escapedPath = outputPath.replace(/'/g, "''");
      let exportSql: string;
      switch (format) {
        case "json":
          exportSql = `COPY (${sql}) TO '${escapedPath}' (FORMAT JSON, ARRAY true)`;
          break;
        case "parquet":
          exportSql = `COPY (${sql}) TO '${escapedPath}' (FORMAT PARQUET)`;
          break;
        case "xlsx":
          exportSql = sql;
          break;
        case "csv":
        default:
          exportSql = `COPY (${sql}) TO '${escapedPath}' (HEADER, DELIMITER ',')`;
          break;
      }

      const recovery = await executeWithRecovery(
        async () => {
          let rowCount: number;

          if (format === "xlsx") {
            // XLSX：DuckDB COPY TO 不支持该格式，查询结果集后组装 workbook 写出
            const queryResult = await rt.engine!.query(sql);
            const workbook = XLSX.utils.book_new();
            const dataSheet = XLSX.utils.aoa_to_sheet([
              queryResult.columns.map((c) => c.name),
              ...queryResult.rows.map((row) => row.map(toCellValue)),
            ]);
            XLSX.utils.book_append_sheet(workbook, dataSheet, "data");
            if (args.summary) {
              const summaryRows = args.summary.split(/\r?\n/).map((line) => [line]);
              XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(summaryRows), "summary");
            }
            XLSX.writeFile(workbook, outputPath);
            rowCount = queryResult.rows.length;
          } else {
            await rt.engine!.exec(exportSql);

            // 获取行数
            const countSql = `SELECT COUNT(*) FROM (${sql}) AS _count_sub`;
            const countResult = await rt.engine!.query(countSql);
            rowCount = Number(countResult.rows[0]?.[0] ?? 0);
          }

          // 获取文件大小
          let fileSize = 0;
          try {
            const stat = statSync(outputPath);
            fileSize = stat.size;
          } catch {
            fileSize = 0;
          }

          const text = [
            `Exported ${rowCount} rows to ${outputPath}`,
            `File size: ${formatFileSize(fileSize)}`,
          ].join("\n");

          return {
            content: [{ type: "text", text }],
            details: {
              toolName: "export_result",
              sql: args.sql,
              outputPath,
              rowCount,
              fileSize,
              fileSizeFormatted: formatFileSize(fileSize),
              format,
            },
          };
        },
        {},
        {
          sql: exportSql,
          tableName: args.table_name,
          engine: rt.engine,
          toolName: "export_result",
        },
        onUpdate ? (msg: string) => onUpdate({ content: [{ type: "text", text: msg }], details: { recoveryUpdate: true } }) : undefined
      );

      return recoveryResultToToolResult(recovery, "export_result");
    },
  };
}

/**
 * 单元格值归一化（xlsx 用）
 *
 * DuckDB getRowsJson 可能返回 bigint/Date 等非 JSON 原生值，
 * SheetJS 单元格只接受 string/number/boolean/Date，这里统一转换。
 */
function toCellValue(v: unknown): string | number | boolean | Date | null {
  if (v === undefined || v === null) return null;
  if (typeof v === "bigint") {
    return Number.isSafeInteger(Number(v)) ? Number(v) : v.toString();
  }
  if (typeof v === "number" || typeof v === "string" || typeof v === "boolean") return v;
  if (v instanceof Date) return v;
  return String(v);
}
