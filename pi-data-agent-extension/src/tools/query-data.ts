/**
 * S2.3 query-data — SQL 查询（含安全检查 + 大结果处理 + 字典不确定性提示）
 *
 * 流程：SQL 安全检查 → 大结果处理 → 返回预览 + 总行数 + 落盘路径 + 不确定性警告
 * 关键：结果通过 details 元数据传递，content 只放摘要文本
 */

import type { ToolDefinition, AgentToolResult, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import type { ToolContext, ToolRegisterParams } from "./tool-context.js";
import { formatQueryResult } from "./tool-context.js";
import { executeWithRecovery, recoveryResultToToolResult } from "../error-recovery.js";
import { buildSemanticNoteFromRuntime, extractSqlTableNames } from "../hooks/l2-injection.js";
import { computeVerifiedFingerprint } from "../hooks/verified-queries.js";
import { normalizeSql } from "../utils/sql-normalizer.js";
import {
  listDefaultCalibers,
  formatDefaultCaliberNote,
  checkGranularity,
} from "../metrics/default-calibers.js";
import { knownAliasesOf } from "../dashboard/services/connection-config-store.js";
import { recordCaliberHits } from "../dashboard/services/caliber-center.js";
import {
  resolveAnalysisContext,
  runDeterministicChecks,
  ProvenanceStore,
  isTrustPipelineEnabled,
  buildAnswerCard,
  summarizeResult,
  type AnswerCard,
  type DeterministicCheck,
} from "../trust/index.js";

const QueryDataParams = Type.Object({
  sql: Type.String({
    description:
      "要执行的 SQL 查询语句（SELECT/DESCRIBE/SHOW）。字符串只允许标准单引号写法；" +
      "E'...' 转义字符串与 $$...$$ 会被安全层拒绝。",
  }),
  user_intent: Type.String({
    description: "用户原始自然语言问题，必须传入，不得为空。用于判断用户意图是否明确。如果用户是开放式分析请求（如'分析一下'、'看看数据'），应优先调用 ask_clarification，而不是直接 query_data。",
  }),
  assumptions: Type.Optional(Type.String({
    description: "模型生成 SQL 时的隐含假设说明，可选。用于追溯 SQL 与原始意图之间的差异。",
  })),
  table_name: Type.Optional(Type.String({
    description: "关联的表名（用于查询记忆匹配），可选",
  })),
  use_verified: Type.Optional(Type.Union([Type.Literal("auto"), Type.Literal("off")], {
    description:
      "已验证口径命中策略，默认 auto：命中且表结构未漂移时自动沿用已验证 SQL 并标注。" +
      "当用户本意是变更口径（如纠错场景）时传 off 跳过复用，随后用 verify_query(action=update) 更新口径。",
  })),
});

export function createQueryDataTool(params: ToolRegisterParams): ToolDefinition {
  return {
    name: "query_data",
    label: "Query Data",
    description:
      "Execute a read-only SQL query against loaded data. " +
      "Every call MUST include both `sql` and `user_intent`. " +
      "`user_intent` must contain the user's original natural language question. " +
      "For open-ended analysis requests (e.g., 'analyze these data', 'take a look'), prefer calling ask_clarification FIRST instead of query_data. " +
      "Large results are automatically truncated with a preview + CSV export path. " +
      "If columns with 'uncertain' status are used, a warning will be included. " +
      "Use table_name for query memory association.",
    parameters: QueryDataParams,
    execute: async (
      toolCallId: string,
      args: { sql: string; user_intent: string; assumptions?: string; table_name?: string; use_verified?: "auto" | "off" },
      signal: AbortSignal | undefined,
      onUpdate: ((partialResult: AgentToolResult<unknown>) => void) | undefined,
      ctx: ExtensionContext
    ): Promise<AgentToolResult<unknown>> => {
      const rt = params.getRuntime();
      if (!rt?.engine) {
        return {
          content: [{ type: "text", text: "Error: DuckDB engine not available." }],
          details: { toolName: "query_data", error: "engine not available" },
        };
      }

      // 0. user_intent 不能为空
      if (!args.user_intent || args.user_intent.trim().length === 0) {
        return {
          content: [{ type: "text", text: "Error: user_intent is required and cannot be empty. Please provide the user's original natural language question." }],
          details: { toolName: "query_data", error: "missing_user_intent" },
        };
      }

      // 0.5 v0.21 Trust Pipeline：统一口径解析（user > verified > default > dictionary > model）
      // 语义与旧 query_data 保持一致：命中 + 未漂移 + use_verified != off → 执行已验证 SQL；
      // 用户显式口径 / 漂移 / off → 不复用。任何来源失败都降级为模型口径，不阻断查询。
      const tableNames = args.table_name ? [args.table_name] : extractSqlTableNames(args.sql);
      let defaultCalibers: ReturnType<typeof listDefaultCalibers> = [];
      try {
        defaultCalibers = listDefaultCalibers(rt.config.projectConfigDir);
      } catch {
        defaultCalibers = [];
      }
      const dictionary = (() => {
        try {
          return new Map(rt.dataDictionary.getAllDictionaries().map((e) => [e.tableName, e]));
        } catch {
          return undefined;
        }
      })();

      const trust = await resolveAnalysisContext(
        { intent: args.user_intent, sql: args.sql, tables: tableNames, executedBy: "query_data" },
        {
          verifiedQueries: rt.verifiedQueries ?? null,
          defaultCalibers,
          dictionary,
          computeFingerprint: rt.engine
            ? (datasets) => computeVerifiedFingerprint((t) => rt.engine!.getSchema(t), datasets)
            : undefined,
          useVerified: args.use_verified !== "off",
        },
      );

      let executedSql = trust.sql;
      let verifiedNote = "";
      let verifiedHit: Record<string, unknown> | null = null;

      if (trust.verifiedMatch) {
        const entry = trust.verifiedMatch.entry;
        const badgeBase = `「${entry.question}」（${entry.id}｜${entry.verifiedAt} 由 ${entry.verifiedBy} 确认）`;

        if (trust.verifiedDecision === "drift") {
          verifiedNote = `⚠ 已验证口径命中但疑似过期：${badgeBase} 入库后表结构已变更，本次未复用。请复核后 verify_query(action=update) 刷新口径。\n\n`;
          verifiedHit = { id: entry.id, question: entry.question, score: trust.verifiedMatch.score, reused: false, drift: true };
        } else if (trust.verifiedDecision === "skipped") {
          verifiedNote = args.use_verified === "off"
            ? `ℹ️ 命中已验证口径 ${badgeBase}，本次 use_verified=off 未沿用（变更口径场景）。若口径已变更，请 verify_query(action=update) 更新。\n\n`
            : `ℹ️ 命中已验证口径 ${badgeBase}，用户已显式指定口径，本次未沿用。若口径已变更，请 verify_query(action=update) 更新。\n\n`;
          verifiedHit = {
            id: entry.id,
            question: entry.question,
            score: trust.verifiedMatch.score,
            reused: false,
            skipped: true,
            reason: args.use_verified === "off" ? "use_verified_off" : "explicit_override",
          };
        } else if (trust.verifiedDecision === "reused") {
          // 复用前过安全层（安全红线 3：命中资产不豁免检查）；
          // 归一化相同也执行已验证 SQL 规范形式，保证逐字节口径稳定（spec §3.3）
          const reuseCheck = rt.security.checkSql(entry.sql);
          if (reuseCheck.action !== "block") {
            rt.verifiedQueries?.recordHit(entry.id);
            const sameSql = normalizeSql(args.sql) === normalizeSql(entry.sql);
            executedSql = entry.sql;
            verifiedNote = sameSql
              ? `✅ 已验证口径：${badgeBase}，命中 ${entry.hitCount} 次。\n\n`
              : `✅ 已验证口径：${badgeBase}，命中 ${entry.hitCount} 次。` +
                `本次提交 SQL 与已验证口径不一致，已按已验证口径 SQL 执行。` +
                `若用户本意是变更口径，请先 verify_query(action=update) 更新口径，或本次 query_data 传 use_verified:"off"。\n\n`;
            verifiedHit = {
              id: entry.id,
              question: entry.question,
              score: trust.verifiedMatch.score,
              reused: true,
              substituted: !sameSql,
            };
          } else {
            executedSql = args.sql;
            trust.verifiedDecision = "blocked";
            trust.calibers = trust.calibers.map((c) =>
              c.kind === "verified" ? { ...c, stale: true } : c,
            );
            verifiedNote = `⚠ 已验证口径 ${entry.id} 的 SQL 未通过安全检查（${reuseCheck.reason}），本次未复用。\n\n`;
            verifiedHit = { id: entry.id, question: entry.question, score: trust.verifiedMatch.score, reused: false };
          }
        }
      }

      const trustEnabled = isTrustPipelineEnabled();
      let provenanceId: string | undefined;
      let deterministicChecks: DeterministicCheck[] = [];
      let answerCard: AnswerCard | undefined;
      const now = new Date();

      // 1. SQL 安全检查（对实际执行的 SQL）
      const sqlCheck = rt.security.checkSql(executedSql);
      if (sqlCheck.action === "block") {
        return {
          content: [{ type: "text", text: `Security blocked: ${sqlCheck.reason}` }],
          details: { toolName: "query_data", blocked: true, reason: sqlCheck.reason },
        };
      }

      // 2. v0.21 P0-6：强制只读。写操作统一走 transform_data，
      //    query_data 不再承担“可确认的写通道”，避免模型把临时表/DDL 塞进分析查询。
      if (!rt.security.isReadOnly(executedSql)) {
        return {
          content: [{
            type: "text",
            text:
              "Security blocked: query_data is read-only. " +
              "Use transform_data for INSERT/UPDATE/DELETE/DDL.",
          }],
          details: {
            toolName: "query_data",
            blocked: true,
            reason: "write_sql_in_query_data",
          },
        };
      }

      // 3. 执行查询（带错误恢复）
      const autoConfirmedWrite = false;
      const recovery = await executeWithRecovery(
        async () => {
          const result = await rt.engine!.executeQueryWithLimit(executedSql, rt.config.localQueryTimeoutMs);
          const text = formatQueryResult(result);

          // 4. 字典口径提示 + 不确定性警告
          let dictWarning = "";
          let dictStatus: string | null = null;
          const uncertaintyWarnings: string[] = [];
          const involvedColumns: Array<{ name: string; inferredMeaning: string; userMeaning?: string; status: string }> = [];

          if (args.table_name) {
            const dict = rt.dataDictionary.getDictionary(args.table_name);
            dictStatus = dict?.status ?? null;

            if (dict && dict.columns.length > 0) {
              const sqlLower = args.sql.toLowerCase();

              // 收集涉及的列信息（含 userMeaning 优先）
              for (const col of dict.columns) {
                if (sqlLower.includes(col.name.toLowerCase())) {
                  involvedColumns.push({
                    name: col.name,
                    inferredMeaning: col.inferredMeaning,
                    userMeaning: col.userMeaning,
                    status: col.status,
                  });

                  // uncertain 字段 → 添加不确定性警告
                  if (col.status === "uncertain") {
                    uncertaintyWarnings.push(
                      `字段 "${col.name}" 语义未确认（标记为不确定），当前推断含义：${col.inferredMeaning}。分析结果可能不准确。`
                    );
                  }
                }
              }

              // AI-guessed 状态的常规提示
              if (dict.status === "ai-guessed" && involvedColumns.length > 0) {
                const colLines = involvedColumns
                  .map((c) => {
                    const meaning = c.userMeaning ?? c.inferredMeaning;
                    const statusTag = c.status === "user-corrected" ? "[已修正]" : "[AI推断]";
                    return `  - ${c.name}: ${meaning} ${statusTag}`;
                  })
                  .join("\n");
                dictWarning =
                  `\n\n⚠ Dictionary status: ai-guessed (not yet confirmed)\n` +
                  `Field semantics below are AI-inferred. Run describe_data to review.\n` +
                  `Involved columns in this query:\n${colLines}`;
              }

              // 如果有 user-corrected 字段被使用，展示确认信息
              const correctedCols = involvedColumns.filter((c) => c.status === "user-corrected");
              if (correctedCols.length > 0 && dict.status !== "ai-guessed") {
                const correctedLines = correctedCols
                  .map((c) => `  - ${c.name}: ${c.userMeaning} (原: ${c.inferredMeaning})`)
                  .join("\n");
                dictWarning +=
                  `\n\n✏️ Using user-corrected semantics:\n${correctedLines}`;
              }
            }
          }

          // 5. 记录成功查询到 query memory
          if (rt.queryMemory) {
            const datasetFingerprint = rt.queryMemory.getCurrentDatasetFingerprint() ?? "";
            rt.queryMemory.recordQuery({
              naturalLanguageQuery: args.user_intent,
              sql: executedSql,
              datasetFingerprint,
              resultSummary: `Rows: ${result.totalRowCount}, Columns: ${result.columns.length}`,
            });
          }

          // 5.5 v0.13 L2-2: 语义附注（执行成功后拼接在结果前；表卡片 / 指标口径 / uncertain 警示）
          // 键内嵌表 fingerprint：结构变化自动重投递；注入失败静默，不影响查询结果
          let l2Note = "";
          if (rt.config.l2InjectionEnabled && rt.l2State) {
            try {
              const note = await buildSemanticNoteFromRuntime(rt, args.sql, args.user_intent);
              if (note) {
                for (const key of note.keys) rt.l2State!.mark(key);
                l2Note = note.text;
              }
            } catch {
              // 语义附注是尽力而为的提醒，任何失败都不阻断查询
            }
          }

          // 5.6 v0.16 DC-2/DC-3: 默认口径标注 + 粒度校验（来自 Trust 解析结果）
          // 优先级链（D-4）：用户显式口径 > 已验证口径 > 默认口径 > 模型自定；
          // 命中已验证口径并复用时不叠加默认口径标注；粒度警示只提示不拦截
          let caliberNote = "";
          let granularityWarningText = "";
          let defaultCaliberHits: Array<{ id: string; name: string; granularity: string }> | undefined;
          let granularityWarning: string | undefined;
          if (!verifiedHit?.reused && trust.defaultMatches.length > 0) {
            try {
              const matched = trust.defaultMatches;
              defaultCaliberHits = matched.map((m) => ({
                id: m.id,
                name: m.name,
                granularity: m.granularity ?? "per-row",
              }));
              caliberNote = formatDefaultCaliberNote(matched, {
                userOverride: trust.explicitOverride,
              });
              const warn = checkGranularity(matched[0], args.user_intent, executedSql);
              if (warn) {
                granularityWarning = warn.message;
                granularityWarningText = `\n\n${warn.message}`;
              }
            } catch {
              // 默认口径标注是尽力而为的提示，失败不阻断查询
            }
          }

          // 6. Trust Pipeline：确定性检查 + provenance（失败不影响查询结果）
          if (trustEnabled) {
            try {
              deterministicChecks = await runDeterministicChecks({
                context: trust,
                result,
                lookupMaxTime: async (table, column) => {
                  const quotePart = (name: string) => `"${name.replace(/"/g, '""')}"`;
                  const tableRef = table.split(".").map(quotePart).join(".");
                  const r = await rt.engine!.query(
                    `SELECT MAX(${quotePart(column)}) FROM ${tableRef}`,
                    5_000,
                  );
                  const value = r.rows[0]?.[0];
                  return value == null ? null : String(value);
                },
              });
              const provenance = new ProvenanceStore(rt.config.projectConfigDir).record({
                executedBy: "query_data",
                intent: args.user_intent,
                sql: executedSql,
                tables: trust.tables,
                datasetFingerprint: rt.queryMemory?.getCurrentDatasetFingerprint() || undefined,
                calibers: trust.calibers,
                checks: deterministicChecks,
                rowCount: result.totalRowCount,
                durationMs: result.executionTimeMs,
                // v0.31 AC-1：结果摘要供影响面回放比对（旧记录无此字段，不回填）
                resultSummary: summarizeResult(result),
              });
              provenanceId = provenance.id;

              // v0.33 KC-1：默认口径实际参与了解读 → 记一次命中。
              // 放在 provenance 成功之后（代表"这次答案真用上了该口径"），且整段失败静默：
              // 统计是旁路信息，绝不能让一次计数失败影响查询。
              if (trust.defaultMatches.length > 0) {
                try {
                  recordCaliberHits(
                    rt.config.projectConfigDir,
                    trust.defaultMatches.map((m) => m.id),
                    now,
                  );
                } catch {
                  // 忽略
                }
              }

              // v0.31 AC-2：卡片在这里组装，与其他出口共用同一个构造器。
              // 任何异常都只让卡片缺席，不影响本次查询结果。
              try {
                answerCard = buildAnswerCard({
                  context: trust,
                  sql: executedSql,
                  question: args.user_intent,
                  result,
                  checks: deterministicChecks,
                  outlet: "query_data",
                  provenanceId,
                  knownAliases: knownAliasesOf(rt.config.projectConfigDir),
                  assumptions: args.assumptions ? [args.assumptions] : undefined,
                  caveats: uncertaintyWarnings,
                  now,
                });
              } catch {
                // 卡片是展示增强，构造失败不影响查询
              }
            } catch {
              // provenance 是审计增强，写入失败不得让成功的查询变成失败
            }
          }

          // 7. 组装不确定性警告文本
          let uncertaintyText = "";
          if (uncertaintyWarnings.length > 0) {
            uncertaintyText =
              `\n\n⚠️ 不确定性警告：\n` +
              uncertaintyWarnings.map((w) => `  • ${w}`).join("\n") +
              `\n\n建议：运行 describe_data("${args.table_name}") 确认字段含义后再分析。`;
          }

          const provenanceLine = provenanceId ? `\n\n🔍 provenance: ${provenanceId}` : "";
          const resultText =
            verifiedNote + caliberNote + granularityWarningText + text + dictWarning + uncertaintyText + provenanceLine;
          return {
            content: [{ type: "text", text: l2Note ? `${l2Note}\n\n${resultText}` : resultText }],
            details: {
              toolName: "query_data",
              sql: executedSql,
              submittedSql: args.sql,
              userIntent: args.user_intent,
              assumptions: args.assumptions ?? null,
              verified: verifiedHit,
              defaultCaliber: defaultCaliberHits,
              granularityWarning,
              autoConfirmedWrite,
              l2NoteProvided: l2Note.length > 0,
              totalRowCount: result.totalRowCount,
              returnedRowCount: result.returnedRowCount,
              truncated: result.truncated,
              csvPath: result.csvPath,
              executionTimeMs: result.executionTimeMs,
              columns: result.columns.map((c) => ({ name: c.name, type: c.type })),
              associatedTable: args.table_name ?? null,
              dictionaryStatus: dictStatus,
              dictWarningProvided: dictWarning.length > 0,
              uncertaintyWarnings: uncertaintyWarnings.length > 0 ? uncertaintyWarnings : undefined,
              involvedColumns: involvedColumns.length > 0 ? involvedColumns : undefined,
              provenanceId,
              deterministicChecks: deterministicChecks.length > 0 ? deterministicChecks : undefined,
              // v0.31 AC-2：答案卡由代码生成，模型无权修改；前端与报告都读这个字段
              answerCard,
            },
          };
        },
        {},
        {
          sql: executedSql,
          tableName: args.table_name,
          engine: rt.engine,
          toolName: "query_data",
        },
        onUpdate ? (msg: string) => onUpdate({ content: [{ type: "text", text: msg }], details: { recoveryUpdate: true } }) : undefined
      );

      // 6. 失败时记录到 failed query store（不影响主结果返回）
      if (!recovery.result && recovery.error && rt.queryMemory) {
        rt.queryMemory.recordFailedQuery({
          naturalLanguageQuery: args.user_intent,
          sql: executedSql,
          errorMessage: recovery.error,
        });
      }

      return recoveryResultToToolResult(recovery, "query_data");
    },
  };
}
