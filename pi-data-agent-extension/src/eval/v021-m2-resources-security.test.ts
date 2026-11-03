/**
 * v0.21 M2 回归：资源治理 / 超时 / 安全一致性
 *
 * 覆盖 P0-4/P0-5/P0-6：
 * - 引擎 memory_limit / threads / temp_directory 生效
 * - query 行数与字节上限、executeQueryWithLimit 保留用户 LIMIT、大结果仍精确计数
 * - query 超时中断后队列恢复；元数据读超时
 * - xlsx 导出行数/字节上限
 * - query_data 只读；多语句拒绝；autoConfirmWrite 不豁免破坏性 SQL
 * - generate_report 路径白名单；CSP；限流按端点分桶
 */

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Request, Response, NextFunction } from "express";

import { DuckDBEngine } from "../engine/duckdb.js";
import { loadConfig, toSecurityConfig, type AppConfig } from "../config.js";
import { SecurityChecker } from "../security.js";
import { createQueryDataTool } from "../tools/query-data.js";
import { createExportResultTool } from "../tools/export-result.js";
import { createGenerateReportTool } from "../tools/generate-report.js";
import type { ToolContext } from "../tools/tool-context.js";
import { securityHeaders } from "../dashboard/middleware/security-headers.js";
import { rateLimiter } from "../dashboard/middleware/rate-limiter.js";

let dir: string;
let config: AppConfig;
let engine: DuckDBEngine;
let security: SecurityChecker;

function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return loadConfig({
    cwd: dir,
    allowedPaths: [dir],
    dbPath: join(dir, ".pi-data-agent", "session.duckdb"),
    projectConfigDir: join(dir, ".pi-data-agent"),
    outputDir: join(dir, ".pi-data-agent", "output"),
    uploadsDir: join(dir, ".pi-data-agent", "uploads"),
    duckdbTempDirectory: join(dir, ".pi-data-agent", "tmp"),
    duckdbThreads: 2,
    duckdbMemoryLimit: "512MB",
    ...overrides,
  });
}

function makeEngine(cfg: AppConfig): DuckDBEngine {
  return new DuckDBEngine({
    dbPath: cfg.dbPath,
    previewLimit: cfg.previewLimit,
    outputDir: cfg.outputDir,
    maxResultRows: cfg.maxResultRows,
    maxResultBytes: cfg.maxResultBytes,
    memoryLimit: cfg.duckdbMemoryLimit,
    tempDirectory: cfg.duckdbTempDirectory,
    threads: cfg.duckdbThreads,
    metadataTimeoutMs: cfg.metadataTimeoutMs,
  });
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "v021-m2-"));
  config = makeConfig({ autoConfirmWrite: true });
  security = new SecurityChecker(toSecurityConfig(config));
  engine = makeEngine(config);
  await engine.init();
  await engine.exec("CREATE TABLE big AS SELECT i FROM range(1, 1001) t(i)");
});

afterAll(async () => {
  try {
    await engine.close();
  } catch {
    // 已关闭
  }
  rmSync(dir, { recursive: true, force: true });
});

// ============================================================================
// P0-4 资源治理
// ============================================================================

describe("P0-4 引擎资源设置", () => {
  it("memory_limit / threads / temp_directory 在初始化后生效", async () => {
    const r = await engine.query(
      "SELECT current_setting('threads') AS t, current_setting('temp_directory') AS d, current_setting('memory_limit') AS m",
    );
    expect(String(r.rows[0][0])).toBe("2");
    expect(String(r.rows[0][1])).toBe(config.duckdbTempDirectory);
    expect(String(r.rows[0][2])).toMatch(/MiB|MB|GiB|GB/);
  });

  it("query 行数上限：截断并标记 truncated", async () => {
    const r = await engine.query("SELECT i FROM big ORDER BY i", undefined, { maxRows: 3 });
    expect(r.rows).toHaveLength(3);
    expect(r.truncated).toBe(true);
  });

  it("query 字节上限：按 JSON 字节估算截断", async () => {
    const r = await engine.query("SELECT i FROM big ORDER BY i", undefined, {
      maxRows: -1,
      maxBytes: 20,
    });
    expect(r.rows.length).toBeGreaterThan(0);
    expect(r.rows.length).toBeLessThan(1000);
    expect(r.truncated).toBe(true);
  });

  it("executeQueryWithLimit 保留用户小 LIMIT，不做全表 COUNT", async () => {
    const r = await engine.executeQueryWithLimit("SELECT * FROM big LIMIT 5");
    expect(r.limitApplied).toBe(true);
    expect(r.rows).toHaveLength(5);
    expect(r.totalRowCount).toBe(5);
    expect(r.truncated).toBe(false);
    expect(r.csvPath).toBeUndefined();
  });

  it("大结果仍给出精确总数 + 预览 + CSV", async () => {
    const r = await engine.executeQueryWithLimit("SELECT * FROM big");
    expect(r.totalRowCount).toBe(1000);
    expect(r.rows).toHaveLength(config.previewLimit);
    expect(r.truncated).toBe(true);
    expect(r.csvPath && existsSync(r.csvPath)).toBe(true);
    if (r.csvPath) rmSync(r.csvPath, { force: true });
  });
});

describe("P0-4 xlsx 导出上限", () => {
  function runtime(cfg: AppConfig): ToolContext {
    return {
      engine,
      security: new SecurityChecker(toSecurityConfig(cfg)),
      persistence: {} as never,
      cwd: dir,
      config: cfg,
      dataDictionary: {} as never,
      queryMemory: {} as never,
    };
  }

  it("超过 exportMaxRows 时拒绝并提示改用 CSV", async () => {
    const cfg = makeConfig({ autoConfirmWrite: true, exportMaxRows: 2 });
    const tool = createExportResultTool({ getRuntime: () => runtime(cfg) });
    const out = join(dir, "over-rows.xlsx");
    const result = await tool.execute(
      "x1",
      { sql: "SELECT * FROM big LIMIT 5", format: "xlsx", output_path: out },
      undefined,
      undefined,
      { ui: null, cwd: dir } as never,
    );
    const details = result.details as { error?: string };
    expect(details.error).toBe("xlsx_row_limit_exceeded");
    expect(existsSync(out)).toBe(false);
  });

  it("超过 exportMaxBytes 时删除半成品并返回错误", async () => {
    const cfg = makeConfig({ autoConfirmWrite: true, exportMaxRows: 1000, exportMaxBytes: 100 });
    const tool = createExportResultTool({ getRuntime: () => runtime(cfg) });
    const out = join(dir, "over-bytes.xlsx");
    const result = await tool.execute(
      "x2",
      { sql: "SELECT * FROM big LIMIT 5", format: "xlsx", output_path: out },
      undefined,
      undefined,
      { ui: null, cwd: dir } as never,
    );
    const details = result.details as { error?: string };
    expect(details.error).toBe("xlsx_size_limit_exceeded");
    expect(existsSync(out)).toBe(false);
  });
});

// ============================================================================
// P0-5 超时
// ============================================================================

describe("P0-5 超时中断与队列恢复", () => {
  it("慢查询超时后队列恢复，后续查询可执行", async () => {
    await expect(
      engine.query(
        "SELECT SUM(i % 7) FROM range(100000000) t(i) WHERE i % 7 = 3",
        50,
      ),
    ).rejects.toThrow(/timed out/i);

    const after = await engine.query("SELECT 42 AS x");
    expect(Number(after.rows[0][0])).toBe(42);
  });

  it("元数据读取（getTableOverview）也受超时约束", async () => {
    // 独立引擎：避免上一次 interrupt 的时序干扰共享连接上的后续断言
    const localDir = mkdtempSync(join(tmpdir(), "v021-m2-meta-"));
    const cfg = loadConfig({
      cwd: localDir,
      allowedPaths: [localDir],
      dbPath: join(localDir, "meta.duckdb"),
      projectConfigDir: join(localDir, ".pi-data-agent"),
      outputDir: join(localDir, "output"),
      uploadsDir: join(localDir, "uploads"),
      duckdbTempDirectory: join(localDir, "tmp"),
      metadataTimeoutMs: 50,
    });
    const local = makeEngine(cfg);
    await local.init();
    try {
      await local.exec(
        // WHERE 过滤阻止 DuckDB 对 range 做常量计数优化，COUNT 必须真正扫行
        "CREATE VIEW slow_view AS " +
          "SELECT i FROM range(100000000) t(i) WHERE i % 7 = 3",
      );
      // 显式传 50ms：config 侧 metadataTimeoutMs 有 1000ms 下限，不能用来构造短超时
      await expect(local.getTableOverview("slow_view", 50)).rejects.toThrow(/timed out/i);
    } finally {
      await local.close();
      rmSync(localDir, { recursive: true, force: true });
    }
  });
});

// ============================================================================
// P0-6 安全一致性
// ============================================================================

describe("P0-6 SQL 安全门", () => {
  it("多语句一律拒绝；单条带尾分号放行", () => {
    const strict = new SecurityChecker(toSecurityConfig(makeConfig({ autoConfirmWrite: false })));
    expect(strict.checkSql("SELECT 1; SELECT 2").action).toBe("block");
    expect(strict.checkSql("SELECT 1;").action).toBe("allow");
    // 注释/字符串里的分号不算多语句
    expect(strict.checkSql("SELECT ';' AS x -- ;\n").action).toBe("allow");
  });

  it("autoConfirmWrite 不豁免破坏性 SQL，但放行非破坏性 DML", () => {
    const auto = new SecurityChecker(toSecurityConfig(makeConfig({ autoConfirmWrite: true })));
    expect(auto.checkSql("DROP TABLE big").action).toBe("block");
    expect(auto.checkSql("TRUNCATE TABLE big").action).toBe("block");
    expect(auto.checkSql("ALTER TABLE big ADD COLUMN z INT").action).toBe("block");
    expect(auto.checkSql("DELETE FROM big").action).toBe("block");
    expect(auto.checkSql("UPDATE big SET i = 1").action).toBe("block");
    expect(auto.checkSql("DELETE FROM big WHERE i > 1").action).toBe("allow");
    expect(auto.checkSql("CREATE TABLE t2 (x INT)").action).toBe("allow");
  });

  it("query_data 强制只读，写 SQL 被拒", async () => {
    const cfg = makeConfig({ autoConfirmWrite: true });
    const tool = createQueryDataTool({
      getRuntime: () => ({
        engine,
        security: new SecurityChecker(toSecurityConfig(cfg)),
        persistence: {} as never,
        cwd: dir,
        config: cfg,
        dataDictionary: { getDictionary: () => undefined } as never,
        queryMemory: undefined,
      }) as ToolContext,
    });

    const write = await tool.execute(
      "q1",
      { sql: "CREATE TABLE should_not_exist (x INT)", user_intent: "建表" },
      undefined,
      undefined,
      { ui: null, cwd: dir } as never,
    );
    expect((write.details as { blocked?: boolean }).blocked).toBe(true);
    expect((write.details as { reason?: string }).reason).toBe("write_sql_in_query_data");
    expect(await engine.getTables()).not.toContain("should_not_exist");

    const multi = await tool.execute(
      "q2",
      { sql: "SELECT 1; SELECT 2", user_intent: "多语句" },
      undefined,
      undefined,
      { ui: null, cwd: dir } as never,
    );
    expect((multi.details as { blocked?: boolean }).blocked).toBe(true);
  });

  it("generate_report 写到白名单外被拒绝", async () => {
    const tool = createGenerateReportTool({
      getRuntime: () => ({ config, security }) as never,
    });
    const outside = join(dir, "..", `evil-${Date.now()}.md`);
    const result = await tool.execute(
      "r1",
      {
        title: "t",
        question: "q",
        data_scope: { tables: ["big"] },
        output_path: outside,
      },
      undefined,
      undefined,
      { ui: null, cwd: dir } as never,
    );
    expect((result.details as { blocked?: boolean }).blocked).toBe(true);
    expect(existsSync(outside)).toBe(false);
  });
});

describe("P0-6 Dashboard 中间件", () => {  function makeRes() {
    const res = {
      statusCode: 0,
      headers: {} as Record<string, unknown>,
      body: undefined as unknown,
      setHeader(k: string, v: unknown) {
        res.headers[k.toLowerCase()] = v;
      },
      getHeader(k: string) {
        return res.headers[k.toLowerCase()];
      },
      status(code: number) {
        res.statusCode = code;
        return res;
      },
      json(payload: unknown) {
        res.body = payload;
        return res;
      },
    };
    return res as unknown as Response;
  }

  function makeReq(over: Record<string, unknown> = {}) {
    return {
      method: "GET",
      path: "/api/datasets",
      headers: {} as Record<string, string>,
      socket: { remoteAddress: "127.0.0.1" },
      ...over,
    } as unknown as Request;
  }

  it("CSP 头存在且禁止外部脚本/对象/嵌入", () => {
    const res = makeRes();
    securityHeaders(makeReq(), res, vi.fn() as NextFunction);
    const csp = String(res.getHeader("content-security-policy"));
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("script-src 'self'");
  });

  it("限流按端点分桶：一个端点打满不 429 其它端点", () => {
    const ip = "10.21.9.9";
    for (let i = 0; i < 61; i++) {
      rateLimiter(
        makeReq({ path: "/api/datasets", socket: { remoteAddress: ip } }),
        makeRes(),
        vi.fn() as NextFunction,
      );
    }
    const next = vi.fn();
    const other = makeRes();
    rateLimiter(
      makeReq({ path: "/api/reports", socket: { remoteAddress: ip } }),
      other,
      next as NextFunction,
    );
    expect(next).toHaveBeenCalledTimes(1);
    expect(other.statusCode).toBe(0);
  });
});
