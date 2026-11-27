/**
 * v0.34 MP-1 — 分析地图存储
 *
 * 要守的：
 * - 卡片快照钉住后不再变（深拷贝）
 * - 容量有界：地图 20 / 节点 200 / 边 500 / 分组 50 / 单图 8MB
 * - 地图是 DAG：自环、端点不存在、成环明确拒绝
 * - revision 冲突 409；index 计数只是缓存，地图文件才是权威
 * - 项目隔离：两个 projectDir 互相看不见
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AnalysisMapStore,
  EdgeCycleError,
  MAX_EDGE_LABEL_CHARS,
  MAX_EDGES,
  MAX_GROUP_TITLE_CHARS,
  MAX_GROUPS,
  MAX_MAPS,
  MAX_NODES,
  MAX_NOTE_CHARS,
  MAX_TITLE_CHARS,
  MAX_POSITION_UPDATES,
  MapInvalidError,
  MapLimitError,
  MapNotFoundError,
  MapTooLargeError,
  NodeAlreadyPinnedError,
} from "../maps/map-store.js";
import { RevisionedStore, RevisionConflictError, AtomicStoreError } from "../store/revisioned-store.js";
import type { AnalysisMap } from "../maps/types.js";
import type { AnswerCard } from "../trust/answer-card.js";

function card(overrides: Partial<AnswerCard> = {}): AnswerCard {
  return {
    cardVersion: 1,
    id: "card-1",
    createdAt: "2026-11-01T00:00:00.000Z",
    outlet: "query_data",
    rowCount: 12,
    truncated: false,
    caliber: { kind: "user", name: "复购窗口 90 天", definition: "d" },
    window: { column: "dt", start: "2026-01-01", end: "2026-03-31" },
    headline: { label: "GMV", value: 1234, unit: "元" },
    columns: [{ name: "dt" }, { name: "gmv" }],
    rows: [["2026-01-01", 1], ["2026-01-02", 2]],
    sample: { rowCount: 12, unit: "行" },
    checks: [],
    sql: "SELECT dt, SUM(gmv) AS gmv FROM orders GROUP BY dt",
    tables: ["orders"],
    ...overrides,
  } as AnswerCard;
}

/** 直接往地图文件里塞一份数据（用于造 200 节点 / 500 边这类边界） */
function seedMap(dir: string, map: AnalysisMap): void {
  const store = new RevisionedStore<AnalysisMap>(join(dir, "maps", `${map.id}.json`));
  store.write(map, -1, "seed");
}

function emptyMap(id: string, overrides: Partial<AnalysisMap> = {}): AnalysisMap {
  return {
    mapVersion: 1,
    id,
    title: "种子地图",
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
    nodes: [],
    edges: [],
    groups: [],
    ...overrides,
  };
}

function seedNode(id: string, title = id) {
  return {
    id,
    title,
    card: card({ id: `card-${id}` }),
    position: { x: 0, y: 0 },
    pinnedAt: `2026-11-01T00:00:${String(Number(id.replace(/\D/g, "")) % 60).padStart(2, "0")}.000Z`,
  };
}

/** 把一张种子地图登记进清单（绕过 create，才能直接指定 id / 内容） */
function registerMap(dir: string, map: AnalysisMap): void {
  seedMap(dir, map);
  const index = new RevisionedStore<{ maps: unknown[] }>(join(dir, "maps", "index.json"));
  const current = index.read()?.data.maps ?? [];
  index.write(
    {
      maps: [
        {
          id: map.id,
          title: map.title,
          nodeCount: map.nodes.length,
          edgeCount: map.edges.length,
          createdAt: map.createdAt,
          updatedAt: map.updatedAt,
        },
        ...current,
      ],
    },
    -1,
    "seed-index",
  );
}

describe("v0.34 MP-1 地图存储：地图级", () => {
  let dir: string;
  let store: AnalysisMapStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "map-store-"));
    store = new AnalysisMapStore(dir);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("创建 / 重命名 / 删除，落盘到 maps/index.json 与 maps/<id>.json", () => {
    const created = store.create("第一条地图");
    expect(created.map.title).toBe("第一条地图");
    expect(created.map.nodes).toEqual([]);
    expect(existsSync(join(dir, "maps", "index.json"))).toBe(true);
    expect(existsSync(join(dir, "maps", `${created.map.id}.json`))).toBe(true);

    const renamed = store.rename(created.map.id, "改名后");
    expect(renamed.map.title).toBe("改名后");
    expect(store.get(created.map.id)?.map.title).toBe("改名后");

    store.remove(created.map.id);
    expect(store.list().maps).toHaveLength(0);
    expect(store.get(created.map.id)).toBeUndefined();
    expect(existsSync(join(dir, "maps", `${created.map.id}.json`))).toBe(false);
  });

  it("空标题 / 非字符串标题被拒（MAP_INVALID）", () => {
    expect(() => store.create("")).toThrow(MapInvalidError);
    expect(() => store.create("   ")).toThrow(MapInvalidError);
    expect(() => store.create(123 as unknown as string)).toThrow(MapInvalidError);
  });

  it("每项目最多 20 张地图（MAP_LIMIT）", () => {
    for (let i = 0; i < MAX_MAPS; i += 1) store.create(`地图 ${i}`);
    expect(() => store.create("第 21 张")).toThrow(MapLimitError);
    try {
      store.create("第 21 张");
    } catch (err) {
      expect((err as MapLimitError).code).toBe("MAP_LIMIT");
    }
  });

  it("不存在的 id：get 返回 undefined，rename/remove 抛 MAP_NOT_FOUND", () => {
    expect(store.get("map-aaaaaaaa")).toBeUndefined();
    expect(() => store.rename("map-aaaaaaaa", "x")).toThrow(MapNotFoundError);
    expect(() => store.remove("map-aaaaaaaa")).toThrow(MapNotFoundError);
  });
});

describe("v0.34 MP-1 地图存储：节点", () => {
  let dir: string;
  let store: AnalysisMapStore;
  let mapId: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "map-store-node-"));
    store = new AnalysisMapStore(dir);
    mapId = store.create("节点测试").map.id;
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("卡片快照深拷贝：外部修改原对象，已存节点不变", () => {
    const source = card();
    const { node } = store.addNode(mapId, { card: source, title: "第一" });
    source.headline!.value = 999;
    source.rows![0][1] = 777;
    source.sql = "SELECT 1";

    const stored = store.get(mapId)!.map.nodes.find((entry) => entry.id === node.id)!;
    expect(stored.card.headline?.value).toBe(1234);
    expect(stored.card.rows?.[0][1]).toBe(1);
    expect(stored.card.sql).toBe("SELECT dt, SUM(gmv) AS gmv FROM orders GROUP BY dt");
  });

  it("标题回退：title → question → headline.label → 节点 N", () => {
    const a = store.addNode(mapId, { card: card({ id: "c-a" }), title: "显式标题" });
    expect(a.node.title).toBe("显式标题");

    const b = store.addNode(mapId, { card: card({ id: "c-b" }), question: "这个月的 GMV 是多少" });
    expect(b.node.title).toBe("这个月的 GMV 是多少");

    const c = store.addNode(mapId, { card: card({ id: "c-c", headline: { label: "客单价", value: 10 } }) });
    expect(c.node.title).toBe("客单价");

    const d = store.addNode(mapId, { card: card({ id: "c-d", headline: undefined }) });
    expect(d.node.title).toBe("节点 4");
  });

  it("改标题 / 备注 / 位置；卡片与图表不可变", () => {
    const { node } = store.addNode(mapId, { card: card(), visual: undefined });
    const updated = store.updateNode(mapId, node.id, {
      title: "改了标题",
      note: "备注",
      position: { x: 12, y: -30 },
      // 这两个是只读字段，传了也必须被忽略
      card: card({ id: "别的卡" }),
      visual: { kind: "none" },
    } as never);

    expect(updated.node.title).toBe("改了标题");
    expect(updated.node.note).toBe("备注");
    expect(updated.node.position).toEqual({ x: 12, y: -30 });
    expect(updated.node.card.id).toBe(node.card.id);
    expect(updated.node.visual).toBeUndefined();
    expect(updated.node.pinnedAt).toBe(node.pinnedAt);

    const stored = store.get(mapId)!.map.nodes[0];
    expect(stored.card.id).toBe(node.card.id);
  });

  it("删节点级联删边并从分组移除", () => {
    const a = store.addNode(mapId, { card: card({ id: "c-a" }) }).node;
    const b = store.addNode(mapId, { card: card({ id: "c-b" }), allowDuplicate: true }).node;
    store.addEdge(mapId, { from: a.id, to: b.id, kind: "related", origin: "user" });
    const group = store.createGroup(mapId, { title: "组", nodeIds: [a.id] }).group;

    store.removeNode(mapId, a.id);
    const map = store.get(mapId)!.map;
    expect(map.nodes.map((node) => node.id)).toEqual([b.id]);
    expect(map.edges).toHaveLength(0);
    expect(map.groups.find((g) => g.id === group.id)?.nodeIds).toEqual([]);
  });

  it("卡片缺 sql / rowCount / cardVersion 被拒（CARD_INVALID）", () => {
    expect(() => store.addNode(mapId, { card: { cardVersion: 1, sql: "" } })).toThrow(MapInvalidError);
    expect(() => store.addNode(mapId, { card: { cardVersion: 2, sql: "SELECT 1" } })).toThrow(MapInvalidError);
    expect(() => store.addNode(mapId, { card: { cardVersion: 1, sql: "SELECT 1" } })).toThrow(MapInvalidError);
    try {
      store.addNode(mapId, { card: { cardVersion: 1, sql: "SELECT 1" } });
    } catch (err) {
      expect((err as MapInvalidError).code).toBe("CARD_INVALID");
    }
  });

  it("重复卡片 409 NODE_ALREADY_PINNED 并返回已有 nodeId；allowDuplicate 建副本", () => {
    const first = store.addNode(mapId, { card: card() }).node;
    let captured: NodeAlreadyPinnedError | undefined;
    try {
      store.addNode(mapId, { card: card() });
    } catch (err) {
      captured = err as NodeAlreadyPinnedError;
    }
    expect(captured).toBeInstanceOf(NodeAlreadyPinnedError);
    expect(captured!.code).toBe("NODE_ALREADY_PINNED");
    expect(captured!.nodeId).toBe(first.id);

    const copy = store.addNode(mapId, { card: card(), allowDuplicate: true }).node;
    expect(copy.id).not.toBe(first.id);
    expect(copy.card.id).toBe(first.card.id);
    expect(copy.source?.ref).toBe(first.id);
    expect(store.get(mapId)!.map.nodes).toHaveLength(2);
  });

  it("每图最多 200 个节点（NODE_LIMIT）", () => {
    const nodes = Array.from({ length: MAX_NODES }, (_, i) => seedNode(`node-${String(i).padStart(3, "0")}`));
    registerMap(dir, emptyMap("map-aaaaaaaa", { nodes }));
    expect(() => store.addNode("map-aaaaaaaa", { card: card({ id: "card-extra" }) })).toThrow(MapLimitError);
  });
});

describe("v0.34 MP-1 地图存储：边", () => {
  let dir: string;
  let store: AnalysisMapStore;
  let mapId: string;
  let a: string;
  let b: string;
  let c: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "map-store-edge-"));
    store = new AnalysisMapStore(dir);
    mapId = store.create("边测试").map.id;
    a = store.addNode(mapId, { card: card({ id: "c-a" }) }).node.id;
    b = store.addNode(mapId, { card: card({ id: "c-b" }) }).node.id;
    c = store.addNode(mapId, { card: card({ id: "c-c" }) }).node.id;
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("建边 / 改备注与类型 / 删边", () => {
    const edge = store.addEdge(mapId, { from: a, to: b, kind: "derived", origin: "user", basis: "下钻" }).edge;
    expect(edge.kind).toBe("derived");
    expect(edge.basis).toBe("下钻");

    const updated = store.updateEdge(mapId, edge.id, { kind: "compares", label: "环比" }).edge;
    expect(updated.kind).toBe("compares");
    expect(updated.label).toBe("环比");

    store.removeEdge(mapId, edge.id);
    expect(store.get(mapId)!.map.edges).toHaveLength(0);
  });

  it("自环 / 端点不存在被拒（EDGE_INVALID）", () => {
    expect(() => store.addEdge(mapId, { from: a, to: a, kind: "related", origin: "user" })).toThrow(MapInvalidError);
    expect(() => store.addEdge(mapId, { from: a, to: "node-nope", kind: "related", origin: "user" })).toThrow(MapInvalidError);
    try {
      store.addEdge(mapId, { from: a, to: a, kind: "related", origin: "user" });
    } catch (err) {
      expect((err as MapInvalidError).code).toBe("EDGE_INVALID");
    }
  });

  it("重复 (from, to, kind) 幂等返回已有边，不产生第二条", () => {
    const first = store.addEdge(mapId, { from: a, to: b, kind: "related", origin: "user" }).edge;
    const again = store.addEdge(mapId, { from: a, to: b, kind: "related", origin: "user" }).edge;
    expect(again.id).toBe(first.id);
    expect(store.get(mapId)!.map.edges).toHaveLength(1);

    // 同一对节点允许不同 kind
    store.addEdge(mapId, { from: a, to: b, kind: "compares", origin: "user" });
    expect(store.get(mapId)!.map.edges).toHaveLength(2);
  });

  it("成环被拒（EDGE_CYCLE）：A→B→C 之后不允许 C→A", () => {
    store.addEdge(mapId, { from: a, to: b, kind: "derived", origin: "user" });
    store.addEdge(mapId, { from: b, to: c, kind: "derived", origin: "user" });
    expect(() => store.addEdge(mapId, { from: c, to: a, kind: "derived", origin: "user" })).toThrow(EdgeCycleError);
    try {
      store.addEdge(mapId, { from: c, to: a, kind: "derived", origin: "user" });
    } catch (err) {
      expect((err as EdgeCycleError).code).toBe("EDGE_CYCLE");
    }
  });

  it("改类型：同 pair 已有同类型关系时拒绝；正常改类型不影响 DAG", () => {
    const ab = store.addEdge(mapId, { from: a, to: b, kind: "derived", origin: "user" }).edge;
    store.addEdge(mapId, { from: a, to: b, kind: "compares", origin: "user" });
    // 已存在 (a,b,compares)，把 (a,b,derived) 改成 compares 会撞重复
    expect(() => store.updateEdge(mapId, ab.id, { kind: "compares" })).toThrow(MapInvalidError);

    store.addEdge(mapId, { from: b, to: c, kind: "derived", origin: "user" });
    expect(() => store.updateEdge(mapId, ab.id, { kind: "related" })).not.toThrow();
    expect(store.get(mapId)!.map.edges.find((edge) => edge.id === ab.id)?.kind).toBe("related");
  });

  it("每图最多 500 条边（EDGE_LIMIT）", () => {
    const nodes = Array.from({ length: 60 }, (_, i) => seedNode(`node-${String(i).padStart(3, "0")}`));
    // 60 个节点最多可有 1770 条有向边；造 500 条 i<j 的 related 边，天然无环
    const edges: Array<Record<string, unknown>> = [];
    outer: for (let i = 0; i < nodes.length; i += 1) {
      for (let j = i + 1; j < nodes.length; j += 1) {
        edges.push({
          id: `edge-${edges.length}`,
          from: nodes[i].id,
          to: nodes[j].id,
          kind: "related",
          origin: "user",
          createdAt: "2026-11-01T00:00:00.000Z",
        });
        if (edges.length >= MAX_EDGES) break outer;
      }
    }
    registerMap(dir, emptyMap("map-bbbbbbbb", { nodes, edges: edges as never }));
    expect(() =>
      store.addEdge("map-bbbbbbbb", { from: nodes[0].id, to: nodes[nodes.length - 1].id, kind: "compares", origin: "user" }),
    ).toThrow(MapLimitError);
  });
});

describe("v0.34 MP-1 地图存储：分组", () => {
  let dir: string;
  let store: AnalysisMapStore;
  let mapId: string;
  let a: string;
  let b: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "map-store-group-"));
    store = new AnalysisMapStore(dir);
    mapId = store.create("分组测试").map.id;
    a = store.addNode(mapId, { card: card({ id: "c-a" }) }).node.id;
    b = store.addNode(mapId, { card: card({ id: "c-b" }) }).node.id;
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("建组 / 改组名与成员 / 解散组不删节点", () => {
    const created = store.createGroup(mapId, { title: "第一批", nodeIds: [a] }).group;
    expect(created.nodeIds).toEqual([a]);
    expect(store.get(mapId)!.map.nodes.find((node) => node.id === a)?.groupId).toBe(created.id);

    const updated = store.updateGroup(mapId, created.id, { title: "改过的组", nodeIds: [a, b], collapsed: true }).group;
    expect(updated.title).toBe("改过的组");
    expect(updated.nodeIds.sort()).toEqual([a, b].sort());
    expect(updated.collapsed).toBe(true);

    store.removeGroup(mapId, created.id);
    const map = store.get(mapId)!.map;
    expect(map.groups).toHaveLength(0);
    expect(map.nodes).toHaveLength(2);
    expect(map.nodes.every((node) => node.groupId === undefined)).toBe(true);
  });

  it("一个节点最多属于一个组：加入新组自动从旧组摘掉", () => {
    const g1 = store.createGroup(mapId, { title: "组一", nodeIds: [a] }).group;
    const g2 = store.createGroup(mapId, { title: "组二", nodeIds: [a] }).group;
    const map = store.get(mapId)!.map;
    expect(map.groups.find((g) => g.id === g1.id)?.nodeIds).toEqual([]);
    expect(map.groups.find((g) => g.id === g2.id)?.nodeIds).toEqual([a]);
    expect(map.nodes.find((node) => node.id === a)?.groupId).toBe(g2.id);
  });

  it("用 PATCH 节点切组也会同步两边成员", () => {
    const g1 = store.createGroup(mapId, { title: "组一", nodeIds: [a] }).group;
    store.updateNode(mapId, b, { groupId: g1.id });
    expect(store.get(mapId)!.map.groups[0].nodeIds.sort()).toEqual([a, b].sort());
    store.updateNode(mapId, b, { groupId: null });
    expect(store.get(mapId)!.map.groups[0].nodeIds).toEqual([a]);
    expect(store.get(mapId)!.map.nodes.find((node) => node.id === b)?.groupId).toBeUndefined();
  });

  it("分组标题为空 / 成员不存在被拒；最多 50 组", () => {
    expect(() => store.createGroup(mapId, { title: "  " })).toThrow(MapInvalidError);
    expect(() => store.createGroup(mapId, { title: "组", nodeIds: ["node-nope"] })).toThrow(MapInvalidError);

    const nodes = Array.from({ length: 1 }, (_, i) => seedNode(`node-${i}`));
    const groups = Array.from({ length: MAX_GROUPS }, (_, i) => ({
      id: `grp-${i}`,
      title: `组 ${i}`,
      nodeIds: [],
      createdAt: "2026-11-01T00:00:00.000Z",
      updatedAt: "2026-11-01T00:00:00.000Z",
    }));
    registerMap(dir, emptyMap("map-cccccccc", { nodes, groups: groups as never }));
    expect(() => store.createGroup("map-cccccccc", { title: "第 51 组" })).toThrow(MapLimitError);
  });
});

describe("v0.34 MP-1 地图存储：坐标", () => {
  let dir: string;
  let store: AnalysisMapStore;
  let mapId: string;
  let a: string;
  let b: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "map-store-pos-"));
    store = new AnalysisMapStore(dir);
    mapId = store.create("坐标测试").map.id;
    a = store.addNode(mapId, { card: card({ id: "c-a" }) }).node.id;
    b = store.addNode(mapId, { card: card({ id: "c-b" }) }).node.id;
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("批量更新坐标；只更新存在的节点", () => {
    store.updatePositions(mapId, [
      { nodeId: a, x: 10, y: 20 },
      { nodeId: b, x: -10.5, y: 99_999 },
    ]);
    const map = store.get(mapId)!.map;
    expect(map.nodes.find((node) => node.id === a)?.position).toEqual({ x: 10, y: 20 });
    expect(map.nodes.find((node) => node.id === b)?.position).toEqual({ x: -10.5, y: 99_999 });
  });

  it("越界 / 非数字 / 不存在节点整批拒绝", () => {
    expect(() => store.updatePositions(mapId, [{ nodeId: a, x: 100_001, y: 0 }])).toThrow(MapInvalidError);
    expect(() => store.updatePositions(mapId, [{ nodeId: a, x: 0, y: Number.NaN }])).toThrow(MapInvalidError);
    expect(() => store.updatePositions(mapId, [{ nodeId: "node-nope", x: 0, y: 0 }])).toThrow(MapNotFoundError);
    // 整批拒绝：合法的那一条也不该落盘
    expect(store.get(mapId)!.map.nodes.find((node) => node.id === a)?.position).toEqual({ x: 0, y: 0 });
  });

  it("一次最多更新 200 个节点", () => {
    const positions = Array.from({ length: MAX_POSITION_UPDATES + 1 }, () => ({ nodeId: a, x: 1, y: 1 }));
    expect(() => store.updatePositions(mapId, positions)).toThrow(MapLimitError);
  });
});

describe("v0.34 MP-1 地图存储：容量、损坏与版本", () => {
  let dir: string;
  let store: AnalysisMapStore;
  let mapId: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "map-store-cap-"));
    store = new AnalysisMapStore(dir);
    mapId = store.create("容量测试").map.id;
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("单图 8MB 上限：超限抛 MAP_TOO_LARGE 且不落盘", () => {
    const huge = card({ id: "card-huge" });
    (huge as unknown as Record<string, unknown>).blob = "x".repeat(9 * 1024 * 1024);
    expect(() => store.addNode(mapId, { card: huge })).toThrow(MapTooLargeError);
    try {
      store.addNode(mapId, { card: huge });
    } catch (err) {
      expect((err as MapTooLargeError).code).toBe("MAP_TOO_LARGE");
    }
    expect(store.get(mapId)!.map.nodes).toHaveLength(0);
  });

  it("图表行数截断到 200（存入时按边界清洗）", () => {
    const rows = Array.from({ length: 500 }, (_, i) => [i, i * 2]);
    const { node } = store.addNode(mapId, {
      card: card({ id: "card-rows" }),
      visual: {
        kind: "chart",
        chartType: "scatter",
        columns: [{ name: "a" }, { name: "b" }],
        rows,
        truncated: false,
        capturedAt: "2026-11-01T00:00:00.000Z",
        source: "captured",
      },
    });
    expect(node.visual?.rows).toHaveLength(200);
    expect(node.visual?.truncated).toBe(true);
  });

  it("损坏文件被隔离，get 返回 undefined", () => {
    const path = join(dir, "maps", `${mapId}.json`);
    writeFileSync(path, "{ 这不是 JSON", "utf-8");
    expect(store.get(mapId)).toBeUndefined();
    const files = readdirSync(join(dir, "maps"));
    expect(files.some((name) => name.includes(`${mapId}.json.corrupt-`))).toBe(true);
  });

  it("旧 schema（版本高于当前）拒绝写入", () => {
    const path = join(dir, "maps", `${mapId}.json`);
    const map = JSON.parse(readFileSync(path, "utf-8")).data as AnalysisMap;
    writeFileSync(
      path,
      JSON.stringify({ data: map, revision: 7, updatedAt: "2026-11-01T00:00:00.000Z", schemaVersion: 99 }),
      "utf-8",
    );
    expect(() => store.addNode(mapId, { card: card({ id: "card-new" }) })).toThrow(AtomicStoreError);
  });
});

describe("v0.34 MP-1 地图存储：revision 与缓存一致性", () => {
  let dir: string;
  let store: AnalysisMapStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "map-store-rev-"));
    store = new AnalysisMapStore(dir);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("地图内操作 revision 冲突 → 409（RevisionConflictError）", () => {
    const mapId = store.create("冲突").map.id;
    const { revision } = store.get(mapId)!;
    store.addNode(mapId, { card: card({ id: "c-a" }) });
    expect(() => store.addNode(mapId, { card: card({ id: "c-b" }) }, revision)).toThrow(RevisionConflictError);
  });

  it("index 计数是缓存；地图文件才是权威", () => {
    const mapId = store.create("计数").map.id;
    store.addNode(mapId, { card: card() });
    expect(store.list().maps[0].nodeCount).toBe(1);

    // 手动把缓存改错，模拟「尽力更新」失败留下的旧数字
    const index = new RevisionedStore<{ maps: Array<Record<string, unknown>> }>(join(dir, "maps", "index.json"));
    const data = index.read()!.data;
    index.write(
      { maps: data.maps.map((entry) => ({ ...entry, nodeCount: 99, edgeCount: 99 })) },
      -1,
      "tamper",
    );
    expect(store.list().maps[0].nodeCount).toBe(99);
    expect(store.get(mapId)!.map.nodes).toHaveLength(1);
  });

  it("删除用地图 revision：过期版本 409；index revision 变化不影响删除", () => {
    const mapId = store.create("删").map.id;
    const stale = store.get(mapId)!.revision;
    store.addNode(mapId, { card: card() });

    // 地图 revision 变了：按 spec §3.6 用地图 revision 校验，过期即冲突
    expect(() => store.remove(mapId, stale)).toThrow(RevisionConflictError);

    // 清单被别人改过（index revision 前进）不影响删除
    const index = new RevisionedStore<{ maps: Array<Record<string, unknown>> }>(join(dir, "maps", "index.json"));
    const data = index.read()!.data;
    index.write({ maps: data.maps.map((entry) => ({ ...entry, title: "别人改的标题" })) }, -1, "touch");

    expect(() => store.remove(mapId)).not.toThrow();
    expect(store.list().maps).toHaveLength(0);
    expect(existsSync(join(dir, "maps", `${mapId}.json`))).toBe(false);
  });
});

describe("v0.34 MP-1 地图存储：项目隔离与路径", () => {
  let dirA: string;
  let dirB: string;
  let storeA: AnalysisMapStore;
  let storeB: AnalysisMapStore;

  beforeEach(() => {
    dirA = mkdtempSync(join(tmpdir(), "map-proj-a-"));
    dirB = mkdtempSync(join(tmpdir(), "map-proj-b-"));
    storeA = new AnalysisMapStore(dirA);
    storeB = new AnalysisMapStore(dirB);
  });

  afterEach(() => {
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  });

  it("A 项目看不到 B 项目的地图", () => {
    const mapA = storeA.create("A 的图").map;
    const mapB = storeB.create("B 的图").map;

    expect(storeA.list().maps.map((m) => m.id)).toEqual([mapA.id]);
    expect(storeB.list().maps.map((m) => m.id)).toEqual([mapB.id]);
    expect(storeA.get(mapB.id)).toBeUndefined();
    expect(storeB.get(mapA.id)).toBeUndefined();
    expect(() => storeA.addNode(mapB.id, { card: card() })).toThrow(MapNotFoundError);
  });

  it("mapId 含 ../、绝对路径、空 id 一律拒绝（MAP_INVALID）", () => {
    for (const bad of ["../etc/passwd", "..%2F..%2Fx", "/etc/passwd", "", "map-", "MAP-UPPER-123", "map-a"]) {
      expect(() => storeA.get(bad)).toThrow(MapInvalidError);
    }
  });
});

describe("v0.34 MP-1 地图存储：建议边（纯计算）", () => {
  let dir: string;
  let store: AnalysisMapStore;
  let mapId: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "map-store-suggest-"));
    store = new AnalysisMapStore(dir);
    mapId = store.create("建议边").map.id;
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("同口径 +3；同表 +2；同 SQL 骨架 +2；时间窗 +1；同数据源 +1", () => {
    const base = card({ id: "c-base" });
    store.addNode(mapId, { card: base });
    const other = store.addNode(mapId, {
      card: card({
        id: "c-other",
        caliber: { kind: "user", id: "cal-1", name: "同一个口径", definition: "d" },
        tables: ["orders"],
        sql: "SELECT dt, SUM(gmv) AS gmv FROM orders WHERE dt >= '2026-02-01' GROUP BY dt",
        window: { start: "2026-02-01", end: "2026-02-28" },
        dataSources: [{ kind: "local" }],
      }),
    }).node;
    const withSameCaliber = store.addNode(mapId, {
      card: card({
        id: "c-same-caliber",
        caliber: { kind: "user", id: "cal-1", name: "同一个口径", definition: "d" },
        tables: ["orders"],
        sql: "SELECT dt, SUM(gmv) AS gmv FROM orders WHERE dt >= '2026-03-01' GROUP BY dt",
        window: { start: "2026-02-15", end: "2026-03-15" },
      }),
    }).node;

    const suggestions = store.suggestions(mapId, withSameCaliber.id);
    expect(suggestions.length).toBeGreaterThan(0);
    const top = suggestions[0];
    expect(top.score).toBeGreaterThanOrEqual(3);
    expect(top.kind).toBe("related");
    expect(top.basis).toContain("同口径");
    expect([top.from, top.to].sort()).toEqual([withSameCaliber.id, other.id].sort());

    // 不落盘
    expect(store.get(mapId)!.map.edges).toHaveLength(0);

    // 不存在的节点：明确 404
    expect(() => store.suggestions(mapId, "node-nope")).toThrow(MapNotFoundError);
  });
});

/**
 * MP-7 补测：长度上限与清洗（§11.1 第 7 条只测了 8MB 与行截断）。
 *
 * 原来没人测什么：标题 / 备注 / 边标签 / 边依据的上限常量从没有测试引用过。
 * 这些字段是用户直接粘贴长文本最容易撞到的地方；超长不截断会让 8MB 检查和
 * 界面排版同时失控（一个 2000 字的标题会把左栏撑爆）。
 */
describe("v0.34 MP-7 地图存储：文本长度上限", () => {
  let dir: string;
  let store: AnalysisMapStore;
  let mapId: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "map-store-len-"));
    store = new AnalysisMapStore(dir);
    mapId = store.create("长度测试").map.id;
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("节点标题截断到 120、备注截断到 2000", () => {
    const { node } = store.addNode(mapId, {
      card: card(),
      title: "标".repeat(500),
      note: "注".repeat(5000),
    });
    expect(node.title).toBe("标".repeat(MAX_TITLE_CHARS));
    expect(node.note).toBe("注".repeat(MAX_NOTE_CHARS));
  });

  it("PATCH 改标题 / 备注同样按上限截断；纯空白视为清空", () => {
    const { node } = store.addNode(mapId, { card: card(), title: "原" });
    const long = store.updateNode(mapId, node.id, {
      title: "新".repeat(300),
      note: "备".repeat(3000),
    }).node;
    expect(long.title).toBe("新".repeat(MAX_TITLE_CHARS));
    expect(long.note).toBe("备".repeat(MAX_NOTE_CHARS));

    // 备注改成纯空白 → 删除字段，而不是存一串空格
    const cleared = store.updateNode(mapId, node.id, { note: "   \n  " }).node;
    expect(cleared.note).toBeUndefined();

    // 标题不能清空
    expect(() => store.updateNode(mapId, node.id, { title: "   " })).toThrow(MapInvalidError);
  });

  it("边标签与依据截断到 80；依据为空时落 kind 默认文案", () => {
    const a = store.addNode(mapId, { card: card({ id: "c-a" }) }).node;
    const b = store.addNode(mapId, { card: card({ id: "c-b" }) }).node;
    const c = store.addNode(mapId, { card: card({ id: "c-c" }) }).node;

    const { edge } = store.addEdge(mapId, {
      from: a.id,
      to: b.id,
      kind: "related",
      origin: "user",
      label: "标".repeat(200),
      basis: "据".repeat(200),
    });
    expect(edge.label).toBe("标".repeat(MAX_EDGE_LABEL_CHARS));
    expect(edge.basis).toBe("据".repeat(MAX_EDGE_LABEL_CHARS));

    const fallback = store.addEdge(mapId, {
      from: a.id,
      to: c.id,
      kind: "compares",
      origin: "user",
      basis: "   ",
    }).edge;
    // 空依据不能落空串：用 kind 的默认文案（spec §4.3）
    expect(fallback.basis).toBeTruthy();
    expect(fallback.basis!.length).toBeGreaterThan(0);
  });

  it("分组标题截断到 120", () => {
    const { group } = store.createGroup(mapId, { title: "组".repeat(400) });
    expect(group.title).toBe("组".repeat(MAX_GROUP_TITLE_CHARS));
  });
});
