/**
 * v0.22 R-8 — 周期对比：窗口推导、部分期护栏、模板集成
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  comparisonWindow,
  computePeriodCompare,
  validatePeriodCompareParams,
} from "../analysis/period-compare.js";
import { DuckDBEngine } from "../engine/duckdb.js";
import { loadConfig, toSecurityConfig } from "../config.js";
import { SecurityChecker } from "../security.js";
import { PersistenceManager } from "../persistence.js";
import { DataDictionaryManager } from "../hooks/data-dictionary.js";
import { QueryMemoryManager } from "../hooks/query-memory.js";
import { VerifiedQueriesManager } from "../hooks/verified-queries.js";
import { createRunAnalysisTemplateTool } from "../tools/run-analysis-template.js";
import type { ToolContext } from "../tools/tool-context.js";

describe("R-8 窗口推导与计算", () => {
  it("previous_period 取等长上一窗口", () => {
    expect(comparisonWindow("2026-02-01", "2026-02-28", "previous_period")).toEqual({
      start: "2026-01-04",
      end: "2026-01-31",
    });
  });

  it("same_period_last_year 取去年同期，2/29 回退 2/28", () => {
    expect(comparisonWindow("2026-02-01", "2026-02-28", "same_period_last_year")).toEqual({
      start: "2025-02-01",
      end: "2025-02-28",
    });
    expect(comparisonWindow("2024-02-29", "2024-02-29", "same_period_last_year")).toEqual({
      start: "2023-02-28",
      end: "2023-02-28",
    });
  });

  it("总变化/百分比/维度拆分", () => {
    const r = computePeriodCompare(
      210,
      160,
      [
        { factor: "A", value: 160 },
        { factor: "D", value: 20 },
        { factor: "B", value: 30 },
      ],
      [
        { factor: "A", value: 100 },
        { factor: "B", value: 50 },
        { factor: "C", value: 10 },
      ],
    );
    expect(r.delta).toBe(50);
    expect(r.deltaPct).toBeCloseTo(50 / 160, 12);
    const byFactor = new Map(r.breakdown!.map((b) => [b.factor, b]));
    expect(byFactor.get("A")!.delta).toBe(60);
    expect(byFactor.get("C")!.delta).toBe(-10);
    expect(byFactor.get("C")!.deltaPct).toBe(-1);
    expect(byFactor.get("D")!.deltaPct).toBeUndefined();
  });

  it("参数校验：comparison/dimension/日期", () => {
    const base = {
      metric_sql: "SUM(amount)",
      time_column: "order_date",
      current_start: "2026-02-01",
      current_end: "2026-02-28",
      comparison: "previous_period",
    };
    expect(() => validatePeriodCompareParams(base)).not.toThrow();
    expect(() => validatePeriodCompareParams({ ...base, comparison: "yoy" })).toThrow();
    expect(() => validatePeriodCompareParams({ ...base, dimension: "1bad" })).toThrow();
    expect(() => validatePeriodCompareParams({ ...base, current_start: "2026-02-30" })).toThrow();
  });
});

describe("R-8 period_compare 模板集成（部分期护栏）", () => {
  let dir: string;
  let engine: DuckDBEngine;
  let toolContext: ToolContext;

  const mockCtx = { ui: null, sessionManager: { getBranch: () => [], appendEntry: () => {} } } as never;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "v022-period-"));
    const config = loadConfig({ cwd: dir, allowedPaths: [dir], autoConfirmWrite: true });
    const persistence = new PersistenceManager(config.globalConfigDir, config.projectConfigDir);
    engine = new DuckDBEngine({
      dbPath: config.dbPath,
      previewLimit: config.previewLimit,
      outputDir: config.outputDir,
    });
    await engine.init();
    await engine.exec("CREATE TABLE period_orders (product VARCHAR, amount DOUBLE, order_date DATE)");
    await engine.exec(`
      INSERT INTO period_orders VALUES
        ('A',100,'2026-01-10'),('B',60,'2026-01-15'),('C',50,'2026-01-25'),
        ('A',160,'2026-02-10'),('D',20,'2026-02-12'),('E',0,'2026-02-20')
    `);
    toolContext = {
      engine,
      security: new SecurityChecker(toSecurityConfig(config)),
      persistence,
      cwd: dir,
      config,
      dataDictionary: new DataDictionaryManager(persistence),
      queryMemory: new QueryMemoryManager(persistence, 10),
      verifiedQueries: new VerifiedQueriesManager(persistence, 200),
    };
  });

  afterAll(async () => {
    try {
      await engine.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("当前 180 vs 上一期 210；数据截止 02-20 时给可比口径 +20", async () => {
    const tool = createRunAnalysisTemplateTool({ getRuntime: () => toolContext });
    const r = await tool.execute(
      "period",
      {
        template: "period_compare",
        table: "period_orders",
        user_intent: "2 月销售额相比 1 月怎么样",
        params: {
          metric_sql: "SUM(amount)",
          time_column: "order_date",
          current_start: "2026-02-01",
          current_end: "2026-02-28",
          comparison: "previous_period",
          dimension: "product",
        },
      },
      undefined,
      undefined,
      mockCtx,
    );
    const details = r.details as Record<string, unknown>;
    expect(details.error).toBeUndefined();
    expect(details.template).toBe("period_compare");
    expect((details.current as { value: number }).value).toBe(180);
    expect((details.previous as { value: number }).value).toBe(210);
    expect(details.delta).toBe(-30);
    expect(details.deltaPct).toBeCloseTo(-30 / 210, 10);

    const breakdown = details.breakdown as Array<{ factor: string; delta: number }>;
    expect(breakdown.find((b) => b.factor === "C")!.delta).toBe(-50);

    const partial = details.partial as Record<string, unknown>;
    expect(partial).toBeDefined();
    expect(partial.availableEnd).toBe("2026-02-20");
    expect(partial.comparableCurrent).toBe(180);
    expect(partial.comparablePrevious).toBe(160);
    expect(partial.comparableDelta).toBe(20);

    const text = (r.content[0] as { text: string }).text;
    expect(text).toContain("当前期不完整");
    expect(text).toContain("可比口径");
    expect(details.provenanceId).toMatch(/^prov-/);
  });

  it("数据完整时不出部分期警告", async () => {
    const tool = createRunAnalysisTemplateTool({ getRuntime: () => toolContext });
    const r = await tool.execute(
      "period-full",
      {
        template: "period_compare",
        table: "period_orders",
        user_intent: "2 月前 20 天对比 1 月同期",
        params: {
          metric_sql: "SUM(amount)",
          time_column: "order_date",
          current_start: "2026-02-01",
          current_end: "2026-02-20",
          comparison: "previous_period",
        },
      },
      undefined,
      undefined,
      mockCtx,
    );
    const details = r.details as Record<string, unknown>;
    expect(details.partial).toBeUndefined();
    expect((r.content[0] as { text: string }).text).not.toContain("当前期不完整");
  });
});
