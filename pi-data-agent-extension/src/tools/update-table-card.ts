/**
 * v0.35 — update_table_card 工具（表卡片写入通道）
 *
 * 背景：get_table_card 只读，此前 18 个工具里没有任何写表卡片的通道，
 * 模型面对"把表卡片写好"的请求时是能力真空（load_data 的自动起草钩子
 * 自 v0.10.1 起不再传入）。本工具补上表级语义卡片（用途/边界/时机）的写入端。
 *
 * 两条红线：
 * 1. 状态一律写 "ai-drafted"，绝不写 "user-confirmed"——确认权只在 Dashboard。
 * 2. 已确认卡片默认拒绝覆盖，需显式传 overwrite_confirmed: true。
 */

import type { ToolDefinition, AgentToolResult, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import type { ToolRegisterParams } from "./tool-context.js";
import type { TableCardUpdate } from "../table-cards/store.js";
import { computeTableSchemaFingerprint } from "../table-cards/store.js";

const UpdateTableCardParams = Type.Object({
  table_name: Type.String({ description: "要写入卡片的表名" }),
  summary: Type.Optional(Type.String({ description: "一句话：这是什么表" })),
  suitableFor: Type.Optional(Type.Array(Type.String(), { description: "适合什么（分析场景/问题类型）" })),
  boundaries: Type.Optional(Type.Array(Type.String(), { description: "边界/已知坑（不含什么、时间范围等）" })),
  whenToUse: Type.Optional(Type.Array(Type.String(), { description: "什么时候需要来找它（触发词/场景）" })),
  tags: Type.Optional(Type.Array(Type.String(), { description: "分类标签（导航分组用）" })),
  overwrite_confirmed: Type.Optional(
    Type.Boolean({ description: "已由用户确认的卡片是否允许覆盖（默认 false，会拒绝写入）" }),
  ),
});

export function createUpdateTableCardTool(params: ToolRegisterParams): ToolDefinition {
  return {
    name: "update_table_card",
    label: "Update Table Card",
    description:
      "Write the semantic knowledge card for one table: its purpose (summary), suitable analyses, " +
      "boundaries/pitfalls, when to use it, and tags. Cards written by the agent are AI-drafted and " +
      "require user confirmation in the Dashboard; never claim a card is confirmed. " +
      "Use this when the user explicitly asks you to write, fill in, or update a table's card. " +
      "Do not invent card content — only write what you have actually learned about the table " +
      "(call get_table_card and/or describe_data first if needed).",
    parameters: UpdateTableCardParams,
    execute: async (
      _toolCallId: string,
      args: {
        table_name: string;
        summary?: string;
        suitableFor?: string[];
        boundaries?: string[];
        whenToUse?: string[];
        tags?: string[];
        overwrite_confirmed?: boolean;
      },
      _signal: AbortSignal | undefined,
      _onUpdate: ((partialResult: AgentToolResult<unknown>) => void) | undefined,
      _ctx: ExtensionContext
    ): Promise<AgentToolResult<unknown>> => {
      const rt = params.getRuntime();
      if (!rt?.engine || !rt.tableCards) {
        return {
          content: [{ type: "text", text: "Error: DuckDB engine or table card store not available." }],
          details: { toolName: "update_table_card", error: "runtime not available" },
        };
      }

      const engine = rt.engine;
      const store = rt.tableCards;
      const tableName = args.table_name.trim();

      // 表必须存在（不存在时返回可用错误 + 当前可用表清单）
      let tables: string[];
      try {
        tables = await engine.getTables();
      } catch (err) {
        return {
          content: [{ type: "text", text: `Error listing tables: ${err}` }],
          details: { toolName: "update_table_card", error: String(err) },
        };
      }
      if (!tables.includes(tableName)) {
        return {
          content: [{
            type: "text",
            text: `Table "${tableName}" not found. Available tables:\n${tables.map((t) => `- ${t}`).join("\n") || "(none)"}`,
          }],
          details: { toolName: "update_table_card", error: "table_not_found", availableTables: tables },
        };
      }

      // 至少要有一个内容字段，防止空调用
      const update: TableCardUpdate = {};
      if (args.summary !== undefined) update.summary = args.summary;
      if (args.suitableFor !== undefined) update.suitableFor = args.suitableFor;
      if (args.boundaries !== undefined) update.boundaries = args.boundaries;
      if (args.whenToUse !== undefined) update.whenToUse = args.whenToUse;
      if (args.tags !== undefined) update.tags = args.tags;

      const fieldsWritten = Object.keys(update);
      if (fieldsWritten.length === 0) {
        return {
          content: [{
            type: "text",
            text: "Error: nothing to write. Provide at least one of summary / suitableFor / boundaries / whenToUse / tags.",
          }],
          details: { toolName: "update_table_card", error: "no_content" },
        };
      }

      // 保护已确认卡片：用户确认过的内容不允许被 Agent 静默覆盖
      const existing = store.get(tableName);
      if (existing && existing.status === "user-confirmed" && args.overwrite_confirmed !== true) {
        return {
          content: [{
            type: "text",
            text:
              `表卡片「${tableName}」已由用户确认，拒绝覆盖。` +
              "如确需覆盖，请传 overwrite_confirmed: true（覆盖后状态会降级为 AI 起草，需重新确认）。",
          }],
          details: { toolName: "update_table_card", tableName, error: "card_confirmed", status: existing.status },
        };
      }

      // fingerprint 用当前 schema 实时计算（Agent 是基于当前结构写的内容）
      let fingerprint: string;
      try {
        const columns = await engine.getSchema(tableName);
        fingerprint = computeTableSchemaFingerprint(tableName, columns);
      } catch (err) {
        return {
          content: [{ type: "text", text: `Error reading schema for "${tableName}": ${err}` }],
          details: { toolName: "update_table_card", tableName, error: String(err) },
        };
      }

      try {
        store.putFromAgent(tableName, update, fingerprint);
      } catch (err) {
        return {
          content: [{ type: "text", text: `Failed to write table card for "${tableName}": ${err}` }],
          details: { toolName: "update_table_card", tableName, error: String(err) },
        };
      }

      const card = store.get(tableName);

      const lines = [`✅ 已写入表卡片「${tableName}」（AI 起草，待确认）：`];
      if (update.summary !== undefined) lines.push(`- summary: ${update.summary}`);
      const counts: string[] = [];
      if (update.suitableFor !== undefined) counts.push(`适合场景 ${card?.suitableFor.length ?? update.suitableFor.length} 条`);
      if (update.boundaries !== undefined) counts.push(`边界与坑 ${card?.boundaries.length ?? update.boundaries.length} 条`);
      if (update.whenToUse !== undefined) counts.push(`何时使用 ${card?.whenToUse.length ?? update.whenToUse.length} 条`);
      if (update.tags !== undefined) counts.push(`标签 ${card?.tags.length ?? update.tags.length} 个`);
      if (counts.length > 0) lines.push(`- ${counts.join(" / ")}`);
      lines.push("请在 Dashboard「数据 > 表卡片」确认后生效（确认前 Agent 侧仍视为未确认）。");

      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: {
          toolName: "update_table_card",
          tableName,
          fieldsWritten,
          status: "ai-drafted" as const,
        },
      };
    },
  };
}
