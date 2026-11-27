/**
 * v0.34 MP-2 — 地图 API
 *
 * 要守的：
 * - 写接口缺写令牌 403；读接口不要求
 * - 钉入顺序：卡片校验 → 去重 → 图表快照三级 → 建节点 → 建议边 → index
 * - captured digest 一致才接受；不一致降级 rerun 并 stale
 * - 安全链拒绝 / 无引擎 → preview；空结果 → none
 * - 草稿确定性、拓扑序、环回退
 * - `/api/maps/pinnable` 不被 `/api/maps/:id` 吃掉
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import express from "express";
import type { Application } from "express";
import request from "node:http";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createMapsRouter } from "../dashboard/routes/maps.js";
import { writeTokenGuard, setWriteToken } from "../dashboard/middleware/write-token.js";
import { WRITE_TOKEN_HEADER } from "../dashboard/config.js";
import type { DashboardDependencies } from "../dashboard/server.js";
import { DuckDBEngine } from "../engine/duckdb.js";
import { loadConfig, toSecurityConfig } from "../config.js";
import { SecurityChecker } from "../security.js";
import { AnalysisMapStore, MAX_EDGES, MAX_GROUPS, MAX_MAP_BYTES, MAX_MAPS, MAX_NODES } from "../maps/map-store.js";
import { RevisionedStore } from "../store/revisioned-store.js";
import type { AnalysisMap } from "../maps/types.js";
import { sanitizeVisual } from "../maps/capture-visual.js";
import { canonicalResultRows } from "../trust/answer-card.js";
import { summarizeResult } from "../trust/answer-card.js";
import { ProvenanceStore } from "../trust/provenance.js";
import type { AnswerCard } from "../trust/answer-card.js";
import { createHash } from "node:crypto";

const TOKEN = "test-write-token-maps";

function digestOf(rows: unknown[][]): string {
  return `sha256:${createHash("sha256").update(canonicalResultRows(rows)).digest("hex")}`;
}

function card(overrides: Partial<AnswerCard> = {}): AnswerCard {
  return {
    cardVersion: 1,
    id: "card-1",
    createdAt: "2026-11-01T00:00:00.000Z",
    outlet: "query_data",
    rowCount: 2,
    truncated: false,
    caliber: { kind: "user", id: "cal-1", name: "复购窗口 90 天", definition: "d" },
    window: { column: "dt", start: "2026-01-01", end: "2026-03-31" },
    headline: { label: "GMV", value: 100, unit: "元" },
    columns: [{ name: "id", type: "INTEGER" }, { name: "amount", type: "DOUBLE" }],
    rows: [[1, 10], [2, 20]],
    sample: { rowCount: 2, unit: "行" },
    checks: [],
    sql: "SELECT id, amount FROM t ORDER BY id",
    tables: ["t"],
    ...overrides,
  } as AnswerCard;
}

interface Called {
  status: number;
  body: any;
  headers: Record<string, string | string[] | undefined>;
}

function call(
  app: Application,
  method: string,
  path: string,
  opts: { body?: unknown; token?: string | null; projectId?: string } = {},
): Promise<Called> {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body);
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (opts.token !== null) headers[WRITE_TOKEN_HEADER] = opts.token ?? TOKEN;
      if (opts.projectId) headers["x-project-id"] = opts.projectId;
      const req = request.request(
        { hostname: "127.0.0.1", port: addr.port, path, method, headers },
        (res) => {
          let data = "";
          res.setEncoding("utf-8");
          res.on("data", (chunk: string) => { data += chunk; });
          res.on("end", () => {
            server.close();
            let parsed: unknown = data;
            try {
              parsed = JSON.parse(data);
            } catch {
              // 非 JSON 原样返回
            }
            resolve({ status: res.statusCode ?? 0, body: parsed, headers: res.headers });
          });
        },
      );
      req.on("error", (err) => { server.close(); reject(err); });
      if (payload !== undefined) req.write(payload);
      req.end();
    });
  });
}

const dirs: string[] = [];
let engine: DuckDBEngine;
let engineDir: string;

beforeAll(async () => {
  setWriteToken(TOKEN);
  engineDir = mkdtempSync(join(tmpdir(), "map-api-engine-"));
  const config = loadConfig({ cwd: engineDir, allowedPaths: [engineDir] });
  engine = new DuckDBEngine({
    dbPath: config.dbPath,
    previewLimit: config.previewLimit,
    outputDir: config.outputDir,
  });
  await engine.init();
  await engine.exec("CREATE TABLE t (id INTEGER, amount DOUBLE, dt DATE, city VARCHAR)");
  await engine.exec("INSERT INTO t VALUES (1, 10.0, DATE '2026-01-01', '上海'), (2, 20.0, DATE '2026-01-02', '北京')");
  await engine.exec("CREATE TABLE empty_t (id INTEGER, amount DOUBLE)");
});

afterAll(async () => {
  try {
    await engine.close();
  } finally {
    rmSync(engineDir, { recursive: true, force: true });
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  }
});

interface Harness {
  dir: string;
  app: Application;
  deps: DashboardDependencies;
  store: AnalysisMapStore;
}

function makeApp(opts: { engine?: DuckDBEngine | null } = {}): Harness {
  const dir = mkdtempSync(join(tmpdir(), "map-api-"));
  dirs.push(dir);
  mkdirSync(join(dir, "uploads"), { recursive: true });
  const deps: DashboardDependencies = {
    projectDir: dir,
    cwd: dir,
    engine: opts.engine === undefined ? null : opts.engine,
    uploadsDir: join(dir, "uploads"),
    security: new SecurityChecker(toSecurityConfig({ cwd: dir }) as never),
  };
  const app = express();
  app.use(express.json());
  app.use(writeTokenGuard);
  app.use(createMapsRouter(deps));
  return { dir, app, deps, store: new AnalysisMapStore(dir) };
}

async function newMap(h: Harness, title = "测试地图"): Promise<string> {
  const res = await call(h.app, "POST", "/api/maps", { body: { title } });
  expect(res.status).toBe(201);
  return res.body.data.map.id;
}

/**
 * 直接往地图文件里塞满节点 / 边 / 分组（走 API 造 200 节点太慢）。
 *
 * @returns 实际塞进去的节点数，方便断言种子确实生效
 */
function seedFullMap(
  dir: string,
  mapId: string,
  nodeCount: number,
  edgeTarget: number,
  groups: unknown[],
): number {
  const nodes = Array.from({ length: nodeCount }, (_, i) => ({
    id: `node-seed-${String(i).padStart(3, "0")}`,
    title: `种子节点 ${i}`,
    card: card({ id: `card-seed-${i}`, sql: "SELECT 1" }),
    position: { x: 0, y: 0 },
    pinnedAt: `2026-11-01T00:00:${String(i % 60).padStart(2, "0")}.000Z`,
  }));

  // 边只连 i<j，天然无环；60 个节点最多 1770 条，足够造满 500
  const edges: Array<Record<string, unknown>> = [];
  outer: for (let i = 0; i < nodes.length; i += 1) {
    for (let j = i + 1; j < nodes.length; j += 1) {
      edges.push({
        id: `edge-seed-${edges.length}`,
        from: nodes[i].id,
        to: nodes[j].id,
        kind: "related",
        origin: "user",
        createdAt: "2026-11-01T00:00:00.000Z",
      });
      if (edges.length >= edgeTarget) break outer;
    }
  }

  const map: AnalysisMap = {
    mapVersion: 1,
    id: mapId,
    title: "种子地图",
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
    nodes: nodes as never,
    edges: edges as never,
    groups: groups as never,
  };
  new RevisionedStore<AnalysisMap>(join(dir, "maps", `${mapId}.json`)).write(map, -1, "seed");
  return nodes.length;
}

describe("v0.34 MP-2 地图 API：写令牌与作用域", () => {
  it("读接口不需要令牌；写接口缺令牌 403", async () => {
    const h = makeApp();
    const created = await call(h.app, "POST", "/api/maps", { body: { title: "无令牌" }, token: null });
    expect(created.status).toBe(403);
    expect(created.body.error.code).toBe("INVALID_WRITE_TOKEN");

    const list = await call(h.app, "GET", "/api/maps", { token: null });
    expect(list.status).toBe(200);
    expect(list.body.data.maps).toEqual([]);
  });

  it("不同 Harness 之间不串数据", async () => {
    const a = makeApp();
    const b = makeApp();
    const mapA = await newMap(a, "A 项目");
    const mapB = await newMap(b, "B 项目");

    expect((await call(a.app, "GET", "/api/maps")).body.data.maps.map((m: { id: string }) => m.id)).toEqual([mapA]);
    expect((await call(b.app, "GET", "/api/maps")).body.data.maps.map((m: { id: string }) => m.id)).toEqual([mapB]);
    expect((await call(a.app, "GET", `/api/maps/${mapB}`)).status).toBe(404);
  });

  it("X-Project-Id 作用域：切换项目不串数据", async () => {
    const dirA = mkdtempSync(join(tmpdir(), "map-scope-a-"));
    const dirB = mkdtempSync(join(tmpdir(), "map-scope-b-"));
    dirs.push(dirA, dirB);
    const deps: DashboardDependencies = {
      projectDir: dirA,
      cwd: dirA,
      engine: null,
      uploadsDir: join(dirA, "uploads"),
    };
    const app = express();
    app.use(express.json());
    // 模拟 createProjectContext：按 X-Project-Id 选目录，写入 res.locals.scope
    app.use((req, _res, next) => {
      const projectId = req.headers["x-project-id"] === "proj-b" ? "proj-b" : "proj-a";
      const projectDir = projectId === "proj-b" ? dirB : dirA;
      (_res as { locals: Record<string, unknown> }).locals.scope = {
        project: { id: projectId, name: projectId, projectDir, cwd: projectDir, kind: "local", createdAt: "", lastOpenedAt: "" },
        projectDir,
        cwd: projectDir,
        uploadsDir: join(projectDir, "uploads"),
        engine: null,
        isActive: false,
      };
      next();
    });
    app.use(writeTokenGuard);
    app.use(createMapsRouter(deps));

    const inA = await call(app, "POST", "/api/maps", { body: { title: "A 的图" }, projectId: "proj-a" });
    const inB = await call(app, "POST", "/api/maps", { body: { title: "B 的图" }, projectId: "proj-b" });
    expect(inA.status).toBe(201);
    expect(inB.status).toBe(201);

    const listA = await call(app, "GET", "/api/maps", { projectId: "proj-a" });
    const listB = await call(app, "GET", "/api/maps", { projectId: "proj-b" });
    expect(listA.body.data.maps.map((m: { id: string }) => m.id)).toEqual([inA.body.data.map.id]);
    expect(listB.body.data.maps.map((m: { id: string }) => m.id)).toEqual([inB.body.data.map.id]);

    // 拿 B 的 id 去 A 的作用域：看不到
    const cross = await call(app, "GET", `/api/maps/${inB.body.data.map.id}`, { projectId: "proj-a" });
    expect(cross.status).toBe(404);
  });
});

describe("v0.34 MP-2 地图 API：CRUD 与错误码", () => {
  it("创建 / 列表（indexRevision）/ 读取（revision）/ 重命名 / 删除", async () => {
    const h = makeApp();
    const mapId = await newMap(h, "初版");
    const list = await call(h.app, "GET", "/api/maps");
    expect(list.body.data.indexRevision).toBe(1);
    expect(list.body.data.maps[0]).toMatchObject({ id: mapId, title: "初版", nodeCount: 0, edgeCount: 0 });

    const read = await call(h.app, "GET", `/api/maps/${mapId}`);
    expect(read.body.data.map.title).toBe("初版");
    expect(typeof read.body.data.revision).toBe("number");

    const renamed = await call(h.app, "PATCH", `/api/maps/${mapId}`, { body: { title: "新版" } });
    expect(renamed.status).toBe(200);
    expect(renamed.body.data.map.title).toBe("新版");

    const removed = await call(h.app, "DELETE", `/api/maps/${mapId}`);
    expect(removed.status).toBe(200);
    expect((await call(h.app, "GET", `/api/maps/${mapId}`)).status).toBe(404);
  });

  it("错误码全路径：MAP_* / NODE_* / EDGE_* / GROUP_*", async () => {
    const h = makeApp();
    const mapId = await newMap(h);

    // 空标题
    const badTitle = await call(h.app, "POST", "/api/maps", { body: { title: " " } });
    expect(badTitle.status).toBe(400);
    expect(badTitle.body.error.code).toBe("MAP_INVALID");

    // 不存在的地图
    const missing = await call(h.app, "GET", "/api/maps/map-zzzzzzzz");
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe("MAP_NOT_FOUND");

    // 节点不存在
    const noNode = await call(h.app, "DELETE", `/api/maps/${mapId}/nodes/node-nope`);
    expect(noNode.status).toBe(404);
    expect(noNode.body.error.code).toBe("NODE_NOT_FOUND");

    // 边不存在
    const noEdge = await call(h.app, "DELETE", `/api/maps/${mapId}/edges/edge-nope`);
    expect(noEdge.status).toBe(404);
    expect(noEdge.body.error.code).toBe("EDGE_NOT_FOUND");

    // 分组不存在
    const noGroup = await call(h.app, "DELETE", `/api/maps/${mapId}/groups/grp-nope`);
    expect(noGroup.status).toBe(404);
    expect(noGroup.body.error.code).toBe("GROUP_INVALID");

    // 卡片非法
    const badCard = await call(h.app, "POST", `/api/maps/${mapId}/nodes`, { body: { card: { cardVersion: 1 } } });
    expect(badCard.status).toBe(400);
    expect(badCard.body.error.code).toBe("CARD_INVALID");

    // revision 冲突
    const current = await call(h.app, "GET", `/api/maps/${mapId}`);
    const stale = current.body.data.revision - 1;
    await call(h.app, "PATCH", `/api/maps/${mapId}`, { body: { title: "改两次" } });
    const conflict = await call(h.app, "PATCH", `/api/maps/${mapId}`, {
      body: { title: "旧版本改", expectedRevision: stale },
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe("MAP_REVISION_CONFLICT");
  });

  it("路径遍历：mapId 含 ../、绝对路径、空 id 一律拒绝", async () => {
    const h = makeApp();
    // `map-../../x` 在 Express 路由匹配阶段就被 404 掉（路径归一化），
    // 其余解码后到达路由的由 assertValidMapId 拦成 400——两种都算拒绝，
    // 关键是绝不能读到项目外的东西。
    for (const bad of ["..%2F..%2Fetc%2Fpasswd", "map-../../x", "%2Fetc%2Fpasswd", "map-", "MAP-UPPER-1"]) {
      const res = await call(h.app, "GET", `/api/maps/${bad}`);
      expect([400, 404]).toContain(res.status);
      if (res.status === 400) expect(res.body.error.code).toBe("MAP_INVALID");
    }
  });
});

/**
 * MP-7 补测：子资源 id（nodeId / edgeId / groupId）的路径穿越。
 *
 * 原来没人测什么：§11.1 第 8 条只写了「`mapId` 含 ../ 一律拒绝」，
 * 覆盖的是地图 id。`paramOf()` 这一层守卫（nodeId / edgeId / groupId 里的
 * `/`、`\`、`..`）在 API 测试里从没被击中过——如果哪天有人把 paramOf 删掉
 * 改成直接读 req.params，节点级接口就会成为新入口。这里逐个子资源把守卫钉住。
 */
describe("v0.34 MP-7 地图 API：子资源 id 的路径穿越", () => {
  it("nodeId / edgeId / groupId 含 ../、分隔符一律 400 MAP_INVALID", async () => {
    const h = makeApp();
    const mapId = await newMap(h);

    const attacks = [
      ["DELETE", `/api/maps/${mapId}/nodes/${encodeURIComponent("../etc")}`],
      ["DELETE", `/api/maps/${mapId}/nodes/${encodeURIComponent("node-..")}${encodeURIComponent("/../x")}`],
      ["DELETE", `/api/maps/${mapId}/nodes/${encodeURIComponent("a\\b")}`],
      ["DELETE", `/api/maps/${mapId}/edges/${encodeURIComponent("edge-../x")}`],
      ["DELETE", `/api/maps/${mapId}/groups/${encodeURIComponent("grp-../x")}`],
      ["PATCH", `/api/maps/${mapId}/nodes/${encodeURIComponent("node-../x")}`],
      ["GET", `/api/maps/${mapId}/nodes/${encodeURIComponent("node-../x")}/suggestions`],
    ] as const;

    for (const [method, path] of attacks) {
      const res = await call(h.app, method, path, method === "PATCH" ? { body: { title: "改" } } : {});
      expect(res.status, `${method} ${path}`).toBe(400);
      expect(res.body.error.code, `${method} ${path}`).toBe("MAP_INVALID");
    }

    // 合法的 id 不会被误伤：不存在的节点是 404，不是 400
    const ok = await call(h.app, "DELETE", `/api/maps/${mapId}/nodes/node-nope`);
    expect(ok.status).toBe(404);
    expect(ok.body.error.code).toBe("NODE_NOT_FOUND");
  });
});

/**
 * MP-7 补测：容量上限在 API 层的错误映射。
 *
 * 原来没人测什么：store 测试只断言「抛出 MapLimitError」，
 * 从没验证过这些错误经 `handleMapError` 之后是 400 + 对应 code。
 * 若路由把 MapLimitError 漏进兜底分支，用户会看到 500「服务器错误」而不是
 * 「节点满了，请先删掉不用的」。
 */
describe("v0.34 MP-7 地图 API：容量上限的错误映射", () => {
  it("地图达到上限 → 400 MAP_LIMIT", async () => {
    const h = makeApp();
    for (let i = 0; i < MAX_MAPS; i += 1) {
      const res = await call(h.app, "POST", "/api/maps", { body: { title: `图 ${i}` } });
      expect(res.status).toBe(201);
    }
    const overMaps = await call(h.app, "POST", "/api/maps", { body: { title: "第 21 张" } });
    expect(overMaps.status).toBe(400);
    expect(overMaps.body.error.code).toBe("MAP_LIMIT");
  });

  it("节点达到上限 → 400 NODE_LIMIT", async () => {
    const h = makeApp();
    const mapId = await newMap(h);
    // 直接往地图文件里塞满 200 个（走 API 要 200 次，太慢）
    expect(seedFullMap(h.dir, mapId, MAX_NODES, 0, [])).toBe(MAX_NODES);

    const overNodes = await call(h.app, "POST", `/api/maps/${mapId}/nodes`, {
      body: { card: card({ id: "card-over-node", sql: "SELECT 1" }) },
    });
    expect(overNodes.status).toBe(400);
    expect(overNodes.body.error.code).toBe("NODE_LIMIT");
  });

  it("边达到上限 → 400 EDGE_LIMIT", async () => {
    const h = makeApp();
    const mapId = await newMap(h);
    expect(seedFullMap(h.dir, mapId, 60, MAX_EDGES, [])).toBe(60);

    const nodes = (await call(h.app, "GET", `/api/maps/${mapId}`)).body.data.map.nodes;
    const overEdges = await call(h.app, "POST", `/api/maps/${mapId}/edges`, {
      body: { from: nodes[0].id, to: nodes[nodes.length - 1].id, kind: "compares", origin: "user" },
    });
    expect(overEdges.status).toBe(400);
    expect(overEdges.body.error.code).toBe("EDGE_LIMIT");
  });

  it("分组达到上限 → 400 GROUP_LIMIT", async () => {
    const h = makeApp();
    const mapId = await newMap(h);
    seedFullMap(h.dir, mapId, 1, 0, Array.from({ length: MAX_GROUPS }, (_, i) => ({
      id: `grp-seed-${i}`,
      title: `组 ${i}`,
      nodeIds: [],
      createdAt: "2026-11-01T00:00:00.000Z",
      updatedAt: "2026-11-01T00:00:00.000Z",
    })));

    const overGroups = await call(h.app, "POST", `/api/maps/${mapId}/groups`, {
      body: { title: "第 51 组" },
    });
    expect(overGroups.status).toBe(400);
    expect(overGroups.body.error.code).toBe("GROUP_LIMIT");
  });

  /**
   * 8MB 上限：不能靠一个超大请求体去撞——全局 body parser 是 256kb，
   * 那样的请求在进入路由前就 413 了（这也是防线之一，见下一条断言）。
   * 这里直接把地图文件预置到接近 8MB，再加一个普通节点，走的是 store 的落盘前检查。
   */
  it("单图超过 8MB → 400 MAP_TOO_LARGE，且不落盘", async () => {
    const h = makeApp();
    const mapId = await newMap(h);
    seedFullMap(h.dir, mapId, 1, 0, []);

    // 精确填料：把落盘 JSON 补到距 8MB 只剩约 2KB，再加一个 50KB 的节点必然越界。
    // （直接发 9MB 请求体会先被 256kb 的 body parser 拦成 413，见下一条测试。）
    const store = new RevisionedStore<AnalysisMap>(join(h.dir, "maps", `${mapId}.json`));
    const seeded = store.read()!.data;
    const HEADROOM = 2000;
    const baseLength = JSON.stringify(seeded).length;
    const padLength = MAX_MAP_BYTES - baseLength - HEADROOM;
    expect(padLength).toBeGreaterThan(0);
    (seeded.nodes[0].card as unknown as Record<string, unknown>).blob = "x".repeat(padLength);
    store.write(seeded, -1, "pad");
    expect(JSON.stringify(store.read()!.data).length).toBeGreaterThan(MAX_MAP_BYTES - HEADROOM - 100);

    const bigCard = card({ id: "card-over-size", sql: "SELECT 1" }) as unknown as Record<string, unknown>;
    bigCard.blob = "y".repeat(50 * 1024);
    const res = await call(h.app, "POST", `/api/maps/${mapId}/nodes`, { body: { card: bigCard } });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("MAP_TOO_LARGE");

    const map = (await call(h.app, "GET", `/api/maps/${mapId}`)).body.data.map;
    expect(map.nodes).toHaveLength(1);
  });

  it("超大请求体在 body 解析阶段就 413，到不了地图路由", async () => {
    const h = makeApp();
    const mapId = await newMap(h);
    const huge = card({ id: "card-huge", sql: "SELECT 1" }) as unknown as Record<string, unknown>;
    huge.blob = "x".repeat(9 * 1024 * 1024);

    const res = await call(h.app, "POST", `/api/maps/${mapId}/nodes`, { body: { card: huge } });
    expect(res.status).toBe(413);
  });
});

describe("v0.34 MP-2 地图 API：钉节点与图表快照", () => {
  it("卡片校验、标题回退、parentNodeId 建 derived 边、建议边随响应返回", async () => {
    const h = makeApp();
    const mapId = await newMap(h);

    const parent = await call(h.app, "POST", `/api/maps/${mapId}/nodes`, {
      body: { card: card({ id: "c-parent" }), title: "父节点" },
    });
    expect(parent.status).toBe(201);
    expect(parent.body.data.node.title).toBe("父节点");

    const child = await call(h.app, "POST", `/api/maps/${mapId}/nodes`, {
      body: {
        card: card({ id: "c-child" }),
        question: "拆到城市看",
        parentNodeId: parent.body.data.node.id,
        source: { kind: "query" },
      },
    });
    expect(child.status).toBe(201);
    expect(child.body.data.node.title).toBe("拆到城市看");

    const map = (await call(h.app, "GET", `/api/maps/${mapId}`)).body.data.map;
    const derived = map.edges.find((edge: { kind: string }) => edge.kind === "derived");
    expect(derived.from).toBe(parent.body.data.node.id);
    expect(derived.to).toBe(child.body.data.node.id);
    expect(derived.origin).toBe("user");
    expect(derived.basis).toBe("下钻/重新取数");

    // 建议边：同口径 +3 已过门槛，所以随响应返回
    expect(Array.isArray(child.body.data.suggestions)).toBe(true);
    expect(child.body.data.suggestions.length).toBeGreaterThan(0);

    // 去重：同卡再来一次 → 409 带已有 nodeId
    const dup = await call(h.app, "POST", `/api/maps/${mapId}/nodes`, { body: { card: card({ id: "c-parent" }) } });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe("NODE_ALREADY_PINNED");
    expect(dup.body.error.nodeId).toBe(parent.body.data.node.id);

    // allowDuplicate 建副本
    const copy = await call(h.app, "POST", `/api/maps/${mapId}/nodes`, {
      body: { card: card({ id: "c-parent" }), allowDuplicate: true },
    });
    expect(copy.status).toBe(201);
    expect(copy.body.data.node.id).not.toBe(parent.body.data.node.id);
  });

  it("PATCH 只改标题 / 备注 / 位置 / 分组，卡片传了也不动", async () => {
    const h = makeApp();
    const mapId = await newMap(h);
    const pinned = await call(h.app, "POST", `/api/maps/${mapId}/nodes`, { body: { card: card() } });
    const nodeId = pinned.body.data.node.id;

    const patched = await call(h.app, "PATCH", `/api/maps/${mapId}/nodes/${nodeId}`, {
      body: {
        title: "改标题",
        note: "备注",
        position: { x: 5, y: -5 },
        card: card({ id: "evil" }),
      },
    });
    expect(patched.status).toBe(200);
    expect(patched.body.data.node.title).toBe("改标题");
    expect(patched.body.data.node.card.id).toBe("card-1");

    // 坐标越界
    const badPos = await call(h.app, "PATCH", `/api/maps/${mapId}/nodes/${nodeId}`, {
      body: { position: { x: 1e9, y: 0 } },
    });
    expect(badPos.status).toBe(400);
    expect(badPos.body.error.code).toBe("NODE_INVALID");
  });

  it("captured 且 digest 一致 → captured；篡改一行 → 降级 rerun 并 stale", async () => {
    // 有引擎时才能 rerun；用一条真实 SQL，让重跑能拿到与 provenance 不同的结果
    const h = makeApp({ engine });
    const mapId = await newMap(h);
    const rows = [[1, 10], [2, 20]];
    const expected = digestOf(rows);

    const ok = await call(h.app, "POST", `/api/maps/${mapId}/nodes`, {
      body: {
        card: card({ id: "c-captured" }),
        visual: {
          kind: "chart",
          chartType: "bar",
          columns: [{ name: "id" }, { name: "amount" }],
          rows,
          truncated: false,
          capturedAt: "2026-11-01T00:00:00.000Z",
          source: "captured",
        },
        visualDigest: expected,
      },
    });
    expect(ok.status).toBe(201);
    expect(ok.body.data.node.visual.source).toBe("captured");

    const tampered = await call(h.app, "POST", `/api/maps/${mapId}/nodes`, {
      body: {
        card: card({ id: "c-tampered" }),
        visual: {
          kind: "chart",
          chartType: "bar",
          columns: [{ name: "id" }, { name: "amount" }],
          rows: [[1, 10], [2, 999]],
          truncated: false,
          capturedAt: "2026-11-01T00:00:00.000Z",
          source: "captured",
        },
        visualDigest: expected,
      },
    });
    expect(tampered.status).toBe(201);
    expect(tampered.body.data.node.visual.source).toBe("rerun");
    expect(tampered.body.data.node.visual.stale).toBe(true);
    expect(tampered.body.data.visualNote).toContain("不一致");
  });

  it("拿不到期望摘要时不信任 captured：降级重跑，不落伪造数据", async () => {
    // 引擎不可用 + 没有 digest：captured 不能被无条件接受（否则校验形同虚设）
    const h = makeApp({ engine: null });
    const mapId = await newMap(h);
    const res = await call(h.app, "POST", `/api/maps/${mapId}/nodes`, {
      body: {
        card: card({ id: "c-no-digest" }),
        visual: {
          kind: "table",
          columns: [{ name: "id" }, { name: "amount" }],
          rows: [[999, 88888]],
          truncated: false,
          capturedAt: "2026-11-01T00:00:00.000Z",
          source: "captured",
        },
      },
    });
    expect(res.status).toBe(201);
    // 没引擎 → 重跑失败 → 只能退到卡片预览，绝不能用客户端那份未校验的数据
    expect(res.body.data.node.visual.source).toBe("preview");
    expect(res.body.data.node.visual.rows).not.toEqual([[999, 88888]]);
    expect(res.body.data.visualNote).toContain("缺少结果摘要");
  });

  it("客户端不带 digest 时，服务端按 card.provenanceId 查到摘要并接受 captured", async () => {
    // 这条钉的是真路径：查询页/对话卡都不需要自己知道 digest，
    // provenance 里已经存了 resultSummary，服务端自己查、自己校验。
    
    const h = makeApp({ engine: null });
    const mapId = await newMap(h);

    const rows = [[1, 10], [2, 20]];
    const columns = [{ name: "id", type: "INTEGER" }, { name: "amount", type: "DOUBLE" }];
    const provenance = new ProvenanceStore(h.dir);
    const record = provenance.record({
      outlet: "sql_runner",
      sql: "SELECT id, amount FROM t ORDER BY id",
      question: "q",
      tables: ["t"],
      calibers: [],
      checks: [],
      resultSummary: summarizeResult({ columns, rows, totalRowCount: rows.length, truncated: false }),
    } as never);

    const res = await call(h.app, "POST", `/api/maps/${mapId}/nodes`, {
      body: {
        card: card({ id: "c-prov-digest", provenanceId: record.id }),
        // 只带 visual，不带 visualDigest
        visual: {
          kind: "table",
          columns,
          rows,
          truncated: false,
          capturedAt: "2026-11-01T00:00:00.000Z",
          source: "captured",
        },
      },
    });
    expect(res.status).toBe(201);
    expect(res.body.data.node.visual.source).toBe("captured");
    expect(res.body.data.node.visual.rows).toEqual(rows);

    // 同一张 provenance，但行数据被改 → 服务端查到摘要、比对失败 → 降级
    const tampered = await call(h.app, "POST", `/api/maps/${mapId}/nodes`, {
      body: {
        card: card({ id: "c-prov-tampered", provenanceId: record.id }),
        visual: {
          kind: "table",
          columns,
          rows: [[1, 10], [2, 999]],
          truncated: false,
          capturedAt: "2026-11-01T00:00:00.000Z",
          source: "captured",
        },
      },
    });
    expect(tampered.status).toBe(201);
    expect(tampered.body.data.node.visual.source).toBe("preview");
    expect(tampered.body.data.node.visual.rows).not.toEqual([[1, 10], [2, 999]]);
  });

  /**
   * MP-7 补测：captured 图表超 256KB 的处置（纯函数层）。
   *
   * 原来没人测什么：`sanitizeVisual` 的 `too_large` 返回分支从没被断言过——
   * 已有测试只证明了「超 256KB 会按行丢尾」，没证明「丢无可丢时明确返回 too_large，
   * 而不是硬塞一份超限数据落盘」。
   *
   * 重要发现（如实记录）：这条分支**经 HTTP API 不可达**。
   * 全局 body parser 是 256kb，而 MAX_VISUAL_BYTES 也是 256KB(262144)，
   * 加上 JSON 外层与卡片开销，能到达路由的 visual 一定小于上限。
   * 也就是说它是一道冗余防线（本机直接调 store / 未来放宽 body 限制时才会用上），
   * 不是死代码但也不该指望它兜住线上流量——真正的第一道门是 body 413。
   */
  it("captured 图表 >256KB 且无法截断 → sanitizeVisual 返回 too_large", async () => {
    const { ok, reason } = sanitizeVisual({
      kind: "table",
      columns: [{ name: "x".repeat(300 * 1024) }],
      rows: [[1]],
      truncated: false,
      capturedAt: "2026-11-01T00:00:00.000Z",
      source: "captured",
    });
    expect(ok).toBe(false);
    expect(reason).toBe("too_large");
  });

  it("同样的请求经 HTTP 会先被 body 限制拦成 413，到不了路由", async () => {
    const h = makeApp({ engine: null });
    const mapId = await newMap(h);

    const res = await call(h.app, "POST", `/api/maps/${mapId}/nodes`, {
      body: {
        card: card({ id: "c-huge-visual" }),
        visual: {
          kind: "table",
          columns: [{ name: "x".repeat(300 * 1024) }],
          rows: [[1]],
          truncated: false,
          capturedAt: "2026-11-01T00:00:00.000Z",
          source: "captured",
        },
      },
    });
    expect(res.status).toBe(413);
  });

  it("未带 captured 且引擎可用 → rerun；SQL 被安全链拒绝 → preview", async () => {
    const h = makeApp({ engine });
    const mapId = await newMap(h);

    const rerun = await call(h.app, "POST", `/api/maps/${mapId}/nodes`, {
      body: { card: card({ id: "c-rerun", sql: "SELECT id, amount FROM t ORDER BY id" }) },
    });
    expect(rerun.status).toBe(201);
    expect(rerun.body.data.node.visual.source).toBe("rerun");
    expect(rerun.body.data.node.visual.rows.length).toBe(2);

    const blocked = await call(h.app, "POST", `/api/maps/${mapId}/nodes`, {
      body: { card: card({ id: "c-blocked", sql: "DROP TABLE t" }) },
    });
    expect(blocked.status).toBe(201);
    expect(blocked.body.data.node.visual.source).toBe("preview");

    const empty = await call(h.app, "POST", `/api/maps/${mapId}/nodes`, {
      body: { card: card({ id: "c-empty", sql: "SELECT id, amount FROM empty_t" }) },
    });
    expect(empty.status).toBe(201);
    expect(empty.body.data.node.visual.kind).toBe("none");
  });

  /**
   * MP-7 补测：rerunVisual 里的 `isReadOnly` 守卫。
   *
   * 原来没人测什么：已有测试只用 `DROP TABLE t`（checkSql 直接 block）证明安全链生效。
   * 但 INSERT / CREATE TABLE AS 在 checkSql 下是 `confirm`——**不会 block**，
   * rerunVisual 真正靠的是第二道 `security.isReadOnly(sql)`。
   * 如果哪天有人误删这一行，写 SQL 会被服务端悄悄执行，而且外面看不出来
   * （钉入依旧返回 preview，用户以为「没取到数据」）。
   * 这条断言：写类 SQL 一律降级 preview，且引擎里的数据没有被改动。
   */
  it("写类 SQL 只能被 isReadOnly 拦住：INSERT / CREATE TABLE 走 preview，且不改数据", async () => {
    const h = makeApp({ engine });
    const mapId = await newMap(h);

    const before = await engine.query("SELECT COUNT(*) AS n FROM t", 5000, { maxRows: 10 });
    const beforeCount = Number((before.rows[0] as unknown[])[0]);

    for (const [id, sql] of [
      ["c-insert", "INSERT INTO t VALUES (999, 999.0, DATE '2026-01-01', '入侵')"],
      ["c-create", "CREATE TABLE t_injected AS SELECT 1 AS x"],
      ["c-update", "UPDATE t SET amount = 0 WHERE id = 1"],
    ] as const) {
      const res = await call(h.app, "POST", `/api/maps/${mapId}/nodes`, {
        body: { card: card({ id, sql }) },
      });
      expect(res.status, sql).toBe(201);
      // 没有可用图表数据 → preview 兜底；绝不能是 rerun
      expect(res.body.data.node.visual.source, sql).toBe("preview");
    }

    const after = await engine.query("SELECT COUNT(*) AS n FROM t", 5000, { maxRows: 10 });
    expect(Number((after.rows[0] as unknown[])[0])).toBe(beforeCount);

    // UPDATE 虽然被拦，但再确认 id=1 的 amount 没被清零
    const row = await engine.query("SELECT amount FROM t WHERE id = 1", 5000, { maxRows: 10 });
    expect(Number((row.rows[0] as unknown[])[0])).toBe(10);
  });

  it("无引擎 → preview；显式 captureVisual=rerun 时即使带 captured 也重跑", async () => {
    const h = makeApp({ engine: null });
    const mapId = await newMap(h);
    const res = await call(h.app, "POST", `/api/maps/${mapId}/nodes`, {
      body: {
        card: card({ id: "c-preview" }),
        visual: {
          kind: "table",
          columns: [{ name: "id" }],
          rows: [[1]],
          truncated: false,
          capturedAt: "2026-11-01T00:00:00.000Z",
          source: "captured",
        },
        captureVisual: "rerun",
      },
    });
    expect(res.status).toBe(201);
    expect(res.body.data.node.visual.source).toBe("preview");
    expect(res.body.data.node.visual.truncated).toBe(true);
  });
});

describe("v0.34 MP-2 地图 API：建议边", () => {
  it("评分与上限；不落盘；确认后落盘", async () => {
    const h = makeApp();
    const mapId = await newMap(h);

    const first = await call(h.app, "POST", `/api/maps/${mapId}/nodes`, { body: { card: card({ id: "c-1" }) } });
    const second = await call(h.app, "POST", `/api/maps/${mapId}/nodes`, {
      body: { card: card({ id: "c-2", tables: ["orders"], sql: "SELECT SUM(gmv) FROM orders" }) },
    });
    // 造 4 个同口径候选，验证最多 3 条
    for (let i = 3; i <= 6; i += 1) {
      await call(h.app, "POST", `/api/maps/${mapId}/nodes`, {
        body: { card: card({ id: `c-${i}`, tables: ["orders"] }) },
      });
    }

    const suggestions = await call(
      h.app,
      "GET",
      `/api/maps/${mapId}/nodes/${second.body.data.node.id}/suggestions`,
    );
    expect(suggestions.status).toBe(200);
    const list = suggestions.body.data.suggestions;
    expect(list.length).toBeLessThanOrEqual(3);
    for (const item of list) {
      expect(item.score).toBeGreaterThanOrEqual(3);
      expect(item.kind).toBe("related");
    }
    // 不落盘
    const before = (await call(h.app, "GET", `/api/maps/${mapId}`)).body.data.map;
    expect(before.edges).toHaveLength(0);

    // 确认后落盘
    const added = await call(h.app, "POST", `/api/maps/${mapId}/edges`, {
      body: { from: list[0].from, to: list[0].to, kind: "related", origin: "user", basis: list[0].label },
    });
    expect(added.status).toBe(201);
    expect((await call(h.app, "GET", `/api/maps/${mapId}`)).body.data.map.edges).toHaveLength(1);

    // 成环拒绝
    const cycle = await call(h.app, "POST", `/api/maps/${mapId}/edges`, {
      body: { from: list[0].to, to: list[0].from, kind: "derived", origin: "user" },
    });
    expect(cycle.status).toBe(400);
    expect(cycle.body.error.code).toBe("EDGE_CYCLE");
  });
});

describe("v0.34 MP-2 地图 API：草稿", () => {
  it("拓扑序 + 同层按 pinnedAt；字段缺失整行省略；同图两次导出逐字一致", async () => {
    const h = makeApp();
    const mapId = await newMap(h, "草稿地图");

    const parent = await call(h.app, "POST", `/api/maps/${mapId}/nodes`, {
      body: { card: card({ id: "c-a", headline: undefined, checks: [], caveats: [] }), title: "根节点" },
    });
    const child = await call(h.app, "POST", `/api/maps/${mapId}/nodes`, {
      body: { card: card({ id: "c-b" }), title: "子节点", parentNodeId: parent.body.data.node.id },
    });
    // 拓扑序：父在前
    const draft1 = await call(h.app, "GET", `/api/maps/${mapId}/draft`);
    expect(draft1.status).toBe(200);
    const md = draft1.body.data.markdown as string;
    expect(md.indexOf("## 1. 根节点")).toBeGreaterThan(-1);
    expect(md.indexOf("## 1. 根节点")).toBeLessThan(md.indexOf("## 2. 子节点"));
    expect(md).toContain("来源节点：根节点");
    // 根节点没有 headline：不该出现「结论：」行
    const rootSection = md.slice(md.indexOf("## 1. 根节点"), md.indexOf("## 2. 子节点"));
    expect(rootSection).not.toContain("- 结论：");
    expect(md).toContain("<details><summary>SQL</summary>");

    // 两次导出逐字一致
    const draft2 = await call(h.app, "GET", `/api/maps/${mapId}/draft`);
    expect(draft2.body.data.markdown).toBe(md);
    expect(draft2.body.data.nodeCount).toBe(2);
    expect(draft2.body.data.edgeCount).toBe(1);
    expect(child.status).toBe(201);
  });

  it("空地图给空态说明", async () => {
    const h = makeApp();
    const mapId = await newMap(h, "空的");
    const draft = await call(h.app, "GET", `/api/maps/${mapId}/draft`);
    expect(draft.body.data.markdown).toContain("还没有节点");
  });

  it("环回退：拓扑失败时按 pinnedAt 排序并在文首标注（store 不产生环，直接喂纯函数）", async () => {
    const { renderMapMarkdown } = await import("../maps/render-map.js");
    const mkNode = (id: string, pinnedAt: string) => ({
      id,
      title: id,
      card: card({ id: `card-${id}` }),
      position: { x: 0, y: 0 },
      pinnedAt,
    });
    const cyclic = {
      mapVersion: 1 as const,
      id: "map-cccccccc",
      title: "有环的图",
      createdAt: "2026-11-01T00:00:00.000Z",
      updatedAt: "2026-11-02T00:00:00.000Z",
      nodes: [mkNode("b", "2026-11-01T00:00:02.000Z"), mkNode("a", "2026-11-01T00:00:01.000Z")],
      edges: [
        { id: "e1", from: "a", to: "b", kind: "related" as const, origin: "user" as const, createdAt: "x" },
        { id: "e2", from: "b", to: "a", kind: "related" as const, origin: "user" as const, createdAt: "x" },
      ],
      groups: [],
    };
    const md = renderMapMarkdown(cyclic);
    expect(md).toContain("检测到环");
    // 按 pinnedAt 升序：a 在 b 前
    expect(md.indexOf("## 1. a")).toBeLessThan(md.indexOf("## 2. b"));
    // 同一份数据两次拼装一致
    expect(renderMapMarkdown(cyclic)).toBe(md);
  });
});

describe("v0.34 MP-2 地图 API：可钉卡片", () => {
  it("/api/maps/pinnable 不被 :id 路由吃掉，且去重", async () => {
    const h = makeApp();
    // 链里放两张同 id 的卡（同一张卡在两个步骤）
    const { ChainStore } = await import("../chains/chain-store.js");
    const chainStore = new ChainStore(h.dir);
    const chain = chainStore.create("链").chain;
    chainStore.addItem(chain.id, { card: card({ id: "c-chain-1" }) });
    chainStore.addItem(chain.id, { card: card({ id: "c-chain-1" }) });
    chainStore.addItem(chain.id, { card: card({ id: "c-chain-2" }) });

    const res = await call(h.app, "GET", "/api/maps/pinnable");
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.data.cards)).toBe(true);
    const ids = res.body.data.cards.map((item: { card: { id: string } }) => item.card.id);
    expect(ids).toContain("c-chain-1");
    expect(ids).toContain("c-chain-2");
    // 去重
    expect(ids.filter((id: string) => id === "c-chain-1")).toHaveLength(1);
    expect(res.body.data.cards.every((item: { sourceKind: string }) => item.sourceKind === "chain")).toBe(true);
  });

  it("对话卡片也进可钉列表", async () => {
    const h = makeApp();
    (h.deps as DashboardDependencies).chat = {
      snapshot: () => ({
        items: [
          { id: "item-1", role: "assistant", at: Date.now(), cards: [card({ id: "c-chat-1" })] },
        ],
      }),
    } as never;
    const res = await call(h.app, "GET", "/api/maps/pinnable");
    const ids = res.body.data.cards.map((item: { card: { id: string } }) => item.card.id);
    expect(ids).toContain("c-chat-1");
  });
});

describe("v0.34 MP-2 地图 API：坐标与分组", () => {
  it("批量坐标；分组增删改（v0.34 只有存储能力）", async () => {
    const h = makeApp();
    const mapId = await newMap(h);
    const a = (await call(h.app, "POST", `/api/maps/${mapId}/nodes`, { body: { card: card({ id: "c-a" }) } })).body.data.node.id;
    const b = (await call(h.app, "POST", `/api/maps/${mapId}/nodes`, { body: { card: card({ id: "c-b" }) } })).body.data.node.id;

    const moved = await call(h.app, "PATCH", `/api/maps/${mapId}/positions`, {
      body: { positions: [{ nodeId: a, x: 100, y: 200 }, { nodeId: b, x: -1, y: 2 }] },
    });
    expect(moved.status).toBe(200);

    const group = await call(h.app, "POST", `/api/maps/${mapId}/groups`, {
      body: { title: "第一批", nodeIds: [a] },
    });
    expect(group.status).toBe(201);
    const groupId = group.body.data.group.id;

    const patched = await call(h.app, "PATCH", `/api/maps/${mapId}/groups/${groupId}`, {
      body: { title: "改过", nodeIds: [a, b], collapsed: true },
    });
    expect(patched.body.data.group.title).toBe("改过");
    expect(patched.body.data.group.nodeIds.sort()).toEqual([a, b].sort());

    const removed = await call(h.app, "DELETE", `/api/maps/${mapId}/groups/${groupId}`);
    expect(removed.status).toBe(200);
    const map = (await call(h.app, "GET", `/api/maps/${mapId}`)).body.data.map;
    expect(map.groups).toHaveLength(0);
    expect(map.nodes).toHaveLength(2);
  });
});

describe("v0.34 MP-2 地图 API：不使用真实业务数据", () => {
  it("只读写临时目录", async () => {
    const h = makeApp();
    await newMap(h);
    // 临时目录里确实有 maps/index.json（而不是写到仓库里）
    writeFileSync(join(h.dir, "maps", "sentinel.txt"), "ok", "utf-8");
    expect(h.store.list().maps).toHaveLength(1);
  });
});
