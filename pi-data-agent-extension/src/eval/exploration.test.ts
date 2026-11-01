/**
 * v0.20 — 自动探索
 *
 * 覆盖：
 * - 列角色推断（E-1）
 * - 关系推断 / 合并（确认保留、拒绝不回填）/ Mermaid（E-2）
 * - 卡片确定性校验（只读、引用存在、维度/指标类型）（E-2）
 * - 原子存储 revision（E-2）
 * - 服务端到端：真实 DuckDB + 桩 LLM → relations.json / dashboard.json（E-1/E-3）
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { inferRole, inferColumnRoles, normalizeType, pickPrimaryKey } from "../exploration/roles.js";
import { inferRelations, mergeRelations, buildMermaid, buildEntities } from "../exploration/relations.js";
import { validateCard } from "../exploration/validate.js";
import { RelationsStore, DashboardStore } from "../exploration/store.js";
import { ExploreService } from "../exploration/service.js";
import { collectSchema } from "../exploration/schema.js";
import { SecurityChecker } from "../security.js";
import { loadConfig, toSecurityConfig } from "../config.js";
import { DuckDBEngine } from "../engine/duckdb.js";
import type { ExplorationTable } from "../exploration/types.js";
import type { QueryResult } from "../types.js";

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "pi-explore-test-"));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

// ============================================================================
// 列角色
// ============================================================================

describe("roles（列角色推断）", () => {
  it("类型归一化去掉参数", () => {
    expect(normalizeType("DECIMAL(9,2)")).toBe("DECIMAL");
    expect(normalizeType("varchar(20)")).toBe("VARCHAR");
  });

  it("数值 → measure，id/外键 → key，文本 → dimension", () => {
    expect(inferRole("amount", "DOUBLE")).toBe("measure");
    expect(inferRole("id", "INTEGER")).toBe("key");
    expect(inferRole("user_id", "INTEGER")).toBe("key");
    expect(inferRole("name", "VARCHAR")).toBe("dimension");
  });

  it("时间类型与时间列名优先于数值", () => {
    expect(inferRole("order_date", "DATE")).toBe("time");
    expect(inferRole("year", "INTEGER")).toBe("time");
    expect(inferRole("created_at", "TIMESTAMP")).toBe("time");
  });

  it("复杂类型 → unknown", () => {
    expect(inferRole("payload", "BLOB")).toBe("unknown");
    expect(inferRole("tags", "LIST")).toBe("unknown");
    expect(inferRole("raw", "JSON")).toBe("unknown");
  });

  it("候选主键优先 id，其次 key 列", () => {
    const columns = inferColumnRoles([
      { name: "order_id", type: "INTEGER" },
      { name: "amount", type: "DOUBLE" },
    ]);
    expect(pickPrimaryKey(columns)).toEqual(["order_id"]);
  });
});

// ============================================================================
// 关系推断
// ============================================================================

function makeTable(name: string, columns: Array<{ name: string; type: string }>): ExplorationTable {
  return {
    name: name,
    displayName: name,
    catalog: "local",
    schema: "main",
    columns: inferColumnRoles(columns),
  };
}

const usersTable = makeTable("users", [{ name: "id", type: "INTEGER" }, { name: "name", type: "VARCHAR" }]);
const ordersTable = makeTable("orders", [
  { name: "id", type: "INTEGER" },
  { name: "user_id", type: "INTEGER" },
  { name: "amount", type: "DOUBLE" },
]);

describe("relations（关系推断）", () => {
  it("user_id → users.id，many-to-one，带置信度与来源", () => {
    const relations = inferRelations([usersTable, ordersTable]);
    expect(relations).toHaveLength(1);
    expect(relations[0].id).toBe("orders.user_id->users.id");
    expect(relations[0].kind).toBe("many-to-one");
    expect(relations[0].source).toBe("inferred");
    expect(relations[0].confidence).toBe(0.9);
  });

  it("单复数：customers 与 order.customer_id 也能匹配", () => {
    const customers = makeTable("customers", [{ name: "id", type: "INTEGER" }]);
    const orderItems = makeTable("order_items", [
      { name: "id", type: "INTEGER" },
      { name: "customer_id", type: "INTEGER" },
    ]);
    const relations = inferRelations([customers, orderItems]);
    expect(relations[0]?.to.table).toBe("customers");
    expect(relations[0]?.confidence).toBe(0.9);
  });

  it("类型不兼容不推断", () => {
    const codes = makeTable("codes", [{ name: "id", type: "VARCHAR" }]);
    const logs = makeTable("logs", [{ name: "id", type: "INTEGER" }, { name: "code_id", type: "INTEGER" }]);
    expect(inferRelations([codes, logs])).toHaveLength(0);
  });

  it("merge：确认关系保持 confirmed，拒绝关系不回填", () => {
    const fresh = inferRelations([usersTable, ordersTable]);
    const previous = {
      relations: [{ ...fresh[0], source: "confirmed" as const, confidence: 1 }],
      rejectedRelations: [],
    };
    const merged = mergeRelations(fresh, previous);
    expect(merged.relations[0].source).toBe("confirmed");
    expect(merged.relations[0].confidence).toBe(1);

    const rejected = {
      relations: [] as typeof fresh,
      rejectedRelations: [{ from: fresh[0].from, to: fresh[0].to, rejectedAt: "2026-01-01" }],
    };
    expect(mergeRelations(fresh, rejected).relations).toHaveLength(0);
  });

  it("Mermaid 含实体、列与推断标签", () => {
    const relations = inferRelations([usersTable, ordersTable]);
    const text = buildMermaid([usersTable, ordersTable], relations);
    expect(text.startsWith("erDiagram")).toBe(true);
    expect(text).toContain("users {");
    expect(text).toContain("orders {");
    expect(text).toContain("INTEGER id PK");
    expect(text).toContain("user_id 推断");
    expect(text).toContain("users ||--o{ orders");
  });

  it("实体角色：有指标 → fact，否则 dim", () => {
    const entities = buildEntities([usersTable, ordersTable]);
    expect(entities.find((entity) => entity.table === "users")?.role).toBe("dim");
    expect(entities.find((entity) => entity.table === "orders")?.role).toBe("fact");
  });
});

// ============================================================================
// 卡片校验
// ============================================================================

const security = new SecurityChecker(toSecurityConfig(loadConfig({ cwd: "/tmp" })));

function makeQueryResult(columns: Array<{ name: string; type: string }>, rows: unknown[][]): QueryResult {
  return {
    columns: columns.map((column) => ({ name: column.name, type: column.type as never, nullable: true })),
    rows,
    totalRowCount: rows.length,
    returnedRowCount: rows.length,
    truncated: false,
  };
}

describe("validate（卡片校验）", () => {
  const tables = [usersTable, ordersTable];

  const runSql = async (): Promise<QueryResult> => makeQueryResult([{ name: "orders", type: "BIGINT" }], [[42]]);

  it("合法 KPI 通过并夹紧 limit", async () => {
    const result = await validateCard(
      { title: "订单数", rationale: "了解规模", type: "kpi", sql: "SELECT COUNT(*) AS orders FROM orders", limit: 2000 },
      { security, tables, runSql },
    );
    expect(result.ok).toBe(true);
    expect(result.card?.limit).toBe(1000);
  });

  it("非只读 SQL 被拒", async () => {
    const result = await validateCard(
      { title: "删表", rationale: "x", type: "table", sql: "DELETE FROM orders" },
      { security, tables, runSql },
    );
    expect(result.ok).toBe(false);
  });

  it("引用不存在的表被拒（执行前拦截）", async () => {
    const result = await validateCard(
      { title: "x", rationale: "x", type: "table", sql: "SELECT * FROM missing_table" },
      { security, tables, runSql },
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("missing_table");
  });

  it("多语句被拒", async () => {
    const result = await validateCard(
      { title: "x", rationale: "x", type: "table", sql: "SELECT 1; SELECT 2" },
      { security, tables, runSql },
    );
    expect(result.ok).toBe(false);
  });

  it("KPI 行数不为 1 被拒", async () => {
    const result = await validateCard(
      { title: "x", rationale: "x", type: "kpi", sql: "SELECT 1 AS v UNION ALL SELECT 2" },
      { security, tables, runSql: async () => makeQueryResult([{ name: "v", type: "INTEGER" }], [[1], [2]]) },
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("1 行");
  });

  it("维度必须是 time/dimension（measure 列被拒）", async () => {
    const result = await validateCard(
      { title: "x", rationale: "x", type: "bar", sql: "SELECT amount AS amount, COUNT(*) AS c FROM orders", x: "amount", y: "c" },
      { security, tables, runSql: async () => makeQueryResult([{ name: "amount", type: "DOUBLE" }, { name: "c", type: "BIGINT" }], [[1, 2]]) },
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("维度");
  });

  it("指标必须数值", async () => {
    const result = await validateCard(
      { title: "x", rationale: "x", type: "line", sql: "SELECT name AS day, name AS total FROM users", x: "day", y: "total" },
      { security, tables, runSql: async () => makeQueryResult([{ name: "day", type: "VARCHAR" }, { name: "total", type: "VARCHAR" }], [["a", "b"]]) },
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("数值");
  });
});

// ============================================================================
// 存储
// ============================================================================

describe("store（原子存储）", () => {
  it("revision 递增，二次读取拿到最新数据", () => {
    const projectDir = join(tmp, ".pi-data-agent");
    const store = new RelationsStore(projectDir);
    const payload = {
      generatedAt: "2026-01-01",
      sourceKind: "local",
      tables: ["t"],
      entities: [],
      relations: [],
      rejectedRelations: [],
      mermaid: "erDiagram",
    };

    const first = store.write(payload, -1);
    expect(first.revision).toBe(1);
    const second = store.write({ ...payload, tables: ["t", "u"] }, -1);
    expect(second.revision).toBe(2);
    expect(new RelationsStore(projectDir).read()?.payload.tables).toEqual(["t", "u"]);
  });

  it("看板存储落盘到 dashboard.json", () => {
    const projectDir = join(tmp, ".pi-data-agent");
    const store = new DashboardStore(projectDir);
    store.write({
      generatedAt: "2026-01-01",
      status: "ready",
      fingerprint: "fp",
      cards: [],
      rejected: [],
    }, -1);
    expect(existsSync(join(projectDir, "dashboard.json"))).toBe(true);
    expect(JSON.parse(readFileSync(join(projectDir, "dashboard.json"), "utf8")).revision).toBe(1);
  });
});

// ============================================================================
// 服务端到端（真实 DuckDB + 桩 LLM）
// ============================================================================

describe("ExploreService（端到端）", () => {
  let engine: DuckDBEngine;
  let projectDir: string;
  let llmCalls = 0;

  const llm = async (): Promise<string> => {
    llmCalls += 1;
    return JSON.stringify({
      cards: [
        {
          title: "订单总数",
          rationale: "了解整体规模",
          type: "kpi",
          sql: "SELECT COUNT(*) AS orders FROM orders",
        },
        {
          title: "销售额趋势",
          rationale: "观察业务走势",
          type: "line",
          sql: "SELECT order_date AS day, SUM(amount) AS total FROM orders GROUP BY order_date ORDER BY order_date",
          x: "day",
          y: "total",
          unit: "元",
        },
        {
          title: "坏卡",
          rationale: "故意引用不存在的表",
          type: "bar",
          sql: "SELECT * FROM missing_table",
          x: "x",
          y: "y",
        },
      ],
    });
  };

  beforeEach(async () => {
    llmCalls = 0;
    projectDir = join(tmp, ".pi-data-agent");
    engine = new DuckDBEngine({
      dbPath: join(projectDir, "session.duckdb"),
      previewLimit: 100,
      outputDir: join(projectDir, "output"),
    });
    await engine.init();
    await engine.exec(`CREATE TABLE users (id INTEGER, name VARCHAR)`);
    await engine.exec(`CREATE TABLE orders (id INTEGER, user_id INTEGER, amount DOUBLE, order_date DATE)`);
    await engine.exec(`INSERT INTO orders VALUES (1, 1, 10.5, DATE '2026-01-01'), (2, 1, 20.5, DATE '2026-01-02')`);
  });

  afterEach(async () => {
    await engine.close();
  });

  it("collectSchema 收集列角色、样例与本地行数", async () => {
    const tables = await collectSchema(engine);
    const orders = tables.find((table) => table.displayName === "orders");
    expect(orders?.columns.find((column) => column.name === "order_date")?.role).toBe("time");
    expect(orders?.columns.find((column) => column.name === "amount")?.role).toBe("measure");
    expect(orders?.columns.find((column) => column.name === "user_id")?.role).toBe("key");
    expect(orders?.sample?.length).toBe(2);
  });

  it("generate 落盘关系与看板，坏卡进入 rejected", async () => {
    const service = new ExploreService({
      projectDir,
      cwd: tmp,
      callLLM: llm,
      autoExplore: true,
    });

    await service.generate(engine);

    const relations = new RelationsStore(projectDir).read();
    expect(relations?.payload.relations.map((relation) => relation.id)).toContain("orders.user_id->users.id");
    expect(relations?.payload.mermaid).toContain("erDiagram");

    const dashboard = new DashboardStore(projectDir).read();
    expect(dashboard?.payload.status).toBe("ready");
    expect(dashboard?.payload.cards).toHaveLength(2);
    expect(dashboard?.payload.rejected[0].reason).toContain("missing_table");
    expect(llmCalls).toBe(1);
  });

  it("生成中再次触发只记 pending，当前轮结束后补跑一次", async () => {
    const service = new ExploreService({ projectDir, cwd: tmp, callLLM: llm, autoExplore: true });
    const first = service.generate(engine);
    const second = service.generate(engine); // running → 只记 pending
    await Promise.all([first, second]);
    expect(llmCalls).toBeGreaterThanOrEqual(2);
  });

  it("KPI 超过 4 张时只保留 4 张，其余进入 rejected", async () => {
    const kpiLLM = async () => JSON.stringify({
      cards: Array.from({ length: 6 }, (_, i) => ({
        title: `KPI ${i}`,
        rationale: "规模",
        type: "kpi",
        sql: "SELECT COUNT(*) AS orders FROM orders",
      })),
    });
    const service = new ExploreService({ projectDir, cwd: tmp, callLLM: kpiLLM, autoExplore: true });
    await service.generate(engine);
    const dashboard = new DashboardStore(projectDir).read();
    expect(dashboard?.payload.cards).toHaveLength(4);
    expect(dashboard?.payload.rejected.some((item) => item.reason.includes("KPI"))).toBe(true);
  });

  it("卡片总数超过 8 张时截断到 8 张", async () => {
    const manyLLM = async () => JSON.stringify({
      cards: Array.from({ length: 10 }, (_, i) => ({
        title: `明细 ${i}`,
        rationale: "明细",
        type: "table",
        sql: "SELECT * FROM orders LIMIT 5",
      })),
    });
    const service = new ExploreService({ projectDir, cwd: tmp, callLLM: manyLLM, autoExplore: true });
    await service.generate(engine);
    const dashboard = new DashboardStore(projectDir).read();
    expect(dashboard?.payload.cards).toHaveLength(8);
  });

  it("关系反馈后 Mermaid 同步更新（确认后不再标「推断」）", async () => {
    const service = new ExploreService({ projectDir, cwd: tmp, callLLM: llm, autoExplore: true });
    await service.generate(engine);

    const before = service.getRelations()!;
    expect(before.mermaid).toContain("user_id 推断");

    const relation = before.relations.find((item) => item.id === "orders.user_id->users.id")!;
    const after = service.feedbackRelation(relation.id, "confirm", before.revision);
    expect(after.mermaid).not.toContain("user_id 推断");
  });

  it("卡片数据按需执行；编辑与删除走 revision", async () => {
    const service = new ExploreService({ projectDir, cwd: tmp, callLLM: llm, autoExplore: true });
    await service.generate(engine);

    const view = await service.getDashboard(engine);
    const kpi = view!.cards.find((card) => card.type === "kpi")!;
    const data = await service.cardData(engine, kpi.id);
    expect(data.columns).toEqual(["orders"]);
    expect(Number(data.rows[0][0])).toBe(2);

    const updated = await service.updateCard(engine, kpi.id, { title: "订单总数（改）" }, view!.revision);
    expect(updated.cards.find((card) => card.id === kpi.id)?.title).toBe("订单总数（改）");

    const afterDelete = service.deleteCard(kpi.id, updated.revision);
    expect(afterDelete.cards).toHaveLength(1);
    expect(await service.getDashboard(engine)).not.toBeNull();
  });

  it("revision 冲突时拒绝写入", async () => {
    const service = new ExploreService({ projectDir, cwd: tmp, callLLM: llm, autoExplore: true });
    await service.generate(engine);
    const view = await service.getDashboard(engine);
    const card = view!.cards[0];

    const first = await service.updateCard(engine, card.id, { title: "A" }, view!.revision);
    expect(first.revision).toBe(view!.revision + 1);
    await expect(service.updateCard(engine, card.id, { title: "B" }, view!.revision))
      .rejects.toMatchObject({ code: "REVISION_CONFLICT" });
  });

  it("schema 未变时 maybeGenerate 不重复调 LLM", async () => {
    const service = new ExploreService({ projectDir, cwd: tmp, callLLM: llm, autoExplore: true });
    await service.generate(engine);
    expect(llmCalls).toBe(1);

    await service.maybeGenerate(engine, "load");
    expect(llmCalls).toBe(1);
  });

  it("关系确认与删除：确认后保持 confirmed，删除后不回填", () => {
    const service = new ExploreService({ projectDir, cwd: tmp, autoExplore: true });
    const store = new RelationsStore(projectDir);
    store.write({
      generatedAt: "2026-01-01",
      sourceKind: "local",
      tables: ["users", "orders"],
      entities: [],
      relations: inferRelations([usersTable, ordersTable]),
      rejectedRelations: [],
      mermaid: "erDiagram",
    }, -1);

    const confirmed = service.feedbackRelation("orders.user_id->users.id", "confirm", 1);
    expect(confirmed.relations[0].source).toBe("confirmed");

    const rejected = service.feedbackRelation("orders.user_id->users.id", "reject", confirmed.revision);
    expect(rejected.relations).toHaveLength(0);
    expect(rejected.rejectedRelations).toHaveLength(1);
  });
});
