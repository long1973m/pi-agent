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
import { statSync, unlinkSync, writeFileSync } from "node:fs";
import * as XLSX from "xlsx";
import type { ToolContext, ToolRegisterParams } from "./tool-context.js";
import { executeWithRecovery, recoveryResultToToolResult } from "../error-recovery.js";
import { resolveConfirmGate, validateWrappableSql } from "../security.js";
import { formatFileSize } from "../utils/format.js";
import { extractSqlTableNames } from "../hooks/l2-injection.js";
import { computeVerifiedFingerprint } from "../hooks/verified-queries.js";
import { listDefaultCalibers } from "../metrics/default-calibers.js";
import { knownAliasesOf } from "../dashboard/services/connection-config-store.js";
import {
  resolveAnalysisContext,
  runDeterministicChecks,
  ProvenanceStore,
  isTrustPipelineEnabled,
  buildAnswerCard,
  summarizeResult,
  CALIBER_KIND_LABELS,
  type AnswerCard,
  type Provenance,
} from "../trust/index.js";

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
    description: "可选的 KPI/汇总文本（仅 xlsx 生效）：写入 summary sheet 的 notes 区",
  })),
  charts: Type.Optional(Type.Array(
    Type.Object({
      name: Type.Optional(Type.String({ description: "图表 sheet 名（默认 chart_1、chart_2…）" })),
      sql: Type.String({ description: "图表背后的数据查询（SELECT），结果写入 chart data sheet" }),
    }),
    {
      maxItems: 5,
      description: "仅 xlsx：额外写入 1~5 个「chart data」sheet，保证图表数据与导出同源可追溯",
    },
  )),
  table_name: Type.Optional(Type.String({
    description: "关联的表名（用于安全检查上下文），可选",
  })),
  user_intent: Type.Optional(Type.String({
    description:
      "用户原始问题（可选）。用于命中已验证/默认口径，保证导出与对话里的数一致；" +
      "不传时回退用 table_name 或 SQL 文本做口径匹配。",
  })),
});

export function createExportResultTool(params: ToolRegisterParams): ToolDefinition {
  return {
    name: "export_result",
    label: "Export Result",
    description:
      "Export query results to a file (CSV / XLSX / JSON / Parquet). " +
      "CSV/JSON/Parquet use DuckDB COPY TO; XLSX writes a workbook with 'data', 'summary', " +
      "optional 'chart_*' data sheets (charts parameter), and a '_provenance' sheet. " +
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
        charts?: Array<{ name?: string; sql: string }>;
        table_name?: string;
        user_intent?: string;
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

      // 0. v0.21 Trust Pipeline：导出与 query_data 共用口径解析。
      // 命中已验证口径且未漂移时导出同一份 SQL，保证“对话里的数 = 导出的数”。
      const trustEnabled = isTrustPipelineEnabled();
      const tableNames = args.table_name ? [args.table_name] : extractSqlTableNames(args.sql);
      let trust: Awaited<ReturnType<typeof resolveAnalysisContext>> | null = null;
      let executedSql = args.sql;
      let caliberLine = "";
      if (trustEnabled) {
        try {
          const dictionary =
            typeof rt.dataDictionary?.getAllDictionaries === "function"
              ? new Map(rt.dataDictionary.getAllDictionaries().map((e) => [e.tableName, e]))
              : undefined;
          trust = await resolveAnalysisContext(
            { intent: args.user_intent ?? args.table_name ?? args.sql, sql: args.sql, tables: tableNames, executedBy: "export_result" },
            {
              verifiedQueries: rt.verifiedQueries ?? null,
              defaultCalibers: listDefaultCalibers(rt.config.projectConfigDir),
              dictionary,
              computeFingerprint: (datasets) =>
                computeVerifiedFingerprint((t) => rt.engine!.getSchema(t), datasets),
            },
          );
          executedSql = trust.sql;
          const primary = trust.calibers[0];
          if (primary) {
            caliberLine = `Caliber: ${CALIBER_KIND_LABELS[primary.kind]}` +
              (primary.name ? `（${primary.name}）` : "");
          }
        } catch {
          trust = null;
        }
      }

      // 1. SQL 安全检查（对实际执行的 SQL）
      const sqlCheck = rt.security.checkSql(executedSql);
      if (sqlCheck.action === "block") {
        return {
          content: [{ type: "text", text: `Security blocked: ${sqlCheck.reason}` }],
          details: { toolName: "export_result", blocked: true, reason: sqlCheck.reason },
        };
      }

      // 2. 确保 SQL 是只读查询（不允许导出写操作的结果）
      if (!rt.security.isReadOnly(executedSql)) {
        return {
          content: [{ type: "text", text: "Security blocked: Only SELECT queries can be exported." }],
          details: { toolName: "export_result", blocked: true, reason: "write_sql_in_export" },
        };
      }

      // 2.5 结构校验：SQL 会被拼进 COPY (${sql})，必须确认它是单条、括号配平的查询，
      // 否则 `SELECT 1) TO '/tmp/evil' ...` 这类输入可闭合外层括号注入第二条语句。
      const structureError = validateWrappableSql(executedSql);
      if (structureError) {
        return {
          content: [{ type: "text", text: `Security blocked: ${structureError}` }],
          details: { toolName: "export_result", blocked: true, reason: "unsafe_sql_structure", detail: structureError },
        };
      }
      const sql = executedSql.trim().replace(/;\s*$/, "");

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

      // 3.5 v0.23 W-9：chart data 查询（仅 xlsx）。每条都过与主查询相同的安全链，
      //     避免用 charts 参数绕过只读/单语句约束。
      const chartQueries = (args.charts ?? []).map((chart, index) => ({
        name: chart.name?.trim() || `chart_${index + 1}`,
        sql: String(chart.sql ?? "").trim().replace(/;\s*$/, ""),
      }));
      if (chartQueries.length > 0 && format !== "xlsx") {
        return {
          content: [{ type: "text", text: "Error: charts 参数仅在 format=xlsx 时可用。" }],
          details: { toolName: "export_result", error: "charts_requires_xlsx" },
        };
      }
      for (const chart of chartQueries) {
        if (!chart.sql) {
          return {
            content: [{ type: "text", text: `Error: chart "${chart.name}" 的 sql 为空。` }],
            details: { toolName: "export_result", error: "chart_sql_empty", chart: chart.name },
          };
        }
        const chartCheck = rt.security.checkSql(chart.sql);
        if (chartCheck.action === "block") {
          return {
            content: [{ type: "text", text: `Security blocked (chart "${chart.name}"): ${chartCheck.reason}` }],
            details: { toolName: "export_result", blocked: true, reason: chartCheck.reason, chart: chart.name },
          };
        }
        if (!rt.security.isReadOnly(chart.sql)) {
          return {
            content: [{ type: "text", text: `Security blocked (chart "${chart.name}"): only SELECT queries can be exported.` }],
            details: { toolName: "export_result", blocked: true, reason: "write_sql_in_export", chart: chart.name },
          };
        }
        const chartStructureError = validateWrappableSql(chart.sql);
        if (chartStructureError) {
          return {
            content: [{ type: "text", text: `Security blocked (chart "${chart.name}"): ${chartStructureError}` }],
            details: {
              toolName: "export_result",
              blocked: true,
              reason: "unsafe_sql_structure",
              detail: chartStructureError,
              chart: chart.name,
            },
          };
        }
      }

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
        hasUi: ctx.hasUI,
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
      const startedAt = Date.now();
      let provenanceId: string | undefined;
      let exportedSheets: string[] = [];
      let chartSheetNames: string[] = [];

      /** 记录 provenance；失败不阻断导出 */
      const recordProvenance = async (
        rowCount: number,
        resultView?: { columns: Array<{ name: string; type?: string }>; rows: unknown[][]; totalRowCount: number; truncated: boolean },
      ): Promise<Provenance | null> => {
        if (!trustEnabled || !trust) return null;
        try {
          const checks = await runDeterministicChecks({ context: trust, result: resultView });
          return new ProvenanceStore(rt.config.projectConfigDir).record({
            executedBy: "export_result",
            intent: trust.input.intent,
            sql,
            tables: trust.tables,
            datasetFingerprint:
              typeof rt.queryMemory?.getCurrentDatasetFingerprint === "function"
                ? rt.queryMemory.getCurrentDatasetFingerprint() || undefined
                : undefined,
            calibers: trust.calibers,
            checks,
            rowCount,
            durationMs: Date.now() - startedAt,
            resultSummary: resultView ? summarizeResult(resultView) : undefined,
          });
        } catch {
          return null;
        }
      };

      /**
       * v0.31 AC-2：导出也带卡片。
       * xlsx 的 summary sheet 直接吃卡片核心字段，保证「同一答案在对话里和在
       * Excel 里口径一致」。
       */
      const buildCardForExport = async (
        resultView: { columns: Array<{ name: string; type?: string }>; rows: unknown[][]; totalRowCount: number; truncated: boolean } | undefined,
        prov: Provenance | null,
      ): Promise<AnswerCard | undefined> => {
        if (!trustEnabled || !trust) return undefined;
        try {
          const checks = await runDeterministicChecks({ context: trust, result: resultView });
          return buildAnswerCard({
            context: trust,
            sql,
            question: trust.input.intent,
            result: resultView,
            checks,
            outlet: "export_result",
            provenanceId: prov?.id,
            knownAliases: knownAliasesOf(rt.config.projectConfigDir),
            artifact: { kind: "file", path: outputPath },
          });
        } catch {
          return undefined;
        }
      };

      /** CSV/JSON/Parquet 的 provenance sidecar */
      const writeProvenanceSidecar = (prov: Provenance | null): void => {
        if (!prov) return;
        try {
          writeFileSync(`${outputPath}.provenance.json`, JSON.stringify(prov, null, 2), "utf-8");
        } catch {
          // sidecar 是审计增强，写入失败不影响导出结果
        }
      };

      /** xlsx 的 `_provenance` sheet */
      const addProvenanceSheet = (
        workbook: XLSX.WorkBook,
        prov: Provenance,
      ): void => {
        const rows: Array<Array<string | number>> = [
          ["field", "value"],
          ["provenance_id", prov.id],
          ["executed_by", prov.executedBy],
          ["intent", prov.intent],
          ["sql", prov.sql],
          [
            "calibers",
            prov.calibers
              .map((c) => `${CALIBER_KIND_LABELS[c.kind]}${c.id ? `(${c.id})` : ""}: ${c.name}`)
              .join(" | "),
          ],
          ["checks", prov.checks.map((c) => `${c.id}:${c.status}`).join(", ") || "none"],
          ["row_count", prov.rowCount ?? ""],
          ["created_at", prov.createdAt],
        ];
        XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), "_provenance");
      };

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
          /** v0.31 AC-2：五个出口都要回传答案卡，卡片放在 details 里而不是正文里 */
          let answerCard: AnswerCard | undefined;

          if (format === "xlsx") {
            // XLSX：DuckDB COPY TO 不支持该格式，查询结果集后组装 workbook 写出。
            // v0.21 P0-4：xlsx 必须整包进内存，硬上限保护；超限提示改用流式 CSV。
            const maxRows = rt.config.exportMaxRows > 0 ? rt.config.exportMaxRows : 200_000;
            const queryResult = await rt.engine!.query(sql, rt.config.localQueryTimeoutMs, {
              maxRows: maxRows + 1,
            });
            if (queryResult.rows.length > maxRows) {
              return {
                content: [{
                  type: "text",
                  text:
                    `Error: XLSX export exceeds the ${maxRows}-row limit. ` +
                    'Use format:"csv" (streamed to disk) or narrow the query with WHERE/LIMIT.',
                }],
                details: {
                  toolName: "export_result",
                  error: "xlsx_row_limit_exceeded",
                  maxRows,
                },
              };
            }
            // v0.23 W-9：chart data 先查出来（失败就不记录 provenance），再统一组 sheet。
            // 图表数据通常是聚合结果，单独给 5 万行上限，避免 5 张表把内存打满。
            const chartRowLimit = Math.min(maxRows, 50_000);
            const chartResults: Array<{ name: string; result: typeof queryResult }> = [];
            for (const chart of chartQueries) {
              const chartResult = await rt.engine!.query(chart.sql, rt.config.localQueryTimeoutMs, {
                maxRows: chartRowLimit + 1,
              });
              if (chartResult.rows.length > chartRowLimit) {
                return {
                  content: [{
                    type: "text",
                    text:
                      `Error: chart "${chart.name}" 超过 ${chartRowLimit} 行上限。` +
                      "请先聚合（GROUP BY / LIMIT）再导出。",
                  }],
                  details: {
                    toolName: "export_result",
                    error: "chart_row_limit_exceeded",
                    chart: chart.name,
                    maxRows: chartRowLimit,
                  },
                };
              }
              chartResults.push({ name: chart.name, result: chartResult });
            }

            const exportResultView = {
              columns: queryResult.columns,
              rows: queryResult.rows,
              totalRowCount: queryResult.totalRowCount ?? queryResult.rows.length,
              truncated: (queryResult.totalRowCount ?? queryResult.rows.length) > queryResult.rows.length,
            };
            const prov = await recordProvenance(queryResult.rows.length, exportResultView);
            if (prov) provenanceId = prov.id;
            const card = await buildCardForExport(exportResultView, prov);
            answerCard = card;

            const workbook = XLSX.utils.book_new();
            const dataSheet = XLSX.utils.aoa_to_sheet([
              queryResult.columns.map((c) => c.name),
              ...queryResult.rows.map((row) => row.map(toCellValue)),
            ]);
            XLSX.utils.book_append_sheet(workbook, dataSheet, "data");

            // summary sheet 固定输出：口径、行数、SQL、provenance 与可选 notes
            const summaryRows = buildSummarySheet({
              generatedAt: new Date().toISOString(),
              caliber: caliberLine,
              sql,
              rowCount: queryResult.rows.length,
              columnCount: queryResult.columns.length,
              provenanceId: prov?.id,
              notes: args.summary,
              // v0.31：卡片核心字段写进 summary，保证 Excel 与对话口径一致
              card,
            });
            XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(summaryRows), "summary");

            // chart data sheets
            const usedSheetNames = new Set<string>(["data", "summary", "_provenance"]);
            chartSheetNames = [];
            for (const chart of chartResults) {
              const sheetName = uniqueSheetName(chart.name, usedSheetNames);
              XLSX.utils.book_append_sheet(
                workbook,
                XLSX.utils.aoa_to_sheet([
                  chart.result.columns.map((c) => c.name),
                  ...chart.result.rows.map((row) => row.map(toCellValue)),
                ]),
                sheetName,
              );
              chartSheetNames.push(sheetName);
            }

            if (prov) addProvenanceSheet(workbook, prov);
            exportedSheets = [...workbook.SheetNames];
            XLSX.writeFile(workbook, outputPath);
            rowCount = queryResult.rows.length;
          } else {
            await rt.engine!.exec(exportSql);

            // 获取行数
            const countSql = `SELECT COUNT(*) FROM (${sql}) AS _count_sub`;
            const countResult = await rt.engine!.query(countSql);
            rowCount = Number(countResult.rows[0]?.[0] ?? 0);

            const prov = await recordProvenance(rowCount);
            writeProvenanceSidecar(prov);
            provenanceId = prov?.id;
            // v0.31：流式导出（CSV/JSON/Parquet）拿不到结果集，
            // 卡片仍按口径/时间窗/检查项生成，只是没有预览行——不猜数据。
            answerCard = await buildCardForExport(undefined, prov);
          }

          // 获取文件大小
          let fileSize = 0;
          try {
            const stat = statSync(outputPath);
            fileSize = stat.size;
          } catch {
            fileSize = 0;
          }

          // v0.21 P0-4：xlsx 写出后校验字节上限，超限删除半成品并提示改用 CSV
          if (format === "xlsx" && rt.config.exportMaxBytes > 0 && fileSize > rt.config.exportMaxBytes) {
            try {
              unlinkSync(outputPath);
            } catch {
              // 删除失败不影响错误返回
            }
            return {
              content: [{
                type: "text",
                text:
                  `Error: XLSX file size ${formatFileSize(fileSize)} exceeds the limit ` +
                  `${formatFileSize(rt.config.exportMaxBytes)}. Use format:"csv" instead.`,
              }],
              details: {
                toolName: "export_result",
                error: "xlsx_size_limit_exceeded",
                fileSize,
                maxBytes: rt.config.exportMaxBytes,
              },
            };
          }

          const text = [
            `Exported ${rowCount} rows to ${outputPath}`,
            `File size: ${formatFileSize(fileSize)}`,
            caliberLine,
            provenanceId ? `🔍 provenance: ${provenanceId}` : "",
          ].filter(Boolean).join("\n");

          return {
            content: [{ type: "text", text }],
            details: {
              toolName: "export_result",
              sql,
              submittedSql: args.sql,
              outputPath,
              rowCount,
              fileSize,
              fileSizeFormatted: formatFileSize(fileSize),
              format,
              provenanceId,
              sheets: exportedSheets.length > 0 ? exportedSheets : undefined,
              chartSheets: chartSheetNames.length > 0 ? chartSheetNames : undefined,
              caliber: trust?.calibers[0]
                ? { kind: trust.calibers[0].kind, name: trust.calibers[0].name }
                : undefined,
              answerCard,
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

/** v0.23 W-9：summary sheet（口径/行数/SQL/provenance + 可选 notes） */
function buildSummarySheet(input: {
  generatedAt: string;
  caliber: string;
  sql: string;
  rowCount: number;
  columnCount: number;
  provenanceId?: string;
  notes?: string;
  /** v0.31：同一答案在 Excel 里也要能回答「口径/时间窗/数据源/检查项」 */
  card?: AnswerCard;
}): Array<Array<string | number>> {
  const rows: Array<Array<string | number>> = [
    ["field", "value"],
    ["generated_at", input.generatedAt],
    ["caliber", input.caliber || "none"],
    ["row_count", input.rowCount],
    ["column_count", input.columnCount],
    ["executed_sql", input.sql],
    ["provenance_id", input.provenanceId ?? ""],
  ];

  const card = input.card;
  if (card) {
    // 卡片存在的字段才写；推导不出的留空，不补默认值
    rows.push(["caliber_kind", card.caliber.kind]);
    rows.push(["caliber_name", card.caliber.name]);
    rows.push(["caliber_definition", card.caliber.definition]);
    if (card.caliber.granularity) rows.push(["granularity", card.caliber.granularity]);
    if (card.sample.unit) rows.push(["sample_unit", card.sample.unit]);
    if (card.window?.start || card.window?.end) {
      rows.push(["window_start", card.window.start ?? ""]);
      rows.push(["window_end", card.window.end ?? ""]);
    }
    if (card.window?.dataCutoff) rows.push(["data_cutoff", card.window.dataCutoff]);
    if (card.dataSources && card.dataSources.length > 0) {
      rows.push([
        "data_source",
        card.dataSources.map((s) => (s.label ? `${s.kind}:${s.label}` : s.kind)).join(", "),
      ]);
    }
    if (card.exclusions && card.exclusions.length > 0) {
      rows.push(["exclusions", card.exclusions.join("; ")]);
    }
    const problems = card.checks.filter((c) => c.status !== "pass");
    rows.push(["checks_status", problems.length === 0 ? "pass" : problems.map((c) => `${c.id}:${c.status}`).join(", ")]);
  }

  if (input.notes && input.notes.trim().length > 0) {
    rows.push([], ["notes"]);
    for (const line of input.notes.split(/\r?\n/)) rows.push([line]);
  }
  const caveats = input.card?.caveats;
  if (caveats && caveats.length > 0) {
    rows.push([], ["caveats"]);
    for (const line of caveats) rows.push([line]);
  }
  return rows;
}

/**
 * v0.23 W-9：Excel sheet 名消毒。
 *
 * Excel 限制：≤31 字符、不能含 []:*?/\、大小写不敏感且不可重名。
 */
function uniqueSheetName(raw: string, used: Set<string>): string {
  let base = raw.replace(/[\[\]:*?\/\\]/g, "_").replace(/^'+|'+$/g, "").trim();
  if (!base) base = "chart";
  base = base.slice(0, 31);
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate.toLowerCase())) {
    const tail = `_${suffix++}`;
    candidate = `${base.slice(0, 31 - tail.length)}${tail}`;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}
