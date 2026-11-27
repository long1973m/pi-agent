/**
 * v0.34 MP-1 — 分析地图的数据结构
 *
 * 一份地图 = 一排钉住的答案卡（节点）+ 它们之间的关系（边）+ 可选的分组。
 *
 * 三条不变量（store 层负责守住）：
 * 1. 节点必须带一张答案卡快照；卡片与图表快照在创建后不可变。
 * 2. 边必须有类型（kind）与来源（origin）；地图是 DAG，不允许成环。
 * 3. 分组只是视图层的归类，一个节点最多属于一个组，v0.34 不支持嵌套。
 */

import type { AnswerCard } from "../trust/answer-card.js";

/** 地图清单（`index.json` 的 data） */
export interface MapIndex {
  maps: MapSummary[];
}

/**
 * 清单里的一行。
 *
 * `nodeCount` / `edgeCount` 是展示缓存，**地图文件才是权威**——这里只用于列表页少读文件。
 */
export interface MapSummary {
  id: string;
  title: string;
  nodeCount: number;
  edgeCount: number;
  createdAt: string;
  updatedAt: string;
}

/** 单张地图全量（`maps/<mapId>.json` 的 data） */
export interface AnalysisMap {
  mapVersion: 1;
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  nodes: MapNode[];
  edges: MapEdge[];
  groups: MapGroup[];
}

/** 一个节点 = 一次分析 */
export interface MapNode {
  id: string;
  title: string;
  question?: string;
  /** 入图那一刻的答案卡深拷贝；此后不可变 */
  card: AnswerCard;
  /** 入图那一刻的图表数据快照；不可变 */
  visual?: MapNodeVisual;
  note?: string;
  groupId?: string;
  position: { x: number; y: number };
  pinnedAt: string;
  source?: {
    kind: "chat" | "query" | "chain" | "board" | "cross" | "manual";
    ref?: string;
  };
  /** v0.35 交叉分析：来源节点与冲突快照 */
  basis?: {
    nodeIds: string[];
    conflicts: BasisConflict[];
    severity: "none" | "warn" | "block";
  };
}

/** 节点缩略图数据：优先画图，画不了就退回表格 */
export interface MapNodeVisual {
  kind: "chart" | "table" | "none";
  chartType?: "line" | "bar" | "pie" | "scatter" | "kpi" | "table";
  x?: string;
  y?: string;
  unit?: string;
  columns: Array<{ name: string; type?: string }>;
  /** ≤200 行；PII 已脱敏 */
  rows: unknown[][];
  truncated: boolean;
  piiMasked?: boolean;
  capturedAt: string;
  dataCutoff?: string;
  /**
   * captured = 现场结果（查询页等能拿到完整结果时由客户端带来）；
   * rerun = 钉住时服务端重跑（digest 一致时等价于 captured）；
   * preview = 回退到卡片 ≤20 行预览
   */
  source: "captured" | "rerun" | "preview";
  /** rerun 与 provenance 摘要不一致时为 true；界面必须提示 */
  stale?: boolean;
}

/** 一条有向边 */
export interface MapEdge {
  id: string;
  from: string;
  to: string;
  kind: "derived" | "compares" | "related" | "cross";
  label?: string;
  origin: "rule" | "user" | "llm";
  /** 人话依据，如「链顺序」「下钻:top_n」「同口径」「同表」 */
  basis?: string;
  createdAt: string;
}

/** 分组：仅做视图归类，不改变拓扑 */
export interface MapGroup {
  id: string;
  title: string;
  /** 节点通过 groupId 归属；组内节点必须属于本图 */
  nodeIds: string[];
  collapsed?: boolean;
  createdAt: string;
  updatedAt: string;
}

/** v0.35 交叉分析的冲突快照（v0.34 只定义类型，不产生） */
export interface BasisConflict {
  code: "caliber" | "window" | "granularity" | "sample_unit" | "source" | "partial";
  severity: "warn" | "block";
  message: string;
  nodeIds: string[];
}
