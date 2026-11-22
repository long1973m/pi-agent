/**
 * v0.27 P0 — listAttachedTables
 *
 * 用真实 DuckDBEngine + 临时目录，不依赖 MySQL：SQLite 的 ATTACH 形态与
 * MySQL 一致（catalog = alias，schema = 库内 schema），足以验证口径。
 *
 * 要验的三件事：
 * 1. 远程表能被列出来，且 qualified = catalog.table
 * 2. 本地 main 表**不**出现（D-1：getTables 语义不变，这是并列方法）
 * 3. information_schema / system / temp 一条都不混进来
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DuckDBEngine } from "../engine/duckdb.js";
import { linkExtensionCache } from "./helpers/duckdb-extension-cache.js";

let dir: string;
let engine: DuckDBEngine;
let sqlitePath: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "v027-attached-"));
  // 引擎 home_directory = dir，扩展从这里找；链上共享缓存，避免联网 INSTALL（约 6~10s）。
  linkExtensionCache(dir);
  sqlitePath = join(dir, "remote.db");
  engine = new DuckDBEngine({
    dbPath: join(dir, "session.duckdb"),
    previewLimit: 100,
    outputDir: join(dir, "out"),
  });
  await engine.init();
  // 本地表：用于验证「不混进远程清单」
  await engine.exec("CREATE TABLE local_only (id INTEGER)");
  await engine.exec("INSERT INTO local_only VALUES (1)");

  await engine.exec(`ATTACH '${sqlitePath}' AS sdb (TYPE SQLITE)`);
  await engine.exec("CREATE TABLE sdb.demo (id INTEGER, name VARCHAR)");
  await engine.exec("INSERT INTO sdb.demo VALUES (1, 'Alpha')");
  // 显式 60s：这里要 INSTALL/LOAD sqlite 扩展 + ATTACH，全量并发跑（108 个文件）时
  // 会超过 vitest 默认的 10s hook 超时——单独跑 4s、并发跑能到十几秒。
  // 同批的 dataset-remote / dataset-remote-route 都写了 60_000，这个文件漏了。
}, 60_000);

afterAll(async () => {
  await engine.close();
  rmSync(dir, { recursive: true, force: true });
}, 30_000);

describe("listAttachedTables", () => {
  it("列出 ATTACH 进来的表，schema 是库内 schema，qualified 是 catalog.table", async () => {
    const tables = await engine.listAttachedTables();
    expect(tables).toEqual([
      { catalog: "sdb", schema: "main", table: "demo", qualified: "sdb.demo" },
    ]);
  });

  it("本地 main 表不在结果里（与 getTables 语义分开）", async () => {
    const tables = await engine.listAttachedTables();
    expect(tables.map((t) => t.table)).not.toContain("local_only");
    // getTables 的旧口径只按 table_schema='main' 过滤、不区分 catalog，
    // 所以 SQLite 远程表会混进本地清单（spec §3.3 已记录，本轮刻意不修）。
    // 这里把这个已知行为钉住：将来真去修时，这条断言会提醒同步更新文档。
    expect(await engine.getTables()).toEqual(["demo", "local_only"]);
  });

  it("结果里没有 information_schema / system / temp 任何一条", async () => {
    const tables = await engine.listAttachedTables();
    for (const t of tables) {
      expect(t.schema).not.toBe("information_schema");
      expect(t.catalog).not.toBe("system");
      expect(t.catalog).not.toBe("temp");
    }
  });

  it("qualified 名逐段 quote 后能真正查到数据（整串 quote 会 Catalog Error）", async () => {
    const result = await engine.query("SELECT * FROM sdb.demo");
    expect(result.rows.length).toBe(1);
    // getSample 走的就是逐段 quote 路径（P0-5.3 的改动点）
    const sample = await engine.getSample("sdb.demo", 5);
    expect(sample.length).toBe(1);
    const count = await engine.getTableOverview("sdb.demo");
    expect(count.rowCount).toBe(1);
  });

  it("无 ATTACH 时返回空数组", async () => {
    const soloDir = mkdtempSync(join(tmpdir(), "v027-attached-solo-"));
    linkExtensionCache(soloDir);
    const solo = new DuckDBEngine({
      dbPath: join(soloDir, "session.duckdb"),
      previewLimit: 100,
      outputDir: join(soloDir, "out"),
    });
    await solo.init();
    try {
      expect(await solo.listAttachedTables()).toEqual([]);
    } finally {
      await solo.close();
      rmSync(soloDir, { recursive: true, force: true });
    }
  });
});
