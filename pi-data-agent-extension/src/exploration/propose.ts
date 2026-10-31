/**
 * v0.20 — 看板提议（LLM）
 *
 * 一次调用产出 6–8 张卡的原型（JSON）。解析失败重试一次；
 * 结果只是「提议」，必须再过 validateCard 才能落盘。
 */

import type { CardType, ProposedCard } from "./types.js";
import { buildSchemaDigest } from "./schema.js";
import type { ExplorationTable } from "./types.js";

/** LLM 调用函数（与表卡片起草同签名） */
type CallLLMFn = (prompt: string, systemPrompt?: string) => Promise<string>;

/** 单次最多卡片数 */
export const MAX_CARDS = 8;

const CARD_TYPES: CardType[] = ["kpi", "line", "bar", "pie", "scatter", "table"];

const SYSTEM_PROMPT = `You are a senior BI analyst building a compact "judgment dashboard" for a dataset.

Rules:
1. Only use tables and columns present in the provided schema digest. Never invent names.
2. Every card is ONE SELECT query in DuckDB SQL. No ATTACH/INSTALL/COPY, no semicolons, no writes.
3. Aggregate in SQL and alias the aggregated column (e.g. SUM(amount) AS total_amount). The x/y fields must match result column aliases exactly.
4. Trend cards (type=line) must use a column whose role is "time" as x.
5. bar/pie cards must use a column whose role is "dimension" (low-cardinality category) as x, and a numeric measure as y.
6. KPI cards must return exactly one row and one numeric value (e.g. SELECT COUNT(*) AS orders FROM ...).
7. scatter cards need two numeric columns.
8. Produce 6-8 cards: at least 1 kpi, 1 line trend, 1 bar/pie distribution or ranking, plus 1-2 table cards for detail.
9. rationale: one short sentence in Chinese explaining why this card matters for the business.
10. title: Chinese, <= 30 characters.
11. Use LIMIT in the SQL when the card is a ranking (type=bar/table), e.g. ORDER BY total DESC LIMIT 10.

Return ONLY a JSON object with this shape:
{"cards":[{"title":"...","rationale":"...","type":"kpi|line|bar|pie|scatter|table","sql":"...","x":"...","y":"...","unit":"..."}]}

Omit x/y/unit when they do not apply (kpi cards may omit x and y when the result has a single column).`;

/** 解析 LLM 输出中的 JSON 对象（容忍 ```json 包裹与前后说明文字） */
function extractJsonObject(raw: string): Record<string, unknown> | null {
  const text = raw.trim();

  const candidates: string[] = [];
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) candidates.push(fenced[1]);
  candidates.push(text);

  for (const candidate of candidates) {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start === -1 || end === -1 || end <= start) continue;
    try {
      const parsed = JSON.parse(candidate.slice(start, end + 1));
      if (parsed && typeof parsed === "object") return parsed as Record<string, unknown>;
    } catch {
      // 尝试下一个候选
    }
  }
  return null;
}

function normalizeCard(raw: unknown): ProposedCard | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Record<string, unknown>;
  const title = typeof item.title === "string" ? item.title.trim() : "";
  const rationale = typeof item.rationale === "string" ? item.rationale.trim() : "";
  const sql = typeof item.sql === "string" ? item.sql.trim() : "";
  const type = typeof item.type === "string" ? item.type.toLowerCase() : "";
  if (!title || !rationale || !sql) return null;
  if (!CARD_TYPES.includes(type as CardType)) return null;

  return {
    title,
    rationale,
    type: type as CardType,
    sql,
    x: typeof item.x === "string" && item.x.trim() ? item.x.trim() : undefined,
    y: typeof item.y === "string" && item.y.trim() ? item.y.trim() : undefined,
    unit: typeof item.unit === "string" && item.unit.trim() ? item.unit.trim().slice(0, 12) : undefined,
  };
}

export function buildProposalPrompt(tables: ExplorationTable[], contextText?: string): string {
  const parts = [
    `Dataset schema (roles are inferred: key/time/measure/dimension/unknown):`,
    buildSchemaDigest(tables),
  ];
  if (contextText && contextText.trim()) {
    parts.push("Existing project knowledge (may help naming and metric choices):", contextText.trim());
  }
  return parts.join("\n\n");
}

/**
 * 调用 LLM 生成提案。两次解析都失败返回错误（由服务层转为 status=error）。
 */
export async function proposeCards(
  tables: ExplorationTable[],
  callLLM: CallLLMFn,
  contextText?: string,
): Promise<{ cards: ProposedCard[] } | { error: string }> {
  const prompt = buildProposalPrompt(tables, contextText);

  for (let attempt = 0; attempt < 2; attempt++) {
    let raw: string;
    try {
      raw = await callLLM(prompt, SYSTEM_PROMPT);
    } catch (err) {
      return { error: `模型调用失败: ${err instanceof Error ? err.message : String(err)}` };
    }

    const parsed = extractJsonObject(raw);
    if (!parsed || !Array.isArray(parsed.cards)) continue;

    const cards = parsed.cards
      .map(normalizeCard)
      .filter((card): card is ProposedCard => card !== null)
      .slice(0, MAX_CARDS);
    if (cards.length === 0) continue;

    return { cards };
  }

  return { error: "模型输出无法解析为看板 JSON（已重试一次）" };
}
