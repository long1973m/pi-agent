/**
 * v0.34 MP-1 — 图表快照构造（纯函数）
 *
 * 一句话：把一次查询结果压成节点缩略图要用的最小数据，顺带把 PII 抹掉、行数与体积封顶。
 *
 * 三条约束：
 * 1. **纯函数**：不碰引擎、不碰文件、不调 LLM，输入同样数据永远得到同样输出。
 * 2. **确定性推断**：图表类型只按「结果形状」查表（见 spec §4.2），不猜语义。
 * 3. **不拖慢钉入**：任何一步失败都返回 undefined，让调用方回退 preview 或直接不存图。
 *
 * 脱敏与 digest 都复用既有实现：
 * - `maskPII`（src/pii-guard.ts）做单元格脱敏；
 * - `canonicalResultRows`（src/trust/answer-card.ts）做与 provenance 完全一致的规范化，
 *   这样 captured 快照的 digest 校验才真的等价。
 */

import { createHash } from "node:crypto";

import { maskPII } from "../pii-guard.js";
import { canonicalResultRows } from "../trust/answer-card.js";
import type { AnswerCard } from "../trust/answer-card.js";
import type { MapNodeVisual } from "./types.js";

/** 单节点图表最多保留的行数 */
export const MAX_VISUAL_ROWS = 200;

/** 单节点图表最多保留的列数 */
export const MAX_VISUAL_COLUMNS = 50;

/** 单节点图表序列化上限（字节） */
export const MAX_VISUAL_BYTES = 256 * 1024;

/** 时间列类型（DuckDB 大写类型名） */
const TIME_TYPE_RE = /^(DATE|TIMESTAMP|DATETIME|TIME)/i;

/** 时间列列名特征 */
const TIME_NAME_RE = /date|time|day|month|year/i;

/** 数值类型（DuckDB 大写类型名） */
const NUMERIC_TYPE_RE = /^(TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT|UTINYINT|USMALLINT|UINTEGER|UBIGINT|FLOAT|REAL|DOUBLE|DECIMAL|NUMERIC)/i;

/** 图表类型的中文字面量不在本模块（前端负责渲染），这里只推断形状 */
export type ChartShape = MapNodeVisual["chartType"];

interface ColumnLike {
  name: string;
  type?: string;
}

/** 列是否像时间列：类型优先，其次看列名 */
function isTimeColumn(column: ColumnLike): boolean {
  if (column.type && TIME_TYPE_RE.test(column.type)) return true;
  return TIME_NAME_RE.test(column.name);
}

/** 列是否像数值列：有声明类型就以类型为准；没有类型才看样本值 */
function isNumericColumn(column: ColumnLike, rows: unknown[][], index: number): boolean {
  if (column.type) return NUMERIC_TYPE_RE.test(column.type);
  const sample = rows
    .slice(0, 20)
    .map((row) => row[index])
    .filter((value) => value !== null && value !== undefined);
  if (sample.length === 0) return false;
  return sample.every((value) => typeof value === "number" && Number.isFinite(value));
}

/**
 * 按 spec §4.2 的形状表推断图表类型，**严格按表的顺序匹配**：
 *
 * | 结果形状 | 推断 |
 * |---|---|
 * | 1 行 1 列 | kpi |
 * | 时间列 + 1 个数值列 | line |
 * | 1 个分类列 + 1 个数值列 | bar |
 * | 2 个数值列 | scatter |
 * | 其他 | table |
 *
 * 时间列 = 类型 DATE/TIMESTAMP，或列名匹配 date/time/day/month/year；
 * 数值列 = 声明类型是数值，或（无类型时）样本值全为有限数字；
 * 分类列 = 既不是时间也不是数值的列。
 */
export function inferChartShape(
  columns: Array<{ name: string; type?: string }>,
  rows: unknown[][],
): ChartShape {
  if (columns.length === 1 && rows.length === 1) return "kpi";

  const timeIndexes = columns.map((c, i) => (isTimeColumn(c) ? i : -1)).filter((i) => i >= 0);
  const numericIndexes = columns
    .map((c, i) => (isNumericColumn(c, rows, i) ? i : -1))
    .filter((i) => i >= 0);
  const categoryIndexes = columns
    .map((c, i) => (i >= 0 && !timeIndexes.includes(i) && !numericIndexes.includes(i) ? i : -1))
    .filter((i) => i >= 0);

  if (timeIndexes.length >= 1 && numericIndexes.length === 1) return "line";
  if (categoryIndexes.length >= 1 && numericIndexes.length === 1) return "bar";
  if (numericIndexes.length === 2) return "scatter";
  return "table";
}

/** 由形状与列位置推导 x / y 列名 */
function inferAxes(
  shape: ChartShape,
  columns: Array<{ name: string; type?: string }>,
  rows: unknown[][],
): { x?: string; y?: string } {
  if (shape === "kpi") {
    return columns[0] ? { y: columns[0].name } : {};
  }
  if (shape === "line") {
    const xIndex = columns.findIndex((c) => isTimeColumn(c));
    const yIndex = columns.findIndex((c, i) => isNumericColumn(c, rows, i));
    return {
      x: xIndex >= 0 ? columns[xIndex].name : undefined,
      y: yIndex >= 0 ? columns[yIndex].name : undefined,
    };
  }
  if (shape === "bar") {
    const numericIndexes = columns
      .map((c, i) => (isNumericColumn(c, rows, i) ? i : -1))
      .filter((i) => i >= 0);
    const xIndex = columns.findIndex((c, i) => !numericIndexes.includes(i) && i !== -1);
    return {
      x: xIndex >= 0 ? columns[xIndex].name : undefined,
      y: numericIndexes[0] !== undefined ? columns[numericIndexes[0]].name : undefined,
    };
  }
  if (shape === "scatter") {
    const numericIndexes = columns
      .map((c, i) => (isNumericColumn(c, rows, i) ? i : -1))
      .filter((i) => i >= 0);
    return {
      x: numericIndexes[0] !== undefined ? columns[numericIndexes[0]].name : undefined,
      y: numericIndexes[1] !== undefined ? columns[numericIndexes[1]].name : undefined,
    };
  }
  return {};
}

/**
 * 单元格归一化：只允许 string / number / boolean / null。
 *
 * - 字符串过 PII 掩码；
 * - 非有限数字（NaN / Infinity）落成 null（JSON 存不了，读回来也不是数字）；
 * - 其他类型尽量转成可落盘的标量，不往地图文件里塞对象。
 */
function normalizeCell(value: unknown): { value: string | number | boolean | null; masked: boolean } {
  if (value === null || value === undefined) return { value: null, masked: false };
  if (typeof value === "string") {
    const masked = maskPII(value);
    return { value: masked.masked, masked: masked.matches.length > 0 };
  }
  if (typeof value === "number") {
    return { value: Number.isFinite(value) ? value : null, masked: false };
  }
  if (typeof value === "boolean") return { value, masked: false };
  if (typeof value === "bigint") return { value: value.toString(), masked: false };
  if (value instanceof Date) return { value: value.toISOString(), masked: false };
  try {
    const text = JSON.stringify(value);
    return { value: typeof text === "string" ? text : null, masked: false };
  } catch {
    return { value: null, masked: false };
  }
}

/** 序列化字节数（用 Buffer 而不是字符串长度：中文/emoji 都是多字节） */
function byteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf-8");
}

export interface BuildVisualInput {
  columns: Array<{ name: string; type?: string }>;
  rows: unknown[][];
  /** 单位优先取 card.headline.unit */
  unit?: string;
  /** 数据截止日（来自卡片 window.dataCutoff） */
  dataCutoff?: string;
  /** captured = 客户端带来的现场结果；rerun = 服务端重跑；preview = 回退到卡片预览 */
  source?: "captured" | "rerun" | "preview";
  /** rerun 且与 provenance 摘要不一致时为 true */
  stale?: boolean;
  /** 测试注入点 */
  capturedAt?: string;
}

/**
 * 由结果行构造图表快照。
 *
 * 处理顺序：列数封顶 → 行数封顶 → 逐格脱敏归一 → 形状推断 → 体积封顶（从尾部丢行）。
 * 连空行都塞不进 256KB（列名极长）时返回 undefined，由调用方决定不存图。
 */
export function buildVisualFromRows(input: BuildVisualInput): MapNodeVisual | undefined {
  const columns = input.columns
    .slice(0, MAX_VISUAL_COLUMNS)
    .map((column) => (column.type ? { name: column.name, type: column.type } : { name: column.name }));
  if (columns.length === 0) return undefined;

  let piiMasked = false;
  const limited = input.rows.slice(0, MAX_VISUAL_ROWS).map((row) =>
    row.map((cell) => {
      const normalized = normalizeCell(cell);
      if (normalized.masked) piiMasked = true;
      return normalized.value;
    }),
  );

  const shape = inferChartShape(columns, limited);
  const axes = inferAxes(shape, columns, limited);

  const base = {
    kind: shape === "table" ? ("table" as const) : ("chart" as const),
    chartType: shape,
    ...(axes.x ? { x: axes.x } : {}),
    ...(axes.y ? { y: axes.y } : {}),
    ...(input.unit ? { unit: input.unit } : {}),
    columns,
    truncated: input.rows.length > MAX_VISUAL_ROWS || input.columns.length > MAX_VISUAL_COLUMNS,
    ...(piiMasked ? { piiMasked: true } : {}),
    capturedAt: input.capturedAt ?? new Date().toISOString(),
    ...(input.dataCutoff ? { dataCutoff: input.dataCutoff } : {}),
    source: input.source ?? "captured",
    ...(input.stale ? { stale: true } : {}),
  };

  // 体积封顶：只从尾部丢行（行序即查询顺序，不排序）
  let rows = limited;
  while (byteLength({ ...base, rows }) > MAX_VISUAL_BYTES && rows.length > 0) {
    const keep = Math.max(0, Math.floor(rows.length * 0.75));
    rows = keep === rows.length ? rows.slice(0, -1) : rows.slice(0, keep);
  }
  const truncated = base.truncated || rows.length < limited.length;
  const visual: MapNodeVisual = { ...base, rows, truncated };
  if (byteLength(visual) > MAX_VISUAL_BYTES) return undefined;
  return visual;
}

/**
 * 回退路径：用卡片自带的 ≤20 行预览构造快照。
 *
 * 预览可能已被截断（卡片本身只存前 20 行），所以 `truncated: true` 固定为真，
 * `source: "preview"`，界面据此标注「预览」。
 */
export function buildVisualFromCard(card: AnswerCard): MapNodeVisual | undefined {
  const columns = card.columns ?? [];
  const rows = card.rows ?? [];
  // 无 rows 且无 headline：按 spec 记成 kind "none"，节点只显示标题与口径徽标
  if (columns.length === 0 && rows.length === 0 && !card.headline) {
    return {
      kind: "none",
      columns: [],
      rows: [],
      truncated: false,
      capturedAt: new Date().toISOString(),
      ...(card.window?.dataCutoff ? { dataCutoff: card.window.dataCutoff } : {}),
      source: "preview",
    };
  }

  if (columns.length === 0 || rows.length === 0) {
    // 有 headline 但没预览行：只能画 KPI 单值
    if (!card.headline) return undefined;
    const visual: MapNodeVisual = {
      kind: "chart",
      chartType: "kpi",
      y: card.headline.label,
      ...(card.headline.unit ? { unit: card.headline.unit } : {}),
      columns: [{ name: card.headline.label }],
      rows: [[card.headline.value]],
      truncated: true,
      capturedAt: new Date().toISOString(),
      ...(card.window?.dataCutoff ? { dataCutoff: card.window.dataCutoff } : {}),
      source: "preview",
    };
    return byteLength(visual) > MAX_VISUAL_BYTES ? undefined : visual;
  }

  const built = buildVisualFromRows({
    columns,
    rows,
    unit: card.headline?.unit,
    dataCutoff: card.window?.dataCutoff,
    source: "preview",
  });
  if (!built) return undefined;
  // buildVisualFromRows 的 source 类型只写了 captured/rerun，这里补上 preview
  return { ...built, truncated: true, source: "preview" };
}

/**
 * 校验 captured 快照的 digest 是否等价于 provenance 的 `resultSummary.digest`。
 *
 * 用 `canonicalResultRows`（与 summarizeResult 同一套规范化）对 `visual.rows` 重算 sha256。
 * comparator 一定是 `sha256:<hex>` 形式；格式不对直接视为不一致（不猜）。
 */
export function verifyVisualDigest(visual: MapNodeVisual, expectedDigest: unknown): boolean {
  if (typeof expectedDigest !== "string" || !expectedDigest.startsWith("sha256:")) return false;
  if (!Array.isArray(visual.rows)) return false;
  const recomputed = `sha256:${createHash("sha256").update(canonicalResultRows(visual.rows)).digest("hex")}`;
  return recomputed === expectedDigest;
}

/** 客户端带来的 visual 是否形状合法（路由层用；不做业务推断） */
export function isVisualShaped(value: unknown): value is MapNodeVisual {
  if (!value || typeof value !== "object") return false;
  const visual = value as Partial<MapNodeVisual>;
  if (visual.kind !== "chart" && visual.kind !== "table" && visual.kind !== "none") return false;
  if (!Array.isArray(visual.columns) || !Array.isArray(visual.rows)) return false;
  if (visual.source !== "captured" && visual.source !== "rerun" && visual.source !== "preview") return false;
  return true;
}

/** 图表快照清洗结果 */
export type VisualSanitizeResult =
  | { ok: true; visual: MapNodeVisual }
  | { ok: false; reason: "invalid" | "too_large" };

const CHART_TYPES = new Set(["line", "bar", "pie", "scatter", "kpi", "table"]);
const VISUAL_SOURCES = new Set(["captured", "rerun", "preview"]);

/**
 * 清洗一份外部传入（客户端 / 落盘）的图表快照：
 * - 结构不合法 → invalid；
 * - 列 ≤50、行 ≤200（超出从尾部截断并标 truncated）；
 * - 单元格重新归一 + 重新脱敏（不相信调用方已经脱敏）；
 * - 序列化超 256KB 按行丢尾；连表头都装不下 → too_large。
 *
 * 纯函数，不改入参。
 */
export function sanitizeVisual(value: unknown): VisualSanitizeResult {
  if (!value || typeof value !== "object") return { ok: false, reason: "invalid" };
  const input = value as Partial<MapNodeVisual>;
  if (input.kind !== "chart" && input.kind !== "table" && input.kind !== "none") {
    return { ok: false, reason: "invalid" };
  }
  if (input.chartType !== undefined && !CHART_TYPES.has(String(input.chartType))) {
    return { ok: false, reason: "invalid" };
  }
  if (input.source !== undefined && !VISUAL_SOURCES.has(String(input.source))) {
    return { ok: false, reason: "invalid" };
  }
  if (!Array.isArray(input.columns) || !Array.isArray(input.rows)) return { ok: false, reason: "invalid" };

  const columns: Array<{ name: string; type?: string }> = [];
  for (const column of input.columns.slice(0, MAX_VISUAL_COLUMNS)) {
    if (!column || typeof column !== "object") return { ok: false, reason: "invalid" };
    const entry = column as { name?: unknown; type?: unknown };
    if (typeof entry.name !== "string" || !entry.name) return { ok: false, reason: "invalid" };
    if (entry.type !== undefined && typeof entry.type !== "string") return { ok: false, reason: "invalid" };
    columns.push(entry.type ? { name: entry.name, type: entry.type } : { name: entry.name });
  }

  let piiMasked = false;
  const rows: unknown[][] = [];
  for (const row of input.rows.slice(0, MAX_VISUAL_ROWS)) {
    if (!Array.isArray(row)) return { ok: false, reason: "invalid" };
    const cells: unknown[] = [];
    for (const cell of row) {
      // 只接受标量：对象/数组/Symbol 之类无法安全落盘，直接判非法（不猜）
      if (
        cell !== null &&
        typeof cell !== "string" &&
        typeof cell !== "number" &&
        typeof cell !== "boolean"
      ) {
        return { ok: false, reason: "invalid" };
      }
      const normalized = normalizeCell(cell);
      if (normalized.masked) piiMasked = true;
      cells.push(normalized.value);
    }
    rows.push(cells);
  }

  const base: MapNodeVisual = {
    kind: input.kind,
    ...(input.chartType ? { chartType: input.chartType } : {}),
    ...(typeof input.x === "string" ? { x: input.x } : {}),
    ...(typeof input.y === "string" ? { y: input.y } : {}),
    ...(typeof input.unit === "string" ? { unit: input.unit } : {}),
    columns,
    rows,
    truncated:
      input.truncated === true ||
      input.columns.length > MAX_VISUAL_COLUMNS ||
      input.rows.length > MAX_VISUAL_ROWS,
    ...(piiMasked || input.piiMasked === true ? { piiMasked: true } : {}),
    capturedAt:
      typeof input.capturedAt === "string" && input.capturedAt
        ? input.capturedAt
        : new Date().toISOString(),
    ...(typeof input.dataCutoff === "string" ? { dataCutoff: input.dataCutoff } : {}),
    source: input.source ?? "captured",
    ...(input.stale === true ? { stale: true } : {}),
  };

  let kept = rows;
  while (byteLength({ ...base, rows: kept }) > MAX_VISUAL_BYTES && kept.length > 0) {
    const next = Math.max(0, Math.floor(kept.length * 0.75));
    kept = next === kept.length ? kept.slice(0, -1) : kept.slice(0, next);
  }
  const visual: MapNodeVisual = {
    ...base,
    rows: kept,
    truncated: base.truncated || kept.length < rows.length,
  };
  if (byteLength(visual) > MAX_VISUAL_BYTES) return { ok: false, reason: "too_large" };
  return { ok: true, visual };
}
