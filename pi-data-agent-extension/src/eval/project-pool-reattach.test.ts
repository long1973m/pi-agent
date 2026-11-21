/**
 * v0.26 P1-3 — 池内「打开项目即重连远程库」
 *
 * DuckDB 的 ATTACH 是会话级的，不随 session.duckdb 持久化。这里验证
 * ProjectEnginePool 在 openEngine 时按 connection.json 重连：
 * - 有密码 + 白名单放行 → attach 恰好调用一次
 * - 没密码 / 白名单拒绝 / attach 报错 → 返回 degraded，且 engine 必须已关闭
 *
 * 不连真实 MySQL：attach 是注入点。DuckDB 文件是真的（临时目录），
 * 因为「关闭后文件锁释放」本身就是要验的行为。
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DuckDBInstance } from "@duckdb/node-api";

import { ProjectEnginePool } from "../dashboard/services/project-scope.js";
import { ConnectionConfigStore } from "../dashboard/services/connection-config-store.js";
import type { ProjectRecord } from "../dashboard/services/project-registry.js";
import type { DuckDBEngine } from "../engine/duckdb.js";

const dirs: string[] = [];
const originalStore = process.env.PI_DATA_AGENT_STORE_DB_PASSWORD;

interface Fixture {
  root: string;
  project: ProjectRecord;
  projectDir: string;
}

/** 造一个合法的空 DuckDB 库文件（空文件不是合法库，DuckDB 会拒绝打开） */
async function makeDbFile(dbPath: string): Promise<void> {
  const instance = await DuckDBInstance.create(dbPath);
  instance.closeSync();
}

/** 造一个「有本地库文件 + 已保存 MySQL 连接」的项目 */
async function makeProject(opts: {
  host?: string;
  whitelist?: string[] | null;
  withPassword?: boolean;
  connAlias?: string;
} = {}): Fixture {
  const root = mkdtempSync(join(tmpdir(), "pi-pool-reattach-"));
  dirs.push(root);
  const cwd = join(root, "proj");
  const projectDir = join(cwd, ".pi-data-agent");
  mkdirSync(projectDir, { recursive: true });
  await makeDbFile(join(projectDir, "session.duckdb"));

  if (opts.whitelist !== null) {
    writeFileSync(
      join(projectDir, "config.json"),
      JSON.stringify({ dbAllowedHosts: opts.whitelist ?? ["10.0.0.5:3306"] }, null, 2),
    );
  }

  new ConnectionConfigStore(projectDir).save(
    {
      kind: "mysql",
      source: { dialect: "mysql", host: opts.host ?? "10.0.0.5", port: 3306, database: "shop", user: "u" },
      alias: opts.connAlias,
    },
    opts.withPassword === false ? undefined : "s3cret-pass",
  );

  const project: ProjectRecord = {
    id: "prj_target",
    name: "订单库",
    projectDir,
    cwd,
    kind: "mysql",
    source: { dialect: "mysql", host: opts.host ?? "10.0.0.5", port: 3306, database: "shop", user: "u" },
    createdAt: new Date().toISOString(),
    lastOpenedAt: new Date().toISOString(),
  };
  return { root, project, projectDir };
}

/** 池里的 engine 必须真的关掉（否则文件锁留到进程退出） */
async function expectClosed(engine: DuckDBEngine | null) {
  expect(engine).not.toBeNull();
  await expect(engine!.query("SELECT 1")).rejects.toThrow(/not initialized/i);
}

beforeEach(() => {
  delete process.env.PI_DATA_AGENT_STORE_DB_PASSWORD;
});
afterEach(() => {
  if (originalStore === undefined) delete process.env.PI_DATA_AGENT_STORE_DB_PASSWORD;
  else process.env.PI_DATA_AGENT_STORE_DB_PASSWORD = originalStore;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("v0.26 ProjectEnginePool 重连远程库", () => {
  it("有密码且白名单放行 → attach 调用一次，别名取 connection.json", async () => {
    const { project } = await makeProject({ connAlias: "shop_alias" });
    const calls: Array<Record<string, unknown>> = [];
    const pool = new ProjectEnginePool("prj_active", null, 60_000, (async (_engine: DuckDBEngine, spec: Record<string, unknown>) => {
      calls.push(spec);
      return { alias: spec.alias, dialectType: "mysql", endpoint: "h:1/d" };
    }) as never);

    const acquired = await pool.acquire(project);
    expect(acquired.engine).not.toBeNull();
    expect(acquired.degraded).toBeUndefined();

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      alias: "shop_alias",
      host: "10.0.0.5",
      port: 3306,
      database: "shop",
      user: "u",
      password: "s3cret-pass",
    });

    await pool.dispose();
  });

  it("connection.json 没写 alias 时按 deriveAlias 兜底（与工具同一规则）", async () => {
    const { project } = await makeProject();
    const calls: Array<Record<string, unknown>> = [];
    const pool = new ProjectEnginePool("prj_active", null, 60_000, (async (_e: DuckDBEngine, spec: Record<string, unknown>) => {
      calls.push(spec);
      return { alias: spec.alias, dialectType: "mysql", endpoint: "h:1/d" };
    }) as never);

    await pool.acquire(project);
    expect(calls[0].alias).toBe("shop_10_0_0_5");
    await pool.dispose();
  });

  it("没有已保存密码 → 返回 needs-password，engine 已关闭", async () => {
    const { project } = await makeProject({ withPassword: false });
    let captured: DuckDBEngine | null = null;
    const pool = new ProjectEnginePool("prj_active", null, 60_000, (async (engine: DuckDBEngine) => {
      captured = engine;
      throw new Error("should not be called");
    }) as never);

    const acquired = await pool.acquire(project);
    expect(acquired.engine).toBeNull();
    expect(acquired.degraded).toBe("needs-password");
    expect(acquired.degradedMessage).toContain("重新连接");
    // attach 根本不该被调用
    expect(captured).toBeNull();

    await pool.dispose();
  });

  it("密码落盘开关关闭时的文案与「没存过密码」不同", async () => {
    process.env.PI_DATA_AGENT_STORE_DB_PASSWORD = "off";
    const { project } = await makeProject();
    const pool = new ProjectEnginePool("prj_active", null, 60_000, (async () => {
      throw new Error("should not be called");
    }) as never);

    const acquired = await pool.acquire(project);
    expect(acquired.degraded).toBe("needs-password");
    expect(acquired.degradedMessage).toContain("PI_DATA_AGENT_STORE_DB_PASSWORD");

    await pool.dispose();
  });

  it("白名单拒绝 → remote-failed，engine 已关闭，且不尝试 attach", async () => {
    const { project } = await makeProject({ host: "evil.example.com", whitelist: ["10.0.0.5:3306"] });
    let attachCalls = 0;
    const pool = new ProjectEnginePool("prj_active", null, 60_000, (async () => {
      attachCalls += 1;
      return { alias: "x", dialectType: "mysql", endpoint: "" };
    }) as never);

    const acquired = await pool.acquire(project);
    expect(acquired.engine).toBeNull();
    expect(acquired.degraded).toBe("remote-failed");
    expect(acquired.degradedMessage).toContain("白名单");
    expect(attachCalls).toBe(0);

    await pool.dispose();
  });

  it("attach 报错 → remote-failed，engine 已关闭", async () => {
    const { project } = await makeProject();
    let captured: DuckDBEngine | null = null;
    const pool = new ProjectEnginePool("prj_active", null, 60_000, (async (engine: DuckDBEngine) => {
      captured = engine;
      throw new Error("Access denied for user 'u'");
    }) as never);

    const acquired = await pool.acquire(project);
    expect(acquired.engine).toBeNull();
    expect(acquired.degraded).toBe("remote-failed");
    expect(acquired.degradedMessage).toContain("重连失败");

    // 关键：失败路径也把 engine 关了，否则文件锁留到进程退出
    await expectClosed(captured);
    await pool.dispose();
  });

  it("远程失败后同一项目改为本地打开失败 → 返回 locked，不复用旧的 remote-failed", async () => {
    const { project, projectDir } = await makeProject();
    const pool = new ProjectEnginePool("prj_active", null, 60_000, (async () => {
      throw new Error("Access denied for user 'u'");
    }) as never);

    const first = await pool.acquire(project);
    expect(first.degraded).toBe("remote-failed");
    // 直接断言实现约束：第一次失败确实写入了缓存
    expect((pool as unknown as { lastRemoteFailure: unknown }).lastRemoteFailure).not.toBeNull();

    // 制造「本地打不开」：用目录占住 session.duckdb，DuckDBInstance.create 必然失败。
    // 若 openEngine 不在每次打开前清空 lastRemoteFailure，这里会错误地返回 remote-failed。
    rmSync(join(projectDir, "session.duckdb"));
    mkdirSync(join(projectDir, "session.duckdb"));

    const second = await pool.acquire(project);
    expect(second.engine).toBeNull();
    expect(second.degraded).toBe("locked");
    expect(second.degradedMessage).not.toContain("重连失败");

    await pool.dispose();
  });

  it("本地项目（无 connection.json）不受影响，不调用 attach", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-pool-local-"));
    dirs.push(root);
    const cwd = join(root, "local");
    const projectDir = join(cwd, ".pi-data-agent");
    mkdirSync(projectDir, { recursive: true });
    await makeDbFile(join(projectDir, "session.duckdb"));
    const project: ProjectRecord = {
      id: "prj_local", name: "local", projectDir, cwd, kind: "local",
      createdAt: new Date().toISOString(), lastOpenedAt: new Date().toISOString(),
    };

    let attachCalls = 0;
    const pool = new ProjectEnginePool("prj_active", null, 60_000, (async () => {
      attachCalls += 1;
      return { alias: "x", dialectType: "mysql", endpoint: "" };
    }) as never);

    const acquired = await pool.acquire(project);
    expect(acquired.engine).not.toBeNull();
    expect(attachCalls).toBe(0);
    await pool.dispose();
  });
});
