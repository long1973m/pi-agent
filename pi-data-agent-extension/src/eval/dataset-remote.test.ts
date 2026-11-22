/**
 * v0.27 P1 — DatasetReader 把 ATTACH 远程表并入数据页
 *
 * 用真实 DuckDBEngine + SQLite ATTACH（不需要 MySQL）：SQLite 的 ATTACH 形态
 * 与 MySQL 一致（catalog = alias、schema = 库内 schema），足以验证合并逻辑、
 * 白名单与懒行数。真实 MySQL 的成功路径见 spec §11 A1–A3。
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DuckDBEngine } from "../engine/duckdb.js";
import { DatasetReader } from "../dashboard/services/dataset-reader.js";

let dir: string;
let engine: DuckDBEngine;
let reader: DatasetReader;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "v027-reader-"));
  engine = new DuckDBEngine({
    dbPath: join(dir, "session.duckdb"),
    previewLimit: 100,
    outputDir: join(dir, "out"),
  });
  await engine.init();
  await engine.exec("CREATE TABLE local_only (id INTEGER)");
  await engine.exec("INSERT INTO local_only VALUES (1), (2)");

  await engine.exec(`ATTACH '${join(dir, "remote.db")}' AS sdb (TYPE SQLITE)`);
  await engine.exec("CREATE TABLE sdb.demo (id INTEGER, name VARCHAR)");
  await engine.exec("INSERT INTO sdb.demo VALUES (1, 'Alpha'), (2, 'Beta'), (3, 'Gamma')");

  reader = new DatasetReader(engine);
}, 60_000);

afterAll(async () => {
  await engine.close();
  rmSync(dir, { recursive: true, force: true });
}, 30_000);

describe("DatasetReader.listDatasets（v0.27）", () => {
  it("本地在前、远程在后，远程带 catalog/schema 且 rowCount 为 null", async () => {
    const items = await reader.listDatasets();
    const local = items.filter((i) => !i.remote);
    const remote = items.filter((i) => i.remote);

    // spec §3.3 的已知行为：SQLite ATTACH 的表 schema 也是 'main'，
    // getTables 不区分 catalog，所以本地清单里会多出一个 "demo"（裸名）。
    // 本轮刻意不修；MySQL 项目的 schema 是库名，不会出现这条。这里把行为钉住。
    expect(local.map((i) => i.name)).toEqual(["demo", "local_only"]);
    expect(local.find((i) => i.name === "local_only")?.rowCount).toBe(2);

    expect(remote).toEqual([
      {
        name: "sdb.demo",
        rowCount: null,
        columnCount: 2,
        remote: true,
        catalog: "sdb",
        schema: "main",
      },
    ]);
  });
});

describe("DatasetReader 限定名路径（v0.27）", () => {
  it("preview 用限定名能查到远程数据", async () => {
    const result = await reader.preview("sdb.demo", 2);
    expect(result.rows.length).toBe(2);
    expect(result.columns.map((c) => c.name)).toEqual(["id", "name"]);
    // 返回行数 == 请求行数 → 会尝试 COUNT；SQLite 快，应拿到真实总数
    expect(result.totalRowCount).toBe(3);
  });

  it("getSchema 支持限定名", async () => {
    const schema = await reader.getSchema("sdb.demo");
    expect(schema.map((c) => c.name)).toEqual(["id", "name"]);
  });

  it("getStats 对远程表一律降级为 sample，不冒充全量", async () => {
    const result = await reader.getStats("sdb.demo", "full");
    expect(result.calculationMode).toBe("sample");
    expect(result.stats.length).toBe(2);
  });

  it("白名单之外的表仍然拒绝（远程限定名不能绕开校验）", async () => {
    await expect(reader.preview("sdb.nope")).rejects.toThrow(/不存在/);
    await expect(reader.getSchema("sdb.nope")).rejects.toThrow(/不存在/);
    await expect(reader.getStats("sdb.nope")).rejects.toThrow(/不存在/);
  });

  it("本地表行为不变（裸名仍可预览）", async () => {
    const result = await reader.preview("local_only", 5);
    expect(result.totalRowCount).toBe(2);
    expect(result.columns.map((c) => c.name)).toEqual(["id"]);
  });
});
