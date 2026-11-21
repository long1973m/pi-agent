/**
 * v0.26 P1-2 — 项目供给器（连接即建项目）
 *
 * 用假的 attach / createEngine，把磁盘副作用与错误分支逐个钉住：
 * - 成功：目录 / config.json / connection.json / connection.secret / registry 各就位
 * - attach 失败：本次新建的目录被整目录回滚，registry 里不留记录
 * - 白名单拒绝：403 语义的 ProvisionError，同样回滚
 * - slug 冲突：自动 -2
 * - 任何返回值的 JSON 里都不出现密码
 *
 * 不连真实 MySQL：CI 与本地都没有可用实例，attach 以注入点替代（spec §5.6）。
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
  ProvisionError,
  mergeAllowedHost,
  provisionMysqlProject,
  slugify,
} from "../dashboard/services/project-provisioner.js";
import { deriveAlias } from "../engine/attach-inspect.js";
import { ProjectRegistry } from "../dashboard/services/project-registry.js";
import type { DuckDBEngine } from "../engine/duckdb.js";

const dirs: string[] = [];

interface Sandbox {
  root: string;
  globalConfigDir: string;
  projectsRoot: string;
}

function makeSandbox(): Sandbox {
  const root = mkdtempSync(join(tmpdir(), "pi-provision-"));
  dirs.push(root);
  const globalConfigDir = join(root, "config");
  const projectsRoot = join(root, "projects");
  mkdirSync(globalConfigDir, { recursive: true });
  mkdirSync(projectsRoot, { recursive: true });
  return { root, globalConfigDir, projectsRoot };
}

/**
 * 假 engine：真的建一个文件（让回滚删除有东西可删），
 * 查询 information_schema 一律报空。
 */
function fakeEngineFactory() {
  return (dbPath: string): DuckDBEngine => {
    const engine = {
      init: async () => {
        mkdirSync(join(dbPath, ".."), { recursive: true });
        writeFileSync(dbPath, "");
      },
      close: async () => undefined,
      query: async () => ({ rows: [] }),
      exec: async () => undefined,
      executeQueryWithLimit: async () => ({ rows: [] }),
      getSchema: async () => [],
      quoteIdentifier: (n: string) => `"${n.replace(/"/g, '""')}"`,
    };
    return engine as unknown as DuckDBEngine;
  };
}

const baseInput = {
  name: "订单库",
  host: "10.0.0.5",
  port: 3306,
  user: "readonly",
  database: "shop",
  password: "s3cret-pass",
  allowHost: true,
};

const okAttach = (async (_engine: unknown, spec: { alias: string; host: string; port: number; database: string }) => ({
  alias: spec.alias,
  dialectType: "mysql",
  endpoint: `${spec.host}:${spec.port}/${spec.database}`,
})) as unknown as Parameters<typeof provisionMysqlProject>[1]["attach"];

beforeEach(() => { /* 每个用例自建沙箱 */ });
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("v0.26 provisionMysqlProject 成功路径", () => {
  it("目录 / 白名单 / 连接配置 / 密码 / 注册表各就位", async () => {
    const sandbox = makeSandbox();
    const result = await provisionMysqlProject(baseInput, {
      globalConfigDir: sandbox.globalConfigDir,
      projectsRoot: sandbox.projectsRoot,
      attach: okAttach,
      createEngine: fakeEngineFactory(),
    });

    const projectCwd = result.project.cwd;
    const projectDir = result.project.projectDir;
    expect(projectCwd.startsWith(sandbox.projectsRoot)).toBe(true);
    expect(existsSync(join(projectDir, "session.duckdb"))).toBe(true);

    const config = JSON.parse(readFileSync(join(projectDir, "config.json"), "utf-8"));
    expect(config.dbAllowedHosts).toEqual(["10.0.0.5:3306"]);

    const conn = JSON.parse(readFileSync(join(projectDir, "connection.json"), "utf-8"));
    expect(conn.kind).toBe("mysql");
    expect(conn.source.host).toBe("10.0.0.5");
    expect(conn.alias).toBe(result.alias);
    // 连接配置里不允许出现密码
    expect(JSON.stringify(conn)).not.toContain(baseInput.password);

    const secretPath = join(projectDir, "connection.secret");
    if (existsSync(secretPath)) {
      const mode = statSync(secretPath).mode & 0o777;
      expect(mode).toBe(0o600);
    }

    const registry = new ProjectRegistry(sandbox.globalConfigDir);
    expect(registry.list()).toHaveLength(1);
    expect(registry.list()[0].kind).toBe("mysql");
    expect(registry.list()[0].source?.host).toBe("10.0.0.5");

    // 审计：与工具连库同一套记录
    const audit = readFileSync(join(projectDir, "audit.log"), "utf-8");
    expect(audit).toContain("connect_database");
    expect(audit).not.toContain(baseInput.password);
  });

  it("返回值 JSON 里不含密码", async () => {
    const sandbox = makeSandbox();
    const result = await provisionMysqlProject(baseInput, {
      globalConfigDir: sandbox.globalConfigDir,
      projectsRoot: sandbox.projectsRoot,
      attach: okAttach,
      createEngine: fakeEngineFactory(),
    });
    expect(JSON.stringify(result)).not.toContain(baseInput.password);
  });

  it("allowHost=false 时不写 config.json 白名单；主机不在白名单 → HOST_NOT_ALLOWED 并回滚", async () => {
    const sandbox = makeSandbox();
    await expect(
      provisionMysqlProject({ ...baseInput, allowHost: false }, {
        globalConfigDir: sandbox.globalConfigDir,
        projectsRoot: sandbox.projectsRoot,
        attach: okAttach,
        createEngine: fakeEngineFactory(),
      }),
    ).rejects.toMatchObject({ code: "HOST_NOT_ALLOWED" });

    // 回滚：projectsRoot 下不该留下任何目录
    expect(readdirSync(sandbox.projectsRoot)).toHaveLength(0);
    expect(new ProjectRegistry(sandbox.globalConfigDir).list()).toHaveLength(0);
  });

  it("slug 冲突时自动 -2", async () => {
    const sandbox = makeSandbox();
    mkdirSync(join(sandbox.projectsRoot, slugify(baseInput.name)), { recursive: true });

    const result = await provisionMysqlProject(baseInput, {
      globalConfigDir: sandbox.globalConfigDir,
      projectsRoot: sandbox.projectsRoot,
      attach: okAttach,
      createEngine: fakeEngineFactory(),
    });
    expect(result.project.cwd.endsWith(`${slugify(baseInput.name)}-2`)).toBe(true);
  });

  it("已有 config.json 的其它键不被覆盖，白名单去重追加", async () => {
    const sandbox = makeSandbox();
    const configPath = join(sandbox.root, "existing", ".pi-data-agent", "config.json");
    mkdirSync(join(configPath, ".."), { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify({ allowedPaths: ["/x"], dbAllowedHosts: ["other:3306", "10.0.0.5:3306"] }, null, 2),
    );

    mergeAllowedHost(configPath, "10.0.0.5:3306");

    const cfg = JSON.parse(readFileSync(configPath, "utf-8"));
    expect(cfg.allowedPaths).toEqual(["/x"]);
    // 已在白名单里的主机不重复追加
    expect(cfg.dbAllowedHosts).toEqual(["other:3306", "10.0.0.5:3306"]);
  });
});

describe("v0.26 provisionMysqlProject 失败回滚", () => {
  it("attach 失败 → 目录被整目录回滚，registry 无记录", async () => {
    const sandbox = makeSandbox();
    const failingAttach = (async () => {
      throw new Error("Access denied for user 'readonly' (using password: YES)");
    }) as unknown as typeof okAttach;

    await expect(
      provisionMysqlProject(baseInput, {
        globalConfigDir: sandbox.globalConfigDir,
        projectsRoot: sandbox.projectsRoot,
        attach: failingAttach,
        createEngine: fakeEngineFactory(),
      }),
    ).rejects.toMatchObject({ code: "CONNECT_FAILED" });

    expect(readdirSync(sandbox.projectsRoot)).toHaveLength(0);
    expect(new ProjectRegistry(sandbox.globalConfigDir).list()).toHaveLength(0);
  });

  it("attach 失败的错误文本不含密码", async () => {
    const sandbox = makeSandbox();
    const failingAttach = (async () => {
      throw new Error(`LOGIN failed password=${baseInput.password}`);
    }) as unknown as typeof okAttach;

    let caught: unknown = null;
    try {
      await provisionMysqlProject(baseInput, {
        globalConfigDir: sandbox.globalConfigDir,
        projectsRoot: sandbox.projectsRoot,
        attach: failingAttach,
        createEngine: fakeEngineFactory(),
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ProvisionError);
    expect((caught as Error).message).not.toContain(baseInput.password);
    expect(JSON.stringify((caught as ProvisionError).details)).not.toContain(baseInput.password);
  });

  it("扩展装不上 → EXTENSION_UNAVAILABLE（而不是笼统的连不上）", async () => {
    const sandbox = makeSandbox();
    const extFail = (async () => {
      throw new Error("Failed to install/load DuckDB extension \"mysql\" (common in offline environments)");
    }) as unknown as typeof okAttach;

    await expect(
      provisionMysqlProject(baseInput, {
        globalConfigDir: sandbox.globalConfigDir,
        projectsRoot: sandbox.projectsRoot,
        attach: extFail,
        createEngine: fakeEngineFactory(),
      }),
    ).rejects.toMatchObject({ code: "EXTENSION_UNAVAILABLE" });
  });

  it("输入校验：缺字段 / 端口越界 / 非 mysql → INVALID_CONNECTION_INPUT，不建目录", async () => {
    const sandbox = makeSandbox();
    const deps = {
      globalConfigDir: sandbox.globalConfigDir,
      projectsRoot: sandbox.projectsRoot,
      attach: okAttach,
      createEngine: fakeEngineFactory(),
    };
    await expect(provisionMysqlProject({ ...baseInput, name: "  " }, deps)).rejects.toMatchObject({ code: "INVALID_CONNECTION_INPUT" });
    await expect(provisionMysqlProject({ ...baseInput, port: 70000 }, deps)).rejects.toMatchObject({ code: "INVALID_CONNECTION_INPUT" });
    // 非数字端口（Number("abc") → NaN）必须报错，不能静默用 3306
    await expect(provisionMysqlProject({ ...baseInput, port: Number.NaN }, deps)).rejects.toMatchObject({ code: "INVALID_CONNECTION_INPUT" });
    await expect(provisionMysqlProject({ ...baseInput, dialect: "postgres" }, deps)).rejects.toMatchObject({ code: "INVALID_CONNECTION_INPUT" });
    await expect(provisionMysqlProject({ ...baseInput, password: "" }, deps)).rejects.toMatchObject({ code: "INVALID_CONNECTION_INPUT" });

    expect(readdirSync(sandbox.projectsRoot)).toHaveLength(0);
  });
});

describe("v0.26 辅助函数", () => {
  it("slugify：中文名回落到 project，非法字符转横线", () => {
    expect(slugify("订单库")).toBe("project");
    expect(slugify("My Shop!")).toBe("my-shop");
    expect(slugify("   ")).toBe("project");
  });

  it("别名规则与 connect_database 一致（database_host）", async () => {
    expect(deriveAlias(undefined, "shop", "10.0.0.5")).toBe("shop_10_0_0_5");
    expect(deriveAlias("my alias", "shop", "h")).toBe("my_alias");
    expect(deriveAlias(undefined, "123db", "h")).toBe("db_123db_h");
  });
});
