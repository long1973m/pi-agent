/**
 * v0.15 EX-1 — export_result XLSX 导出验收测试（vitest）
 *
 * 覆盖:
 * - X1: format=xlsx 导出成功，data sheet 含列名 + 行，行数正确
 * - X2: 文件可被 XLSX.read 回读，内容与查询结果一致
 * - X3: summary 参数逐行写入单独 summary sheet
 * - X4: 不传 format 默认仍是 csv（向后兼容）
 * - X5: 安全层拒绝越界输出路径（不落盘）
 *
 * 测试约束：独立临时目录（不写共享 session.duckdb），不依赖网络与真实 LLM。
 */

import { describe, it, expect, afterEach } from "vitest";
import * as XLSX from "xlsx";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { loadConfig, toSecurityConfig } from "../config.js";
import { SecurityChecker } from "../security.js";
import { DuckDBEngine } from "../engine/duckdb.js";
import { createExportResultTool } from "../tools/export-result.js";
import type { ToolContext } from "../tools/tool-context.js";

let engine: DuckDBEngine | null = null;
let tmpDir: string | null = null;

/** 构造隔离配置（与 load-xlsx.test.ts 相同约定：显式覆盖全部路径字段） */
function makeIsolatedConfig(dir: string) {
  return loadConfig({
    cwd: dir,
    allowedPaths: [dir],
    // headless 下写操作需显式放行（v0.11 S-1 fail-closed）
    autoConfirmWrite: true,
    dbPath: join(dir, ".pi-data-agent", "session.duckdb"),
    projectConfigDir: join(dir, ".pi-data-agent"),
    outputDir: join(dir, ".pi-data-agent", "output"),
    uploadsDir: join(dir, ".pi-data-agent", "uploads"),
  });
}

async function setup() {
  tmpDir = mkdtempSync(join(tmpdir(), "pi-export-xlsx-test-"));
  const config = makeIsolatedConfig(tmpDir);
  engine = new DuckDBEngine({
    dbPath: config.dbPath,
    previewLimit: config.previewLimit,
    outputDir: config.outputDir,
  });
  await engine.init();
  const security = new SecurityChecker(toSecurityConfig(config));
  const context: ToolContext = {
    engine,
    security,
    persistence: {} as never,
    cwd: config.cwd,
    config,
    dataDictionary: {} as never,
    queryMemory: {} as never,
  };
  const tool = createExportResultTool({ getRuntime: () => context });
  return { tool, dir: tmpDir };
}

afterEach(async () => {
  if (engine) {
    await engine.close();
    engine = null;
  }
  if (tmpDir && existsSync(tmpDir)) {
    rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = null;
  }
});

const TEST_SQL = "SELECT 1 AS id, 'apple' AS fruit UNION ALL SELECT 2, 'banana'";

describe("export_result XLSX 导出（EX-1）", () => {
  it("X1: xlsx 导出成功，data sheet 含列名 + 行，行数正确", async () => {
    const { tool, dir } = await setup();
    const outPath = join(dir, "out.xlsx");

    const result = await tool.execute(
      "x1",
      { sql: TEST_SQL, format: "xlsx", output_path: outPath },
      undefined,
      undefined,
      { ui: null, cwd: dir } as never
    );
    const details = result.details as Record<string, unknown>;

    expect(existsSync(outPath)).toBe(true);
    expect(details.outputPath).toBe(outPath);
    expect(details.format).toBe("xlsx");
    expect(details.rowCount).toBe(2);
    expect(Number(details.fileSize)).toBeGreaterThan(0);
  });

  it("X2: 文件可被 XLSX.read 回读，内容与查询结果一致", async () => {
    const { tool, dir } = await setup();
    const outPath = join(dir, "roundtrip.xlsx");

    await tool.execute(
      "x2",
      { sql: TEST_SQL, format: "xlsx", output_path: outPath },
      undefined,
      undefined,
      { ui: null, cwd: dir } as never
    );

    const wb = XLSX.read(readFileSync(outPath), { type: "buffer" });
    expect(wb.SheetNames).toEqual(["data"]);

    const aoa = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets["data"], { header: 1 });
    // 1 表头 + 2 数据行
    expect(aoa.length).toBe(3);
    expect(aoa[0]).toEqual(["id", "fruit"]);
    expect(aoa[1]).toEqual([1, "apple"]);
    expect(aoa[2]).toEqual([2, "banana"]);
  });

  it("X3: summary 参数逐行写入单独 summary sheet", async () => {
    const { tool, dir } = await setup();
    const outPath = join(dir, "with-summary.xlsx");

    await tool.execute(
      "x3",
      {
        sql: TEST_SQL,
        format: "xlsx",
        output_path: outPath,
        summary: "KPI: 总金额 300\n环比 +15%",
      },
      undefined,
      undefined,
      { ui: null, cwd: dir } as never
    );

    const wb = XLSX.read(readFileSync(outPath), { type: "buffer" });
    expect(wb.SheetNames).toEqual(["data", "summary"]);

    const summaryAoa = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets["summary"], { header: 1 });
    expect(summaryAoa).toEqual([["KPI: 总金额 300"], ["环比 +15%"]]);
  });

  it("X4: 不传 format 默认仍是 csv（向后兼容）", async () => {
    const { tool, dir } = await setup();
    const outPath = join(dir, "default.csv");

    const result = await tool.execute(
      "x4",
      { sql: TEST_SQL, output_path: outPath },
      undefined,
      undefined,
      { ui: null, cwd: dir } as never
    );
    const details = result.details as Record<string, unknown>;

    expect(details.format).toBe("csv");
    expect(details.rowCount).toBe(2);
    const text = readFileSync(outPath, "utf-8");
    expect(text).toContain("id,fruit");
    expect(text).toContain("apple");
  });

  it("X5: 安全层拒绝越界输出路径（不落盘）", async () => {
    const { tool, dir } = await setup();
    const oobPath = join(tmpdir(), "pi-export-xlsx-oob.xlsx");

    const result = await tool.execute(
      "x5",
      { sql: TEST_SQL, format: "xlsx", output_path: oobPath },
      undefined,
      undefined,
      { ui: null, cwd: dir } as never
    );
    const details = result.details as Record<string, unknown>;

    expect(details.blocked).toBe(true);
    expect(existsSync(oobPath)).toBe(false);
  });
});
