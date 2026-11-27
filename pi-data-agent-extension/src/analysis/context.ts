/**
 * v0.32 CT-1 — 分析上下文
 *
 * 一句话：让模型每一轮都知道「我们正在看哪几张表、按什么口径、圈了哪段时间和哪些过滤」，
 * 而不是每问一次都要用户重述一遍。
 *
 * 三条约束（改代码前先读）：
 * 1. **只由代码写入**：表格/口径/数据源来自答案卡（并集去重），
 *    时间窗与过滤只接受用户显式编辑或「从本次答案继承」——绝不从 SQL 正则推断。
 * 2. **会话作用域**：内存态，按项目 cwd 隔离，不写盘；进程退出即清空。
 * 3. **注入有预算**：P-10 段最多 300 字符，超了截断并标记，空上下文不占位。
 */

import type { AnswerCard } from "../trust/answer-card.js";
import type { CaliberKind } from "../trust/types.js";

/** 口径最多保留 5 条（spec §4.1） */
export const MAX_CONTEXT_CALIBERS = 5;

/** 表名最多 20 个，防止长会话无限增长 */
export const MAX_CONTEXT_TABLES = 20;

/** 过滤条件最多 10 条 */
export const MAX_CONTEXT_FILTERS = 10;

/** 单个过滤值最长 200 字符 */
export const MAX_FILTER_VALUE_CHARS = 200;

/** P-10 注入预算（字符） */
export const CONTEXT_CHAR_BUDGET = 300;

export type FilterOp = "=" | "!=" | ">" | ">=" | "<" | "<=" | "in";

const FILTER_OPS: readonly FilterOp[] = ["=", "!=", ">", ">=", "<", "<=", "in"];

export interface AnalysisContextFilter {
  column: string;
  op: FilterOp;
  value: string;
}

export interface AnalysisContextSource {
  kind: "local" | "mysql" | "sqlite";
  label?: string;
}

export interface AnalysisContextState {
  tables: string[];
  dataSources?: AnalysisContextSource[];
  timeWindow?: {
    column?: string;
    start?: string;
    end?: string;
    dataCutoff?: string;
  };
  filters: AnalysisContextFilter[];
  calibers: Array<{ kind: CaliberKind; id?: string; name: string }>;
  granularity?: string;
  updatedAt: string;
}

/** PATCH 只传要改的字段；null 表示清空该字段 */
export interface AnalysisContextPatch {
  tables?: string[];
  dataSources?: AnalysisContextSource[] | null;
  timeWindow?: AnalysisContextState["timeWindow"] | null;
  filters?: AnalysisContextFilter[];
  calibers?: AnalysisContextState["calibers"];
  granularity?: string | null;
}

export type PatchResult =
  | { ok: true; state: AnalysisContextState }
  | { ok: false; reason: string };

const TABLE_RE = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)?$/;
const COLUMN_RE = /^[A-Za-z_][A-Za-z0-9_.]*$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function emptyState(now: Date): AnalysisContextState {
  return {
    tables: [],
    filters: [],
    calibers: [],
    updatedAt: now.toISOString(),
  };
}

function dedupeBy<T>(items: T[], key: (item: T) => string): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    const k = key(item);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(item);
  }
  return out;
}

/**
 * 内存态存储。一个进程里按项目 cwd 各存一份。
 *
 * 不做持久化是刻意的：上下文只对「当前这段对话」有意义，
 * 写盘反而会让下次启动带着上一次的旧口径开始分析。
 */
export class AnalysisContextStore {
  private states = new Map<string, AnalysisContextState>();

  get(projectDir: string): AnalysisContextState {
    return this.states.get(projectDir) ?? emptyState(new Date());
  }

  /** 清空（切项目 / 新会话） */
  reset(projectDir: string): void {
    this.states.delete(projectDir);
  }

  /**
   * 卡片生成后自动合并：表、口径、数据源。
   *
   * 时间窗与过滤**不**从卡片合并——卡片里的 window 是 SQL 字面量推的，
   * 拿来做会话级预设会把「这一条查询的窗口」错当成「整段分析的窗口」。
   */
  mergeCard(projectDir: string, card: AnswerCard, now = new Date()): void {
    const current = this.states.get(projectDir) ?? emptyState(now);

    const tables = dedupeBy(
      [...current.tables, ...card.tables],
      (t) => t,
    ).slice(0, MAX_CONTEXT_TABLES);

    const sources = card.dataSources
      ? dedupeBy(
        [...(current.dataSources ?? []), ...card.dataSources],
        (s) => `${s.kind}:${s.label ?? ""}`,
      )
      : current.dataSources;

    const caliber: AnalysisContextState["calibers"][number] = {
      kind: card.caliber.kind,
      name: card.caliber.name,
      ...(card.caliber.id ? { id: card.caliber.id } : {}),
    };
    const calibers = dedupeBy(
      [caliber, ...current.calibers],
      (c) => `${c.kind}:${c.id ?? c.name}`,
    ).slice(0, MAX_CONTEXT_CALIBERS);

    const next: AnalysisContextState = {
      ...current,
      tables,
      calibers,
      updatedAt: now.toISOString(),
    };
    if (sources && sources.length > 0) next.dataSources = sources;
    const granularity = card.caliber.granularity ?? current.granularity;
    if (granularity) next.granularity = granularity;

    this.states.set(projectDir, next);
  }

  /**
   * 用户显式编辑。
   *
   * `knownColumns` 非空时校验列名确实存在（来自当前项目的表结构）；
   * 拿不到表结构时只校验形状——宁可放宽也不误拒，因为过滤条件最终还要过 SQL 安全链。
   */
  patch(
    projectDir: string,
    patch: AnalysisContextPatch,
    options: { knownColumns?: Set<string>; now?: Date } = {},
  ): PatchResult {
    const now = options.now ?? new Date();
    const current = this.states.get(projectDir) ?? emptyState(now);

    if (!patch || typeof patch !== "object") {
      return { ok: false, reason: "请求体格式错误" };
    }

    const next: AnalysisContextState = { ...current, updatedAt: now.toISOString() };

    if (patch.tables !== undefined) {
      const checked = validateTables(patch.tables);
      if (typeof checked === "string") return { ok: false, reason: checked };
      next.tables = checked;
    }

    if (patch.dataSources !== undefined) {
      if (patch.dataSources === null) {
        delete next.dataSources;
      } else {
        const checked = validateSources(patch.dataSources);
        if (typeof checked === "string") return { ok: false, reason: checked };
        if (checked.length > 0) next.dataSources = checked;
        else delete next.dataSources;
      }
    }

    if (patch.timeWindow !== undefined) {
      if (patch.timeWindow === null) {
        delete next.timeWindow;
      } else {
        const checked = validateWindow(patch.timeWindow);
        if (typeof checked === "string") return { ok: false, reason: checked };
        next.timeWindow = checked;
      }
    }

    if (patch.filters !== undefined) {
      const checked = validateFilters(patch.filters, options.knownColumns);
      if (typeof checked === "string") return { ok: false, reason: checked };
      next.filters = checked;
    }

    if (patch.calibers !== undefined) {
      const checked = validateCalibers(patch.calibers);
      if (typeof checked === "string") return { ok: false, reason: checked };
      next.calibers = checked;
    }

    if (patch.granularity !== undefined) {
      if (patch.granularity === null) {
        delete next.granularity;
      } else {
        if (typeof patch.granularity !== "string" || !COLUMN_RE.test(patch.granularity)) {
          return { ok: false, reason: "粒度必须是合法标识符" };
        }
        next.granularity = patch.granularity;
      }
    }

    this.states.set(projectDir, next);
    return { ok: true, state: next };
  }
}

// ============================================================================
// 校验
// ============================================================================

function validateTables(value: unknown): string[] | string {
  if (!Array.isArray(value)) return "tables 必须是数组";
  if (value.length > MAX_CONTEXT_TABLES) return `表最多 ${MAX_CONTEXT_TABLES} 个`;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !TABLE_RE.test(item)) {
      return `非法表名: ${String(item).slice(0, 40)}`;
    }
    out.push(item);
  }
  return Array.from(new Set(out));
}

function validateSources(value: unknown): AnalysisContextSource[] | string {
  if (!Array.isArray(value)) return "dataSources 必须是数组";
  const out: AnalysisContextSource[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") return "数据源格式错误";
    const kind = (item as { kind?: unknown }).kind;
    if (kind !== "local" && kind !== "mysql" && kind !== "sqlite") {
      return `未知数据源类型: ${String(kind)}`;
    }
    const label = (item as { label?: unknown }).label;
    if (label !== undefined && (typeof label !== "string" || label.length > 64)) {
      return "数据源别名过长或类型错误";
    }
    out.push(label ? { kind, label } : { kind });
  }
  return out;
}

function validateWindow(value: unknown): AnalysisContextState["timeWindow"] | string {
  if (!value || typeof value !== "object") return "timeWindow 格式错误";
  const win = value as Record<string, unknown>;
  const out: NonNullable<AnalysisContextState["timeWindow"]> = {};

  if (win.column !== undefined) {
    if (typeof win.column !== "string" || !COLUMN_RE.test(win.column)) return "时间列必须是合法列名";
    out.column = win.column;
  }
  for (const key of ["start", "end", "dataCutoff"] as const) {
    const v = win[key];
    if (v === undefined) continue;
    if (typeof v !== "string" || !DATE_RE.test(v)) return `${key} 必须是 YYYY-MM-DD`;
    out[key] = v;
  }
  if (out.start && out.end && out.start > out.end) return "开始日期晚于结束日期";
  if (!out.start && !out.end && !out.column && !out.dataCutoff) return "timeWindow 没有任何字段";
  return out;
}

function validateFilters(
  value: unknown,
  knownColumns?: Set<string>,
): AnalysisContextFilter[] | string {
  if (!Array.isArray(value)) return "filters 必须是数组";
  if (value.length > MAX_CONTEXT_FILTERS) return `过滤条件最多 ${MAX_CONTEXT_FILTERS} 条`;

  const out: AnalysisContextFilter[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") return "过滤条件格式错误";
    const raw = item as Record<string, unknown>;

    if (typeof raw.column !== "string" || !COLUMN_RE.test(raw.column)) {
      return `非法列名: ${String(raw.column).slice(0, 40)}`;
    }
    if (knownColumns && knownColumns.size > 0 && !knownColumns.has(raw.column)) {
      return `列不存在: ${raw.column}`;
    }
    if (typeof raw.op !== "string" || !FILTER_OPS.includes(raw.op as FilterOp)) {
      return `不支持的运算符: ${String(raw.op)}`;
    }
    if (typeof raw.value !== "string") return "过滤值必须是字符串";
    if (raw.value.length > MAX_FILTER_VALUE_CHARS) {
      return `过滤值最长 ${MAX_FILTER_VALUE_CHARS} 字符`;
    }
    out.push({ column: raw.column, op: raw.op as FilterOp, value: raw.value });
  }
  return out;
}

function validateCalibers(value: unknown): AnalysisContextState["calibers"] | string {
  if (!Array.isArray(value)) return "calibers 必须是数组";
  if (value.length > MAX_CONTEXT_CALIBERS) return `口径最多 ${MAX_CONTEXT_CALIBERS} 条`;

  const kinds: CaliberKind[] = ["user", "verified", "default", "dictionary", "model"];
  const out: AnalysisContextState["calibers"] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") return "口径格式错误";
    const raw = item as Record<string, unknown>;
    if (typeof raw.kind !== "string" || !kinds.includes(raw.kind as CaliberKind)) {
      return `未知口径来源: ${String(raw.kind)}`;
    }
    if (typeof raw.name !== "string" || !raw.name.trim() || raw.name.length > 100) {
      return "口径名称为空或过长";
    }
    out.push({
      kind: raw.kind as CaliberKind,
      name: raw.name.trim(),
      ...(typeof raw.id === "string" && raw.id ? { id: raw.id } : {}),
    });
  }
  return out;
}

// ============================================================================
// 注入文本（P-10）
// ============================================================================

const SOURCE_LABELS: Record<AnalysisContextSource["kind"], string> = {
  local: "本地 DuckDB",
  mysql: "MySQL",
  sqlite: "SQLite",
};

const CALIBER_LABELS: Record<CaliberKind, string> = {
  user: "用户指定",
  verified: "已验证",
  default: "默认",
  dictionary: "字典",
  model: "模型",
};

/** 上下文是否为空（空就不注入，不占预算） */
export function isEmptyContext(state: AnalysisContextState): boolean {
  return state.tables.length === 0
    && state.filters.length === 0
    && state.calibers.length === 0
    && !state.timeWindow
    && !state.granularity;
}

/**
 * 渲染 P-10 文本。
 *
 * 超出预算时按「过滤 → 口径 → 数据源」的顺序依次舍弃最不关键的部分，
 * 但表名和时间窗永远保留——没有它们这段就没意义了。
 * 返回 truncated 标记，让检查器能看出被裁过。
 */
export function renderContextText(
  state: AnalysisContextState,
  budget = CONTEXT_CHAR_BUDGET,
): { text: string; truncated: boolean } {
  if (isEmptyContext(state)) return { text: "", truncated: false };

  const tables = `表：${state.tables.join("、") || "（未指定）"}`;
  const source = state.dataSources && state.dataSources.length > 0
    ? `数据源：${state.dataSources
      .map((s) => (s.kind === "local" ? SOURCE_LABELS.local : `${SOURCE_LABELS[s.kind]}:${s.label ?? "?"}`))
      .join(" / ")}`
    : "";
  const win = state.timeWindow
    ? `时间窗：${renderWindow(state.timeWindow)}`
    : "";
  const caliber = state.calibers[0]
    ? `口径：${state.calibers[0].name}（${CALIBER_LABELS[state.calibers[0].kind]}${
      state.granularity ? `，粒度${state.granularity}` : ""
    }）`
    : state.granularity
      ? `粒度：${state.granularity}`
      : "";
  const filter = state.filters.length > 0
    ? `过滤：${state.filters.map((f) => `${f.column} ${f.op} ${f.value}`).join("；")}`
    : "";

  const core = [tables, source, win, caliber].filter(Boolean);
  const optional = [filter];

  let text = build(core, optional);
  if (text.length <= budget) return { text, truncated: false };

  // 先舍弃过滤，再舍弃口径/数据源，表与时间窗保底
  let degraded = [...core];
  while (degraded.length > 0 && build(degraded, []).length > budget) {
    // 从后往前丢（口径 → 数据源 → 时间窗），表永远留第一个
    degraded = degraded.slice(0, -1);
  }
  const minimal = build(degraded.length > 0 ? degraded : [tables], []);
  text = minimal.length > budget ? `${minimal.slice(0, budget - 1)}…` : minimal;
  return { text, truncated: true };
}

function build(core: string[], optional: string[]): string {
  const parts = [...core, ...optional].filter(Boolean);
  return `【分析上下文】${parts.join("；")}`;
}

function renderWindow(win: NonNullable<AnalysisContextState["timeWindow"]>): string {
  const parts: string[] = [];
  if (win.start || win.end) parts.push(`${win.start ?? "?"}~${win.end ?? "?"}`);
  if (win.dataCutoff) parts.push(`数据截止 ${win.dataCutoff}`);
  if (!parts.length && win.column) parts.push(`字段 ${win.column}`);
  return parts.join("，");
}

/** 进程内单例：对话侧写入，注入侧读取 */
export const analysisContextStore = new AnalysisContextStore();
