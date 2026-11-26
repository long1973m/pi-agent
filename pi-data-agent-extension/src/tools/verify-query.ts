/**
 * v0.15 VQ-3 — verify_query：已验证查询（知识层）管理工具
 *
 * 动作：
 * - confirm: 显式确认晋升（= 知识层入库的唯一入口，spec 安全红线 2，一次确认无需二次弹窗）
 * - update: 口径变更后更新已验证条目（含纠错后重确认）
 * - revoke: 撤销（需确认门；知识层唯一的"删除"方式）
 * - list: 只读清单（已验证 + 推荐待验证，VQ-5）
 */

import type { ToolDefinition, AgentToolResult, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import type { ToolRegisterParams } from "./tool-context.js";
import { computeVerifiedFingerprint } from "../hooks/verified-queries.js";
import { extractSqlTableNames } from "../hooks/l2-injection.js";

const VerifyQueryParams = Type.Object({
  action: Type.String({
    description: "操作类型：confirm | update | revoke | list",
    enum: ["confirm", "update", "revoke", "list"],
  }),
  question: Type.Optional(Type.String({
    description: "规范问法（confirm 必填；update 可选）",
  })),
  sql: Type.Optional(Type.String({
    description: "已验证 SQL，仅允许 SELECT/WITH/SHOW/DESCRIBE/EXPLAIN（confirm 必填；update 可选）",
  })),
  id: Type.Optional(Type.String({
    description: "已验证条目 ID（update / revoke 必填）",
  })),
  question_variants: Type.Optional(Type.Array(Type.String(), {
    description: "同义问法改写（提高命中率），可选",
  })),
  metric_ids: Type.Optional(Type.Array(Type.String(), {
    description: "关联指标口径 ID，可选",
  })),
  note: Type.Optional(Type.String({
    description: "口径备注（如'付费=支付成功时间'），会随开场摘要展示",
  })),
  verified_by: Type.Optional(Type.String({
    description: "署名，默认 user",
  })),
});

export function createVerifyQueryTool(params: ToolRegisterParams): ToolDefinition {
  return {
    name: "verify_query",
    label: "Verify Query",
    description:
      "Manage verified queries (knowledge-layer caliber assets). " +
      "'confirm' promotes a question→SQL pair to a verified caliber (the ONLY way into the knowledge layer — " +
      "call it ONCE when the user confirms/establishs a caliber, e.g. says '就按这个口径/记住这个口径'; no extra dialog). " +
      "'update' changes an existing verified entry (use after the user corrects a caliber — " +
      "run the corrected query with use_verified:'off' first, then update here). " +
      "'revoke' removes a verified entry (confirmation required). " +
      "'list' shows verified entries plus promotion candidates from query memory (corrected or frequently used). " +
      "Verified SQL must be read-only; future matching queries automatically reuse it and are labeled.",
    parameters: VerifyQueryParams,
    execute: async (
      toolCallId: string,
      args: {
        action: "confirm" | "update" | "revoke" | "list";
        question?: string;
        sql?: string;
        id?: string;
        question_variants?: string[];
        metric_ids?: string[];
        note?: string;
        verified_by?: string;
      },
      signal: AbortSignal | undefined,
      onUpdate: ((partialResult: AgentToolResult<unknown>) => void) | undefined,
      ctx: ExtensionContext
    ): Promise<AgentToolResult<unknown>> => {
      const rt = params.getRuntime();
      const vq = rt?.verifiedQueries;
      if (!rt || !vq) {
        return {
          content: [{ type: "text", text: "Error: verified queries manager not available." }],
          details: { toolName: "verify_query", error: "verifiedQueries not available" },
        };
      }

      try {
        switch (args.action) {
          case "confirm": {
            const question = args.question?.trim();
            const sql = args.sql?.trim();
            if (!question || !sql) {
              return {
                content: [{ type: "text", text: "Error: confirm 需要 question 与 sql。" }],
                details: { toolName: "verify_query", error: "missing_question_or_sql", action: "confirm" },
              };
            }
            const datasets = extractSqlTableNames(sql);
            const fingerprint = rt.engine
              ? await computeVerifiedFingerprint((t) => rt.engine!.getSchema(t), datasets)
              : null;

            const res = vq.confirm({
              question,
              sql,
              questionVariants: args.question_variants,
              datasets,
              schemaFingerprint: fingerprint,
              metricIds: args.metric_ids,
              verifiedBy: args.verified_by,
              note: args.note,
            });
            if (!res.ok) {
              return {
                content: [{ type: "text", text: `❌ 晋升失败：${res.error}` }],
                details: { toolName: "verify_query", error: res.error, action: "confirm" },
              };
            }
            return {
              content: [
                {
                  type: "text",
                  text:
                    `✅ 已${res.updated ? "更新" : "晋升为"}已验证口径（${res.id}）：「${question}」\n` +
                    `后续同类问题将自动沿用该 SQL 并标注「已验证口径」。` +
                    (args.note ? `\n备注：${args.note}` : ""),
                },
              ],
              details: {
                toolName: "verify_query",
                action: "confirm",
                id: res.id,
                updated: res.updated,
                datasets,
                persisted: true,
              },
            };
          }

          case "update": {
            if (!args.id) {
              return {
                content: [{ type: "text", text: "Error: update 需要 id。" }],
                details: { toolName: "verify_query", error: "missing_id", action: "update" },
              };
            }
            let fingerprint: string | null | undefined;
            if (args.sql) {
              const datasets = extractSqlTableNames(args.sql);
              fingerprint = rt.engine
                ? await computeVerifiedFingerprint((t) => rt.engine!.getSchema(t), datasets)
                : null;
            }
            const res = vq.update(args.id, {
              question: args.question,
              questionVariants: args.question_variants,
              sql: args.sql,
              metricIds: args.metric_ids,
              note: args.note,
              schemaFingerprint: fingerprint,
              verifiedBy: args.verified_by,
            });
            if (!res.ok) {
              return {
                content: [{ type: "text", text: `❌ 更新失败：${res.error}` }],
                details: { toolName: "verify_query", error: res.error, action: "update" },
              };
            }
            return {
              content: [{ type: "text", text: `✏️ 已更新已验证口径（${args.id}）。` }],
              details: { toolName: "verify_query", action: "update", id: args.id, persisted: true },
            };
          }

          case "revoke": {
            if (!args.id) {
              return {
                content: [{ type: "text", text: "Error: revoke 需要 id。" }],
                details: { toolName: "verify_query", error: "missing_id", action: "revoke" },
              };
            }
            // 撤销确认门（spec §3.2）：有 UI 弹确认；无 UI 时该动作来自用户显式指令，直接执行
            // v0.30：用 ctx.hasUI —— headless 下 ctx.ui 依然存在（no-op），`if (ctx.ui)` 恒真。
            if (ctx.hasUI) {
              const confirmed = await ctx.ui.confirm("Verify Query", `确认撤销已验证口径 ${args.id}？撤销后同类问题不再自动沿用。`, {
                timeout: 30000,
              });
              if (!confirmed) {
                return {
                  content: [{ type: "text", text: "Operation cancelled by user." }],
                  details: { toolName: "verify_query", cancelled: true, action: "revoke" },
                };
              }
            }
            const ok = vq.revoke(args.id);
            return {
              content: [
                {
                  type: "text",
                  text: ok ? `🗑 已撤销已验证口径（${args.id}）。` : `Error: 已验证条目不存在: ${args.id}`,
                },
              ],
              details: { toolName: "verify_query", action: "revoke", id: args.id, ok, persisted: ok },
            };
          }

          case "list": {
            const verified = vq.list();
            const verifiedSqlSet = new Set(verified.map((e) => e.sql));
            const memoryEntries = rt.queryMemory?.getMemory().entries ?? [];

            // VQ-5 晋升推荐：corrected 纠错候选 + 高频（useCount ≥ 3）未晋升条目
            const candidates = memoryEntries
              .filter((e) => !verifiedSqlSet.has(e.sql))
              .filter((e) => e.corrected === true || e.useCount >= 3)
              .sort((a, b) => Number(b.corrected ?? false) - Number(a.corrected ?? false) || b.useCount - a.useCount)
              .slice(0, 10);

            const verifiedText =
              verified.length === 0
                ? "（暂无已验证口径）"
                : verified
                    .map(
                      (e) =>
                        `- [${e.enabled ? "启用" : "停用"}] ${e.id} 「${e.question}」` +
                        `｜命中 ${e.hitCount} 次｜${e.verifiedAt.slice(0, 10)} 由 ${e.verifiedBy} 确认` +
                        (e.note ? `｜${e.note}` : "")
                    )
                    .join("\n");

            const candidateText =
              candidates.length === 0
                ? "（无）"
                : candidates
                    .map(
                      (e) =>
                        `- ${e.corrected ? "[纠错候选]" : "[高频]"} 「${e.naturalLanguageQuery}」` +
                        `｜使用 ${e.useCount} 次${e.previousSql ? "｜已修正过口径" : ""}\n  SQL: ${e.sql}`
                    )
                    .join("\n");

            return {
              content: [
                {
                  type: "text",
                  text:
                    `## 已验证口径（${verified.length} 条）\n${verifiedText}\n\n` +
                    `## 推荐待验证（确认后晋升，可用 verify_query(action=confirm)）\n${candidateText}`,
                },
              ],
              details: {
                toolName: "verify_query",
                action: "list",
                verified: verified.map((e) => ({
                  id: e.id,
                  question: e.question,
                  enabled: e.enabled,
                  hitCount: e.hitCount,
                  verifiedAt: e.verifiedAt,
                  verifiedBy: e.verifiedBy,
                })),
                candidates: candidates.map((e) => ({
                  id: e.id,
                  question: e.naturalLanguageQuery,
                  sql: e.sql,
                  useCount: e.useCount,
                  corrected: e.corrected ?? false,
                })),
              },
            };
          }

          default:
            return {
              content: [{ type: "text", text: `Error: Unknown action '${args.action}'. Supported: confirm, update, revoke, list.` }],
              details: { toolName: "verify_query", error: "unknown_action", action: args.action },
            };
        }
      } catch (err) {
        return {
          content: [{ type: "text", text: `Error managing verified queries: ${err}` }],
          details: { toolName: "verify_query", error: String(err) },
        };
      }
    },
  };
}
