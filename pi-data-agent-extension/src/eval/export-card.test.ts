/**
 * v0.31 AC-2 — export_result 答案卡验收测试
 *
 * 覆盖:
 * - E1: xlsx 导出回传 details.answerCard（outlet / artifact / sql）
 * - E2: 流式导出（csv）也有卡片，只是没有预览行——不猜数据
 * - E3: SQL 里的日期字面量进入 window，写进 summary sheet
 * - E4: 预览行 PII 脱敏
 * - E5: Trust Pipeline 关闭时不产生卡片
 *
 * 测试约束：独立临时目录，不依赖网络与真实 LLM。
 */

import { describe, it, expect, afterEach, vi } from "vitest";
import * as XLSX from "xlsx";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { loadConfig, toSecurityConfig } from "../config.js";
import { SecurityChecker } from "../security.js";
import { DuckDBEngine } from "../engine/duckdb.js";
import { createExportResultTool } from "../tools/export-result.js";
import type { ToolContext } from "../tools/tool-context.js";
import type { AnswerCard } from "../trust/answer-card.js";

let engine: DuckDBEngine | null = null;
let tmpDir: string | null = null;

function makeIsolatedConfig(dir: string) {
  return loadConfig({
    cwd: dir,
    allowedPaths: [dir],
    autoConfirmWrite: true,
    dbPath: join(dir, ".pi-data-agent", "session.duckdb"),
    projectConfigDir: join(dir, ".pi-data-agent"),
    outputDir: join(dir, ".pi-data-agent", "output"),
    uploadsDir: join(dir, ".pi-data-agent", "uploads"),
  });
}

async function setup() {
  tmpDir = mkdtempSync(join(tmpdir(), "pi-export-card-test-"));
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
  vi.unstubAllEnvs();
  if (engine) {
    await engine.close();
    engine = null;
  }
  if (tmpDir && existsSync(tmpDir)) {
    rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = null;
  }
});

const PLAIN_SQL = "SELECT 1 AS id, 'apple' AS fruit UNION ALL SELECT 2, 'banana'";
const WINDOW_SQL = "SELECT 1 AS id WHERE '2026-03-01' < '2026-04-01'";

async function runExport(
  tool: ReturnType<typeof createExportResultTool>,
  dir: string,
  args: Record<string, unknown>,
) {
  const result = await tool.execute("t", args, undefined, undefined, { ui: null, cwd: dir } as never);
  const details = result.details as Record<string, unknown>;
  return { result, details, card: details.answerCard as AnswerCard | undefined };
}

describe("export_result 答案卡（AC-2）", () => {
  it("E1: xlsx 导出回传 answerCard", async () => {
    const { tool, dir } = await setup();
    const outPath = join(dir, "e1.xlsx");

    const { details, card } = await runExport(tool, dir, {
      sql: PLAIN_SQL,
      format: "xlsx",
      output_path: outPath,
    });

    expect(details.error).toBeUndefined();
    expect(card).toBeDefined();
    expect(card!.outlet).toBe("export_result");
    expect(card!.sql).toContain("apple");
    expect(card!.artifact).toEqual({ kind: "file", path: outPath });
    expect(card!.provenanceId).toBe(details.provenanceId);
    // 临时目录没有已验证/默认口径 → 诚实兜底为模型口径，不编名字
    expect(card!.caliber.kind).toBe("model");
    expect(card!.rowCount).toBe(2);
    // 单列筛选不了 headline（两列），但预览行在
    expect(card!.rows).toHaveLength(2);
  });

  it("E2: 流式导出（csv）也有卡片，但没有预览行", async () => {
    const { tool, dir } = await setup();
    const outPath = join(dir, "e2.csv");

    const { details, card } = await runExport(tool, dir, {
      sql: PLAIN_SQL,
      format: "csv",
      output_path: outPath,
    });

    expect(details.format).toBe("csv");
    expect(card).toBeDefined();
    expect(card!.outlet).toBe("export_result");
    // COPY TO 拿不到结果集 → 不写预览、不写样本量以外的猜测
    expect(card!.rows).toBeUndefined();
    expect(card!.rowCount).toBe(0);
    expect(card!.caliber.kind).toBe("model");
  });

  it("E3: 日期字面量进入 window，并写进 summary sheet", async () => {
    const { tool, dir } = await setup();
    const outPath = join(dir, "e3.xlsx");

    const { card } = await runExport(tool, dir, {
      sql: WINDOW_SQL,
      format: "xlsx",
      output_path: outPath,
    });

    expect(card!.window?.start).toBe("2026-03-01");
    expect(card!.window?.end).toBe("2026-04-01");

    const wb = XLSX.read(readFileSync(outPath), { type: "buffer" });
    const summary = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets["summary"], { header: 1 });
    expect(summary).toEqual(expect.arrayContaining([["caliber_kind", "model"]]));
    expect(summary).toEqual(expect.arrayContaining([["window_start", "2026-03-01"]]));
    expect(summary).toEqual(expect.arrayContaining([["window_end", "2026-04-01"]]));
    expect(summary).toEqual(expect.arrayContaining([["checks_status", "pass"]]));
  });

  it("E4: 预览行 PII 脱敏", async () => {
    const { tool, dir } = await setup();
    const outPath = join(dir, "e4.xlsx");

    const { card } = await runExport(tool, dir, {
      sql: "SELECT 'alice@example.com' AS email, 1 AS n",
      format: "xlsx",
      output_path: outPath,
    });

    const cell = String(card!.rows![0][0]);
    expect(cell).not.toContain("alice@example.com");
    expect(cell).toContain("***");
  });

  it("E5: Trust Pipeline 关闭 → 不产生卡片", async () => {
    vi.stubEnv("PI_DATA_AGENT_TRUST_PIPELINE", "off");
    const { tool, dir } = await setup();
    const outPath = join(dir, "e5.xlsx");

    const { details, card } = await runExport(tool, dir, {
      sql: PLAIN_SQL,
      format: "xlsx",
      output_path: outPath,
    });

    expect(details.outputPath).toBe(outPath);
    expect(card).toBeUndefined();
    expect(details.provenanceId).toBeUndefined();
  });
});
