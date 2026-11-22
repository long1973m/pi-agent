/**
 * v0.27 P1 — 数据页路由的远程表参数
 *
 * 覆盖：
 * - `?catalog=` 白名单解析（命中 / 未命中 / 同名多 schema 歧义）
 * - 限定名只取自引擎侧结果，不拿请求字符串拼
 * - DELETE 对远程表 fail-closed（D-6）
 * - 本地表路径与 v0.26 完全一致（回归）
 *
 * 用真实 DuckDBEngine + SQLite ATTACH；歧义分支用假 engine 注入，
 * 因为 SQLite 只有一个 main schema，造不出「同 catalog 两个 schema 同名表」。
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Request, Response } from "express";

import { createDatasetsRouter } from "../dashboard/routes/datasets.js";
import { DuckDBEngine } from "../engine/duckdb.js";
import { linkExtensionCache } from "./helpers/duckdb-extension-cache.js";

let dir: string;
let engine: DuckDBEngine;
let router: ReturnType<typeof createDatasetsRouter>;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "v027-dsroute-"));
  linkExtensionCache(dir);
  engine = new DuckDBEngine({
    dbPath: join(dir, "session.duckdb"),
    previewLimit: 100,
    outputDir: join(dir, "out"),
  });
  await engine.init();
  await engine.exec("CREATE TABLE local_only (id INTEGER)");
  await engine.exec("INSERT INTO local_only VALUES (1)");
  await engine.exec(`ATTACH '${join(dir, "remote.db")}' AS sdb (TYPE SQLITE)`);
  await engine.exec("CREATE TABLE sdb.orders (id INTEGER, amount DOUBLE)");
  await engine.exec("INSERT INTO sdb.orders VALUES (1, 1.5), (2, 2.5)");

  router = createDatasetsRouter({ projectDir: join(dir, ".pi-data-agent"), cwd: dir, engine });
}, 60_000);

afterAll(async () => {
  await engine.close();
  rmSync(dir, { recursive: true, force: true });
}, 30_000);

/** mock req/res 直接调用路由（沿用 datasets-delete.test.ts 的范式） */
async function invoke(opts: {
  method: string;
  path: string;
  params?: Record<string, string>;
  query?: Record<string, string>;
  body?: unknown;
}): Promise<{ statusCode: number; body: any }> {
  const req = {
    method: opts.method,
    url: opts.path,
    originalUrl: opts.path,
    path: opts.path,
    headers: {},
    params: opts.params ?? {},
    query: opts.query ?? {},
    body: opts.body,
    socket: { remoteAddress: "127.0.0.1" },
  } as unknown as Request;

  let statusCode = 0;
  let resBody: unknown;
  let resolveJson: (() => void) | null = null;
  const jsonDone = new Promise<void>((resolve) => { resolveJson = resolve; });

  const res = {
    status(code: number) { statusCode = code; return this; },
    json(data: unknown) {
      resBody = data;
      statusCode = statusCode || 200;
      resolveJson?.();
      return this;
    },
    setHeader() { return this; },
    type() { return this; },
    send() { resolveJson?.(); return this; },
  } as unknown as Response;

  router(req, res, () => resolveJson?.());
  await Promise.race([jsonDone, new Promise((r) => setTimeout(r, 15000))]);
  return { statusCode, body: resBody };
}

describe("GET 远程表（v0.27 P1）", () => {
  it("preview?catalog=sdb → 200 且返回远程数据", async () => {
    const { statusCode, body } = await invoke({
      method: "GET",
      path: "/api/datasets/orders/preview",
      params: { table: "orders" },
      query: { catalog: "sdb", rows: "2" },
    });
    expect(statusCode).toBe(200);
    expect(body?.data?.rows.length).toBe(2);
    expect(body?.data?.columns.map((c: { name: string }) => c.name)).toEqual(["id", "amount"]);
  });

  it("schema?catalog=sdb → 200", async () => {
    const { statusCode, body } = await invoke({
      method: "GET",
      path: "/api/datasets/orders/schema",
      params: { table: "orders" },
      query: { catalog: "sdb" },
    });
    expect(statusCode).toBe(200);
    expect(body?.data.map((c: { name: string }) => c.name)).toEqual(["id", "amount"]);
  });

  it("catalog 不匹配任何 ATTACH → 404 TABLE_NOT_FOUND", async () => {
    const { statusCode, body } = await invoke({
      method: "GET",
      path: "/api/datasets/orders/preview",
      params: { table: "orders" },
      query: { catalog: "nope" },
    });
    expect(statusCode).toBe(404);
    expect(body?.error?.code).toBe("TABLE_NOT_FOUND");
  });

  it("表名正则仍然先跑（远程参数不能绕过）", async () => {
    const { statusCode, body } = await invoke({
      method: "GET",
      path: "/api/datasets/bad name/preview",
      params: { table: "bad name" },
      query: { catalog: "sdb" },
    });
    expect(statusCode).toBe(400);
    expect(body?.error?.code).toBe("INVALID_TABLE_NAME");
  });

  it("本地表路径不变：无 catalog 时走原逻辑", async () => {
    const { statusCode, body } = await invoke({
      method: "GET",
      path: "/api/datasets/local_only/preview",
      params: { table: "local_only" },
      query: {},
    });
    expect(statusCode).toBe(200);
    expect(body?.data?.totalRowCount).toBe(1);
  });
});

describe("同一 catalog 下同名表歧义（v0.27）", () => {
  it("未带 schema → 400 AMBIGUOUS_TABLE，并列出可选项", async () => {
    const fake = {
      getTables: async () => [],
      listAttachedTables: async () => [
        { catalog: "cat", schema: "s1", table: "t", qualified: "cat.t" },
        { catalog: "cat", schema: "s2", table: "t", qualified: "cat.t" },
      ],
    } as unknown as DuckDBEngine;
    const fakeRouter = createDatasetsRouter({ projectDir: join(dir, "x"), cwd: dir, engine: fake });

    const req = {
      method: "GET", url: "/api/datasets/t/schema", originalUrl: "/api/datasets/t/schema",
      path: "/api/datasets/t/schema", headers: {}, params: { table: "t" },
      query: { catalog: "cat" }, body: undefined, socket: { remoteAddress: "127.0.0.1" },
    } as unknown as Request;
    let statusCode = 0;
    let body: any;
    let done: (() => void) | null = null;
    const p = new Promise<void>((r) => { done = r; });
    const res = {
      status(c: number) { statusCode = c; return this; },
      json(d: unknown) { body = d; statusCode = statusCode || 200; done?.(); return this; },
      setHeader() { return this; }, type() { return this; }, send() { done?.(); return this; },
    } as unknown as Response;
    fakeRouter(req, res, () => done?.());
    await Promise.race([p, new Promise((r) => setTimeout(r, 5000))]);

    expect(statusCode).toBe(400);
    expect(body?.error?.code).toBe("AMBIGUOUS_TABLE");
    expect(body?.error?.message).toContain("s1");
    expect(body?.error?.message).toContain("s2");
  });
});

describe("DELETE 远程表 fail-closed（D-6）", () => {
  it("带 ?catalog= → 400 REMOTE_READ_ONLY", async () => {
    const { statusCode, body } = await invoke({
      method: "DELETE",
      path: "/api/datasets/orders",
      params: { table: "orders" },
      query: { catalog: "sdb" },
      body: { confirm: "orders" },
    });
    expect(statusCode).toBe(400);
    expect(body?.error?.code).toBe("REMOTE_READ_ONLY");
  });

  it("表名里带点号 → 400 REMOTE_READ_ONLY（先于正则判断）", async () => {
    const { statusCode, body } = await invoke({
      method: "DELETE",
      path: "/api/datasets/sdb.orders",
      params: { table: "sdb.orders" },
      query: {},
      body: { confirm: "sdb.orders" },
    });
    expect(statusCode).toBe(400);
    expect(body?.error?.code).toBe("REMOTE_READ_ONLY");
  });

  it("远程表在两次拒绝后仍然存在", async () => {
    const tables = await engine.listAttachedTables();
    expect(tables.map((t) => t.qualified)).toContain("sdb.orders");
    const result = await engine.query("SELECT COUNT(*) FROM sdb.orders");
    expect(Number(result.rows[0][0])).toBe(2);
  });
});
