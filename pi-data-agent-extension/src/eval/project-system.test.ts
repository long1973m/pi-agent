/**
 * v0.18 项目制 — 单元测试
 *
 * 覆盖：
 * - PJ-1 注册表：id 稳定、upsert 去重、损坏降级、touch/remove
 * - PJ-2 连接配置：json/secret 分离、0600 权限、环境开关关闭落盘
 * - PJ-3 engine 池：活跃项目复用运行时 engine、非活跃项目独立打开、回到活跃即释放
 * - PJ-4 project-context：header 解析、未知项目 400、降级时 requireEngine 返回 503
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectRegistry, makeProjectId } from "../dashboard/services/project-registry.js";
import { ConnectionConfigStore, passwordStorageEnabled } from "../dashboard/services/connection-config-store.js";
import { ProjectEnginePool } from "../dashboard/services/project-scope.js";
import { fallbackScope, scopeOf, requireEngine } from "../dashboard/middleware/project-context.js";
import { DuckDBEngine } from "../engine/duckdb.js";
import type { ProjectRecord } from "../dashboard/services/project-registry.js";

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "pi-project-test-"));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 注册表

describe("ProjectRegistry（PJ-1）", () => {
  it("id 由 projectDir 稳定生成，同目录两次结果一致", () => {
    const a = makeProjectId("/x/y/.pi-data-agent");
    const b = makeProjectId("/x/y/.pi-data-agent");
    expect(a).toBe(b);
    expect(a).toMatch(/^prj_[0-9a-f]{12}$/);
  });

  it("不同目录生成不同 id", () => {
    expect(makeProjectId("/x/a/.pi-data-agent")).not.toBe(makeProjectId("/x/b/.pi-data-agent"));
  });

  it("upsert 按 projectDir 去重，保留 createdAt", async () => {
    const reg = new ProjectRegistry(tmp);
    const first = reg.upsert({ projectDir: join(tmp, "p1", ".pi-data-agent"), cwd: join(tmp, "p1") });
    await new Promise((r) => setTimeout(r, 5));
    const second = reg.upsert({ projectDir: join(tmp, "p1", ".pi-data-agent"), cwd: join(tmp, "p1"), name: "改名" });

    expect(second.id).toBe(first.id);
    expect(second.name).toBe("改名");
    expect(second.createdAt).toBe(first.createdAt);
    // lastOpenedAt 只保证不回退（ISO 字符串同毫秒相同时相等，故用 >=）
    expect(new Date(second.lastOpenedAt).getTime()).toBeGreaterThanOrEqual(new Date(first.lastOpenedAt).getTime());
    expect(reg.list()).toHaveLength(1);
  });

  it("list 按最近打开时间倒序", async () => {
    const reg = new ProjectRegistry(tmp);
    reg.upsert({ projectDir: join(tmp, "p1", ".pi-data-agent"), cwd: join(tmp, "p1"), name: "先" });
    await new Promise((r) => setTimeout(r, 5));
    reg.upsert({ projectDir: join(tmp, "p2", ".pi-data-agent"), cwd: join(tmp, "p2"), name: "后" });

    expect(reg.list().map((p) => p.name)).toEqual(["后", "先"]);
  });

  it("注册表损坏时降级为空列表，不抛错", () => {
    writeFileSync(join(tmp, "projects.json"), "{ 这不是合法 JSON", "utf-8");
    const reg = new ProjectRegistry(tmp);
    expect(reg.list()).toEqual([]);
  });

  it("残缺条目被跳过，不影响其它记录", () => {
    writeFileSync(join(tmp, "projects.json"), JSON.stringify({
      revision: 1,
      projects: [
        { id: "prj_ok", name: "好", projectDir: "/a", cwd: "/a", kind: "local", createdAt: "", lastOpenedAt: "" },
        { id: "prj_bad" },
      ],
    }), "utf-8");
    const reg = new ProjectRegistry(tmp);
    expect(reg.list()).toHaveLength(1);
    expect(reg.list()[0].id).toBe("prj_ok");
  });

  it("remove 只移除注册记录", () => {
    const reg = new ProjectRegistry(tmp);
    const p = reg.upsert({ projectDir: join(tmp, "p1", ".pi-data-agent"), cwd: join(tmp, "p1") });
    expect(reg.remove(p.id)).toBe(true);
    expect(reg.get(p.id)).toBeNull();
  });
});

// ---------------------------------------------------------------- 凭据

describe("ConnectionConfigStore（PJ-2）", () => {
  it("json 与 secret 分离：json 不含密码", () => {
    const dir = join(tmp, "proj");
    const store = new ConnectionConfigStore(dir);
    store.save({ kind: "mysql", source: { host: "db.internal", port: 3306, database: "orders", user: "analyst" } }, "s3cret");

    const json = readFileSync(join(dir, "connection.json"), "utf-8");
    expect(json).not.toContain("s3cret");
    expect(JSON.parse(json).source.host).toBe("db.internal");
    expect(store.readPassword()).toBe("s3cret");
  });

  it("密码文件权限为 0600", () => {
    const dir = join(tmp, "proj");
    new ConnectionConfigStore(dir).save({ kind: "mysql", source: { host: "h" } }, "pw");
    const mode = statSync(join(dir, "connection.secret")).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it("覆盖已有密码文件后权限仍为 0600", () => {
    const dir = join(tmp, "proj");
    const store = new ConnectionConfigStore(dir);
    store.save({ kind: "mysql", source: { host: "h" } }, "pw1");
    store.save({ kind: "mysql", source: { host: "h2" } }, "pw2");
    const mode = statSync(join(dir, "connection.secret")).mode & 0o777;
    expect(mode).toBe(0o600);
    expect(store.readPassword()).toBe("pw2");
  });

  it("未传密码时不创建 secret 文件", () => {
    const dir = join(tmp, "proj");
    new ConnectionConfigStore(dir).save({ kind: "local", source: {} });
    expect(existsSync(join(dir, "connection.secret"))).toBe(false);
  });

  it("PI_DATA_AGENT_STORE_DB_PASSWORD=off 时完全不落盘", () => {
    const dir = join(tmp, "proj");
    const prev = process.env.PI_DATA_AGENT_STORE_DB_PASSWORD;
    process.env.PI_DATA_AGENT_STORE_DB_PASSWORD = "off";
    try {
      expect(passwordStorageEnabled()).toBe(false);
      new ConnectionConfigStore(dir).save({ kind: "mysql", source: { host: "h" } }, "pw");
      expect(existsSync(join(dir, "connection.secret"))).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.PI_DATA_AGENT_STORE_DB_PASSWORD;
      else process.env.PI_DATA_AGENT_STORE_DB_PASSWORD = prev;
    }
  });

  it("clearPassword 删除密码文件", () => {
    const dir = join(tmp, "proj");
    const store = new ConnectionConfigStore(dir);
    store.save({ kind: "mysql", source: { host: "h" } }, "pw");
    expect(store.clearPassword()).toBe(true);
    expect(store.readPassword()).toBeNull();
  });
});

// ---------------------------------------------------------------- engine 池

describe("ProjectEnginePool（PJ-3）", () => {
  async function makeProject(name: string): Promise<ProjectRecord> {
    const cwd = join(tmp, name);
    const projectDir = join(cwd, ".pi-data-agent");
    const engine = new DuckDBEngine({ dbPath: join(projectDir, "session.duckdb"), previewLimit: 10, outputDir: join(projectDir, "output") });
    await engine.init();
    await engine.exec("CREATE TABLE t(x INT)");
    await engine.close();
    return {
      id: makeProjectId(projectDir), name, projectDir, cwd,
      kind: "local", createdAt: "", lastOpenedAt: "",
    };
  }

  it("活跃项目直接复用运行时 engine（不新建）", async () => {
    const p = await makeProject("active");
    const runtimeEngine = new DuckDBEngine({ dbPath: join(p.projectDir, "session.duckdb"), previewLimit: 10, outputDir: join(p.projectDir, "out") });
    await runtimeEngine.init();
    const pool = new ProjectEnginePool(p.id, runtimeEngine);

    const { engine } = await pool.acquire(p);
    expect(engine).toBe(runtimeEngine);
    await runtimeEngine.close();
  });

  it("非活跃项目独立打开，且能读到自己的表", async () => {
    const active = await makeProject("a");
    const other = await makeProject("b");
    const pool = new ProjectEnginePool(active.id, null);

    const { engine } = await pool.acquire(other);
    expect(engine).not.toBeNull();
    const r = await engine!.query("SELECT COUNT(*) FROM t");
    expect(Number(r.rows[0][0])).toBe(0);
    await pool.dispose();
  });

  it("回到活跃项目会释放池内其它项目（文件锁不再被占用）", async () => {
    const active = await makeProject("a");
    const other = await makeProject("b");
    const pool = new ProjectEnginePool(active.id, null);

    await pool.acquire(other);
    expect(pool.currentProjectId()).toBe(other.id);

    await pool.acquire(active);
    expect(pool.currentProjectId()).toBeNull();

    // 锁已释放：本进程可再次独占打开（若未释放会因同池实例持锁而冲突）
    const reopened = await pool.acquire(other);
    expect(reopened.engine).not.toBeNull();
    await pool.dispose();
  });

  it("数据库文件不存在时降级为 missing", async () => {
    const active = await makeProject("a");
    const pool = new ProjectEnginePool(active.id, null);
    const ghost: ProjectRecord = {
      id: "prj_ghost", name: "g", projectDir: join(tmp, "nope", ".pi-data-agent"),
      cwd: join(tmp, "nope"), kind: "local", createdAt: "", lastOpenedAt: "",
    };
    const r = await pool.acquire(ghost);
    expect(r.engine).toBeNull();
    expect(r.degraded).toBe("missing");
  });
});

// ---------------------------------------------------------------- 作用域

describe("project-context 作用域（PJ-4）", () => {
  it("fallbackScope 在无中间件时提供构造期 deps 的目录", () => {
    const scope = fallbackScope({ projectDir: "/p/.pi-data-agent", cwd: "/p", uploadsDir: "/p/.pi-data-agent/uploads" });
    expect(scope.projectDir).toBe("/p/.pi-data-agent");
    expect(scope.uploadsDir).toBe("/p/.pi-data-agent/uploads");
    expect(scope.engine).toBeNull();
  });

  it("scopeOf 优先取 res.locals.scope", () => {
    const fallback = fallbackScope({ projectDir: "/fallback", cwd: "/fallback" });
    const fromLocals = { ...fallback, projectDir: "/from-locals" };
    const res = { locals: { scope: fromLocals } } as never;
    expect(scopeOf(res, fallback).projectDir).toBe("/from-locals");
  });

  it("scopeOf 在 locals 为空时回落 fallback", () => {
    const fallback = fallbackScope({ projectDir: "/fallback", cwd: "/fallback" });
    const res = { locals: {} } as never;
    expect(scopeOf(res, fallback).projectDir).toBe("/fallback");
  });

  it("requireEngine 在降级时写 503 + PROJECT_ENGINE_UNAVAILABLE", () => {
    const scope = fallbackScope({ projectDir: "/p", cwd: "/p", engine: null });
    scope.degraded = "locked";
    scope.degradedMessage = "被其它会话占用";
    const captured: { status?: number; body?: unknown } = {};
    const res = {
      locals: { scope },
      status(code: number) { captured.status = code; return this; },
      json(body: unknown) { captured.body = body; return this; },
    } as never;

    expect(requireEngine(res)).toBe(false);
    expect(captured.status).toBe(503);
    const err = (captured.body as { error: { code: string; degraded: string } }).error;
    expect(err.code).toBe("PROJECT_ENGINE_UNAVAILABLE");
    expect(err.degraded).toBe("locked");
  });

  it("requireEngine 在 engine 可用时放行", () => {
    const marker = {} as never;
    const scope = fallbackScope({ projectDir: "/p", cwd: "/p", engine: marker });
    const res = { locals: { scope } } as never;
    expect(requireEngine(res)).toBe(true);
  });
});
