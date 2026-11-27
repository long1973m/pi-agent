/**
 * v0.31 AC-1 — 答案卡构造器
 *
 * 一句话：把「这次查询的结论有多可信」从工具调用里拽出来，变成一张结构化的卡。
 *
 * 三条红线（评审基准，改代码前先读）：
 * 1. **卡片由代码生成，模型无权修改**。正文可以自由表述，卡片才是权威。
 * 2. **未知就不写**。时间窗、数据源等推导不出来的字段一律省略，不猜、不补默认值。
 * 3. **构造器不做昂贵的事**。不调 LLM、不读网络、不额外跑超过 50ms 的查询；
 *    任何字段推导失败只影响该字段，不影响卡片生成，更不能影响查询结果。
 *
 * 卡片不落盘：它由 provenance + 本次结果投影而来。分析链另存快照（见后续 CT-3）。
 */

import { createHash, randomBytes } from "node:crypto";

import { GRANULARITY_LABELS } from "../metrics/default-calibers.js";
import { maskPII } from "../pii-guard.js";
import { renderAnswerCardMarkdown } from "./answer-card-markdown.js";
import type { CheckResultView } from "./checks.js";
import type {
  AnalysisContext,
  CaliberKind,
  DeterministicCheck,
  ExecutedBy,
} from "./types.js";

/** 卡片预览行上限（超过截断，避免把整张结果表塞进上下文） */
export const MAX_PREVIEW_ROWS = 20;

/** 结果摘要参与哈希的最大行数 */
export const DIGEST_SAMPLE_ROWS = 1000;

export interface AnswerCardCaliber {
  /** 口径来源：user > verified > default > dictionary > model */
  kind: CaliberKind;
  id?: string;
  name: string;
  definition: string;
  /** 中文粒度标签：每行 / 每单 / 每位客户 / 每件商品 */
  granularity?: string;
  denominator?: string;
  /** 已验证口径命中但漂移/未复用 */
  stale?: boolean;
}

export interface AnswerCardWindow {
  column?: string;
  /** 仅从 SQL 日期字面量推导；推导不出则省略 */
  start?: string;
  end?: string;
  /** 数据实际截止日（来自 partial_period 检查） */
  dataCutoff?: string;
  /** 目标周期未走完（同上） */
  partial?: boolean;
}

export interface AnswerCardSample {
  /** 结果行数，即样本量 */
  rowCount: number;
  unit: "行" | "单" | "人" | "件";
  scannedRowCount?: number;
}

export interface AnswerCardCheck {
  id: DeterministicCheck["id"];
  status: "pass" | "warn" | "fail";
  severity: "info" | "warning" | "error";
  message: string;
}

/** 数据来源：本地 DuckDB / MySQL ATTACH / SQLite ATTACH */
export interface AnswerCardSource {
  kind: "local" | "mysql" | "sqlite";
  /** 远程连接的稳定别名（attach-inspect 的 deriveAlias 规则）；本地为 undefined */
  label?: string;
}

export interface AnswerCard {
  cardVersion: 1;
  /** 有 provenance 时复用它的 id，便于从卡片跳回审计记录 */
  id: string;
  createdAt: string;
  outlet: ExecutedBy;
  provenanceId?: string;
  /** user_intent，或 SQL Runner 里 SQL 的前 500 字 */
  question?: string;
  /** 仅当结果恰好 1 行 1 列时设置 */
  headline?: { label: string; value: string | number | null; unit?: string };
  columns?: Array<{ name: string; type?: string }>;
  /** ≤20 行，已做 PII 脱敏 */
  rows?: unknown[][];
  rowCount: number;
  truncated: boolean;
  caliber: AnswerCardCaliber;
  window?: AnswerCardWindow;
  sample: AnswerCardSample;
  /** 去重后的数据源清单；推导不出时省略（不猜） */
  dataSources?: AnswerCardSource[];
  /** 由口径推导，如「已排除取消/退货」 */
  exclusions?: string[];
  checks: AnswerCardCheck[];
  assumptions?: string[];
  /** result_sanity / uncertainty / 字典警告 */
  caveats?: string[];
  sql: string;
  /** 允许 `alias.table` 限定名，不做归一化（归一会让回放对不上） */
  tables: string[];
  artifact?: { kind: "chart" | "file"; path?: string; id?: string };
  /** v0.31 EX-2：预览行里有被脱敏的单元格（复制 Markdown 时注明） */
  piiMasked?: boolean;
  /** EX-2 注入，≤16KB */
  markdown?: string;
}

/** 构造输入 */
export interface BuildAnswerCardInput {
  context: AnalysisContext;
  /** 已执行的 SQL（不是用户提交的原文） */
  sql: string;
  question?: string;
  /** 查询结果；失败时可不传，卡片仍会生成（只是没有预览与样本量） */
  result?: CheckResultView | null;
  checks?: DeterministicCheck[];
  outlet: ExecutedBy;
  provenanceId?: string;
  /** 项目里已登记的远程连接别名，用于数据来源推导 */
  knownAliases?: Array<{ alias: string; kind: "mysql" | "sqlite" }>;
  assumptions?: string[];
  /** 额外局限（如不确定性警告），会与检查推导出的合并去重 */
  caveats?: string[];
  artifact?: { kind: "chart" | "file"; path?: string; id?: string };
  /** 测试注入点 */
  now?: Date;
}

// ============================================================================
// 主入口
// ============================================================================

/**
 * 生成答案卡。**不会抛错**：任何字段推导失败都降级为该字段缺省。
 */
export function buildAnswerCard(input: BuildAnswerCardInput): AnswerCard {
  const checks = input.checks ?? [];
  const result = input.result ?? null;
  const now = input.now ?? new Date();

  const caliber = toCaliber(input.context);
  const window = deriveWindow(input.sql, input.context, checks);
  const dataSources = inferDataSources(input.context.tables, input.knownAliases);

  const card: AnswerCard = {
    cardVersion: 1,
    id: input.provenanceId ? `card-${input.provenanceId}` : `card-${randomBytes(6).toString("hex")}`,
    createdAt: now.toISOString(),
    outlet: input.outlet,
    provenanceId: input.provenanceId,
    caliber,
    checks: checks.map((c) => ({
      id: c.id,
      status: c.status,
      severity: c.severity,
      message: c.message,
    })),
    sample: {
      rowCount: result?.totalRowCount ?? 0,
      unit: unitOfGranularity(caliber.granularity),
    },
    rowCount: result?.totalRowCount ?? 0,
    truncated: result?.truncated ?? false,
    sql: input.sql,
    tables: [...input.context.tables],
  };

  if (input.question) card.question = input.question;
  if (window) card.window = window;
  if (dataSources) card.dataSources = dataSources;
  if (input.artifact) card.artifact = input.artifact;
  if (input.assumptions && input.assumptions.length > 0) card.assumptions = [...input.assumptions];

  const exclusions = deriveExclusions(input.context);
  if (exclusions.length > 0) card.exclusions = exclusions;

  if (result) {
    const columns = result.columns.map((c) => (c.type ? { name: c.name, type: c.type } : { name: c.name }));
    if (columns.length > 0) card.columns = columns;

    if (result.rows.length > 0) {
      let masked = false;
      card.rows = result.rows.slice(0, MAX_PREVIEW_ROWS).map((row) =>
        row.map((cell) => {
          const value = maskCell(cell);
          if (!masked && typeof cell === "string" && value !== cell) masked = true;
          return value;
        }),
      );
      // v0.31 EX-2：复制 Markdown 时要注明脱敏
      if (masked) card.piiMasked = true;
      if (result.rows.length > MAX_PREVIEW_ROWS) card.truncated = true;
    }

    // 单行单列才给 headline；其余交给前端渲染表格
    if (result.rows.length === 1 && result.columns.length === 1) {
      const value = maskCell(result.rows[0]?.[0]);
      card.headline = {
        label: result.columns[0].name,
        value: value === null || typeof value === "number" || typeof value === "string" ? value : String(value),
      };
    }
  }

  const caveats = deriveCaveats(checks, input.caveats);
  if (caveats.length > 0) card.caveats = caveats;

  // v0.31 EX-2：复制 Markdown 预生成，前端「复制」按钮直接用，不再往返一次服务端。
  // 只做字符串拼接，不碰网络也不查库；失败就只是没有这个字段。
  try {
    card.markdown = renderAnswerCardMarkdown(card);
  } catch {
    // 忽略
  }

  return card;
}

// ============================================================================
// 字段推导（全部确定性）
// ============================================================================

/** 口径：取优先级最高的一条（resolve 已按 user > verified > default > dictionary > model 排好） */
function toCaliber(context: AnalysisContext): AnswerCardCaliber {
  const top = context.calibers[0];
  if (!top) {
    // 理论上 resolve 至少给 model 兜底；真没有就写一个诚实的空口径
    return { kind: "model", name: "未识别口径", definition: "本次查询未命中任何口径定义。" };
  }
  const caliber: AnswerCardCaliber = {
    kind: top.kind,
    name: top.name,
    definition: top.definition,
  };
  if (top.id) caliber.id = top.id;
  if (top.denominator) caliber.denominator = top.denominator;
  if (top.stale !== undefined) caliber.stale = top.stale;
  const label = granularityLabel(top.granularity);
  if (label) caliber.granularity = label;
  return caliber;
}

function granularityLabel(granularity: string | undefined): string | undefined {
  if (!granularity) return undefined;
  return (GRANULARITY_LABELS as Record<string, string>)[granularity];
}

/** 样本量单位由粒度映射；映射不到按「行」 */
function unitOfGranularity(granularityLabelText: string | undefined): AnswerCardSample["unit"] {
  switch (granularityLabelText) {
    case "每单":
      return "单";
    case "每位客户":
      return "人";
    case "每件商品":
      return "件";
    default:
      return "行";
  }
}

/** SQL 里的日期字面量：'YYYY-MM-DD' 或 DATE 'YYYY-MM-DD' */
const DATE_LITERAL_RE = /\bDATE\s+'(\d{4}-\d{2}-\d{2})'|'(\d{4}-\d{2}-\d{2})'/gi;

/**
 * 时间窗：只从 SQL 字面量取 min/max，推导不出就不给（不猜）。
 * 列名只在上下文恰好识别出一个时间列时才写——多个时间列写了反而误导。
 */
export function deriveWindow(
  sql: string,
  context: AnalysisContext,
  checks: DeterministicCheck[],
): AnswerCardWindow | undefined {
  const dates: string[] = [];
  DATE_LITERAL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = DATE_LITERAL_RE.exec(sql)) !== null) {
    const value = m[1] ?? m[2];
    if (value) dates.push(value);
  }
  dates.sort();

  const window: AnswerCardWindow = {};
  if (dates.length > 0) {
    window.start = dates[0];
    window.end = dates[dates.length - 1];
  }

  if (context.timeColumns.length === 1) {
    window.column = context.timeColumns[0].column;
  }

  const partial = checks.find((c) => c.id === "partial_period");
  const maxValue = partial?.evidence?.maxValue;
  if (typeof maxValue === "string" && maxValue.length > 0) {
    window.dataCutoff = maxValue.slice(0, 10);
    window.partial = true;
  }

  return Object.keys(window).length > 0 ? window : undefined;
}

/** 只有「口径明确不含退货」时才写排除项；其余一律不推导 */
function deriveExclusions(context: AnalysisContext): string[] {
  const entry = context.defaultMatches[0] as { includeReturns?: boolean } | undefined;
  if (entry?.includeReturns === false) {
    return ["已排除退货/取消单（按口径定义）"];
  }
  return [];
}

/**
 * 数据源推导。
 *
 * 规则：
 * - 全部无限定名的表 → 本地 DuckDB
 * - 有限定名时，前缀必须全部命中已知别名，否则整个字段省略（不猜）
 * - 结果去重，本地永远排第一
 */
export function inferDataSources(
  tables: string[],
  knownAliases?: Array<{ alias: string; kind: "mysql" | "sqlite" }>,
): AnswerCardSource[] | undefined {
  if (tables.length === 0) return undefined;

  const aliasMap = new Map((knownAliases ?? []).map((a) => [a.alias, a.kind]));
  const out: AnswerCardSource[] = [];
  const seen = new Set<string>();
  let hasLocal = false;
  let hasRemote = false;

  for (const table of tables) {
    const dot = table.indexOf(".");
    if (dot <= 0) {
      hasLocal = true;
      if (!seen.has("local")) {
        seen.add("local");
        out.push({ kind: "local" });
      }
      continue;
    }
    const prefix = table.slice(0, dot);
    const kind = aliasMap.get(prefix);
    if (!kind) {
      // 有限定名但别名对不上：无法判断来源，整个字段放弃
      return undefined;
    }
    hasRemote = true;
    const key = `${kind}:${prefix}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({ kind, label: prefix });
    }
  }

  if (!hasLocal && !hasRemote) return undefined;
  // 本地排第一，远程按出现顺序
  out.sort((a, b) => (a.kind === "local" ? -1 : b.kind === "local" ? 1 : 0));
  return out;
}

/** 局限：检查里的 warning/error + 调用方补的，去重 */
function deriveCaveats(checks: DeterministicCheck[], extra?: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (text: string) => {
    const key = text.trim();
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push(key);
  };
  for (const c of checks) {
    if (c.id === "result_sanity") continue; // 空结果已由 rowCount 表达
    if (c.status === "warn" || c.status === "fail") push(c.message);
  }
  for (const text of extra ?? []) push(text);
  return out;
}

/** 单元格脱敏：字符串过 PII 掩码，其余原样（数字/布尔/null） */
function maskCell(value: unknown): unknown {
  if (typeof value !== "string") return value === undefined ? null : value;
  return maskPII(value).masked;
}

// ============================================================================
// 结果摘要（AC-1 §3.2：给 provenance 加 resultSummary）
// ============================================================================

export interface ResultSummary {
  rowCount: number;
  /** 前 1000 行规范序列化的 sha256（单元格按字符串） */
  digest: string;
  sampledRows: number;
}

/**
 * 把行集规范化成参与摘要的字符串（前 1000 行）。
 *
 * v0.34 MP-1 起单独导出：地图的 captured 图表快照要用**同一套**规范化重算 digest，
 * 否则「digest 一致」就不等价于「数据没变」。
 * 单元格统一按字符串规范化，避免 1 与 1.0、null 与 "null" 产生假差异。
 */
export function canonicalResultRows(rows: unknown[][]): string {
  return rows
    .slice(0, DIGEST_SAMPLE_ROWS)
    .map((row) => row.map((v) => (v === null || v === undefined ? "\u0000null" : String(v))).join("\u0001"))
    .join("\u0002");
}

/**
 * 计算结果摘要。只用于「同一条 SQL 重跑前后是否变了」，不用于跨版本口径比较。
 */
export function summarizeResult(result: CheckResultView): ResultSummary {
  const sampled = result.rows.slice(0, DIGEST_SAMPLE_ROWS);
  return {
    rowCount: result.totalRowCount,
    digest: `sha256:${createHash("sha256").update(canonicalResultRows(result.rows)).digest("hex")}`,
    sampledRows: sampled.length,
  };
}
