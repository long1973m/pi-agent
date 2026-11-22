/**
 * v0.26 P0 — 项目路由（列表过滤 / 移除 / 清理）
 *
 * 沿用项目约定：不起真实端口，直接取 router.stack 里的 handler 调用，stub req/res。
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Request, Response } from "express";
import type { Router } from "express";

import { createProjectsRouter } from "../dashboard/routes/projects.js";
import { ProjectRegistry, makeProjectId } from "../dashboard/services/project-registry.js";
import type { ProjectEnginePool } from "../dashboard/services/project-scope.js";
import { DASHBOARD_QUERY_TIMEOUT_MS } from "../dashboard/config.js";

const dirs: string[] = [];

function makeRes() {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    headers: {} as Record<string, string>,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(payload: unknown) {
      res.body = payload;
      return res;
    },
  };
  return res as unknown as Response & { statusCode: number; body: any };
}

async function invoke(
  router: Router,
  method: "get" | "post" | "delete",
  path: string,
  opts: { params?: Record<string, string>; query?: Record<string, string>; body?: unknown } = {},
): Promise<{ statusCode: number; body: any }> {
  const stack = (router as unknown as { stack: any[] }).stack;
  const layer = stack.find((l) => l.route?.path === path && l.route.methods?.[method]);
  if (!layer) throw new Error(`route not found: ${method} ${path}`);
  const req = {
    method: method.toUpperCase(),
    path,
    params: opts.params ?? {},
    query: opts.query ?? {},
    body: opts.body ?? {},
    headers: {},
  } as unknown as Request;
  const res = makeRes();
  for (const entry of layer.route.stack) {
    await entry.handle(req, res, (err?: unknown) => {
      if (err) throw err;
    });
  }
  return { statusCode: res.statusCode, body: res.body };
}

interface Sandbox {
  root: string;
  globalConfigDir: string;
}

function makeSandbox(): Sandbox {
  const root = mkdtempSync(join(tmpdir(), "pi-projects-route-"));
  dirs.push(root);
  const globalConfigDir = join(root, "config");
  mkdirSync(globalConfigDir, { recursive: true });
  return { root, globalConfigDir };
}

/** 造一个真实项目目录并注册；返回记录 */
function registerLive(registry: ProjectRegistry, root: string, name: string) {
  const cwd = join(root, name);
  const projectDir = join(cwd, ".pi-data-agent");
  mkdirSync(projectDir, { recursive: true });
  return registry.upsert({ projectDir, cwd, name });
}

function registerDead(registry: ProjectRegistry, root: string, name: string) {
  const cwd = join(root, name);
  return registry.upsert({ projectDir: join(cwd, ".pi-data-agent"), cwd, name });
}

/** 路由只需要 registry / activeProjectId；pool 在本组用例里用不到 */
function makeRouter(registry: ProjectRegistry, activeId: string): Router {
  return createProjectsRouter({
    registry,
    pool: {} as ProjectEnginePool,
    activeProjectId: activeId,
    allowedPaths: [process.cwd()],
  });
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

let sandbox: Sandbox;
beforeEach(() => {
  sandbox = makeSandbox();
});

describe("v0.26 GET /api/projects", () => {
  it("默认过滤死条目，deadCount 反映被隐藏的数量", async () => {
    const { root, globalConfigDir } = sandbox;
    const registry = new ProjectRegistry(globalConfigDir);
    const live = registerLive(registry, root, "live");
    registerDead(registry, root, "dead-1");
    registerDead(registry, root, "dead-2");

    const router = makeRouter(registry, live.id);
    const { statusCode, body } = await invoke(router, "get", "/api/projects");

    expect(statusCode).toBe(200);
    expect(body.data.projects).toHaveLength(1);
    expect(body.data.projects[0].id).toBe(live.id);
    expect(body.data.projects[0].pathExists).toBe(true);
    expect(body.data.deadCount).toBe(2);
  });

  it("?include=dead 返回全部，deadCount 仍准确", async () => {
    const { root, globalConfigDir } = sandbox;
    const registry = new ProjectRegistry(globalConfigDir);
    const live = registerLive(registry, root, "live");
    registerDead(registry, root, "dead-1");

    const router = makeRouter(registry, live.id);
    const { body } = await invoke(router, "get", "/api/projects", { query: { include: "dead" } });

    expect(body.data.projects).toHaveLength(2);
    expect(body.data.deadCount).toBe(1);
    const dead = body.data.projects.find((p: { id: string }) => p.id !== live.id);
    expect(dead.pathExists).toBe(false);
    // 死条目短路：不去 stat 密码文件
    expect(dead.hasSavedPassword).toBe(false);
    expect(dead.dbExists).toBe(false);
  });

  it("活跃项目即使目录消失也保留在默认列表里", async () => {
    const { globalConfigDir, root } = sandbox;
    const registry = new ProjectRegistry(globalConfigDir);
    const live = registerLive(registry, root, "live");
    const deadActive = registerDead(registry, root, "gone-active");

    const router = makeRouter(registry, deadActive.id);
    const { body } = await invoke(router, "get", "/api/projects");

    expect(body.data.projects.map((p: { id: string }) => p.id)).toContain(deadActive.id);
    expect(body.data.deadCount).toBe(0);
    expect(body.data.activeProjectId).toBe(deadActive.id);
    expect(body.data.projects.map((p: { id: string }) => p.id)).toContain(live.id);
  });
});

describe("v0.26 DELETE /api/projects/:id", () => {
  it("正常移除：200，注册表少一条，目录没被删", async () => {
    const { root, globalConfigDir } = sandbox;
    const registry = new ProjectRegistry(globalConfigDir);
    const live = registerLive(registry, root, "live");
    const other = registerLive(registry, root, "other");

    const router = makeRouter(registry, live.id);
    const { statusCode, body } = await invoke(router, "delete", "/api/projects/:id", { params: { id: other.id } });

    expect(statusCode).toBe(200);
    expect(body.data.removed).toBe(other.id);
    expect(body.data.remaining).toBe(1);
    expect(registry.get(other.id)).toBeNull();
    // 数据目录必须留着（D-3）
    expect(readdirSync(join(root, "other"))).toContain(".pi-data-agent");
  });

  it("remaining 只统计目录仍存在的项目（死条目不计数）", async () => {
    const { root, globalConfigDir } = sandbox;
    const registry = new ProjectRegistry(globalConfigDir);
    const live = registerLive(registry, root, "live");
    const victim = registerLive(registry, root, "victim");
    registerDead(registry, root, "dead");

    const router = makeRouter(registry, live.id);
    const { statusCode, body } = await invoke(router, "delete", "/api/projects/:id", { params: { id: victim.id } });

    expect(statusCode).toBe(200);
    // 注册表实际还剩 live + dead 两条，但可见项目只有 live
    expect(registry.list()).toHaveLength(2);
    expect(body.data.remaining).toBe(1);
  });

  it("活跃项目 → 400 CANNOT_REMOVE_ACTIVE，且注册表不变", async () => {
    const { root, globalConfigDir } = sandbox;
    const registry = new ProjectRegistry(globalConfigDir);
    const live = registerLive(registry, root, "live");

    const router = makeRouter(registry, live.id);
    const { statusCode, body } = await invoke(router, "delete", "/api/projects/:id", { params: { id: live.id } });

    expect(statusCode).toBe(400);
    expect(body.error.code).toBe("CANNOT_REMOVE_ACTIVE");
    expect(registry.get(live.id)).not.toBeNull();
  });

  it("未注册 id → 404 PROJECT_NOT_FOUND", async () => {
    const { globalConfigDir } = sandbox;
    const registry = new ProjectRegistry(globalConfigDir);
    const router = makeRouter(registry, "prj_none");

    const { statusCode, body } = await invoke(router, "delete", "/api/projects/:id", { params: { id: "prj_nope" } });
    expect(statusCode).toBe(404);
    expect(body.error.code).toBe("PROJECT_NOT_FOUND");
  });
});

describe("v0.26 POST /api/projects/prune", () => {
  it("移除死条目、保留活跃项目，并写出备份", async () => {
    const { root, globalConfigDir } = sandbox;
    const registry = new ProjectRegistry(globalConfigDir);
    const live = registerLive(registry, root, "live");
    registerDead(registry, root, "dead-1");
    registerDead(registry, root, "dead-2");
    registerDead(registry, root, "dead-3");

    const router = makeRouter(registry, live.id);
    const { statusCode, body } = await invoke(router, "post", "/api/projects/prune");

    expect(statusCode).toBe(200);
    expect(body.data.removed).toBe(3);
    expect(body.data.kept).toBe(1);
    expect(body.data.removedIds).toHaveLength(3);
    expect(body.data.backup).toContain("projects.json.pre-prune-");

    const backups = readdirSync(globalConfigDir).filter((f) => f.startsWith("projects.json.pre-prune-"));
    expect(backups).toHaveLength(1);
  });

  it("removedIds 最多 50 条，但 removed 计数完整", async () => {
    const { root, globalConfigDir } = sandbox;
    const registry = new ProjectRegistry(globalConfigDir);
    const live = registerLive(registry, root, "live");
    for (let i = 0; i < 60; i++) registerDead(registry, root, `dead-${i}`);

    const router = makeRouter(registry, live.id);
    const { body } = await invoke(router, "post", "/api/projects/prune");

    expect(body.data.removed).toBe(60);
    expect(body.data.removedIds).toHaveLength(50);
  });

  it("活跃项目即便目录消失也不会被清理", async () => {
    const { root, globalConfigDir } = sandbox;
    const registry = new ProjectRegistry(globalConfigDir);
    const deadActive = registerDead(registry, root, "gone-active");
    registerDead(registry, root, "dead-1");

    const router = makeRouter(registry, deadActive.id);
    const { body } = await invoke(router, "post", "/api/projects/prune");

    expect(body.data.removed).toBe(1);
    expect(registry.get(deadActive.id)).not.toBeNull();
  });

  it("备份失败时中止清理，不做无法回滚的批量删除", async () => {
    const { root, globalConfigDir } = sandbox;
    const registry = new ProjectRegistry(globalConfigDir);
    registerDead(registry, root, "dead-1");
    // 让 backupSnapshot 抛错
    (registry as unknown as { backupSnapshot: () => string }).backupSnapshot = () => {
      throw new Error("disk full");
    };

    const router = makeRouter(registry, makeProjectId(join(root, "live", ".pi-data-agent")));
    const { statusCode, body } = await invoke(router, "post", "/api/projects/prune");

    expect(statusCode).toBe(500);
    expect(body.error.code).toBe("PRUNE_BACKUP_FAILED");
    // 一个都没删
    expect(registry.list()).toHaveLength(1);
  });
});

describe("v0.27.1 结构树 COUNT 超时", () => {
  it("远程 schema 用 8s，本地仍用 DASHBOARD_QUERY_TIMEOUT_MS", async () => {
    const { root, globalConfigDir } = sandbox;
    const registry = new ProjectRegistry(globalConfigDir);
    const project = registerLive(registry, root, "live");

    const calls: Array<{ sql: string; timeout?: number }> = [];
    const engine = {
      async query(sql: string, timeout?: number) {
        calls.push({ sql, timeout });
        if (/current_database\(\)/.test(sql)) return { rows: [["session"]] };
        if (/duckdb_databases\(\)/.test(sql)) {
          return { rows: [["session", "duckdb"], ["remote_alias", "mysql"]] };
        }
        if (/information_schema\.tables/.test(sql)) {
          return { rows: sql.includes("'remote_alias'") ? [["orders"]] : [["local_only"]] };
        }
        if (/information_schema\.columns/.test(sql)) return { rows: [["id", "INTEGER"]] };
        if (/COUNT\(\*\)/.test(sql)) return { rows: [[5]] };
        return { rows: [] };
      },
    };
    const pool = {
      acquire: async () => ({ engine }),
      release: () => {},
    } as unknown as ProjectEnginePool;

    const router = createProjectsRouter({
      registry,
      pool,
      activeProjectId: project.id,
      allowedPaths: [process.cwd()],
    });

    const { statusCode, body } = await invoke(router, "get", "/api/projects/:id/structure", {
      params: { id: project.id },
    });
    expect(statusCode).toBe(200);
    expect(body.data.schemas).toHaveLength(2);

    const counts = calls.filter((c) => /COUNT\(\*\)/.test(c.sql));
    const remote = counts.find((c) => c.sql.includes("remote_alias"));
    const local = counts.find((c) => !c.sql.includes("remote_alias"));
    expect(remote?.timeout).toBe(8000);
    expect(local?.timeout).toBe(DASHBOARD_QUERY_TIMEOUT_MS);
  });
});
