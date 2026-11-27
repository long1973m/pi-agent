/**
 * v0.34 MP-1 — 分析地图存储
 *
 * 一句话：把「钉住的分析节点」连同它们的关系存进项目目录，**地图文件是权威**，
 * `index.json` 只是列表页用的轻量清单。
 *
 * 三条约束：
 * 1. **快照不可变**：节点的 `card` / `visual` / `pinnedAt` 创建后不可修改；
 *    PATCH 只接受 `title` / `note` / `position` / `groupId`。
 * 2. **有界且明确报错**：地图 20 张、节点 200 个、边 500 条、分组 50 个、
 *    单图 8MB；超了就是对应的错误码，不静默丢弃。
 * 3. **地图是 DAG**：自环、重复 `(from, to, kind)`、端点不存在、成环全部拒绝。
 *
 * 落盘：
 * - `<projectDir>/maps/index.json`  → `RevisionedStore<MapIndex>`
 * - `<projectDir>/maps/<mapId>.json` → `RevisionedStore<AnalysisMap>`（**每图一个实例，按需创建并缓存**）
 *
 * 为什么每图一个实例：`RevisionedStore` 会记住当前 revision，拖一次节点只写当前图；
 * 每次请求都 new 一遍会让缓存机会全部落空，也更容易把 revision 读成 0。
 */

import { existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";

import { RevisionedStore, RevisionConflictError } from "../store/revisioned-store.js";
import { createLogger } from "../utils/logger.js";
import { snapshotAnswerCard } from "../analysis/snapshot.js";
import { sanitizeVisual } from "./capture-visual.js";
import { suggestEdges, type EdgeSuggestion } from "./suggestions.js";
import type {
  AnalysisMap,
  MapEdge,
  MapGroup,
  MapIndex,
  MapNode,
  MapNodeVisual,
  MapSummary,
} from "./types.js";

const logger = createLogger("maps");

// ============================================================================
// 容量与格式常量（spec §3.3）
// ============================================================================

/** 每项目最多地图数 */
export const MAX_MAPS = 20;
/** 每图最多节点数 */
export const MAX_NODES = 200;
/** 每图最多边数 */
export const MAX_EDGES = 500;
/** 每图最多分组数 */
export const MAX_GROUPS = 50;
/** 单图文件上限（字节） */
export const MAX_MAP_BYTES = 8 * 1024 * 1024;
/** 标题上限（字符） */
export const MAX_TITLE_CHARS = 120;
/** 备注上限（字符） */
export const MAX_NOTE_CHARS = 2000;
/** 边备注上限（字符） */
export const MAX_EDGE_LABEL_CHARS = 80;
/** 分组标题上限（字符） */
export const MAX_GROUP_TITLE_CHARS = 120;
/** 一次批量坐标更新的上限 */
export const MAX_POSITION_UPDATES = 200;
/** 坐标允许范围 */
export const POSITION_MIN = -100_000;
export const POSITION_MAX = 100_000;

/** mapId 允许的形状（拼接路径前必须过这一关） */
const MAP_ID_RE = /^map-[a-z0-9-]{6,}$/;

const EDGE_KINDS = new Set(["derived", "compares", "related", "cross"]);
const EDGE_ORIGINS = new Set(["rule", "user", "llm"]);
const NODE_SOURCE_KINDS = new Set(["chat", "query", "chain", "board", "cross", "manual"]);

/** 边没有显式依据时的默认文案（spec §4.3：basis 不能为空） */
const EDGE_DEFAULT_BASIS: Record<MapEdge["kind"], string> = {
  derived: "派生",
  compares: "对比",
  related: "相关",
  cross: "交叉分析",
};

// ============================================================================
// 错误类（spec §4.6）
// ============================================================================

/** 地图 / 节点 / 边 / 分组不存在的统一基类 */
export class MapNotFoundError extends Error {
  readonly code: string;
  constructor(code: string, message: string, readonly extra?: Record<string, unknown>) {
    super(message);
    this.name = "MapNotFoundError";
    this.code = code;
  }
}

export class MapInvalidError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "MapInvalidError";
    this.code = code;
  }
}

export class MapLimitError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "MapLimitError";
    this.code = code;
  }
}

export class MapTooLargeError extends Error {
  readonly code = "MAP_TOO_LARGE";
  constructor(message = "地图文件超过 8MB，请删掉一些节点或减少图表数据") {
    super(message);
    this.name = "MapTooLargeError";
  }
}

/** 同一张地图里重复钉同一张卡片；带上已存在的 nodeId 方便前端定位 */
export class NodeAlreadyPinnedError extends Error {
  readonly code = "NODE_ALREADY_PINNED";
  constructor(readonly nodeId: string, message = "这张卡片已经在这张地图里了") {
    super(message);
    this.name = "NodeAlreadyPinnedError";
  }
}

/** 新边会让地图成环（地图必须是 DAG） */
export class EdgeCycleError extends Error {
  readonly code = "EDGE_CYCLE";
  constructor(message = "这条关系会让地图成环，请换一个方向或删掉环上的旧边") {
    super(message);
    this.name = "EdgeCycleError";
  }
}

/** 图表快照超限且截断后仍超（仅 captured 路径用） */
export class VisualTooLargeError extends Error {
  readonly code = "VISUAL_TOO_LARGE";
  constructor(message = "图表数据超过 256KB，已无法截断到可存储大小") {
    super(message);
    this.name = "VisualTooLargeError";
  }
}

// ============================================================================
// 输入类型（来自请求体，字段一律 unknown）
// ============================================================================

export interface NodeInput {
  card?: unknown;
  title?: unknown;
  question?: unknown;
  note?: unknown;
  position?: unknown;
  visual?: unknown;
  /** 节点来源（chat / query / chain / board / cross / manual） */
  source?: unknown;
  /** 允许重复钉同一张卡片（重新取数、同一结论多视角） */
  allowDuplicate?: unknown;
}

export interface NodePatch {
  title?: unknown;
  note?: unknown;
  position?: unknown;
  groupId?: unknown;
}

export interface EdgeInput {
  from?: unknown;
  to?: unknown;
  kind?: unknown;
  label?: unknown;
  origin?: unknown;
  basis?: unknown;
}

export interface EdgePatch {
  kind?: unknown;
  label?: unknown;
  basis?: unknown;
}

export interface GroupInput {
  title?: unknown;
  nodeIds?: unknown;
  collapsed?: unknown;
}

export interface GroupPatch {
  title?: unknown;
  nodeIds?: unknown;
  collapsed?: unknown;
}

export interface PositionInput {
  nodeId?: unknown;
  x?: unknown;
  y?: unknown;
}

// ============================================================================
// 小工具
// ============================================================================

/** 字符串字段：截断 + 去空白；非字符串一律忽略（不猜） */
function readText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
}

/** 坐标：必须是有限数字且在允许范围内 */
function readCoordinate(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  if (value < POSITION_MIN || value > POSITION_MAX) return undefined;
  return value;
}

/** 位置解析：返回 undefined 表示非法 */
function readPosition(value: unknown): { x: number; y: number } | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as { x?: unknown; y?: unknown };
  const x = readCoordinate(raw.x);
  const y = readCoordinate(raw.y);
  if (x === undefined || y === undefined) return undefined;
  return { x, y };
}

/** 标题：必填、非空、截断 */
function requireTitle(value: unknown, max = MAX_TITLE_CHARS): string {
  const title = readText(value, max);
  if (!title) throw new MapInvalidError("MAP_INVALID", "标题不能为空");
  return title;
}

function makeId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** mapId 校验：形状 + 禁止路径穿越（拼路径前必须调用） */
export function assertValidMapId(id: unknown): string {
  if (typeof id !== "string" || !id) {
    throw new MapInvalidError("MAP_INVALID", "mapId 不能为空");
  }
  // 先挡穿越：`..`、分隔符、绝对路径即使侥幸符合正则也不接受
  if (id.includes("..") || id.includes("/") || id.includes("\\") || id.startsWith(".")) {
    throw new MapInvalidError("MAP_INVALID", "mapId 含非法路径字符");
  }
  if (!MAP_ID_RE.test(id)) {
    throw new MapInvalidError("MAP_INVALID", "mapId 格式不合法（应为 map- 开头的小写串）");
  }
  return id;
}

function isMapShaped(value: unknown): value is AnalysisMap {
  if (!value || typeof value !== "object") return false;
  const map = value as Partial<AnalysisMap>;
  return map.mapVersion === 1
    && typeof map.id === "string"
    && typeof map.title === "string"
    && Array.isArray(map.nodes)
    && Array.isArray(map.edges)
    && Array.isArray(map.groups);
}

function isSummaryShaped(value: unknown): value is MapSummary {
  if (!value || typeof value !== "object") return false;
  const summary = value as Partial<MapSummary>;
  return typeof summary.id === "string" && typeof summary.title === "string";
}

/** 所有节点的 id 集合（用于端点校验） */
function nodeIdsOf(map: AnalysisMap): Set<string> {
  return new Set(map.nodes.map((node) => node.id));
}

/**
 * 边加入后是否成环（DFS 颜色标记）。
 *
 * 只在「已经加上新边」的邻接表上跑一次；O(V+E)，200 节点/500 边毫无压力。
 */
function hasCycle(nodes: MapNode[], edges: MapEdge[]): boolean {
  const adjacency = new Map<string, string[]>();
  for (const node of nodes) adjacency.set(node.id, []);
  for (const edge of edges) {
    const list = adjacency.get(edge.from);
    if (list) list.push(edge.to);
  }
  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const color = new Map<string, number>();
  for (const node of nodes) color.set(node.id, WHITE);

  const visit = (start: string): boolean => {
    // 显式栈：避免深图把 JS 调用栈打爆（200 个节点其实够用，但边可以到 500）
    const stack: Array<{ id: string; index: number }> = [{ id: start, index: 0 }];
    color.set(start, GRAY);
    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      const neighbours = adjacency.get(frame.id) ?? [];
      if (frame.index >= neighbours.length) {
        color.set(frame.id, BLACK);
        stack.pop();
        continue;
      }
      const next = neighbours[frame.index];
      frame.index += 1;
      const nextColor = color.get(next) ?? WHITE;
      if (nextColor === GRAY) return true;
      if (nextColor === WHITE) {
        color.set(next, GRAY);
        stack.push({ id: next, index: 0 });
      }
    }
    return false;
  };

  for (const node of nodes) {
    if ((color.get(node.id) ?? WHITE) === WHITE && visit(node.id)) return true;
  }
  return false;
}

// ============================================================================
// Store
// ============================================================================

export class AnalysisMapStore {
  private readonly projectDir: string;
  private readonly indexStore: RevisionedStore<MapIndex>;
  /** 每图一个实例，按需创建并缓存：拖动只写当前图，revision 也跟得上 */
  private readonly mapStores = new Map<string, RevisionedStore<AnalysisMap>>();

  constructor(projectDir: string) {
    this.projectDir = projectDir;
    this.indexStore = new RevisionedStore<MapIndex>(join(projectDir, "maps", "index.json"));
  }

  // --------------------------------------------------------------------------
  // 内部读写
  // --------------------------------------------------------------------------

  private readIndex(): { data: MapIndex; revision: number } {
    const disk = this.indexStore.read();
    const maps = disk?.data?.maps;
    return {
      data: { maps: Array.isArray(maps) ? maps.filter(isSummaryShaped) : [] },
      revision: disk?.revision ?? 0,
    };
  }

  /** 某张地图的专属 store（不存在时创建并缓存） */
  private storeFor(mapId: string): RevisionedStore<AnalysisMap> {
    assertValidMapId(mapId);
    const cached = this.mapStores.get(mapId);
    if (cached) return cached;
    const created = new RevisionedStore<AnalysisMap>(join(this.projectDir, "maps", `${mapId}.json`));
    this.mapStores.set(mapId, created);
    return created;
  }

  private readMap(mapId: string): { map: AnalysisMap; revision: number } | undefined {
    const disk = this.storeFor(mapId).read();
    if (!disk || !isMapShaped(disk.data)) return undefined;
    const map = disk.data;
    if (map.id !== mapId) return undefined;
    return { map, revision: disk.revision };
  }

  private requireMap(mapId: string): { map: AnalysisMap; revision: number } {
    const found = this.readMap(mapId);
    if (!found) throw new MapNotFoundError("MAP_NOT_FOUND", "分析地图不存在或已被删除");
    return found;
  }

  /**
   * 写地图文件。所有写入口都走这里：
   * 8MB 检查 → RevisionedStore 原子写 → 尽力更新 index 计数。
   */
  private writeMap(
    map: AnalysisMap,
    expectedRevision: number,
    audit: string,
  ): { revision: number } {
    const now = new Date().toISOString();
    const updated: AnalysisMap = { ...map, updatedAt: now };
    const serialized = JSON.stringify(updated);
    if (serialized.length > MAX_MAP_BYTES) {
      throw new MapTooLargeError();
    }
    const written = this.storeFor(updated.id).write(updated, expectedRevision, `maps/${updated.id}`, audit);
    this.touchIndex(updated);
    return { revision: written.revision };
  }

  /** 建图时 index 也要多一行；失败映射为 store 错误 */
  private writeIndex(next: MapIndex, expectedRevision: number, audit: string): number {
    return this.indexStore.write(next, expectedRevision, "maps/index", audit).revision;
  }

  /**
   * 尽力更新 index 里的计数缓存。失败只记日志——
   * 地图文件已经写成功，列表页的数字落后一格不是错误。
   */
  private touchIndex(map: AnalysisMap): void {
    try {
      const { data, revision } = this.readIndex();
      const found = data.maps.find((summary) => summary.id === map.id);
      if (!found) return; // 清单里没有：可能是删图流程，交给调用方
      const shouldUpdate =
        found.nodeCount !== map.nodes.length
        || found.edgeCount !== map.edges.length
        || found.updatedAt !== map.updatedAt
        || found.title !== map.title;
      if (!shouldUpdate) return;
      const maps = data.maps.map((summary) =>
        summary.id === map.id
          ? {
              ...summary,
              title: map.title,
              nodeCount: map.nodes.length,
              edgeCount: map.edges.length,
              updatedAt: map.updatedAt,
            }
          : summary,
      );
      this.indexStore.write({ maps }, revision, `maps/index:${map.id}`, "counts");
    } catch (err) {
      logger.warn(`index 计数更新失败（不影响地图写入）: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** 把地图投影成清单行（新鲜读取，不信 index 缓存） */
  private summaryOf(map: AnalysisMap): MapSummary {
    return {
      id: map.id,
      title: map.title,
      nodeCount: map.nodes.length,
      edgeCount: map.edges.length,
      createdAt: map.createdAt,
      updatedAt: map.updatedAt,
    };
  }

  // --------------------------------------------------------------------------
  // 地图级
  // --------------------------------------------------------------------------

  list(): { maps: MapSummary[]; revision: number } {
    const { data, revision } = this.readIndex();
    return { maps: data.maps, revision };
  }

  create(title: unknown, expectedIndexRevision = -1): { map: AnalysisMap; revision: number } {
    const name = requireTitle(title);
    const { data, revision } = this.readIndex();
    if (data.maps.length >= MAX_MAPS) {
      throw new MapLimitError(`MAP_LIMIT`, `每个项目最多 ${MAX_MAPS} 张分析地图，请先删除不用的`);
    }

    const now = new Date().toISOString();
    const id = `map-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    assertValidMapId(id);
    const map: AnalysisMap = {
      mapVersion: 1,
      id,
      title: name,
      createdAt: now,
      updatedAt: now,
      nodes: [],
      edges: [],
      groups: [],
    };

    // 先写地图文件，再写清单：中途崩溃时最多留下一张孤儿文件（不可见），
    // 反过来则会留下一条指向不存在文件的清单项（列表页 404）。
    this.storeFor(id).write(map, -1, `maps/${id}`, "+create");
    try {
      const indexRevision = this.writeIndex(
        { maps: [this.summaryOf(map), ...data.maps] },
        expectedIndexRevision === -1 ? revision : expectedIndexRevision,
        `+${id}`,
      );
      return { map, revision: indexRevision };
    } catch (err) {
      // 清单写失败：清掉刚写的孤儿文件，避免占着 20 张名额又看不见
      this.deleteMapFile(id);
      this.mapStores.delete(id);
      throw err;
    }
  }

  get(id: string): { map: AnalysisMap; revision: number } | undefined {
    // 只认清单内的 id：清单外即使有同名文件也不给读
    assertValidMapId(id);
    const known = this.readIndex().data.maps.some((summary) => summary.id === id);
    if (!known) return undefined;
    return this.readMap(id);
  }

  rename(id: string, title: unknown, expectedRevision = -1): { map: AnalysisMap; revision: number } {
    assertValidMapId(id);
    const name = requireTitle(title);
    const { map, revision } = this.requireMap(id);
    const updated: AnalysisMap = { ...map, title: name, updatedAt: new Date().toISOString() };
    const written = this.writeMap(updated, expectedRevision === -1 ? revision : expectedRevision, "rename");
    return { map: updated, revision: written.revision };
  }

  /**
   * 删除：先删文件、再从清单移除。
   *
   * 地图文件的 revision 仍然校验（删掉别人刚改的图是不可恢复的破坏）；
   * 但**不**对 index revision 做 CAS——spec §3.6 允许清单版本变化后照样删，
   * 否则列表页旧标签页会让用户永远删不掉。
   */
  remove(id: string, expectedRevision = -1): { revision: number } {
    assertValidMapId(id);
    const { revision } = this.requireMap(id);
    if (expectedRevision !== -1 && expectedRevision !== revision) {
      throw new RevisionConflictError(
        `地图已被其他进程更新（当前版本: ${revision}，期望版本: ${expectedRevision}），请刷新后重试`,
      );
    }
    this.deleteMapFile(id);
    const { data, revision: indexRevision } = this.readIndex();
    const written = this.indexStore.write(
      { maps: data.maps.filter((summary) => summary.id !== id) },
      indexRevision,
      `maps/index:${id}`,
      "delete",
    );
    this.mapStores.delete(id);
    return { revision: written.revision };
  }

  /** 删除地图文件及其 .bak / .corrupt 兄弟文件（永久删除，不做回收站） */
  private deleteMapFile(id: string): void {
    const path = join(this.projectDir, "maps", `${id}.json`);
    for (const candidate of [path, `${path}.bak`]) {
      try {
        if (existsSync(candidate)) unlinkSync(candidate);
      } catch (err) {
        logger.warn(`删除地图文件失败 ${candidate}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // --------------------------------------------------------------------------
  // 节点
  // --------------------------------------------------------------------------

  addNode(id: string, input: NodeInput, expectedRevision = -1): { node: MapNode; revision: number } {
    assertValidMapId(id);
    const { map, revision } = this.requireMap(id);

    // 1) 卡片校验 + 深拷贝（钉住那一刻之后不可变）
    const card = snapshotAnswerCard(input.card);
    if (!card) throw new MapInvalidError("CARD_INVALID", "答案卡不合法：需要 cardVersion 1 与字符串 sql");
    if (!card.sql.trim()) throw new MapInvalidError("CARD_INVALID", "答案卡缺少 sql，无法入图");
    if (typeof card.rowCount !== "number" || !Number.isFinite(card.rowCount)) {
      throw new MapInvalidError("CARD_INVALID", "答案卡缺少 rowCount，无法入图");
    }

    // 2) 去重：同图同 card.id 默认拒绝；allowDuplicate 时建副本
    const duplicate = map.nodes.find((node) => node.card?.id && node.card.id === card.id);
    if (duplicate && input.allowDuplicate !== true) {
      throw new NodeAlreadyPinnedError(duplicate.id);
    }

    // 3) 容量
    if (map.nodes.length >= MAX_NODES) {
      throw new MapLimitError("NODE_LIMIT", `每张地图最多 ${MAX_NODES} 个节点，请先删掉不用的`);
    }

    // 4) 字段
    const question = readText(input.question, MAX_NOTE_CHARS) ?? readText(card.question, MAX_NOTE_CHARS);
    const fallbackTitle = question ? question.slice(0, 80) : card.headline?.label;
    const title = readText(input.title, MAX_TITLE_CHARS) ?? fallbackTitle ?? `节点 ${map.nodes.length + 1}`;
    const note = readText(input.note, MAX_NOTE_CHARS);
    const position = readPosition(input.position) ?? { x: 0, y: 0 };

    // 5) 图表快照（外部清洗，不合法就不存；钉入本身不因此失败）
    let visual: MapNodeVisual | undefined;
    if (input.visual !== undefined && input.visual !== null) {
      const sanitized = sanitizeVisual(input.visual);
      if (sanitized.ok) visual = sanitized.visual;
    }

    const now = new Date().toISOString();
    const node: MapNode = {
      id: makeId("node"),
      title,
      ...(question ? { question } : {}),
      card,
      ...(visual ? { visual } : {}),
      ...(note ? { note } : {}),
      position,
      pinnedAt: now,
    };
    if (input.source && typeof input.source === "object") {
      const raw = input.source as { kind?: unknown; ref?: unknown };
      const kind = typeof raw.kind === "string" && NODE_SOURCE_KINDS.has(raw.kind) ? raw.kind : undefined;
      if (kind) {
        const ref = typeof raw.ref === "string" ? raw.ref : undefined;
        node.source = ref ? { kind: kind as NonNullable<MapNode["source"]>["kind"], ref } : { kind: kind as NonNullable<MapNode["source"]>["kind"] };
      }
    }
    // spec §3.4：allowDuplicate 建的副本，source.ref 指向原节点
    if (duplicate) {
      node.source = { kind: node.source?.kind ?? "manual", ref: duplicate.id };
    }

    const updated: AnalysisMap = {
      ...map,
      nodes: [...map.nodes, node],
      updatedAt: now,
    };
    const written = this.writeMap(updated, expectedRevision === -1 ? revision : expectedRevision, `+node ${node.id}`);
    return { node, revision: written.revision };
  }

  updateNode(
    id: string,
    nodeId: string,
    patch: NodePatch,
    expectedRevision = -1,
  ): { node: MapNode; revision: number } {
    assertValidMapId(id);
    const { map, revision } = this.requireMap(id);
    const target = map.nodes.find((node) => node.id === nodeId);
    if (!target) throw new MapNotFoundError("NODE_NOT_FOUND", "节点不存在或已被删除");

    // 不可变字段：card / visual / pinnedAt / question / source 一律不读（传了也忽略）
    const next: MapNode = { ...target };
    let groups: MapGroup[] = map.groups;

    if (patch.title !== undefined) {
      const title = readText(patch.title, MAX_TITLE_CHARS);
      if (!title) throw new MapInvalidError("NODE_INVALID", "节点标题不能为空");
      next.title = title;
    }
    if (patch.note !== undefined) {
      if (patch.note === null) {
        delete next.note;
      } else {
        const note = readText(patch.note, MAX_NOTE_CHARS);
        if (note) next.note = note;
        else delete next.note;
      }
    }
    if (patch.position !== undefined) {
      const position = readPosition(patch.position);
      if (!position) throw new MapInvalidError("NODE_INVALID", "坐标必须是 [-100000, 100000] 内的有限数字");
      next.position = position;
    }
    if (patch.groupId !== undefined) {
      if (patch.groupId === null || patch.groupId === "") {
        delete next.groupId;
        groups = groups.map((group) =>
          group.nodeIds.includes(nodeId)
            ? { ...group, nodeIds: group.nodeIds.filter((entry) => entry !== nodeId) }
            : group,
        );
      } else {
        const groupId = typeof patch.groupId === "string" ? patch.groupId : "";
        const group = map.groups.find((entry) => entry.id === groupId);
        if (!group) throw new MapInvalidError("GROUP_INVALID", "分组不存在");
        next.groupId = groupId;
        // 一个节点最多属于一个组：从其他组里摘掉，再挂到目标组
        groups = groups.map((entry) => {
          const without = entry.nodeIds.filter((candidate) => candidate !== nodeId);
          if (entry.id === groupId) return { ...entry, nodeIds: [...without, nodeId] };
          return without.length === entry.nodeIds.length ? entry : { ...entry, nodeIds: without };
        });
      }
    }

    const updated: AnalysisMap = {
      ...map,
      nodes: map.nodes.map((node) => (node.id === nodeId ? next : node)),
      groups,
      updatedAt: new Date().toISOString(),
    };
    const written = this.writeMap(updated, expectedRevision === -1 ? revision : expectedRevision, `~node ${nodeId}`);
    return { node: next, revision: written.revision };
  }

  /** 删节点时从分组摘除；这里只产出新数组，不改入参（store 读出来的对象可能是缓存引用） */
  private groupsWithoutNode(map: AnalysisMap, nodeId: string): MapGroup[] {
    return map.groups.map((group) => {
      if (!group.nodeIds.includes(nodeId)) return group;
      return { ...group, nodeIds: group.nodeIds.filter((entry) => entry !== nodeId) };
    });
  }

  /** 删节点：级联删相连边，并从分组移除 */
  removeNode(id: string, nodeId: string, expectedRevision = -1): { revision: number } {
    assertValidMapId(id);
    const { map, revision } = this.requireMap(id);
    if (!map.nodes.some((node) => node.id === nodeId)) {
      throw new MapNotFoundError("NODE_NOT_FOUND", "节点不存在或已被删除");
    }

    const groups = this.groupsWithoutNode(map, nodeId);
    const updated: AnalysisMap = {
      ...map,
      nodes: map.nodes.filter((node) => node.id !== nodeId),
      edges: map.edges.filter((edge) => edge.from !== nodeId && edge.to !== nodeId),
      groups,
      updatedAt: new Date().toISOString(),
    };
    const written = this.writeMap(updated, expectedRevision === -1 ? revision : expectedRevision, `-node ${nodeId}`);
    return { revision: written.revision };
  }

  // --------------------------------------------------------------------------
  // 边
  // --------------------------------------------------------------------------

  addEdge(id: string, input: EdgeInput, expectedRevision = -1): { edge: MapEdge; revision: number } {
    assertValidMapId(id);
    const { map, revision } = this.requireMap(id);

    const from = typeof input.from === "string" ? input.from : "";
    const to = typeof input.to === "string" ? input.to : "";
    const kind = typeof input.kind === "string" ? input.kind : "";
    const origin = typeof input.origin === "string" ? input.origin : "user";
    if (!EDGE_KINDS.has(kind)) {
      throw new MapInvalidError("EDGE_INVALID", "边类型必须是 derived / compares / related / cross");
    }
    if (!EDGE_ORIGINS.has(origin)) {
      throw new MapInvalidError("EDGE_INVALID", "边来源必须是 rule / user / llm");
    }

    const ids = nodeIdsOf(map);
    if (!ids.has(from) || !ids.has(to)) {
      throw new MapInvalidError("EDGE_INVALID", "边的端点节点不存在");
    }
    if (from === to) throw new MapInvalidError("EDGE_INVALID", "不允许自环");

    // 重复 (from, to, kind)：幂等返回已有边（spec §6.3 允许两种处理，这里选幂等，
    // 这样前端双击、或「建议边确认」重放都不会报错）
    const existing = map.edges.find((edge) => edge.from === from && edge.to === to && edge.kind === kind);
    if (existing) return { edge: existing, revision };

    if (map.edges.length >= MAX_EDGES) {
      throw new MapLimitError("EDGE_LIMIT", `每张地图最多 ${MAX_EDGES} 条关系，请先删掉不用的`);
    }

    const now = new Date().toISOString();
    const label = readText(input.label, MAX_EDGE_LABEL_CHARS);
    const basis = readText(input.basis, MAX_EDGE_LABEL_CHARS) ?? EDGE_DEFAULT_BASIS[kind as MapEdge["kind"]];
    const edge: MapEdge = {
      id: makeId("edge"),
      from,
      to,
      kind: kind as MapEdge["kind"],
      origin: origin as MapEdge["origin"],
      ...(label ? { label } : {}),
      // spec §4.3：basis 为空时用 kind 的默认文案，不落空
      ...(basis ? { basis } : {}),
      createdAt: now,
    };

    // 成环检测：地图是 DAG
    if (hasCycle(map.nodes, [...map.edges, edge])) {
      throw new EdgeCycleError();
    }

    const updated: AnalysisMap = {
      ...map,
      edges: [...map.edges, edge],
      updatedAt: now,
    };
    const written = this.writeMap(updated, expectedRevision === -1 ? revision : expectedRevision, `+edge ${edge.id}`);
    return { edge, revision: written.revision };
  }

  updateEdge(
    id: string,
    edgeId: string,
    patch: EdgePatch,
    expectedRevision = -1,
  ): { edge: MapEdge; revision: number } {
    assertValidMapId(id);
    const { map, revision } = this.requireMap(id);
    const target = map.edges.find((edge) => edge.id === edgeId);
    if (!target) throw new MapNotFoundError("EDGE_NOT_FOUND", "关系不存在或已被删除");

    const next: MapEdge = { ...target };
    if (patch.kind !== undefined) {
      const kind = typeof patch.kind === "string" ? patch.kind : "";
      if (!EDGE_KINDS.has(kind)) {
        throw new MapInvalidError("EDGE_INVALID", "边类型必须是 derived / compares / related / cross");
      }
      if (kind !== target.kind) {
        // 改 type 等同于新建一条：同样要过重复与成环
        const duplicate = map.edges.find(
          (edge) => edge.id !== edgeId && edge.from === target.from && edge.to === target.to && edge.kind === kind,
        );
        if (duplicate) throw new MapInvalidError("EDGE_INVALID", "已经存在同类型的关系");
        const others = map.edges.filter((edge) => edge.id !== edgeId);
        if (hasCycle(map.nodes, [...others, { ...target, kind: kind as MapEdge["kind"] }])) {
          throw new EdgeCycleError();
        }
        next.kind = kind as MapEdge["kind"];
      }
    }
    if (patch.label !== undefined) {
      const label = readText(patch.label, MAX_EDGE_LABEL_CHARS);
      if (label) next.label = label;
      else delete next.label;
    }
    if (patch.basis !== undefined) {
      const basis = readText(patch.basis, MAX_EDGE_LABEL_CHARS);
      if (basis) next.basis = basis;
      else delete next.basis;
    }

    const updated: AnalysisMap = {
      ...map,
      edges: map.edges.map((edge) => (edge.id === edgeId ? next : edge)),
      updatedAt: new Date().toISOString(),
    };
    const written = this.writeMap(updated, expectedRevision === -1 ? revision : expectedRevision, `~edge ${edgeId}`);
    return { edge: next, revision: written.revision };
  }

  removeEdge(id: string, edgeId: string, expectedRevision = -1): { revision: number } {
    assertValidMapId(id);
    const { map, revision } = this.requireMap(id);
    if (!map.edges.some((edge) => edge.id === edgeId)) {
      throw new MapNotFoundError("EDGE_NOT_FOUND", "关系不存在或已被删除");
    }
    const updated: AnalysisMap = {
      ...map,
      edges: map.edges.filter((edge) => edge.id !== edgeId),
      updatedAt: new Date().toISOString(),
    };
    const written = this.writeMap(updated, expectedRevision === -1 ? revision : expectedRevision, `-edge ${edgeId}`);
    return { revision: written.revision };
  }

  // --------------------------------------------------------------------------
  // 分组
  // --------------------------------------------------------------------------

  createGroup(id: string, input: GroupInput, expectedRevision = -1): { group: MapGroup; revision: number } {
    assertValidMapId(id);
    const { map, revision } = this.requireMap(id);
    const title = readText(input.title, MAX_GROUP_TITLE_CHARS);
    if (!title) throw new MapInvalidError("GROUP_INVALID", "分组标题不能为空");
    if (map.groups.length >= MAX_GROUPS) {
      throw new MapLimitError("GROUP_LIMIT", `每张地图最多 ${MAX_GROUPS} 个分组，请先解散不用的`);
    }

    const nodeIds = this.readGroupMembers(map, input.nodeIds);
    const now = new Date().toISOString();
    const group: MapGroup = {
      id: makeId("grp"),
      title,
      nodeIds,
      ...(input.collapsed === true ? { collapsed: true } : {}),
      createdAt: now,
      updatedAt: now,
    };

    // 成员节点同步 groupId（一个节点最多属于一个组 → 从旧组摘掉）
    const nodes = map.nodes.map((node) => {
      if (!nodeIds.includes(node.id)) return node;
      return { ...node, groupId: group.id };
    });
    const groups = map.groups.map((entry) => {
      const kept = entry.nodeIds.filter((nodeId) => !nodeIds.includes(nodeId));
      return kept.length === entry.nodeIds.length ? entry : { ...entry, nodeIds: kept, updatedAt: now };
    });

    const updated: AnalysisMap = {
      ...map,
      nodes,
      groups: [...groups, group],
      updatedAt: now,
    };
    const written = this.writeMap(updated, expectedRevision === -1 ? revision : expectedRevision, `+group ${group.id}`);
    return { group, revision: written.revision };
  }

  updateGroup(
    id: string,
    groupId: string,
    patch: GroupPatch,
    expectedRevision = -1,
  ): { group: MapGroup; revision: number } {
    assertValidMapId(id);
    const { map, revision } = this.requireMap(id);
    const target = map.groups.find((group) => group.id === groupId);
    if (!target) throw new MapInvalidError("GROUP_INVALID", "分组不存在或已被解散");

    const now = new Date().toISOString();
    let nodeIds = target.nodeIds;
    let title = target.title;
    if (patch.title !== undefined) {
      const nextTitle = readText(patch.title, MAX_GROUP_TITLE_CHARS);
      if (!nextTitle) throw new MapInvalidError("GROUP_INVALID", "分组标题不能为空");
      title = nextTitle;
    }
    if (patch.nodeIds !== undefined) {
      nodeIds = this.readGroupMembers(map, patch.nodeIds);
    }
    const collapsed =
      patch.collapsed === undefined ? target.collapsed === true : patch.collapsed === true;

    const next: MapGroup = {
      id: target.id,
      title,
      nodeIds,
      ...(collapsed ? { collapsed: true } : {}),
      createdAt: target.createdAt,
      updatedAt: now,
    };

    // 成员变更：新成员挂上 groupId，被移出的清掉（只清指向本组的）
    const nodes = map.nodes.map((node) => {
      if (nodeIds.includes(node.id)) return { ...node, groupId: groupId };
      if (node.groupId === groupId) {
        const { groupId: _drop, ...rest } = node;
        return rest as MapNode;
      }
      return node;
    });
    // 新成员若还在别的组里，从那边摘掉
    const groups = map.groups
      .filter((group) => group.id !== groupId)
      .map((group) => {
        const kept = group.nodeIds.filter((nodeId) => !nodeIds.includes(nodeId));
        return kept.length === group.nodeIds.length ? group : { ...group, nodeIds: kept, updatedAt: now };
      });

    const updated: AnalysisMap = {
      ...map,
      nodes,
      groups: [...groups, next].sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0)),
      updatedAt: now,
    };
    const written = this.writeMap(updated, expectedRevision === -1 ? revision : expectedRevision, `~group ${groupId}`);
    return { group: next, revision: written.revision };
  }

  /** 解散分组：只删组，不删节点 */
  removeGroup(id: string, groupId: string, expectedRevision = -1): { revision: number } {
    assertValidMapId(id);
    const { map, revision } = this.requireMap(id);
    if (!map.groups.some((group) => group.id === groupId)) {
      throw new MapNotFoundError("GROUP_INVALID", "分组不存在或已被解散");
    }
    const nodes = map.nodes.map((node) => {
      if (node.groupId !== groupId) return node;
      const { groupId: _drop, ...rest } = node;
      return rest as MapNode;
    });
    const updated: AnalysisMap = {
      ...map,
      nodes,
      groups: map.groups.filter((group) => group.id !== groupId),
      updatedAt: new Date().toISOString(),
    };
    const written = this.writeMap(updated, expectedRevision === -1 ? revision : expectedRevision, `-group ${groupId}`);
    return { revision: written.revision };
  }

  /** 分组节点列表校验：都是本图节点；不允许嵌套（v0.34） */
  private readGroupMembers(map: AnalysisMap, value: unknown): string[] {
    if (value === undefined) return [];
    if (!Array.isArray(value)) {
      throw new MapInvalidError("GROUP_INVALID", "nodeIds 必须是节点 id 数组");
    }
    const ids = nodeIdsOf(map);
    const seen = new Set<string>();
    const out: string[] = [];
    for (const entry of value) {
      if (typeof entry !== "string" || !ids.has(entry)) {
        throw new MapInvalidError("GROUP_INVALID", `分组里的节点不存在: ${String(entry)}`);
      }
      if (seen.has(entry)) continue;
      seen.add(entry);
      out.push(entry);
    }
    return out;
  }

  // --------------------------------------------------------------------------
  // 坐标
  // --------------------------------------------------------------------------

  /**
   * 批量更新坐标。一次最多 200 个；只更新存在的节点；
   * 任一坐标非法就整批拒绝（部分成功会让前端画布与磁盘状态不一致）。
   */
  updatePositions(
    id: string,
    positions: PositionInput[],
    expectedRevision = -1,
  ): { revision: number } {
    assertValidMapId(id);
    if (!Array.isArray(positions)) {
      throw new MapInvalidError("NODE_INVALID", "positions 必须是数组");
    }
    if (positions.length > MAX_POSITION_UPDATES) {
      throw new MapLimitError("NODE_LIMIT", `一次最多更新 ${MAX_POSITION_UPDATES} 个节点的坐标`);
    }
    const { map, revision } = this.requireMap(id);
    const ids = nodeIdsOf(map);

    const patch = new Map<string, { x: number; y: number }>();
    for (const entry of positions) {
      if (!entry || typeof entry !== "object") {
        throw new MapInvalidError("NODE_INVALID", "positions 的每一项必须是 { nodeId, x, y }");
      }
      const nodeId = typeof entry.nodeId === "string" ? entry.nodeId : "";
      if (!ids.has(nodeId)) {
        throw new MapNotFoundError("NODE_NOT_FOUND", `节点不存在: ${nodeId || "（空）"}`);
      }
      const x = readCoordinate(entry.x);
      const y = readCoordinate(entry.y);
      if (x === undefined || y === undefined) {
        throw new MapInvalidError("NODE_INVALID", "坐标必须是 [-100000, 100000] 内的有限数字");
      }
      patch.set(nodeId, { x, y });
    }
    if (patch.size === 0) return { revision };

    const updated: AnalysisMap = {
      ...map,
      nodes: map.nodes.map((node) => {
        const position = patch.get(node.id);
        return position ? { ...node, position } : node;
      }),
      updatedAt: new Date().toISOString(),
    };
    const written = this.writeMap(updated, expectedRevision === -1 ? revision : expectedRevision, "positions");
    return { revision: written.revision };
  }

  // --------------------------------------------------------------------------
  // 建议边（纯计算，不落盘）
  // --------------------------------------------------------------------------

  suggestions(id: string, nodeId: string): EdgeSuggestion[] {
    assertValidMapId(id);
    const found = this.readMap(id);
    if (!found) throw new MapNotFoundError("MAP_NOT_FOUND", "分析地图不存在或已被删除");
    if (!found.map.nodes.some((node) => node.id === nodeId)) {
      throw new MapNotFoundError("NODE_NOT_FOUND", "节点不存在或已被删除");
    }
    return suggestEdges(found.map, nodeId);
  }
}
