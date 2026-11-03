/**
 * v0.23 W-5 — 定时任务 CRUD API（HTTP 层）
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createScheduledTasksRouter } from "../dashboard/routes/scheduled-tasks.js";
import { setWriteToken } from "../dashboard/middleware/write-token.js";
import type { ProjectScope } from "../dashboard/services/project-scope.js";
import type { DashboardDependencies } from "../dashboard/server.js";
import { DuckDBEngine } from "../engine/duckdb.js";
import { loadConfig, toSecurityConfig } from "../config.js";
import { SecurityChecker } from "../security.js";

const TOKEN = "test-write-token";
let dir: string;
let engine: DuckDBEngine;
let server: Server;
let base: string;

async function api(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.method && init.method !== "GET") headers.set("X-Write-Token", TOKEN);
  if (init.body) headers.set("Content-Type", "application/json");
  return fetch(`${base}${path}`, { ...init, headers });
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "v023-crud-"));
  const config = loadConfig({ cwd: dir, allowedPaths: [dir], autoConfirmWrite: true });
  engine = new DuckDBEngine({
    dbPath: config.dbPath,
    previewLimit: config.previewLimit,
    outputDir: config.outputDir,
  });
  await engine.init();
  await engine.exec("CREATE TABLE orders (id INTEGER)");
  await engine.exec("INSERT INTO orders VALUES (1),(2),(3)");

  const scope: ProjectScope = {
    project: {
      id: "prj_crud",
      name: "CRUD",
      projectDir: config.projectConfigDir,
      cwd: dir,
      kind: "local",
      createdAt: "",
      lastOpenedAt: "",
    },
    projectDir: config.projectConfigDir,
    cwd: dir,
    uploadsDir: config.uploadsDir,
    engine,
    isActive: true,
  };
  const deps: DashboardDependencies = {
    projectDir: config.projectConfigDir,
    cwd: dir,
    engine,
    uploadsDir: config.uploadsDir,
    security: new SecurityChecker(toSecurityConfig(config)),
    runtimeConfig: config,
  };

  setWriteToken(TOKEN);
  const app = express();
  app.use(express.json());
  app.use((_req, res, next) => {
    res.locals.scope = scope;
    next();
  });
  app.use(createScheduledTasksRouter(deps));
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await engine.close().catch(() => undefined);
  rmSync(dir, { recursive: true, force: true });
});

describe("W-5 定时任务 CRUD", () => {
  it("创建报告任务 → 列表 → 暂停/恢复 → 删除", async () => {
    const created = await api("/api/scheduled-tasks", {
      method: "POST",
      body: JSON.stringify({
        id: "daily",
        name: "日报",
        cron: "0 9 * * *",
        queries: [{ title: "订单数", sql: "SELECT COUNT(*) AS c FROM orders" }],
      }),
    });
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as { data: { kind: string; enabled: boolean } };
    expect(createdBody.data.kind).toBe("report");
    expect(createdBody.data.enabled).toBe(true);

    const list = (await (await api("/api/scheduled-tasks")).json()) as {
      data: { tasks: Array<{ id: string }> };
    };
    expect(list.data.tasks.map((t) => t.id)).toContain("daily");

    const paused = await api("/api/scheduled-tasks/daily/pause", { method: "POST" });
    expect(paused.status).toBe(200);
    expect(((await paused.json()) as { data: { enabled: boolean } }).data.enabled).toBe(false);

    const resumed = await api("/api/scheduled-tasks/daily/resume", { method: "POST" });
    expect(((await resumed.json()) as { data: { enabled: boolean } }).data.enabled).toBe(true);

    const deleted = await api("/api/scheduled-tasks/daily", { method: "DELETE" });
    expect(deleted.status).toBe(200);
  });

  it("非法 cron / 写 SQL / 缺令牌被拒", async () => {
    const badCron = await api("/api/scheduled-tasks", {
      method: "POST",
      body: JSON.stringify({
        name: "x",
        cron: "not-a-cron",
        queries: [{ title: "q", sql: "SELECT 1" }],
      }),
    });
    expect(badCron.status).toBe(400);
    expect(((await badCron.json()) as { error: { code: string } }).error.code).toBe("INVALID_CRON");

    const writeSql = await api("/api/scheduled-tasks", {
      method: "POST",
      body: JSON.stringify({
        name: "x",
        cron: "0 9 * * *",
        queries: [{ title: "q", sql: "DROP TABLE orders" }],
      }),
    });
    expect(writeSql.status).toBe(400);
    expect(((await writeSql.json()) as { error: { code: string } }).error.code).toBe("INVALID_QUERIES");

    const noToken = await fetch(`${base}/api/scheduled-tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "x", cron: "0 9 * * *", queries: [{ title: "q", sql: "SELECT 1" }] }),
    });
    expect(noToken.status).toBe(403);
  });

  it("创建告警任务并立即运行，事件可查", async () => {
    const created = await api("/api/scheduled-tasks", {
      method: "POST",
      body: JSON.stringify({
        id: "alert-orders",
        name: "订单数阈值",
        kind: "alert",
        cron: "*/30 * * * *",
        queries: [{ title: "订单数", sql: "SELECT COUNT(*) AS v FROM orders" }],
        alert: { type: "threshold", comparator: "gt", threshold: 1, minIntervalMinutes: 1 },
      }),
    });
    expect(created.status).toBe(201);

    const run = await api("/api/scheduled-tasks/alert-orders/run", { method: "POST" });
    const runBody = (await run.json()) as { data: { fired: boolean; value: number; ok: boolean } };
    expect(runBody.data.ok).toBe(true);
    expect(runBody.data.fired).toBe(true);
    expect(runBody.data.value).toBe(3);

    const events = (await (
      await api("/api/scheduled-tasks/alert-orders/events")
    ).json()) as { data: { events: Array<{ alertId: string }> } };
    expect(events.data.events.length).toBe(1);
    expect(events.data.events[0].alertId).toBe("alert-orders");
  });

  it("报告任务 run 产出报告路径", async () => {
    await api("/api/scheduled-tasks", {
      method: "POST",
      body: JSON.stringify({
        id: "daily-run",
        name: "日报",
        cron: "0 9 * * *",
        queries: [{ title: "订单数", sql: "SELECT COUNT(*) AS c FROM orders" }],
      }),
    });
    const run = await api("/api/scheduled-tasks/daily-run/run", { method: "POST" });
    const body = (await run.json()) as { data: { ok: boolean; reportPath?: string } };
    expect(body.data.ok).toBe(true);
    expect(body.data.reportPath).toContain("reports/");
  });
});
