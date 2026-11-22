/**
 * v0.28 任务 3 — 共享 DuckDB 扩展缓存目录
 *
 * 断言的是**行为**不是**耗时**：
 * - init 后 extension_directory 指向预期目录（默认 / 环境变量覆盖）
 * - 目录被自动创建
 * - 目录创建不出来时退回 null（调用方不设置该参数，引擎照常启动）
 *
 * 「第二次 INSTALL 更快」这种时间断言不写：网络抖动会让它 flaky。
 */

import { describe, it, expect, afterEach, afterAll } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";

import { DuckDBEngine, resolveExtensionDirectory } from "../engine/duckdb.js";

const dirs: string[] = [];
function tmpDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

const originalExtDir = process.env.PI_DATA_AGENT_EXTENSION_DIR;

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  if (originalExtDir === undefined) delete process.env.PI_DATA_AGENT_EXTENSION_DIR;
  else process.env.PI_DATA_AGENT_EXTENSION_DIR = originalExtDir;
});

/** 去掉尾部斜杠：DuckDB 回读设置时可能补一个 `/` */
const norm = (p: string) => p.replace(/\/+$/, "");

async function currentExtensionDir(engine: DuckDBEngine): Promise<string> {
  const row = await engine.query("SELECT current_setting('extension_directory')");
  return norm(String(row.rows[0]?.[0] ?? ""));
}

describe("v0.28 共享扩展缓存目录", () => {
  it("默认目录 = <HOME>/.pi-data-agent/extensions，引擎 init 后确实生效且目录已创建", async () => {
    delete process.env.PI_DATA_AGENT_EXTENSION_DIR;
    const expected = join(homedir(), ".pi-data-agent", "extensions");
    // 不预建目录：验证 init 会自己 mkdir
    rmSync(expected, { recursive: true, force: true });

    const root = tmpDir("pi-ext-default-");
    const engine = new DuckDBEngine({
      dbPath: join(root, "session.duckdb"),
      previewLimit: 10,
      outputDir: join(root, "out"),
    });
    await engine.init();
    try {
      expect(await currentExtensionDir(engine)).toBe(norm(expected));
      expect(existsSync(expected)).toBe(true);
    } finally {
      await engine.close();
    }
  });

  it("PI_DATA_AGENT_EXTENSION_DIR 可以覆盖默认目录", async () => {
    const root = tmpDir("pi-ext-override-");
    const custom = join(root, "custom-extensions");
    process.env.PI_DATA_AGENT_EXTENSION_DIR = custom;

    const engine = new DuckDBEngine({
      dbPath: join(root, "session.duckdb"),
      previewLimit: 10,
      outputDir: join(root, "out"),
    });
    await engine.init();
    try {
      expect(await currentExtensionDir(engine)).toBe(norm(custom));
      expect(existsSync(custom)).toBe(true);
      // 没有退回 home_directory 下的 .duckdb
      expect(existsSync(join(root, ".duckdb", "extensions"))).toBe(false);
    } finally {
      await engine.close();
    }
  });

  it("目录创建失败 → resolveExtensionDirectory 返回 null（引擎不设置该参数也能起）", async () => {
    const root = tmpDir("pi-ext-fail-");
    // 用一个普通文件当父目录，mkdir -p 必然失败
    const blocker = join(root, "not-a-dir");
    writeFileSync(blocker, "x", "utf-8");
    process.env.PI_DATA_AGENT_EXTENSION_DIR = join(blocker, "extensions");

    expect(resolveExtensionDirectory()).toBeNull();

    const engine = new DuckDBEngine({
      dbPath: join(root, "session.duckdb"),
      previewLimit: 10,
      outputDir: join(root, "out"),
    });
    await engine.init();
    try {
      // 引擎照常可用，extension_directory 仍是 DuckDB 的默认值（未设置）
      const r = await engine.query("SELECT 1 AS ok");
      expect(Number(r.rows[0]?.[0])).toBe(1);
    } finally {
      await engine.close();
    }
  });
});
