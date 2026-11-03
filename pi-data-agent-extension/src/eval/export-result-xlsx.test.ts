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
    // v0.21/v0.23：xlsx 固定附带 summary 与 _provenance（口径与来源可追溯）
    expect(wb.SheetNames).toEqual(["data", "summary", "_provenance"]);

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
    expect(wb.SheetNames).toEqual(["data", "summary", "_provenance"]);

    const summaryAoa = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets["summary"], { header: 1 });
    // v0.23 W-9：summary 固定带口径/行数/SQL 元信息，用户 notes 追加在后
    expect(summaryAoa[0]).toEqual(["field", "value"]);
    expect(summaryAoa).toEqual(expect.arrayContaining([["row_count", 2]]));
    expect(summaryAoa).toEqual(expect.arrayContaining([["notes"]]));
    expect(summaryAoa).toEqual(expect.arrayContaining([["KPI: 总金额 300"]]));
    expect(summaryAoa).toEqual(expect.arrayContaining([["环比 +15%"]]));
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

describe("export_result XLSX 多 Sheet（v0.23 W-9）", () => {
  it("W9-1: charts 写入 chart data sheet，顺序 data/summary/chart/_provenance", async () => {
    const { tool, dir } = await setup();
    const outPath = join(dir, "charts.xlsx");

    const result = await tool.execute(
      "w91",
      {
        sql: TEST_SQL,
        format: "xlsx",
        output_path: outPath,
        charts: [
          { name: "按月汇总", sql: "SELECT 'apple' AS fruit, 1 AS cnt" },
          { sql: "SELECT 2 AS total" },
        ],
      },
      undefined,
      undefined,
      { ui: null, cwd: dir } as never,
    );
    const details = result.details as Record<string, unknown>;
    expect(details.chartSheets).toEqual(["按月汇总", "chart_2"]);

    const wb = XLSX.read(readFileSync(outPath), { type: "buffer" });
    expect(wb.SheetNames).toEqual(["data", "summary", "按月汇总", "chart_2", "_provenance"]);
    const chartAoa = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets["按月汇总"], { header: 1 });
    expect(chartAoa).toEqual([["fruit", "cnt"], ["apple", 1]]);
  });

  it("W9-2: sheet 名非法字符/重名被消毒且不覆盖内置 sheet", async () => {
    const { tool, dir } = await setup();
    const outPath = join(dir, "sheet-names.xlsx");

    await tool.execute(
      "w92",
      {
        sql: TEST_SQL,
        format: "xlsx",
        output_path: outPath,
        charts: [
          { name: "data", sql: "SELECT 1 AS a" },
          { name: "a/b:c*?", sql: "SELECT 2 AS b" },
        ],
      },
      undefined,
      undefined,
      { ui: null, cwd: dir } as never,
    );

    const wb = XLSX.read(readFileSync(outPath), { type: "buffer" });
    const names = wb.SheetNames;
    expect(names[0]).toBe("data");
    expect(names).toContain("data_2");
    expect(names).toContain("a_b_c__");
    expect(new Set(names.map((n) => n.toLowerCase())).size).toBe(names.length);
  });

  it("W9-3: chart SQL 不是只读查询时整体拒绝且不落盘", async () => {
    const { tool, dir } = await setup();
    const outPath = join(dir, "chart-evil.xlsx");

    const result = await tool.execute(
      "w93",
      {
        sql: TEST_SQL,
        format: "xlsx",
        output_path: outPath,
        charts: [{ name: "bad", sql: "DELETE FROM some_table" }],
      },
      undefined,
      undefined,
      { ui: null, cwd: dir } as never,
    );
    const details = result.details as Record<string, unknown>;
    expect(details.blocked).toBe(true);
    expect(existsSync(outPath)).toBe(false);
  });

  it("W9-4: 非 xlsx 格式传 charts 直接报错", async () => {
    const { tool, dir } = await setup();
    const outPath = join(dir, "charts.csv");

    const result = await tool.execute(
      "w94",
      {
        sql: TEST_SQL,
        output_path: outPath,
        charts: [{ name: "x", sql: "SELECT 1" }],
      },
      undefined,
      undefined,
      { ui: null, cwd: dir } as never,
    );
    const details = result.details as Record<string, unknown>;
    expect(details.error).toBe("charts_requires_xlsx");
    expect(existsSync(outPath)).toBe(false);
  });
});
