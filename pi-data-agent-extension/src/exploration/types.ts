/**
 * v0.20 — 自动探索共享类型
 *
 * 两类产物：数据关系（relations.json）与判断看板（dashboard.json）。
 * 两者都以「提议 → 确定性校验 → 落盘」为原则，AI 不直接写文件。
 */

/** 列语义角色（v0.20 轻量推断，不等于用户确认后的最终角色） */
export type ColumnRole = "key" | "time" | "measure" | "dimension" | "unknown";

/** 探索用列信息（保留原始 DB 类型字符串，便于跨方言判断） */
export interface ExplorationColumn {
  name: string;
  /** 归一化后的类型名（如 INTEGER / VARCHAR / TIMESTAMP / DECIMAL） */
  type: string;
  role: ColumnRole;
  nullable?: boolean;
}

/** 探索用表信息 */
export interface ExplorationTable {
  /** 可执行查询的限定名（本地表 = 表名；附加库 = catalog.table） */
  name: string;
  /** 展示用短名 */
  displayName: string;
  catalog: string;
  schema: string;
  /** 本地表可拿到行数；远程库跳过（避免全表 COUNT） */
  rowCount?: number;
  columns: ExplorationColumn[];
  /** 前 3 行样例（字符串已做 PII 脱敏） */
  sample?: Array<Record<string, unknown>>;
}

/** 关系来源 */
export type RelationSource = "constraint" | "inferred" | "confirmed";

export interface RelationEndpoint {
  table: string;
  column: string;
}

export interface Relation {
  id: string;
  from: RelationEndpoint;
  to: RelationEndpoint;
  kind: "many-to-one" | "one-to-many" | "one-to-one";
  source: RelationSource;
  confidence: number;
  notes?: string;
}

export interface RelationEntity {
  table: string;
  primaryKey: string[];
  role: "fact" | "dim";
}

export interface RejectedRelation {
  from: RelationEndpoint;
  to: RelationEndpoint;
  rejectedAt: string;
}

/** 生成关系图时保存的表结构快照（不含样例数据，供关系反馈后重建 Mermaid） */
export interface RelationSchemaTable {
  name: string;
  displayName: string;
  catalog: string;
  schema: string;
  rowCount?: number;
  columns: ExplorationColumn[];
}

/** relations.json 的 data 部分 */
export interface RelationsPayload {
  generatedAt: string;
  /** 数据源类型：local | sqlite | mysql 等（取项目连接配置；未知时 local） */
  sourceKind: string;
  tables: string[];
  entities: RelationEntity[];
  relations: Relation[];
  rejectedRelations: RejectedRelation[];
  /** 预生成的 Mermaid 文本（读取时无需再拿 schema） */
  mermaid: string;
  /** 生成时的表结构快照；旧版本产物没有该字段 */
  schema?: RelationSchemaTable[];
}

/** 展示用：关系接口返回 */
export interface RelationsView extends RelationsPayload {
  revision: number;
  mermaid: string;
  /** 旧版产物缺少结构快照：反馈后 Mermaid 无法重建，建议重新推断 */
  needsRegenerate?: boolean;
}

/** 看板卡片类型 */
export type CardType = "kpi" | "line" | "bar" | "pie" | "scatter" | "table";

/** 一张看板卡片（只存 SQL + 展示映射，不存数据） */
export interface DashboardCard {
  id: string;
  title: string;
  rationale: string;
  type: CardType;
  /** SELECT-only，必须可包进子查询 */
  sql: string;
  /** 维度 / 时间列（KPI 不需要） */
  x?: string;
  /** 指标列（聚合结果别名） */
  y?: string;
  unit?: string;
  limit: number;
  updatedAt: string;
}

export interface RejectedCard {
  title: string;
  reason: string;
}

export type DashboardStatus = "ready" | "stale" | "error";

/** dashboard.json 的 data 部分 */
export interface DashboardPayload {
  generatedAt: string;
  status: DashboardStatus;
  /** schema 指纹：表/列结构变化时标记 stale */
  fingerprint: string;
  cards: DashboardCard[];
  rejected: RejectedCard[];
  error?: string;
}

export interface DashboardView extends DashboardPayload {
  revision: number;
}

/** 卡片数据（按需执行该卡 SQL 的结果） */
export interface CardData {
  cardId: string;
  columns: string[];
  rows: unknown[][];
  rowCount: number;
  truncated: boolean;
  empty: boolean;
  error?: string;
}

/** GET /api/explore/status */
export interface ExploreStatus {
  running: boolean;
  pending: boolean;
  error?: string;
  relations: { exists: boolean; revision: number; generatedAt?: string; tableCount?: number };
  dashboard: {
    exists: boolean;
    revision: number;
    status?: DashboardStatus;
    generatedAt?: string;
    cardCount?: number;
  };
  autoExplore: boolean;
}

/** LLM 提议的单张卡（校验前置形态） */
export interface ProposedCard {
  title: string;
  rationale: string;
  type: CardType;
  sql: string;
  x?: string;
  y?: string;
  unit?: string;
}
