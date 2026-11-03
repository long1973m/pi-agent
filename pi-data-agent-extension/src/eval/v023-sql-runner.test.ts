/**
 * v0.23 W-1 — 只读 SQL Runner 安全与上限回归
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runReadOnlySql } from "../dashboard/routes/sql-runner.js";
import type { ProjectScope } from "../dashboard/services/project-scope.js";
import type { DashboardDependencies } from "../dashboard/server.js";
import { DuckDBEngine } from "../engine/duckdb.js";
import { loadConfig, toSecurityConfig } from "../config.js";
import { SecurityChecker } from "../security.js";
import { ProvenanceStore } from "../trust/index.js";

let dir: string;
let engine: DuckDBEngine;
let scope: ProjectScope;
let deps: DashboardDependencies;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "v023-sqlrunner-"));
  const config = loadConfig({ cwd: dir, allowedPaths: [dir] });
  engine = new DuckDBEngine({
    dbPath: config.dbPath,
    previewLimit: config.previewLimit,
    outputDir: config.outputDir,
  });
  await engine.init();
  await engine.exec("CREATE TABLE t (id INTEGER, amount DOUBLE)");
  await engine.exec(
    "INSERT INTO t SELECT i, i * 10.0 FROM range(1, 11) tbl(i)",
  );

  scope = {
    project: {
      id: "prj_sqlrunner",
      name: "SQL Runner",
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
  deps = {
    projectDir: config.projectConfigDir,
    cwd: dir,
    engine,
    uploadsDir: config.uploadsDir,
    security: new SecurityChecker(toSecurityConfig(config)),
    runtimeConfig: config,
  };
});

afterAll(async () => {
  try {
    await engine.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("W-1 SQL Runner", () => {
  it("正常 SELECT 返回行、截断标记与 provenance", async () => {
    const r = await runReadOnlySql(scope, deps, { sql: "SELECT id, amount FROM t ORDER BY id", maxRows: 3 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.rowCount).toBe(3);
    // 引擎按上限读取，totalRowCount 为已读行数（不再全表 COUNT）
    expect(r.totalRowCount).toBeGreaterThanOrEqual(r.rowCount);
    expect(r.truncated).toBe(true);
    expect(r.provenanceId).toMatch(/^prov-/);

    const prov = new ProvenanceStore(scope.projectDir).get(r.provenanceId!);
    expect(prov?.executedBy).toBe("sql_runner");
    expect(prov?.sql).toContain("SELECT id, amount FROM t");
  });

  it("DROP / 多语句 / ATTACH / 路径函数全部被拒", async () => {
    const cases = [
      "DROP TABLE t",
      "SELECT 1; DROP TABLE t",
      "ATTACH '/tmp/x.db' AS x",
      "SELECT * FROM read_csv('/etc/passwd')",
    ];
    for (const sql of cases) {
      const r = await runReadOnlySql(scope, deps, { sql });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(["SQL_BLOCKED", "READ_ONLY_ONLY", "UNSAFE_SQL_STRUCTURE"]).toContain(r.code);
    }
    expect(await engine.getTables()).toContain("t");
  });

  it("maxRows 非法被拒", async () => {
    const r = await runReadOnlySql(scope, deps, { sql: "SELECT 1", maxRows: 0 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("INVALID_MAX_ROWS");
  });

  it("空 SQL 被拒", async () => {
    const r = await runReadOnlySql(scope, deps, { sql: "   " });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("EMPTY_SQL");
  });
});
