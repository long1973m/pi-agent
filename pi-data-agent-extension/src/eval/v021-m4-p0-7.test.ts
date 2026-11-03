/**
 * v0.21 P0-7 回归：测试隔离 + scheduler 任务存储版本化 + SQL lexer 健壮性
 */

import { describe, it, expect } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SchedulerTaskStore, type ScheduledTask } from "../scheduler/task-store.js";
import { SecurityChecker } from "../security.js";
import { loadConfig, toSecurityConfig } from "../config.js";
import { CURRENT_SCHEMA_VERSION } from "../store/revisioned-store.js";

describe("P0-7 测试隔离", () => {
  it("测试进程运行在临时 cwd 下（不写仓库运行时目录）", () => {
    expect(process.cwd()).toContain("pda-vitest-");
  });
});

describe("P0-7 scheduler tasks.json 版本化", () => {
  const legacyTask: ScheduledTask = {
    id: "legacy",
    name: "旧任务",
    cron: "0 9 * * *",
    queries: [{ title: "总额", sql: "SELECT 1" }],
    enabled: true,
    maxConsecutiveFailures: 3,
    consecutiveFailures: 0,
    minIntervalMinutes: 10,
    createdAt: "2026-01-01T00:00:00Z",
  };

  it("读取旧裸数组，写入后升级为 revisioned + schemaVersion", () => {
    const dir = mkdtempSync(join(tmpdir(), "pda-tasks-"));
    mkdirSync(join(dir, "scheduler"), { recursive: true });
    const path = join(dir, "scheduler", "tasks.json");
    writeFileSync(path, JSON.stringify([legacyTask], null, 2), "utf-8");

    const store = new SchedulerTaskStore(dir);
    expect(store.get("legacy")?.name).toBe("旧任务");

    expect(store.patch("legacy", { enabled: false })).toBe(true);

    const raw = JSON.parse(readFileSync(path, "utf-8")) as {
      schemaVersion: number;
      revision: number;
      data: ScheduledTask[];
    };
    expect(raw.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
    expect(raw.revision).toBeGreaterThanOrEqual(1);
    expect(raw.data[0].enabled).toBe(false);
    expect(new SchedulerTaskStore(dir).get("legacy")?.enabled).toBe(false);
  });
});

describe("P0-7 SQL lexer 健壮性", () => {
  it("注释/字符串/引号/多语句等输入不抛错，多语句稳定拦截", () => {
    const checker = new SecurityChecker(
      toSecurityConfig(loadConfig({ cwd: process.cwd(), allowedPaths: [process.cwd()] })),
    );
    const inputs = [
      "SELECT 'a;b' AS x",
      'SELECT "col;name" FROM t',
      "/* ; */ SELECT 1",
      "SELECT 1 -- ; DROP TABLE t",
      "SELECT $$;$$",
      "SELECT E'\\';\n'",
      "SELECT 1; DROP TABLE t",
      "SELECT * FROM read_csv('/etc/passwd')",
      "SELECT * FROM query_table('/etc/passwd')",
      "PRAGMA file_search_path='/tmp'",
    ];
    for (const sql of inputs) {
      expect(() => checker.checkSql(sql)).not.toThrow();
    }
    expect(checker.checkSql("SELECT 'a;b' AS x").action).toBe("allow");
    expect(checker.checkSql("SELECT 1; DROP TABLE t").action).toBe("block");
    expect(checker.checkSql("SELECT * FROM read_csv('/etc/passwd')").action).toBe("block");
  });
});
