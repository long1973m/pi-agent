/**
 * v0.22 R-1/R-2 — 字段角色推断、schemaVersion 2、人工确认与不被覆盖
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { inferDictionaryRole, isDictionaryColumnRole } from "../dictionary/roles.js";
import { inferRole } from "../exploration/roles.js";
import { DuckDBEngine } from "../engine/duckdb.js";
import { PersistenceManager } from "../persistence.js";
import { DataDictionaryManager } from "../hooks/data-dictionary.js";
import { DictionaryStore } from "../dashboard/services/dictionary-store.js";
import { createConfirmDictionaryTool } from "../tools/confirm-dictionary.js";
import { CURRENT_SCHEMA_VERSION } from "../store/revisioned-store.js";
import type { ColumnSemantic } from "../types.js";

describe("R-1 role 推断规则", () => {
  it("电商关键列映射到 testset-01 期望角色", () => {
    expect(inferDictionaryRole({ name: "InvoiceNo", type: "VARCHAR", uniqueRate: 0.95 }).role).toBe("entity_key");
    // 明细表中 CustomerID 大量重复，仍应是 entity_key
    expect(inferDictionaryRole({ name: "CustomerID", type: "VARCHAR", uniqueRate: 0.008 }).role).toBe("entity_key");
    expect(inferDictionaryRole({ name: "StockCode", type: "VARCHAR", uniqueRate: 0.007 }).role).toBe("entity_key");
    expect(inferDictionaryRole({ name: "Quantity", type: "INTEGER" }).role).toBe("measure");
    expect(inferDictionaryRole({ name: "UnitPrice", type: "DECIMAL(10,2)" }).role).toBe("measure");
    expect(inferDictionaryRole({ name: "InvoiceDate", type: "TIMESTAMP" }).role).toBe("time");
    expect(inferDictionaryRole({ name: "Country", type: "VARCHAR" }).role).toBe("dimension");
  });

  it("testset-02 关键列映射", () => {
    expect(inferDictionaryRole({ name: "userId", type: "INTEGER" }).role).toBe("entity_key");
    expect(inferDictionaryRole({ name: "movieId", type: "INTEGER" }).role).toBe("entity_key");
    expect(inferDictionaryRole({ name: "rating", type: "DOUBLE" }).role).toBe("measure");
    expect(inferDictionaryRole({ name: "timestamp", type: "BIGINT" }).role).toBe("time");
    expect(inferDictionaryRole({ name: "genres", type: "VARCHAR" }).role).toBe("dimension");
  });

  it("复杂类型 → unknown；中文列名可识别", () => {
    expect(inferDictionaryRole({ name: "payload", type: "BLOB" }).role).toBe("unknown");
    expect(inferDictionaryRole({ name: "raw", type: "JSON" }).role).toBe("unknown");
    expect(inferDictionaryRole({ name: "下单日期", type: "VARCHAR" }).role).toBe("time");
    expect(inferDictionaryRole({ name: "销售额", type: "DOUBLE" }).role).toBe("measure");
  });

  it("exploration 角色委托同一规则并映射 entity_key → key", () => {
    expect(inferRole("id", "INTEGER")).toBe("key");
    expect(inferRole("amount", "DOUBLE")).toBe("measure");
    expect(inferRole("order_date", "DATE")).toBe("time");
    expect(inferRole("payload", "BLOB")).toBe("unknown");
  });

  it("role 枚举校验", () => {
    expect(isDictionaryColumnRole("measure")).toBe(true);
    expect(isDictionaryColumnRole("key")).toBe(false);
    expect(isDictionaryColumnRole(undefined)).toBe(false);
  });
});

describe("R-1/R-2 字典持久化与人工确认", () => {
  let dir: string;
  let engine: DuckDBEngine;
  let persistence: PersistenceManager;
  let manager: DataDictionaryManager;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "v022-roles-"));
    engine = new DuckDBEngine({
      dbPath: join(dir, "session.duckdb"),
      previewLimit: 100,
      outputDir: join(dir, "output"),
    });
    await engine.init();
    await engine.exec(`
      CREATE TABLE orders (
        "InvoiceNo" VARCHAR, "CustomerID" VARCHAR, "StockCode" VARCHAR,
        "Quantity" INTEGER, "UnitPrice" DECIMAL(10,2),
        "InvoiceDate" DATE, "Country" VARCHAR
      )
    `);
    await engine.exec(`
      INSERT INTO orders VALUES
        ('1001','C1','SKU1',1,10.5, DATE '2011-12-01','United Kingdom'),
        ('1002','C2','SKU2',2,20.0, DATE '2011-12-02','France'),
        ('1003','C1','SKU3',3,30.0, DATE '2011-12-03','United Kingdom')
    `);
    persistence = new PersistenceManager(join(dir, "global"), dir);
    manager = new DataDictionaryManager(persistence);
  });

  afterAll(async () => {
    try {
      await engine.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("生成字典时写入 role/roleSource/roleConfidence，落盘 schemaVersion=2", async () => {
    const { entry } = await manager.ensureDictionary("orders", engine);
    const roleOf = (name: string) => entry.columns.find((c) => c.name === name)!.role;

    expect(roleOf("InvoiceNo")).toBe("entity_key");
    expect(roleOf("CustomerID")).toBe("entity_key");
    expect(roleOf("StockCode")).toBe("entity_key");
    expect(roleOf("Quantity")).toBe("measure");
    expect(roleOf("UnitPrice")).toBe("measure");
    expect(roleOf("InvoiceDate")).toBe("time");
    expect(roleOf("Country")).toBe("dimension");

    const raw = JSON.parse(readFileSync(join(dir, "data-dictionary.json"), "utf-8"));
    expect(raw.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
    const col = raw.data[0].columns.find((c: ColumnSemantic) => c.name === "Country");
    expect(col.role).toBe("dimension");
    expect(col.roleSource).toBe("inferred");
    expect(col.roleConfidence).toBeGreaterThan(0);
  });

  it("confirm_dictionary 可只改 role，用户值不被重新生成覆盖", async () => {
    const tool = createConfirmDictionaryTool({
      getRuntime: () => ({ dataDictionary: manager }) as never,
    });
    const r = await tool.execute(
      "c1",
      {
        table_name: "orders",
        action: "update_fields",
        fields: [{ column_name: "Country", role: "entity_key" }],
      },
      undefined,
      undefined,
      { ui: null } as never,
    );
    expect((r.details as { error?: string }).error).toBeUndefined();

    let col = manager.getDictionary("orders")!.columns.find((c) => c.name === "Country")!;
    expect(col.role).toBe("entity_key");
    expect(col.roleSource).toBe("user");
    expect(col.roleConfidence).toBe(1);

    // 重新生成（未全量确认时 ensureDictionary 会 regenerate）不得覆盖用户 role
    await manager.ensureDictionary("orders", engine);
    col = manager.getDictionary("orders")!.columns.find((c) => c.name === "Country")!;
    expect(col.role).toBe("entity_key");
    expect(col.roleSource).toBe("user");
    expect(col.roleConfidence).toBe(1);
  });

  it("Dashboard DictionaryStore 接受 role 并标为用户来源", async () => {
    const store = new DictionaryStore(dir);
    const current = store.read()!;
    store.updateColumn("orders", "Quantity", { role: "dimension" }, current.revision);

    const entry = new DictionaryStore(dir).read()!.data.find((e) => e.tableName === "orders")!;
    const col = entry.columns.find((c) => c.name === "Quantity")!;
    expect(col.role).toBe("dimension");
    expect(col.roleSource).toBe("user");
    expect(col.roleConfidence).toBe(1);
  });
});
