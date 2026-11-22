/**
 * v0.10 A-4 — L0 导航层注入（渐进式披露：常驻地图 + 按需下钻）
 *
 * 职责：
 * - 渲染 before_agent_start 的 "Data Navigation" 段：每表一行（表名 · 标签 · 一句话 summary），
 *   无卡片退化为 N 行 M 列；整体预算 ≤400 token（字符数近似断言，NAV_CHAR_BUDGET）
 * - 超预算时表格清单折叠为分类标签 + "用 get_table_card 查看详情" 提示
 * - 附"用户的高频/固定分析"（A-5 pinned，≤10 条）与"指标定义"（A-6，≤20 条全量注入）
 *
 * 本模块是纯函数集合，不持有任何状态；数据由 index.ts 从各知识库读取后传入。
 */

/** 导航层总预算（≈400 token，按 4 字符/token 近似） */
export const NAV_CHAR_BUDGET = 1600;

/** 查询记忆注入段预算 */
export const QUERY_MEMORY_CHAR_BUDGET = 1500;

/** 口径（历史 caliber）注入段预算 */
export const CALIBER_CHAR_BUDGET = 1200;

/** pinned 注入条数上限（规范 §11 风险降级） */
export const PINNED_INJECTION_LIMIT = 10;

/** 指标全量注入上限（超过按最近使用截断，规范 §8.1） */
export const METRICS_INJECTION_LIMIT = 20;

/** 导航层表格输入（来自 engine.getTableOverview） */
export interface NavTableInfo {
  name: string;
  rowCount: number;
  columnCount: number;
}

/**
 * 远程表输入（v0.27 P2，来自 engine.listAttachedTables）
 *
 * 只带名字：远程表行数要真 COUNT，不能进导航层预算。
 */
export interface NavRemoteTableInfo {
  /** 连接别名（catalog） */
  catalog: string;
  /** `alias.table` */
  qualified: string;
}

/** 远程表注入条数上限（spec D-7：只要名字，最多 20 张） */
export const REMOTE_TABLES_INJECTION_LIMIT = 20;

/** 导航层卡片输入（来自 TableCardStore） */
export interface NavCardInfo {
  summary?: string;
  tags?: string[];
  stale?: boolean;
}

/** pinned 注入条目（来自 QueryMemoryManager.getPinnedEntries） */
export interface PinnedQueryInfo {
  naturalLanguageQuery: string;
  sql: string;
}

/** 指标注入条目（非 legacy 的 MetricEntry 投影） */
export interface MetricInjectionInfo {
  name: string;
  definition: string;
  updatedAt?: string;
}

/**
 * 截断到预算内（超限加省略标记）
 *
 * v0.25：返回是否真的截断，供检查器标记「已截断」；旧函数行为保持不变。
 */
export function truncateToBudgetDetailed(
  text: string,
  maxChars: number,
): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  return { text: text.slice(0, Math.max(0, maxChars - 1)) + "…", truncated: true };
}

/** 截断到预算内（兼容旧调用方） */
export function truncateToBudget(text: string, maxChars: number): string {
  return truncateToBudgetDetailed(text, maxChars).text;
}

/**
 * 单表导航行：
 * 有卡片 → `- 表名 · 标签1/标签2 · 一句话summary`；无卡片 → `- 表名: N rows, M columns`
 */
export function renderNavLine(table: NavTableInfo, card?: NavCardInfo | null): string {
  if (card && card.summary && card.summary.trim()) {
    const tags = (card.tags ?? []).filter((t) => t && t.trim());
    const parts = [table.name];
    if (tags.length > 0) parts.push(tags.slice(0, 3).join("/"));
    parts.push(card.stale ? `${card.summary.trim()}（结构已变化，卡片待更新）` : card.summary.trim());
    return `- ${parts.join(" · ")}`;
  }
  // 无卡片退化：行列数展示（不报错）
  return `- ${table.name}: ${table.rowCount} rows, ${table.columnCount} columns`;
}

/**
 * 从 SQL 中提取第一个 FROM/JOIN 的表名（pinned 注入展示"问题 + 表名"用；
 * entry 只存全局 fingerprint 不存表名，故从 SQL 反解，失败返回 null）
 */
export function extractTableNameFromSql(sql: string): string | null {
  // 支持 `tbl` / "tbl" / schema.tbl / db.schema.tbl；取最后一段作为表名
  const match = sql.match(/\b(?:from|join)\s+`?"?([a-zA-Z_][\w$]*(?:\.[a-zA-Z_][\w$]*)*)`?"?/i);
  if (!match?.[1]) return null;
  const segments = match[1].split(".");
  return segments[segments.length - 1];
}

/** "用户的高频/固定分析"小节（每条一行：自然语言问题 + 表名），≤limit 条 */
export function renderPinnedSection(pinned: PinnedQueryInfo[], limit: number = PINNED_INJECTION_LIMIT): string {
  if (pinned.length === 0) return "";
  const lines = pinned.slice(0, limit).map((p) => {
    const tableName = extractTableNameFromSql(p.sql) ?? "(未知表)";
    const question = p.naturalLanguageQuery.length > 60 ? p.naturalLanguageQuery.slice(0, 59) + "…" : p.naturalLanguageQuery;
    return `- "${question}" (${tableName})`;
  });
  return `\n\n### 用户的高频/固定分析（用户固定或高频复用的问法，优先沿用其口径）\n${lines.join("\n")}`;
}

/** "指标定义"小节：名称 + 一行计算规则，≤limit 条（超限按 updatedAt 最近优先截断） */
export function renderMetricsSection(
  metrics: MetricInjectionInfo[],
  limit: number = METRICS_INJECTION_LIMIT,
): string {
  if (metrics.length === 0) return "";
  const sorted = [...metrics].sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
  const selected = sorted.slice(0, limit);
  const lines = selected.map((m) => {
    const definition = m.definition.length > 100 ? m.definition.slice(0, 99) + "…" : m.definition;
    return `- ${m.name} = ${definition.replace(/\n+/g, " ")}`;
  });
  const omitted = sorted.length - selected.length;
  return `\n\n### 指标定义（涉及下列指标时，SQL 必须遵守此计算规则）\n${lines.join("\n")}${
    omitted > 0 ? `\n（另有 ${omitted} 条指标未列出，可用 get_table_card 按表查看）` : ""
  }`;
}

/** 导航层输入 */
export interface NavContextInput {
  tables: NavTableInfo[];
  cards: Map<string, NavCardInfo>;
  pinned?: PinnedQueryInfo[];
  metrics?: MetricInjectionInfo[];
  /** v0.27：ATTACH 进来的远程表（只注入名字，不 COUNT） */
  remoteTables?: NavRemoteTableInfo[];
}

/**
 * 远程表小节（v0.27 P2）
 *
 * 为什么只给名字不给行数：`NAV_CHAR_BUDGET = 1600` 是 P-02/03/04 共享的预算，
 * 远程表的行数要真 COUNT 才有意义，把它塞进常驻注入既慢又挤占本地表的空间。
 * 表名本身才是模型写 SQL 必需的信息。
 */
export function renderRemoteTablesSection(remote: NavRemoteTableInfo[]): string {
  if (remote.length === 0) return "";
  const shown = remote.slice(0, REMOTE_TABLES_INJECTION_LIMIT);
  const byCatalog = new Map<string, string[]>();
  for (const t of shown) {
    const list = byCatalog.get(t.catalog) ?? [];
    list.push(t.qualified);
    byCatalog.set(t.catalog, list);
  }
  const blocks = [...byCatalog.entries()].map(
    ([catalog, names]) =>
      `远程库 ${catalog}（只读，别名作表名前缀）：\n  ${names.join(", ")}`,
  );
  const omitted = remote.length - shown.length;
  return `\n\n### 远程表\n${blocks.join("\n")}${omitted > 0 ? `\n… 等 ${remote.length} 张` : ""}`;
}

/**
 * v0.25 P0-2 — 拆段结果
 *
 * `table + pinned + metrics === text`，`text` 与 v0.23 的 `renderNavContext()` 逐字一致。
 * 三段分别对应注入对照表的 P-02 / P-03 / P-04。
 */
export interface NavContextParts {
  /** P-02：`## Data Navigation` 头 + 表清单（已按预算截断） */
  table: string;
  /** P-03：高频/固定分析 */
  pinned: string;
  /** P-04：指标定义 */
  metrics: string;
  /** 三段拼接，即旧的 renderNavContext() 返回值 */
  text: string;
  /** 表清单是否折叠为分类标签 */
  collapsed: boolean;
  /** 表清单文本是否被硬截断（极端长文本的防御分支） */
  tableTruncated: boolean;
  tableCount: number;
  /** v0.27：注入的远程表总数（不是实际列出的条数） */
  remoteCount: number;
  /** 传入的 pinned 总数（不是实际列出的条数） */
  pinnedTotal: number;
  /** 传入的指标总数（不是实际列出的条数） */
  metricsTotal: number;
}

/**
 * 渲染完整 L0 导航段。
 *
 * 预算策略（规范 §6.1，v0.11 F-1 修订）：
 * 1. 表清单逐行渲染；超预算 → 折叠为分类标签 + 工具下钻提示
 * 2. pinned 与指标小节先渲染并预留预算空间，不参与截断
 * 3. 硬截断只作用于表清单部分（保证常驻段有上界，且 pinned 不被截掉）
 *
 * 无表时返回空段（pinned / 指标同样不注入，与 v0.23 一致）。
 */
export function renderNavContextParts(input: NavContextInput): NavContextParts {
  const { tables, cards } = input;
  const pinnedTotal = input.pinned?.length ?? 0;
  const metricsTotal = input.metrics?.length ?? 0;
  const remote = input.remoteTables ?? [];
  const remoteSection = renderRemoteTablesSection(remote);

  if (!tables || tables.length === 0) {
    // v0.27：MySQL 项目的 main 通常是空的，全部数据都在远程表上。
    // 「没本地表就不注入任何东西」会让表单建出来的项目在 AI 眼里依然是空项目。
    if (remoteSection) {
      const text = `\n\n## Data Navigation${remoteSection}`;
      return {
        table: text,
        pinned: renderPinnedSection(input.pinned ?? []),
        metrics: renderMetricsSection(input.metrics ?? []),
        text: text + renderPinnedSection(input.pinned ?? []) + renderMetricsSection(input.metrics ?? []),
        collapsed: false,
        tableTruncated: false,
        tableCount: 0,
        remoteCount: remote.length,
        pinnedTotal,
        metricsTotal,
      };
    }
    return {
      table: "",
      pinned: "",
      metrics: "",
      text: "",
      collapsed: false,
      tableTruncated: false,
      tableCount: 0,
      remoteCount: 0,
      pinnedTotal,
      metricsTotal,
    };
  }

  const header =
    "\n\n## Data Navigation\n\n" +
    "Loaded datasets (call get_table_card with a table name for purpose/boundaries/field meanings):\n";

  // F-1（v0.11）：预算截断不再一刀切切掉尾部——pinned / 指标段先渲染并预留空间，
  // 截断只作用于表清单部分，保证用户固定的高频分析不被兜底截断丢弃。
  const pinnedSection = renderPinnedSection(input.pinned ?? []);
  const metricsSection = renderMetricsSection(input.metrics ?? []);
  const tableBudget = NAV_CHAR_BUDGET - pinnedSection.length - metricsSection.length;

  let tableBody: string;
  let collapsed = false;
  const lines = tables.map((t) => renderNavLine(t, cards.get(t.name)));
  const fullList = lines.join("\n");

  if (header.length + fullList.length <= tableBudget) {
    tableBody = fullList;
  } else {
    // 超预算：只列分类标签并提示下钻
    collapsed = true;
    const tagCounts = new Map<string, number>();
    let summarized = 0;
    for (const t of tables) {
      summarized++;
      for (const tag of cards.get(t.name)?.tags ?? []) {
        const key = tag.trim();
        if (!key) continue;
        tagCounts.set(key, (tagCounts.get(key) ?? 0) + 1);
      }
    }
    const tagLine = tagCounts.size > 0
      ? [...tagCounts.entries()]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 12)
          .map(([tag]) => tag)
          .join("、")
      : "(无标签)";
    tableBody =
      `共 ${summarized} 张表，超出导航预算，已折叠为分类标签：${tagLine}\n` +
      `请勿猜测表内容——需要任何表的信息时，先调用 get_table_card 工具查看详情。`;
  }

  // 表清单部分（header + body）在扣除 pinned/指标预留后的预算内硬截断（防御极端长文本）
  const tableDetail = truncateToBudgetDetailed(header + tableBody, Math.max(tableBudget, header.length + 1));

  // v0.27：远程表追加在本地清单之后，只用**剩余**预算——截断发生在这一段末尾，
  // 永远不能挤掉本地表（本地表才是裸名 SQL 的落脚点）。
  const remaining = Math.max(0, tableBudget - tableDetail.text.length);
  const remoteDetail = remaining > 0
    ? truncateToBudgetDetailed(remoteSection, remaining)
    : { text: "", truncated: remoteSection.length > 0 };

  return {
    table: tableDetail.text + remoteDetail.text,
    pinned: pinnedSection,
    metrics: metricsSection,
    text: tableDetail.text + remoteDetail.text + pinnedSection + metricsSection,
    collapsed,
    tableTruncated: tableDetail.truncated || remoteDetail.truncated,
    tableCount: tables.length,
    remoteCount: remote.length,
    pinnedTotal,
    metricsTotal,
  };
}

/**
 * 渲染完整 L0 导航段（兼容旧调用方）。
 *
 * 等价于 `renderNavContextParts(input).text`，v0.25 起由 assembler 直接调用 parts 版本。
 */
export function renderNavContext(input: NavContextInput): string {
  return renderNavContextParts(input).text;
}
