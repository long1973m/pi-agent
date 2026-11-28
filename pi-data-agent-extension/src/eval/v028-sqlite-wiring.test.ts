/**
 * v0.28 — 连接路由按 dialect 分发 / SQLite 重开 / 前端入口结构
 *
 * 三段：
 * 1. POST /api/connections 收到 dialect=sqlite 时走供给器 SQLite 分支，字段不串味
 * 2. ProjectEnginePool 重开 SQLite 项目时按 connection.json 重新 ATTACH（真机）
 * 3. app.js / index.html 静态检查：侧栏入口、两处空态 CTA、方言切换与错误文案
 *
 * 第 3 段只断言源码结构，真实点击行为见交付说明里的浏览器验收项。
 */

import { describe, it, expect, afterEach, vi } from "vitest";
import type { Request, Response, Router } from "express";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";

import { DuckDBEngine } from "../engine/duckdb.js";
import { ProjectEnginePool } from "../dashboard/services/project-scope.js";
import { ConnectionConfigStore } from "../dashboard/services/connection-config-store.js";
import type { ProjectRecord } from "../dashboard/services/project-registry.js";
import { createConnectionProvisionRouter } from "../dashboard/routes/connections.js";
import { linkExtensionCache } from "./helpers/duckdb-extension-cache.js";

// ---------------------------------------------------------------------------
// 1. 路由分发
// ---------------------------------------------------------------------------

function makeRes() {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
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

async function invoke(router: Router, body: unknown): Promise<{ statusCode: number; body: any }> {
  const stack = (router as unknown as { stack: any[] }).stack;
  const layer = stack.find((l) => l.route?.path === "/api/connections" && l.route.methods?.post);
  if (!layer) throw new Error("POST /api/connections not mounted");
  const req = { method: "POST", path: "/api/connections", params: {}, query: {}, body, headers: {} } as unknown as Request;
  const res = makeRes();
  for (const entry of layer.route.stack) {
    await entry.handle(req, res, (err?: unknown) => {
      if (err) throw err;
    });
  }
  return { statusCode: res.statusCode, body: res.body };
}

describe("v0.28 POST /api/connections 按 dialect 分发", () => {
  it("dialect=sqlite → 只把 name / filePath / alias 交给 SQLite 供给器", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const router = createConnectionProvisionRouter({
      globalConfigDir: "/tmp/fake-config",
      provisionSqlite: (async (input: Record<string, unknown>) => {
        calls.push(input);
        return {
          project: {
            id: "prj_s", name: "本地库", cwd: "/p", projectDir: "/p/.pi-data-agent",
            kind: "sqlite", source: { dialect: "sqlite", filePath: "/data/a.db" },
            createdAt: "2026-01-01T00:00:00.000Z", lastOpenedAt: "2026-01-01T00:00:00.000Z",
          },
          endpoint: "/data/a.db",
          alias: "a",
          tables: [{ name: "orders", columns: [] }],
          warnings: [],
        };
      }) as never,
    });

    const { statusCode, body } = await invoke(router, {
      dialect: "sqlite",
      name: "本地库",
      filePath: "/data/a.db",
      alias: "a",
      // 混进来的 MySQL 字段必须被丢掉，不能传给 SQLite 供给器
      host: "10.0.0.5",
      password: "s3cret-pass",
    });

    expect(statusCode).toBe(201);
    expect(body.data.project.kind).toBe("sqlite");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({ name: "本地库", filePath: "/data/a.db", alias: "a", dialect: "sqlite" });
    expect(JSON.stringify(body)).not.toContain("s3cret-pass");
  });

  it("SQLITE_FILE_NOT_FOUND → 404，PATH_NOT_ALLOWED → 403", async () => {
    const { ProvisionError } = await import("../dashboard/services/project-provisioner.js");

    const notFound = createConnectionProvisionRouter({
      globalConfigDir: "/tmp/fake-config",
      provisionSqlite: (async () => {
        throw new ProvisionError("SQLITE_FILE_NOT_FOUND", "数据库文件不存在", { filePath: "/x.db" });
      }) as never,
    });
    const r1 = await invoke(notFound, { dialect: "sqlite", name: "x", filePath: "/x.db" });
    expect(r1.statusCode).toBe(404);
    expect(r1.body.error.code).toBe("SQLITE_FILE_NOT_FOUND");

    const notAllowed = createConnectionProvisionRouter({
      globalConfigDir: "/tmp/fake-config",
      provisionSqlite: (async () => {
        throw new ProvisionError("PATH_NOT_ALLOWED", "不在白名单内", { allowedPaths: ["/ok"] });
      }) as never,
    });
    const r2 = await invoke(notAllowed, { dialect: "sqlite", name: "x", filePath: "/x.db" });
    expect(r2.statusCode).toBe(403);
    expect(r2.body.error.details.allowedPaths).toEqual(["/ok"]);
  });

  it("没传 dialect 时仍是 MySQL 分支（兼容 v0.26 老客户端）", async () => {
    const { ProvisionError } = await import("../dashboard/services/project-provisioner.js");
    const router = createConnectionProvisionRouter({ globalConfigDir: "/tmp/fake-config" });
    const { statusCode, body } = await invoke(router, {
      name: "x", host: "", user: "", database: "", password: "",
    });
    // 真实 MySQL 供给器的输入校验先挡住：证明进的是 MySQL 分支
    expect(statusCode).toBe(400);
    expect(body.error.code).toBe("INVALID_CONNECTION_INPUT");
    expect(ProvisionError).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// 1b. 允许读取此文件（v0.28 任务 2）
// ---------------------------------------------------------------------------

const allowDirs: string[] = [];
afterEach(() => {
  for (const d of allowDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeAllowRes() {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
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

async function invokeAllow(router: Router, body: unknown) {
  const stack = (router as unknown as { stack: any[] }).stack;
  const layer = stack.find(
    (l) => l.route?.path === "/api/connections/sqlite/allow-path" && l.route.methods?.post,
  );
  if (!layer) throw new Error("POST /api/connections/sqlite/allow-path not mounted");
  const req = {
    method: "POST", path: "/api/connections/sqlite/allow-path",
    params: {}, query: {}, body, headers: {},
  } as unknown as Request;
  const res = makeAllowRes();
  for (const entry of layer.route.stack) {
    await entry.handle(req, res, (err?: unknown) => { if (err) throw err; });
  }
  return { statusCode: res.statusCode, body: res.body };
}

function readGlobalConfig(dir: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(dir, "config.json"), "utf-8")) as Record<string, unknown>;
}

describe("v0.28 POST /api/connections/sqlite/allow-path", () => {
  it("首次允许 → added=true，全局 config 出现精确路径；重复允许 → added=false 且不重复", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-allow-"));
    allowDirs.push(dir);
    const configDir = join(dir, "cfg");
    mkdirSync(configDir, { recursive: true });
    // 预先放一个其它键：写白名单不能把它覆盖掉
    writeFileSync(
      join(configDir, "config.json"),
      JSON.stringify({ dbAllowedHosts: ["db.example.com:3306"], previewLimit: 77 }),
      "utf-8",
    );
    const dbFile = join(dir, "shop.db");
    writeFileSync(dbFile, "SQLite format 3\0", "utf-8");

    const router = createConnectionProvisionRouter({ globalConfigDir: configDir });

    const first = await invokeAllow(router, { filePath: dbFile });
    expect(first.statusCode).toBe(200);
    expect(first.body.data.added).toBe(true);
    expect(first.body.data.filePath).toBe(dbFile);
    expect(first.body.data.allowedPathsCount).toBe(1);
    // 响应不回传完整白名单
    expect(JSON.stringify(first.body)).not.toContain("db.example.com");

    let cfg = readGlobalConfig(configDir);
    expect(cfg.allowedPaths).toEqual([dbFile]);
    expect(cfg.dbAllowedHosts).toEqual(["db.example.com:3306"]);
    expect(cfg.previewLimit).toBe(77);

    const second = await invokeAllow(router, { filePath: dbFile });
    expect(second.statusCode).toBe(200);
    expect(second.body.data.added).toBe(false);
    expect(second.body.data.allowedPathsCount).toBe(1);
    cfg = readGlobalConfig(configDir);
    expect((cfg.allowedPaths as string[]).length).toBe(1);
  });

  it("文件不存在 → 404 SQLITE_FILE_NOT_FOUND", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-allow-miss-"));
    allowDirs.push(dir);
    const router = createConnectionProvisionRouter({ globalConfigDir: join(dir, "cfg") });
    const { statusCode, body } = await invokeAllow(router, { filePath: join(dir, "nope.db") });
    expect(statusCode).toBe(404);
    expect(body.error.code).toBe("SQLITE_FILE_NOT_FOUND");
  });

  it("传目录 → 400 INVALID_CONNECTION_INPUT", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-allow-dir-"));
    allowDirs.push(dir);
    const sub = join(dir, "adir");
    mkdirSync(sub);
    const router = createConnectionProvisionRouter({ globalConfigDir: join(dir, "cfg") });
    const { statusCode, body } = await invokeAllow(router, { filePath: sub });
    expect(statusCode).toBe(400);
    expect(body.error.code).toBe("INVALID_CONNECTION_INPUT");
  });

  it("空路径 → 400", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-allow-empty-"));
    allowDirs.push(dir);
    const router = createConnectionProvisionRouter({ globalConfigDir: join(dir, "cfg") });
    const { statusCode } = await invokeAllow(router, { filePath: "   " });
    expect(statusCode).toBe(400);
  });

  it("授权后重新提交表单即通过白名单（读全局 config，不需重启）", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-allow-retry-"));
    allowDirs.push(dir);
    const configDir = join(dir, "cfg");
    mkdirSync(configDir, { recursive: true });
    const dbFile = join(dir, "shop.db");
    writeFileSync(dbFile, "SQLite format 3\0", "utf-8");

    const seen: Array<{ allowedPaths?: string[] }> = [];
    const router = createConnectionProvisionRouter({
      globalConfigDir: configDir,
      allowedPaths: [join(dir, "elsewhere")],
      provisionSqlite: (async (input: Record<string, unknown>, deps: { allowedPaths?: string[] }) => {
        seen.push({ allowedPaths: deps.allowedPaths });
        return {
          project: {
            id: `prj_${seen.length}`,
            name: String(input.name),
            cwd: dir,
            projectDir: join(dir, `.pi-data-agent-${seen.length}`),
            kind: "sqlite",
            source: { dialect: "sqlite", filePath: String(input.filePath) },
            createdAt: "2026-01-01T00:00:00.000Z",
            lastOpenedAt: "2026-01-01T00:00:00.000Z",
          },
          endpoint: String(input.filePath), alias: "shop",
          tables: [], warnings: [],
        };
      }) as never,
    });

    await invokeAllow(router, { filePath: dbFile });
    const { statusCode } = await invoke(router, { dialect: "sqlite", name: "本地库", filePath: dbFile });
    expect(statusCode).toBe(201);
    expect(seen[0].allowedPaths).toContain(dbFile);
  });
});

// ---------------------------------------------------------------------------
// 2. 池内重开 SQLite 项目（真机 ATTACH）
// ---------------------------------------------------------------------------

const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("v0.28 ProjectEnginePool 重开 SQLite 项目", () => {
  it("按 connection.json 重新 ATTACH，表能查到", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-pool-sqlite-"));
    dirs.push(root);
    const cwd = join(root, "proj");
    const projectDir = join(cwd, ".pi-data-agent");
    mkdirSync(projectDir, { recursive: true });

    // 造源 SQLite 文件（用 DuckDB 自己写，不依赖 sqlite3 CLI）。
    // seed 引擎的 home_directory = root，同样链上缓存。
    linkExtensionCache(root);
    const srcPath = join(root, "src.db");
    const seed = new DuckDBEngine({ dbPath: join(root, "seed.duckdb"), previewLimit: 10, outputDir: join(root, "o") });
    await seed.init();
    await seed.exec(`ATTACH '${srcPath}' AS s (TYPE SQLITE)`);
    await seed.exec("CREATE TABLE s.items (id INTEGER, label VARCHAR)");
    await seed.exec("INSERT INTO s.items VALUES (1, 'a')");
    await seed.close();

    // 造项目自己的 session.duckdb（空文件不是合法库）。
    // 引擎 home_directory = projectDir，扩展从这里找；链上共享缓存避免联网 INSTALL。
    linkExtensionCache(projectDir);
    const sessionDb = join(projectDir, "session.duckdb");
    const empty = new DuckDBEngine({ dbPath: sessionDb, previewLimit: 10, outputDir: join(root, "o2") });
    await empty.init();
    await empty.close();

    new ConnectionConfigStore(projectDir).save({
      kind: "sqlite",
      source: { dialect: "sqlite", filePath: srcPath },
      alias: "items_db",
    });

    const project: ProjectRecord = {
      id: "prj_sqlite",
      name: "本地库",
      projectDir,
      cwd,
      kind: "sqlite",
      source: { dialect: "sqlite", filePath: srcPath },
      createdAt: new Date().toISOString(),
      lastOpenedAt: new Date().toISOString(),
    };

    const pool = new ProjectEnginePool("prj_active", null, 60_000);
    const acquired = await pool.acquire(project);
    expect(acquired.degraded).toBeUndefined();
    expect(acquired.engine).not.toBeNull();

    const rows = await acquired.engine!.query("SELECT label FROM items_db.items");
    expect(rows.rows).toEqual([["a"]]);

    await pool.dispose();
  }, 60_000);

  it("源文件被删 → degraded=missing，engine 必须已关闭", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-pool-sqlite-miss-"));
    dirs.push(root);
    const cwd = join(root, "proj");
    const projectDir = join(cwd, ".pi-data-agent");
    mkdirSync(projectDir, { recursive: true });
    linkExtensionCache(projectDir);
    const sessionDb = join(projectDir, "session.duckdb");
    const empty = new DuckDBEngine({ dbPath: sessionDb, previewLimit: 10, outputDir: join(root, "o") });
    await empty.init();
    await empty.close();

    new ConnectionConfigStore(projectDir).save({
      kind: "sqlite",
      source: { dialect: "sqlite", filePath: join(root, "gone.db") },
      alias: "gone",
    });

    const project: ProjectRecord = {
      id: "prj_gone",
      name: "已删文件",
      projectDir,
      cwd,
      kind: "sqlite",
      source: { dialect: "sqlite", filePath: join(root, "gone.db") },
      createdAt: new Date().toISOString(),
      lastOpenedAt: new Date().toISOString(),
    };

    const pool = new ProjectEnginePool("prj_active", null, 60_000);
    const acquired = await pool.acquire(project);
    expect(acquired.engine).toBeNull();
    expect(acquired.degraded).toBe("missing");
    expect(acquired.degradedMessage).toContain("SQLite 文件不存在");

    await pool.dispose();
  });
});

// ---------------------------------------------------------------------------
// 3. 前端结构（静态检查）
// ---------------------------------------------------------------------------

const staticDir = join(dirname(fileURLToPath(import.meta.url)), "..", "dashboard", "static");
const appJs = readFileSync(join(staticDir, "app.js"), "utf-8");
const indexHtml = readFileSync(join(staticDir, "index.html"), "utf-8");

describe("v0.28 连接数据库入口（静态检查）", () => {
  it("侧栏不再有常驻入口，下拉里仍保留「＋ 连接数据库」", () => {
    // 常驻按钮已移除（下拉菜单里的入口是唯一发现路径）
    expect(indexHtml).not.toContain('id="project-connect-btn"');
    expect(indexHtml).not.toContain("＋ 新建项目");
    // 下拉菜单里仍保留「＋ 连接数据库」：位于 project-menu 之后、mismatch 之前
    const switcherAt = indexHtml.indexOf('id="project-switcher"');
    const menuAt = indexHtml.indexOf('id="project-menu"');
    const mismatchAt = indexHtml.indexOf('id="project-mismatch"');
    expect(switcherAt).toBeGreaterThan(-1);
    expect(menuAt).toBeGreaterThan(switcherAt);
    expect(mismatchAt).toBeGreaterThan(menuAt);
    const menuBlock = indexHtml.slice(menuAt, mismatchAt);
    expect(menuBlock).toContain("ProjectsModule.openCreateDialog()");
    expect(menuBlock).toContain("＋ 连接数据库");
  });

  it("两处空态并列「连接数据库」与「上传数据」", () => {
    const connectCta = "ProjectsModule.openConnectTab()";
    // 概览页 + 数据页各一处
    expect(appJs.split(connectCta).length - 1).toBeGreaterThanOrEqual(2);
    expect(appJs).toContain("连接数据库或上传一份 CSV/Excel");
    expect(appJs).toContain("连接 MySQL / SQLite 数据库，或点击「＋ 上传数据」加载本地文件。");
  });

  it("弹窗有方言切换，SQLite 提交带 dialect=sqlite + filePath", () => {
    expect(appJs).toContain('data-dialect="mysql"');
    expect(appJs).toContain('data-dialect="sqlite"');
    expect(appJs).toContain('dialect: "sqlite"');
    expect(appJs).toContain('filePath: String(fd.get("filePath")');
    // 隐藏方言的字段必须 disabled，否则 required 会卡住提交
    expect(appJs).toContain("input.disabled = !on");
  });

  it("新错误码有中文文案", () => {
    expect(appJs).toContain('code === "SQLITE_FILE_NOT_FOUND"');
    expect(appJs).toContain('code === "PATH_NOT_ALLOWED"');
    expect(appJs).toContain("数据库文件不存在");
  });

  it("白名单拒绝给出路：授权按钮 → allow-path → 自动重试", () => {
    expect(appJs).toContain('"/connections/sqlite/allow-path"');
    expect(appJs).toContain("允许读取此文件并重试");
    expect(appJs).toContain("可以只读访问该文件；不会改动原文件");
    expect(appJs).toContain("renderAllowPathPrompt");
  });
});
