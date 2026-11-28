/**
 * v0.25 P0-3 — 系统提示扩展段的唯一拼装入口
 *
 * 职责：把 v0.23 中硬编码在 `index.ts` 的九段注入抽成结构化 sections，
 * 同时返回与旧实现逐字一致的 `extensionText` / `rendered`。
 *
 * 硬规则（见 `specs/v0.25-P0-P1-EXECUTION_SPEC.md` §0）：
 * - 文本、顺序、预算数值一个字都不许改；本文件是纯重构。
 * - `before_agent_start` 只允许调用本函数，不再自行拼接。
 */

import { createHash } from "node:crypto";
import type { BuildSystemPromptOptions, ToolInfo } from "@earendil-works/pi-coding-agent";

import type { AppConfig } from "../config.js";
import {
  renderNavContextParts,
  truncateToBudgetDetailed,
  QUERY_MEMORY_CHAR_BUDGET,
  CALIBER_CHAR_BUDGET,
  type NavCardInfo,
  type NavContextParts,
  type NavRemoteTableInfo,
  type PinnedQueryInfo,
  type MetricInjectionInfo,
} from "../navigation/nav-context.js";
import { listActiveMetricDefinitions } from "../metrics/metric-definitions.js";
import { analysisContextStore, renderContextText } from "../analysis/context.js";
import { createSectionFromSpec, getSectionSpec } from "./catalog.js";
import { estimateTokens } from "./token-estimate.js";
import { loadSkillMeta, type SkillMeta } from "./skill-meta.js";
import type {
  AssembledContext,
  ContextSkillInfo,
  ContextToolInfo,
  PromptSection,
} from "./types.js";

// ============================================================================
// 运行时依赖（结构子集；RuntimeContext 天然满足）
// ============================================================================

/** DuckDB 引擎的最小接口（getTables / getTableOverview） */
export interface PromptEngineLike {
  getTables(): Promise<string[]>;
  getTableOverview(
    tableName: string,
    timeoutMs?: number,
  ): Promise<{ name: string; rowCount: number; columnCount: number }>;
  /**
   * v0.27：ATTACH 进来的远程表（可选——老的假引擎/单测不必实现，
   * 缺这个能力时导航段就只是没有远程表，不会报错）。
   */
  listAttachedTables?(): Promise<Array<{ catalog: string; schema: string; table: string; qualified: string }>>;
}

/** 表卡片存储的最小接口 */
export interface PromptTableCardsLike {
  list(): { cards: Array<{ tableName: string; summary?: string; tags?: string[]; stale?: boolean }> };
}

/** 查询记忆的最小接口 */
export interface PromptQueryMemoryLike {
  getPinnedEntries(limit?: number): PinnedQueryInfo[];
  generatePromptInjection(): string;
  setDatasetFingerprint(fingerprint: string): void;
}

/** 数据字典的最小接口（只为计算 schema fingerprint） */
export interface PromptDataDictionaryLike {
  getAllDictionaries(): Array<{ tableName: string }>;
  computeFingerprint(tableName: string, engine: PromptEngineLike): Promise<string>;
}

/** 历史口径的最小接口 */
export interface PromptPersistenceLike {
  getRecentCalibers(limit?: number): Array<{
    question: string;
    definition: string;
    appliedAssumption: string;
    confirmedAt: string;
  }>;
}

/** 已验证口径的最小接口 */
export interface PromptVerifiedQueriesLike {
  getTop(limit?: number): Array<{ question: string; note?: string; verifiedAt: string }>;
}

export interface PromptRuntime {
  config: AppConfig;
  engine?: PromptEngineLike | null;
  persistence?: PromptPersistenceLike | null;
  queryMemory?: PromptQueryMemoryLike | null;
  tableCards?: PromptTableCardsLike | null;
  verifiedQueries?: PromptVerifiedQueriesLike | null;
  dataDictionary?: PromptDataDictionaryLike | null;
}

export interface AssembleInput {
  runtime: PromptRuntime | null;
  /** pi.getAllTools / getActiveTools；estimated 时也必须传 */
  pi: { getAllTools(): ToolInfo[]; getActiveTools(): string[] };
  /** event.systemPrompt；estimated 传 "" */
  systemPrompt: string;
  /** event.systemPromptOptions；用于确认 selectedTools / skills */
  systemPromptOptions?: BuildSystemPromptOptions;
  mode: "runtime" | "estimated";
}

// ============================================================================
// 固定文本（v0.23 逐字副本，不要"顺手通顺一下"）
// ============================================================================

const P01_TEXT =
  "\n\n## Pi Data Agent Extension\n\n"
  + "You are a data analysis assistant powered by DuckDB. "
  + "You can load CSV files, query data with SQL, describe datasets, transform data, export results, and list loaded datasets. "
  + "Always use the provided tools rather than writing raw SQL in responses."
  + "\n\n### Important Rules for query_data tool\n"
  + "- When calling query_data, you MUST provide both `sql` and `user_intent`.\n"
  + "- `user_intent` must be the user's original natural language question. Never leave it empty.\n"
  + "- If the user's request is open-ended (e.g., 'analyze these data', 'take a look', 'what do you see'), "
  + "DO NOT call query_data directly. Instead, call ask_clarification FIRST to clarify the analysis direction.\n"
  + "- Only call query_data when the user's intent is clear and specific."
  + "\n\n### Table Knowledge Rule\n"
  + "- Before writing SQL, if you are unsure about a table's purpose, boundaries, or field meanings, "
  + "call get_table_card with the table name FIRST. Do not guess table contents."
  + "\n\n### Writing Table Cards\n"
  + "- When the user explicitly asks you to write, fill in, or update a table's card\n"
  + "  (its purpose, boundaries, or when to use it), call update_table_card with what you\n"
  + "  have actually learned about the table. Read it with get_table_card first if a card exists.\n"
  + "- Cards you write are AI-drafted. The user confirms them in the Dashboard; do not claim\n"
  + "  a card is confirmed, and do not write a card you have not verified against the real schema.";

const P08_TEXT =
  "\n\n### Data Dictionary Status Weights\n"
  + "When referencing field meanings from the data dictionary, respect the following priority:\n"
  + "- [已修正] user-corrected: Highest reliability. Always use userMeaning.\n"
  + "- [已确认] user-confirmed: High reliability. Use userMeaning if available, else inferredMeaning.\n"
  + "- [AI推测] ai-guessed: Medium reliability. Can assist understanding but MUST mark as unconfirmed in outputs.\n"
  + "- [不确定] uncertain: Low reliability. MUST NOT be used as definitive business semantics. Ask user to clarify when critical.\n"
  + "- When generating formal reports (Analysis Reports), fields with unconfirmed status must be noted in the limitations section.\n";

const P09_TEXT =
  "\n\n### Session Report Rules\n"
  + "- Call generate_session_report ONLY when the user explicitly asks for a report, e.g. "
  + "\"生成报告\" / \"导出报告\" / \"整理成报告\" / \"generate report\" / \"export findings\".\n"
  + "- Never call it on your own initiative. Finishing an analysis, delivering a complete answer, "
  + "or making several tool calls is NOT a request for a report. If you think a report would help, "
  + "offer it in plain text and wait for the user to ask.\n"
  + "- It opens a browser window, so an unrequested call is a visible interruption, not a convenience.\n"
  + "- For data-specific reports (focused on a single query's results), use generate_report instead.";

// ============================================================================
// 拼装
// ============================================================================

/** 空导航段（无引擎或无表） */
const EMPTY_NAV_PARTS: NavContextParts = {
  table: "",
  pinned: "",
  metrics: "",
  text: "",
  collapsed: false,
  tableTruncated: false,
  tableCount: 0,
  remoteCount: 0,
  pinnedTotal: 0,
  metricsTotal: 0,
};

/**
 * 组装九段 + 工具/技能投影。
 *
 * 执行顺序与 v0.23 的 `before_agent_start` 完全一致（包括 schema fingerprint 副作用）。
 */
export async function assemblePromptContext(input: AssembleInput): Promise<AssembledContext> {
  const { runtime, pi, systemPrompt, systemPromptOptions } = input;
  const sections: PromptSection[] = [];

  // ---- 导航组：P-02 / P-03 / P-04 ----
  const navParts = await buildNavParts(runtime);

  // P-01（固定段，不依赖运行时）
  sections.push(makeSection("P-01", P01_TEXT));

  sections.push(
    withEmptyReason(
      makeSection("P-02", navParts.table, {
        collapsed: navParts.collapsed,
        truncated: navParts.collapsed || navParts.tableTruncated,
        items: navParts.tableCount,
      }),
      navParts.tableCount === 0 ? "尚未加载数据表" : undefined,
    ),
  );

  const pinnedLimit = getSectionSpec("P-03")?.limit ?? navParts.pinnedTotal;
  const listedPinned = Math.min(navParts.pinnedTotal, pinnedLimit);
  sections.push(
    withEmptyReason(
      makeSection("P-03", navParts.pinned, {
        items: listedPinned,
        omitted: navParts.pinnedTotal - listedPinned,
        truncated: navParts.pinnedTotal > pinnedLimit,
      }),
      navParts.tableCount === 0 ? "尚未加载数据表" : undefined,
    ),
  );

  const metricsLimit = getSectionSpec("P-04")?.limit ?? navParts.metricsTotal;
  const listedMetrics = Math.min(navParts.metricsTotal, metricsLimit);
  sections.push(
    withEmptyReason(
      makeSection("P-04", navParts.metrics, {
        items: listedMetrics,
        omitted: navParts.metricsTotal - listedMetrics,
        truncated: navParts.metricsTotal > metricsLimit,
      }),
      navParts.tableCount === 0 ? "尚未加载数据表" : undefined,
    ),
  );

  // ---- P-05：查询记忆 ----
  let queryMemoryText = "";
  let queryMemoryTruncated = false;
  const qm = runtime?.queryMemory;
  if (qm) {
    // 与 v0.23 相同的副作用：先算全局 schema fingerprint，再生成注入文本
    await updateDatasetFingerprint(runtime);
    const detail = truncateToBudgetDetailed(
      qm.generatePromptInjection(),
      QUERY_MEMORY_CHAR_BUDGET,
    );
    queryMemoryText = detail.text;
    queryMemoryTruncated = detail.truncated;
  }
  sections.push(
    makeSection("P-05", queryMemoryText, {
      truncated: queryMemoryTruncated,
    }),
  );

  // ---- P-06：用户确认口径 ----
  let caliberText = "";
  let caliberTruncated = false;
  const calibers = runtime?.persistence?.getRecentCalibers(10) ?? [];
  if (calibers.length > 0) {
    const raw =
      "\n\n## User Confirmed Calibers\n\n" +
      "The user has previously confirmed the following analysis calibers. " +
      "Do NOT re-ask about these questions — apply the confirmed assumption directly.\n\n" +
      calibers
        .map((c) => `- **Q: ${c.question}** → ${c.definition} (${c.appliedAssumption}) [${c.confirmedAt}]`)
        .join("\n");
    const detail = truncateToBudgetDetailed(raw, CALIBER_CHAR_BUDGET);
    caliberText = detail.text;
    caliberTruncated = detail.truncated;
  }
  sections.push(
    makeSection("P-06", caliberText, {
      truncated: caliberTruncated,
      items: calibers.length,
    }),
  );

  // ---- P-07：已验证口径 ----
  let verifiedText = "";
  let verifiedTruncated = false;
  let verifiedCount = 0;
  if (runtime?.verifiedQueries) {
    try {
      const top = runtime.verifiedQueries.getTop(5);
      verifiedCount = top.length;
      if (top.length > 0) {
        const raw =
          "\n\n## Verified Calibers (已验证口径)\n" +
          "The user has verified the following query calibers (knowledge layer):\n" +
          top
            .map((e) => `- **Q: ${e.question}**${e.note ? ` → ${e.note}` : ""} [${e.verifiedAt.slice(0, 10)}]`)
            .join("\n") +
          "\nRules:\n" +
          "- When a question clearly matches a verified caliber, query_data automatically executes the verified SQL and labels the result. Do NOT silently rewrite these calibers.\n" +
          "- If the user intends to CHANGE a caliber, run the corrected query with use_verified:\"off\", then call verify_query(action=update) to update the entry.\n" +
          "- When the user explicitly confirms a caliber (e.g. '就按这个口径', '记住这个口径'), call verify_query(action=confirm) ONCE to promote it into the knowledge layer.";
        const detail = truncateToBudgetDetailed(raw, QUERY_MEMORY_CHAR_BUDGET);
        verifiedText = detail.text;
        verifiedTruncated = detail.truncated;
      }
    } catch {
      // 与 v0.23 一致：读失败只是不注入，不影响流程
    }
  }
  sections.push(
    makeSection("P-07", verifiedText, {
      truncated: verifiedTruncated,
      items: verifiedCount,
    }),
  );

  // ---- P-08 / P-09：固定段 ----
  sections.push(makeSection("P-08", P08_TEXT));
  sections.push(makeSection("P-09", P09_TEXT));

  // ---- P-10：分析上下文（v0.32 CT-1，由对话侧写入，这里只读） ----
  // 空上下文时 text 为空并带 emptyReason，不占预算
  const contextState = runtime
    ? analysisContextStore.get(runtime.config.cwd)
    : null;
  const contextRendered = contextState ? renderContextText(contextState) : { text: "", truncated: false };
  sections.push(
    withEmptyReason(
      makeSection("P-10", contextRendered.text, { truncated: contextRendered.truncated }),
    ),
  );

  const extensionText = sections.map((s) => s.text).join("");
  const skillMeta = await loadSkillMeta();
  const tools = projectTools(pi, systemPromptOptions, skillMeta);
  const skills = projectSkills(systemPromptOptions, skillMeta);

  return {
    rendered: systemPrompt + extensionText,
    extensionText,
    sections,
    tools,
    skills,
    totals: {
      chars: sections.reduce((sum, s) => sum + s.chars, 0),
      tokens: sections.reduce((sum, s) => sum + s.tokens, 0),
      sections: sections.length,
      truncatedSections: sections.filter((s) => s.truncated).length,
    },
  };
}

// ============================================================================
// 内部：导航三段
// ============================================================================

async function buildNavParts(runtime: PromptRuntime | null): Promise<NavContextParts> {
  const engine = runtime?.engine;
  if (!runtime || !engine) return EMPTY_NAV_PARTS;

  try {
    const tables = await engine.getTables();

    // v0.27 P2：远程表只要名字，不 COUNT。失败（远程库掉线）静默跳过，
    // 不能让远程的一次网络抖动把整个导航段清空。
    let remoteTables: NavRemoteTableInfo[] = [];
    try {
      const attached = engine.listAttachedTables ? await engine.listAttachedTables() : [];
      remoteTables = attached.map((t) => ({ catalog: t.catalog, qualified: t.qualified }));
    } catch {
      remoteTables = [];
    }

    // 本地 main 与远程表都为空才是真空——MySQL 项目的本地侧通常就是空的
    if (tables.length === 0 && remoteTables.length === 0) return EMPTY_NAV_PARTS;

    const overviews = await Promise.all(
      tables.map((t: string) => engine.getTableOverview(t).catch(() => null)),
    );
    const navTables = overviews
      .filter((o): o is NonNullable<typeof o> => o !== null)
      .map((o: NonNullable<(typeof overviews)[number]>) => ({
        name: o.name,
        rowCount: o.rowCount,
        columnCount: o.columnCount,
      }));

    const cards = new Map<string, NavCardInfo>();
    if (runtime.tableCards) {
      for (const card of runtime.tableCards.list().cards) {
        cards.set(card.tableName, { summary: card.summary, tags: card.tags, stale: card.stale });
      }
    }

    const pinned = runtime.queryMemory?.getPinnedEntries(10) ?? [];
    const metrics: MetricInjectionInfo[] = runtime.config
      ? listActiveMetricDefinitions(runtime.config.projectConfigDir).map((m) => ({
          name: m.name,
          definition: m.definition,
          updatedAt: m.updatedAt,
        }))
      : [];

    return renderNavContextParts({ tables: navTables, cards, pinned, metrics, remoteTables });
  } catch {
    return EMPTY_NAV_PARTS;
  }
}

/** v0.23 的副作用：把全局 schema fingerprint 写给 queryMemory（影响 P-05 的漂移提示） */
async function updateDatasetFingerprint(runtime: PromptRuntime | null): Promise<void> {
  const dd = runtime?.dataDictionary;
  const qm = runtime?.queryMemory;
  const engine = runtime?.engine;
  if (!dd || !qm || !engine) return;

  try {
    const dictionaries = dd.getAllDictionaries();
    if (dictionaries.length === 0) return;
    const fingerprints = await Promise.all(
      dictionaries.map(async (d) => {
        const fp = await dd.computeFingerprint(d.tableName, engine);
        return `${d.tableName}:${fp}`;
      }),
    );
    const globalFingerprint = createHash("md5").update(fingerprints.join("|")).digest("hex");
    qm.setDatasetFingerprint(globalFingerprint);
  } catch {
    // 与 v0.23 一致：失败静默
  }
}

// ============================================================================
// 内部：sections / tools / skills
// ============================================================================

interface SectionExtras {
  truncated?: boolean;
  collapsed?: boolean;
  items?: number;
  omitted?: number;
}

function makeSection(id: string, text: string, extras: SectionExtras = {}): PromptSection {
  const spec = getSectionSpec(id);
  if (!spec) throw new Error(`Unknown prompt section: ${id}`);
  const section = createSectionFromSpec(spec);
  section.text = text;
  section.chars = text.length;
  section.tokens = estimateTokens(text);
  section.truncated = extras.truncated ?? false;
  if (extras.collapsed !== undefined) section.collapsed = extras.collapsed;
  if (extras.items !== undefined) section.items = extras.items;
  if (extras.omitted !== undefined) section.omitted = extras.omitted;
  return section;
}

function withEmptyReason(section: PromptSection, override?: string): PromptSection {
  if (!section.text) {
    section.emptyReason = override ?? section.emptyReason;
  } else {
    delete section.emptyReason;
  }
  return section;
}

/** description 取首行并截断（工具/技能清单一行展示） */
export function firstLine(text: string | undefined, maxChars: number): string {
  if (!text) return "";
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > maxChars ? line.slice(0, maxChars - 1) + "…" : line;
}

/** 工具投影：18 个工具 → 本轮是否可见 + 被哪些技能依赖 */
export function projectTools(
  pi: { getAllTools?(): ToolInfo[]; getActiveTools?(): string[] },
  options: BuildSystemPromptOptions | undefined,
  skillMeta: SkillMeta[],
): ContextToolInfo[] {
  // 检查器是旁路功能：宿主没提供工具清单时返回空数组，而不是让注入失败
  const all = pi.getAllTools?.() ?? [];
  const activeSet = new Set(options?.selectedTools ?? pi.getActiveTools?.() ?? []);
  return all.map((t) => ({
    name: t.name,
    description: firstLine(t.description, 80),
    active: activeSet.has(t.name),
    // ToolInfo 目前不包含 promptSnippet（types.d.ts:1068），字段保留给 P2
    hasPromptSnippet: Boolean((t as { promptSnippet?: string }).promptSnippet),
    requiredBySkills: skillMeta.filter((s) => s.requires.includes(t.name)).map((s) => s.name),
  }));
}

/** 技能投影：Pi 已加载的技能目录 → 名称/描述/依赖工具/正文行数 */
export function projectSkills(
  options: BuildSystemPromptOptions | undefined,
  skillMeta: SkillMeta[],
): ContextSkillInfo[] {
  const loaded = options?.skills ?? [];
  return loaded.map((s) => {
    const meta = skillMeta.find((m) => m.name === s.name);
    return {
      name: s.name,
      description: s.description,
      location: s.filePath,
      requires: meta?.requires ?? [],
      bodyLines: meta?.bodyLines,
    };
  });
}
