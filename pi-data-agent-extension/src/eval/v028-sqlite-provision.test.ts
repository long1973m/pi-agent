/**
 * v0.28 — SQLite 文件供给器（连接本地 .db 即建项目）
 *
 * 用假的 engine / attach 钉住磁盘副作用与错误分支；另有一条真机用例用真实
 * DuckDB ATTACH 验证「枚举得到表」——那是这条链唯一无法用桩证明的部分。
 *
 * 顺序约定与 MySQL 供给器一致（见 project-provisioner.ts 文件头）：
 * 白名单 → 目录 → engine → INSTALL/LOAD → ATTACH READ_ONLY → 配置 → 注册表 → 审计。
 */

import { describe, it, expect, afterEach } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

import {
  ProvisionError,
  mergeAllowedPath,
  provisionSqliteProject,
  slugify,
} from "../dashboard/services/project-provisioner.js";
import { ProjectRegistry } from "../dashboard/services/project-registry.js";
import { ConnectionConfigStore } from "../dashboard/services/connection-config-store.js";
import { DuckDBEngine } from "../engine/duckdb.js";
import {
  cachedEngineFactory,
  extensionCacheDir,
  linkExtensionCache,
} from "./helpers/duckdb-extension-cache.js";

const dirs: string[] = [];

interface Sandbox {
  root: string;
  globalConfigDir: string;
  projectsRoot: string;
  dataDir: string;
  filePath: string;
}

function makeSandbox(): Sandbox {
  const root = mkdtempSync(join(tmpdir(), "pi-sqlite-provision-"));
  dirs.push(root);
  // 引擎的 home_directory = dbPath 所在目录，扩展从这里找。新目录缓存为空，
  // 每次 INSTALL sqlite 都要联网（实测 6~10s/次）；链上真实缓存后走本地。
  linkExtensionCache(root);
  linkExtensionCache(join(root, "data"));
  const globalConfigDir = join(root, "config");
  const projectsRoot = join(root, "projects");
  const dataDir = join(root, "data");
  mkdirSync(globalConfigDir, { recursive: true });
  mkdirSync(projectsRoot, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const filePath = join(dataDir, "shop.db");
  writeFileSync(filePath, "");
  return { root, globalConfigDir, projectsRoot, dataDir, filePath };
}

/**
 * 假 engine：真的建一个 session.duckdb 文件（让回滚有东西可删），
 * 查询一律返回空表清单。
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

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("v0.28 provisionSqliteProject 成功路径", () => {
  it("目录 / 连接配置 / 项目白名单 / 注册表各就位，且不含密码字段", async () => {
    const sandbox = makeSandbox();
    const result = await provisionSqliteProject(
      { name: "本地订单库", filePath: sandbox.filePath },
      {
        globalConfigDir: sandbox.globalConfigDir,
        projectsRoot: sandbox.projectsRoot,
        allowedPaths: [sandbox.dataDir],
        createEngine: fakeEngineFactory(),
      },
    );

    const projectDir = result.project.projectDir;
    expect(result.project.cwd.startsWith(sandbox.projectsRoot)).toBe(true);
    expect(existsSync(join(projectDir, "session.duckdb"))).toBe(true);

    const conn = JSON.parse(readFileSync(join(projectDir, "connection.json"), "utf-8"));
    expect(conn.kind).toBe("sqlite");
    expect(conn.source.filePath).toBe(sandbox.filePath);
    expect(conn.source.dialect).toBe("sqlite");
    // 本地文件没有凭据：密码文件不应该存在
    expect(existsSync(join(projectDir, "connection.secret"))).toBe(false);
    expect(conn.passwordStored).toBe(false);

    // 项目级白名单：项目工作目录 + 源文件精确路径。
    // 项目配置在 loadConfig 里是**覆盖**默认值（默认 [cwd]），所以必须显式写上
    // 项目目录本身，否则 SQLite 项目读不到自己 outputs/ 下的产物。
    const cfg = JSON.parse(readFileSync(join(projectDir, "config.json"), "utf-8"));
    expect(cfg.allowedPaths).toEqual([dirname(projectDir), sandbox.filePath]);

    // 审计与工具连库同一套记录，不含凭据
    const audit = readFileSync(join(projectDir, "audit.log"), "utf-8");
    expect(audit).toContain("connect_database");
    expect(audit).toContain("sqlite");

    const registry = new ProjectRegistry(sandbox.globalConfigDir);
    expect(registry.list()).toHaveLength(1);
    expect(registry.list()[0].kind).toBe("sqlite");
    expect(registry.list()[0].source?.filePath).toBe(sandbox.filePath);
  });

  it("别名缺省用文件名 slug；首字符数字自动加 db_ 前缀", async () => {
    const sandbox = makeSandbox();
    // 单纯改名 + 复制不影响断言：路径白名单只要求文件在 dataDir 内
    const numeric = join(sandbox.dataDir, "2026-sales.db");
    writeFileSync(numeric, "");

    const result = await provisionSqliteProject(
      { name: "数字开头", filePath: numeric },
      {
        globalConfigDir: sandbox.globalConfigDir,
        projectsRoot: sandbox.projectsRoot,
        allowedPaths: [sandbox.dataDir],
        createEngine: fakeEngineFactory(),
      },
    );
    expect(result.alias).toBe("db_2026_sales");
  });

  it("同一文件重复注册 → 复用原项目目录，注册表只有一条", async () => {
    const sandbox = makeSandbox();
    const deps = {
      globalConfigDir: sandbox.globalConfigDir,
      projectsRoot: sandbox.projectsRoot,
      allowedPaths: [sandbox.dataDir],
      createEngine: fakeEngineFactory(),
    };

    const first = await provisionSqliteProject({ name: "本地订单库", filePath: sandbox.filePath }, deps);
    const second = await provisionSqliteProject({ name: "另一个名字", filePath: sandbox.filePath }, deps);

    expect(second.project.cwd).toBe(first.project.cwd);
    expect(second.project.id).toBe(first.project.id);
    expect(new ProjectRegistry(sandbox.globalConfigDir).list()).toHaveLength(1);
    // 目录也只建了一个
    expect(readdirSync(sandbox.projectsRoot)).toHaveLength(1);
  });

  it("slug 冲突（不同文件、同名项目）时自动 -2", async () => {
    const sandbox = makeSandbox();
    const other = join(sandbox.dataDir, "other.db");
    writeFileSync(other, "");
    const deps = {
      globalConfigDir: sandbox.globalConfigDir,
      projectsRoot: sandbox.projectsRoot,
      allowedPaths: [sandbox.dataDir],
      createEngine: fakeEngineFactory(),
    };

    const a = await provisionSqliteProject({ name: "同名", filePath: sandbox.filePath }, deps);
    const b = await provisionSqliteProject({ name: "同名", filePath: other }, deps);
    expect(a.project.cwd).not.toBe(b.project.cwd);
    expect(b.project.cwd.endsWith(`${slugify("同名")}-2`)).toBe(true);
  });
});

describe("v0.28 provisionSqliteProject 错误分支", () => {
  it("文件不存在 → SQLITE_FILE_NOT_FOUND", async () => {
    const sandbox = makeSandbox();
    await expect(
      provisionSqliteProject(
        { name: "缺文件", filePath: join(sandbox.dataDir, "nope.db") },
        {
          globalConfigDir: sandbox.globalConfigDir,
          projectsRoot: sandbox.projectsRoot,
          allowedPaths: [sandbox.dataDir],
          createEngine: fakeEngineFactory(),
        },
      ),
    ).rejects.toMatchObject({ code: "SQLITE_FILE_NOT_FOUND" });
    // 失败不留目录 / 注册记录
    expect(readdirSync(sandbox.projectsRoot)).toHaveLength(0);
    expect(new ProjectRegistry(sandbox.globalConfigDir).list()).toHaveLength(0);
  });

  it("路径不在白名单 → PATH_NOT_ALLOWED，且不泄漏「文件是否存在」", async () => {
    const sandbox = makeSandbox();
    const outside = join(sandbox.root, "outside.db");
    writeFileSync(outside, "");

    // outside 文件真实存在，但白名单只有 dataDir：仍必须是 PATH_NOT_ALLOWED
    await expect(
      provisionSqliteProject(
        { name: "越界", filePath: outside },
        {
          globalConfigDir: sandbox.globalConfigDir,
          projectsRoot: sandbox.projectsRoot,
          allowedPaths: [sandbox.dataDir],
          createEngine: fakeEngineFactory(),
        },
      ),
    ).rejects.toMatchObject({ code: "PATH_NOT_ALLOWED" });
  });

  it("白名单为空 → 一律拒绝（fail-closed）", async () => {
    const sandbox = makeSandbox();
    await expect(
      provisionSqliteProject(
        { name: "无白名单", filePath: sandbox.filePath },
        {
          globalConfigDir: sandbox.globalConfigDir,
          projectsRoot: sandbox.projectsRoot,
          createEngine: fakeEngineFactory(),
        },
      ),
    ).rejects.toMatchObject({ code: "PATH_NOT_ALLOWED" });
  });

  it("缺 name / filePath → INVALID_CONNECTION_INPUT", async () => {
    const sandbox = makeSandbox();
    const deps = {
      globalConfigDir: sandbox.globalConfigDir,
      projectsRoot: sandbox.projectsRoot,
      allowedPaths: [sandbox.dataDir],
      createEngine: fakeEngineFactory(),
    };
    await expect(
      provisionSqliteProject({ name: "", filePath: sandbox.filePath }, deps),
    ).rejects.toMatchObject({ code: "INVALID_CONNECTION_INPUT" });
    await expect(
      provisionSqliteProject({ name: "x", filePath: "" }, deps),
    ).rejects.toMatchObject({ code: "INVALID_CONNECTION_INPUT" });
  });

  it("路径是目录而不是文件 → INVALID_CONNECTION_INPUT", async () => {
    const sandbox = makeSandbox();
    await expect(
      provisionSqliteProject(
        { name: "目录", filePath: sandbox.dataDir },
        {
          globalConfigDir: sandbox.globalConfigDir,
          projectsRoot: sandbox.projectsRoot,
          allowedPaths: [sandbox.root],
          createEngine: fakeEngineFactory(),
        },
      ),
    ).rejects.toMatchObject({ code: "INVALID_CONNECTION_INPUT" });
  });

  it("attach 失败 → 整目录回滚，注册表无记录", async () => {
    const sandbox = makeSandbox();
    // 用一个坏掉的文件：DuckDB 会拒绝把非 SQLite 内容当库打开
    const bad = join(sandbox.dataDir, "bad.db");
    writeFileSync(bad, "this is not a database at all\n".repeat(64));

    await expect(
      provisionSqliteProject(
        { name: "坏文件", filePath: bad },
        {
          globalConfigDir: sandbox.globalConfigDir,
          projectsRoot: sandbox.projectsRoot,
          allowedPaths: [sandbox.dataDir],
        },
      ),
    ).rejects.toBeInstanceOf(ProvisionError);

    expect(readdirSync(sandbox.projectsRoot)).toHaveLength(0);
    expect(new ProjectRegistry(sandbox.globalConfigDir).list()).toHaveLength(0);
    // 源文件必须原样还在，且内容没被改写
    expect(readFileSync(bad, "utf-8").startsWith("this is not a database")).toBe(true);
  });
});

describe("v0.28 mergeAllowedPath", () => {
  it("只追加 allowedPaths，不覆盖 dbAllowedHosts 等其它键；重复不追加", () => {
    const sandbox = makeSandbox();
    const configPath = join(sandbox.root, "p", ".pi-data-agent", "config.json");
    mkdirSync(join(configPath, ".."), { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify({ dbAllowedHosts: ["10.0.0.5:3306"], allowedPaths: ["/x"] }, null, 2),
    );

    mergeAllowedPath(configPath, sandbox.filePath);
    mergeAllowedPath(configPath, sandbox.filePath);

    const cfg = JSON.parse(readFileSync(configPath, "utf-8"));
    expect(cfg.dbAllowedHosts).toEqual(["10.0.0.5:3306"]);
    expect(cfg.allowedPaths).toEqual(["/x", sandbox.filePath]);
  });
});

describe("v0.28 provisionSqliteProject 真机 ATTACH", () => {
  it("真实 SQLite 文件 → ATTACH READ_ONLY 后枚举出表", async () => {
    const sandbox = makeSandbox();
    // 供给器自己建 `<projectsRoot>/<slug>/.pi-data-agent/`，引擎的 home_directory
    // 正是这个目录（dbPath 在它下面）。目录由被测代码创建、链不进去，
    // 所以改从 engine 侧指定共享缓存（见 helpers/duckdb-extension-cache.ts）。
    const cacheDir = extensionCacheDir();
    // 先用 DuckDB 自己造一个有表的 SQLite 文件（不依赖 sqlite3 CLI）
    const seed = new DuckDBEngine({
      dbPath: join(sandbox.dataDir, "seed.duckdb"),
      previewLimit: 100,
      outputDir: join(sandbox.dataDir, "out"),
    });
    await seed.init();
    await seed.exec(`ATTACH '${sandbox.filePath}' AS s (TYPE SQLITE)`);
    await seed.exec("CREATE TABLE s.orders (id INTEGER, amount DOUBLE)");
    await seed.exec("INSERT INTO s.orders VALUES (1, 9.5)");
    await seed.close();

    const result = await provisionSqliteProject(
      { name: "真机", filePath: sandbox.filePath },
      {
        globalConfigDir: sandbox.globalConfigDir,
        projectsRoot: sandbox.projectsRoot,
        allowedPaths: [sandbox.dataDir],
        ...(cacheDir
          ? {
              createEngine: cachedEngineFactory(cacheDir, (dbPath) => ({
                dbPath,
                previewLimit: 100,
                outputDir: join(dirname(dbPath), "output"),
              })),
            }
          : {}),
      },
    );

    expect(result.tables.map((t) => t.name)).toContain("orders");
    expect(result.alias).toBe("shop");

    // 重开项目用的配置齐全：connection.json 里 restated 同一个别名
    const conn = new ConnectionConfigStore(result.project.projectDir).read();
    expect(conn?.alias).toBe("shop");
    expect(statSync(sandbox.filePath).isFile()).toBe(true);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// v0.28 复核修补：项目白名单不能丢「项目自己的目录」
// ---------------------------------------------------------------------------

describe("v0.28 复核：项目级 allowedPaths 语义", () => {
  it("SQLite 项目既能读源文件，也能读项目自己的目录", async () => {
    const sandbox = makeSandbox();
    const result = await provisionSqliteProject(
      { name: "白名单", filePath: sandbox.filePath },
      {
        globalConfigDir: sandbox.globalConfigDir,
        projectsRoot: sandbox.projectsRoot,
        allowedPaths: [sandbox.dataDir],
        createEngine: fakeEngineFactory(),
      },
    );

    const cfg = JSON.parse(readFileSync(join(result.project.projectDir, "config.json"), "utf-8"));
    // 顺序稳定：先项目目录，再源文件
    expect(cfg.allowedPaths[0]).toBe(result.project.cwd);
    expect(cfg.allowedPaths[1]).toBe(sandbox.filePath);

    // 真正的问题：loadConfig 用项目配置**覆盖**默认值 [cwd]。
    // 只写源文件路径 → 项目读不到自己的 output/，本地项目该有的能力没了。
    const { loadConfig } = await import("../config.js");
    const loaded = loadConfig({ cwd: result.project.cwd });
    expect(loaded.allowedPaths).toContain(result.project.cwd);
    expect(loaded.allowedPaths).toContain(sandbox.filePath);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// v0.28 复核修补：首次安装提示以共享缓存为准
// ---------------------------------------------------------------------------

describe("v0.28 复核：首次安装提示看共享缓存", () => {
  const prevEnv = process.env.PI_DATA_AGENT_EXTENSION_DIR;
  afterEach(() => {
    if (prevEnv === undefined) delete process.env.PI_DATA_AGENT_EXTENSION_DIR;
    else process.env.PI_DATA_AGENT_EXTENSION_DIR = prevEnv;
  });

  it("缓存里已有扩展 → 不提示首次安装", async () => {
    const sandbox = makeSandbox();
    const cache = join(sandbox.root, "extcache");
    mkdirSync(join(cache, "v1.5.4", "osx_arm64"), { recursive: true });
    // 真实文件名带 _scanner 后缀，别用 sqlite.duckdb_extension 图省事
    writeFileSync(join(cache, "v1.5.4", "osx_arm64", "sqlite_scanner.duckdb_extension"), "");
    process.env.PI_DATA_AGENT_EXTENSION_DIR = cache;

    const result = await provisionSqliteProject(
      { name: "有缓存", filePath: sandbox.filePath },
      {
        globalConfigDir: sandbox.globalConfigDir,
        projectsRoot: sandbox.projectsRoot,
        allowedPaths: [sandbox.dataDir],
        createEngine: fakeEngineFactory(),
      },
    );
    expect(result.warnings.join("")).not.toContain("首次连接已自动安装");
  });

  it("缓存为空 → 提示首次安装（帮助用户理解那几秒等待）", async () => {
    const sandbox = makeSandbox();
    const cache = join(sandbox.root, "extcache-empty");
    mkdirSync(cache, { recursive: true });
    process.env.PI_DATA_AGENT_EXTENSION_DIR = cache;

    const result = await provisionSqliteProject(
      { name: "无缓存", filePath: sandbox.filePath },
      {
        globalConfigDir: sandbox.globalConfigDir,
        projectsRoot: sandbox.projectsRoot,
        allowedPaths: [sandbox.dataDir],
        createEngine: fakeEngineFactory(),
      },
    );
    expect(result.warnings.join("")).toContain("首次连接已自动安装");
  });
});
