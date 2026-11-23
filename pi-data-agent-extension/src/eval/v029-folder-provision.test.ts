/**
 * v0.29 — 把已有文件夹登记成项目
 *
 * 钉住三件事：
 * 1. 项目目录就是那个文件夹本身（不在 projectsRoot 下造 slug）
 * 2. 回滚**绝不删用户的文件夹**
 * 3. 已经是 MySQL / SQLite 项目时保留原 kind 与 source
 */

import { describe, it, expect, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { provisionFolderProject } from "../dashboard/services/project-provisioner.js";
import { ProjectRegistry } from "../dashboard/services/project-registry.js";
import { ConnectionConfigStore } from "../dashboard/services/connection-config-store.js";
import type { DuckDBEngine } from "../engine/duckdb.js";

const dirs: string[] = [];

interface Sandbox {
  root: string;
  globalConfigDir: string;
  projectsRoot: string;
  /** 用户自己的文件夹（将成为项目目录） */
  userFolder: string;
}

function makeSandbox(): Sandbox {
  const root = mkdtempSync(join(tmpdir(), "pi-folder-provision-"));
  dirs.push(root);
  const globalConfigDir = join(root, "config");
  const projectsRoot = join(root, "projects");
  const userFolder = join(root, "mywork");
  mkdirSync(globalConfigDir, { recursive: true });
  mkdirSync(projectsRoot, { recursive: true });
  mkdirSync(userFolder, { recursive: true });
  return { root, globalConfigDir, projectsRoot, userFolder };
}

/** 假 engine：真的建出 session.duckdb，让「面板能不能打开」这条断言有意义 */
function fakeEngineFactory(options: { failInit?: boolean } = {}) {
  return (dbPath: string): DuckDBEngine => {
    const engine = {
      init: async () => {
        if (options.failInit) throw new Error("engine init 失败");
        mkdirSync(join(dbPath, ".."), { recursive: true });
        writeFileSync(dbPath, "");
      },
      close: async () => undefined,
      // 供给器建完 engine 后会 exec/SET extension_directory，给一个空实现
      exec: async () => undefined,
      query: async () => ({ rows: [] }),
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

describe("v0.29 provisionFolderProject 成功路径", () => {
  it("项目目录就是那个文件夹，并在其中建出 .pi-data-agent", async () => {
    const sandbox = makeSandbox();
    // 用户文件夹里已有文件：必须原样保留
    writeFileSync(join(sandbox.userFolder, "notes.md"), "我的笔记");

    const result = await provisionFolderProject(
      { name: "我的项目", folderPath: sandbox.userFolder },
      {
        globalConfigDir: sandbox.globalConfigDir,
        projectsRoot: sandbox.projectsRoot,
        allowedPaths: [sandbox.root],
        createEngine: fakeEngineFactory(),
      },
    );

    expect(result.project.cwd).toBe(sandbox.userFolder);
    expect(result.project.projectDir).toBe(join(sandbox.userFolder, ".pi-data-agent"));
    expect(result.project.kind).toBe("local");
    // 面板要靠这个文件才肯打开项目（project-scope.ts 的硬前提）
    expect(existsSync(join(sandbox.userFolder, ".pi-data-agent", "session.duckdb"))).toBe(true);
    // 用户自己的文件没被动
    expect(readFileSync(join(sandbox.userFolder, "notes.md"), "utf-8")).toBe("我的笔记");
    // 没有在 projectsRoot 下造 slug 目录
    expect(readdirSync(sandbox.projectsRoot)).toHaveLength(0);
  });

  it("不写 config.json（默认 allowedPaths 就是 [cwd]，写反而会覆盖）", async () => {
    const sandbox = makeSandbox();
    await provisionFolderProject(
      { name: "默认白名单", folderPath: sandbox.userFolder },
      {
        globalConfigDir: sandbox.globalConfigDir,
        projectsRoot: sandbox.projectsRoot,
        allowedPaths: [sandbox.root],
        createEngine: fakeEngineFactory(),
      },
    );

    const cfgPath = join(sandbox.userFolder, ".pi-data-agent", "config.json");
    expect(existsSync(cfgPath)).toBe(false);

    // 真读一遍配置，确认项目能访问自己的目录
    const { loadConfig } = await import("../config.js");
    const loaded = loadConfig({ cwd: sandbox.userFolder });
    expect(loaded.allowedPaths).toContain(sandbox.userFolder);
  });

  it("已是 SQLite 项目时保留 kind 与 source（不被降级成 local）", async () => {
    const sandbox = makeSandbox();
    const projectDir = join(sandbox.userFolder, ".pi-data-agent");
    mkdirSync(projectDir, { recursive: true });
    new ConnectionConfigStore(projectDir).save({
      kind: "sqlite",
      source: { dialect: "sqlite", filePath: "/tmp/x.db" },
      alias: "x",
    });

    const result = await provisionFolderProject(
      { name: "原有 SQLite 项目", folderPath: sandbox.userFolder },
      {
        globalConfigDir: sandbox.globalConfigDir,
        projectsRoot: sandbox.projectsRoot,
        allowedPaths: [sandbox.root],
        createEngine: fakeEngineFactory(),
      },
    );

    expect(result.project.kind).toBe("sqlite");
    expect(result.project.source?.filePath).toBe("/tmp/x.db");
    expect(result.warnings.join("")).toContain("保留原数据源");
  });

  it("同一文件夹重复登记 → 复用同一条注册记录", async () => {
    const sandbox = makeSandbox();
    const deps = {
      globalConfigDir: sandbox.globalConfigDir,
      projectsRoot: sandbox.projectsRoot,
      allowedPaths: [sandbox.root],
      createEngine: fakeEngineFactory(),
    };

    const first = await provisionFolderProject({ name: "一", folderPath: sandbox.userFolder }, deps);
    const second = await provisionFolderProject({ name: "二", folderPath: sandbox.userFolder }, deps);

    expect(second.project.id).toBe(first.project.id);
    // 后一次的名字覆盖前一次（registry.upsert 语义）
    expect(second.project.name).toBe("二");
    expect(new ProjectRegistry(sandbox.globalConfigDir).list()).toHaveLength(1);
  });
});

describe("v0.29 provisionFolderProject 错误分支", () => {
  it("目录不存在 → FOLDER_NOT_FOUND", async () => {
    const sandbox = makeSandbox();
    await expect(
      provisionFolderProject(
        { name: "缺目录", folderPath: join(sandbox.root, "nope") },
        {
          globalConfigDir: sandbox.globalConfigDir,
          projectsRoot: sandbox.projectsRoot,
          allowedPaths: [sandbox.root],
          createEngine: fakeEngineFactory(),
        },
      ),
    ).rejects.toMatchObject({ code: "FOLDER_NOT_FOUND" });
  });

  it("不在白名单 → PATH_NOT_ALLOWED", async () => {
    const sandbox = makeSandbox();
    await expect(
      provisionFolderProject(
        { name: "越界", folderPath: sandbox.userFolder },
        {
          globalConfigDir: sandbox.globalConfigDir,
          projectsRoot: sandbox.projectsRoot,
          allowedPaths: [join(sandbox.root, "elsewhere")],
          createEngine: fakeEngineFactory(),
        },
      ),
    ).rejects.toMatchObject({ code: "PATH_NOT_ALLOWED" });
  });

  it("白名单为空 → 一律拒绝（fail-closed）", async () => {
    const sandbox = makeSandbox();
    await expect(
      provisionFolderProject(
        { name: "无白名单", folderPath: sandbox.userFolder },
        {
          globalConfigDir: sandbox.globalConfigDir,
          projectsRoot: sandbox.projectsRoot,
          createEngine: fakeEngineFactory(),
        },
      ),
    ).rejects.toMatchObject({ code: "PATH_NOT_ALLOWED" });
  });

  it("填的是文件而不是文件夹 → INVALID_CONNECTION_INPUT", async () => {
    const sandbox = makeSandbox();
    const file = join(sandbox.root, "a.txt");
    writeFileSync(file, "");
    await expect(
      provisionFolderProject(
        { name: "文件", folderPath: file },
        {
          globalConfigDir: sandbox.globalConfigDir,
          projectsRoot: sandbox.projectsRoot,
          allowedPaths: [sandbox.root],
          createEngine: fakeEngineFactory(),
        },
      ),
    ).rejects.toMatchObject({ code: "INVALID_CONNECTION_INPUT" });
  });

  it("engine 失败 → 只删本次新建的 .pi-data-agent，绝不删用户文件夹", async () => {
    const sandbox = makeSandbox();
    writeFileSync(join(sandbox.userFolder, "keep-me.csv"), "a,b\n1,2\n");

    await expect(
      provisionFolderProject(
        { name: "失败", folderPath: sandbox.userFolder },
        {
          globalConfigDir: sandbox.globalConfigDir,
          projectsRoot: sandbox.projectsRoot,
          allowedPaths: [sandbox.root],
          createEngine: fakeEngineFactory({ failInit: true }),
        },
      ),
    ).rejects.toThrow("engine init 失败");

    // 用户文件夹与其中的文件必须完好
    expect(existsSync(sandbox.userFolder)).toBe(true);
    expect(readFileSync(join(sandbox.userFolder, "keep-me.csv"), "utf-8")).toBe("a,b\n1,2\n");
    // 本次新建的 .pi-data-agent 要清掉
    expect(existsSync(join(sandbox.userFolder, ".pi-data-agent"))).toBe(false);
    // 注册表无记录
    expect(new ProjectRegistry(sandbox.globalConfigDir).list()).toHaveLength(0);
  });
});
