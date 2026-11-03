/**
 * v0.22 R-3 — 维度贡献度归因：golden 数值 + 边界 + 模板集成
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  computeDimensionAttribution,
  validateAttributionDimensionParams,
  computeTwoFactorAttribution,
  computeLmdiAttribution,
  validateAttributionLmdiParams,
} from "../analysis/attribution.js";
import { TemplateParamError } from "../analysis/pm-templates.js";
import { DuckDBEngine } from "../engine/duckdb.js";
import { loadConfig, toSecurityConfig } from "../config.js";
import { SecurityChecker } from "../security.js";
import { PersistenceManager } from "../persistence.js";
import { DataDictionaryManager } from "../hooks/data-dictionary.js";
import { QueryMemoryManager } from "../hooks/query-memory.js";
import { VerifiedQueriesManager } from "../hooks/verified-queries.js";
import { createRunAnalysisTemplateTool } from "../tools/run-analysis-template.js";
import { ProvenanceStore } from "../trust/index.js";
import type { ToolContext } from "../tools/tool-context.js";

describe("R-3 维度贡献度 golden", () => {
  const previous = [
    { factor: "A", value: 100 },
    { factor: "B", value: 50 },
    { factor: "C", value: 10 },
  ];
  const current = [
    { factor: "A", value: 160 },
    { factor: "B", value: 30 },
    { factor: "D", value: 20 },
  ];

  it("贡献值/占比/新增/消失精确匹配", () => {
    const r = computeDimensionAttribution(current, previous);
    expect(r.currentTotal).toBe(210);
    expect(r.previousTotal).toBe(160);
    expect(r.delta).toBe(50);

    const byFactor = new Map(r.contributions.map((c) => [c.factor, c]));
    expect(byFactor.get("A")!.delta).toBe(60);
    expect(byFactor.get("A")!.share).toBeCloseTo(1.2, 10);
    expect(byFactor.get("B")!.delta).toBe(-20);
    expect(byFactor.get("B")!.share).toBeCloseTo(-0.4, 10);
    expect(byFactor.get("C")!.delta).toBe(-10);
    expect(byFactor.get("C")!.note).toBe("disappeared");
    expect(byFactor.get("D")!.delta).toBe(20);
    expect(byFactor.get("D")!.note).toBe("new");

    // Σ contributions = ΔM
    expect(r.contributions.reduce((sum, c) => sum + c.delta, 0)).toBe(50);
    // 按 |delta| 降序，A 第一
    expect(r.contributions[0].factor).toBe("A");
  });

  it("ΔM=0 时不给 share；Top N 之外合并为 other 且总和不变", () => {
    const zero = computeDimensionAttribution(
      [{ factor: "A", value: 10 }],
      [{ factor: "A", value: 10 }],
    );
    expect(zero.delta).toBe(0);
    expect(zero.contributions[0].share).toBeUndefined();

    const top = computeDimensionAttribution(current, previous, { topN: 2 });
    expect(top.contributions).toHaveLength(2);
    expect(top.other).toBeDefined();
    expect(top.other!.delta).toBe(10); // D +20, C -10
    expect(top.other!.share).toBeCloseTo(0.2, 10);
    expect(top.contributions.reduce((sum, c) => sum + c.delta, 0) + top.other!.delta).toBe(50);
  });

  it("参数校验：非聚合表达式/分号注入/非法日期被拒", () => {
    const base = {
      metric_sql: "SUM(amount)",
      dimension: "product",
      time_column: "order_date",
      current_start: "2026-02-01",
      current_end: "2026-02-28",
      previous_start: "2026-01-01",
      previous_end: "2026-01-31",
    };
    expect(() => validateAttributionDimensionParams(base)).not.toThrow();
    expect(() => validateAttributionDimensionParams({ ...base, metric_sql: "amount" })).toThrow(TemplateParamError);
    expect(() => validateAttributionDimensionParams({ ...base, metric_sql: "SUM(amount); DROP TABLE x" })).toThrow(TemplateParamError);
    expect(() => validateAttributionDimensionParams({ ...base, where: "x = 1; DROP TABLE y" })).toThrow(TemplateParamError);
    expect(() => validateAttributionDimensionParams({ ...base, current_start: "2026-02-30" })).toThrow(TemplateParamError);
  });
});

describe("R-4 双因素拆解 golden", () => {
  it("分子/分母效应之和严格等于 ΔR", () => {
    const r = computeTwoFactorAttribution(
      { n: 120, d: 1500 },
      { n: 100, d: 1000 },
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;

    expect(r.previous.rate).toBeCloseTo(0.1, 12);
    expect(r.current.rate).toBeCloseTo(0.08, 12);
    expect(r.delta).toBeCloseTo(-0.02, 12);

    const num = r.contributions.find((c) => c.factor.includes("分子"))!;
    const den = r.contributions.find((c) => c.factor.includes("分母"))!;
    expect(num.delta).toBeCloseTo(20 / 1500, 12); // 0.013333...
    expect(den.delta).toBeCloseTo(100 * (1 / 1500 - 1 / 1000), 12);
    expect(num.delta + den.delta).toBeCloseTo(r.delta, 12);
  });

  it("分母为 0 → fail-closed", () => {
    const r = computeTwoFactorAttribution({ n: 10, d: 0 }, { n: 5, d: 10 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("分母为 0");
  });
});

describe("R-5 LMDI golden", () => {
  const factors = [
    { name: "A", sql: "SUM(a)" },
    { name: "B", sql: "SUM(b)" },
    { name: "C", sql: "SUM(c)" },
  ];

  it("三因子贡献之和等于 ΔV", () => {
    const r = computeLmdiAttribution(
      { f0: 3, f1: 4, f2: 5 },
      { f0: 2, f1: 3, f2: 4 },
      factors,
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;

    expect(r.previous.value).toBe(24);
    expect(r.current.value).toBe(60);
    expect(r.delta).toBe(36);
    expect(r.contributions.reduce((sum, c) => sum + c.delta, 0)).toBeCloseTo(36, 8);
    expect(r.contributions[0].delta).toBeCloseTo(15.93, 1);
    expect(r.contributions[2].delta).toBeCloseTo(8.77, 1);
  });

  it("任一因子 ≤0 → unsupported（不用 epsilon）", () => {
    const r = computeLmdiAttribution(
      { f0: 0, f1: 4, f2: 5 },
      { f0: 2, f1: 3, f2: 4 },
      factors,
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toContain("≤0");
      expect(r.reason).toContain("fail-closed");
    }
  });

  it("因子校验：重复名/非聚合表达式被拒", () => {
    const base = {
      time_column: "metric_date",
      current_start: "2026-02-01",
      current_end: "2026-02-28",
      previous_start: "2026-01-01",
      previous_end: "2026-01-31",
      factors,
    };
    expect(() => validateAttributionLmdiParams(base)).not.toThrow();
    expect(() =>
      validateAttributionLmdiParams({
        ...base,
        factors: [{ name: "A", sql: "SUM(a)" }, { name: "A", sql: "SUM(b)" }],
      }),
    ).toThrow(TemplateParamError);
    expect(() =>
      validateAttributionLmdiParams({
        ...base,
        factors: [{ name: "A", sql: "a" }],
      }),
    ).toThrow(TemplateParamError);
  });
});

describe("R-3 attribution_dimension 模板集成", () => {
  let dir: string;
  let engine: DuckDBEngine;
  let toolContext: ToolContext;

  const mockCtx = { ui: null, sessionManager: { getBranch: () => [], appendEntry: () => {} } } as never;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "v022-attr-"));
    const config = loadConfig({ cwd: dir, allowedPaths: [dir], autoConfirmWrite: true });
    const persistence = new PersistenceManager(config.globalConfigDir, config.projectConfigDir);
    engine = new DuckDBEngine({
      dbPath: config.dbPath,
      previewLimit: config.previewLimit,
      outputDir: config.outputDir,
    });
    await engine.init();
    await engine.exec(`
      CREATE TABLE attribution_orders (product VARCHAR, amount DOUBLE, order_date DATE)
    `);
    await engine.exec(`
      INSERT INTO attribution_orders VALUES
        ('A',100,'2026-01-10'),('B',50,'2026-01-11'),('C',10,'2026-01-12'),
        ('A',160,'2026-02-10'),('B',30,'2026-02-11'),('D',20,'2026-02-12')
    `);
    await engine.exec("CREATE TABLE ratio_metrics (visitors INTEGER, orders INTEGER, metric_date DATE)");
    await engine.exec("INSERT INTO ratio_metrics VALUES (1000,100,'2026-01-10'),(1500,120,'2026-02-10')");
    await engine.exec("CREATE TABLE lmdi_metrics (a DOUBLE, b DOUBLE, c DOUBLE, metric_date DATE)");
    await engine.exec("INSERT INTO lmdi_metrics VALUES (2,3,4,'2026-01-10'),(3,4,5,'2026-02-10')");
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

  it("返回精确贡献、文本说明与 provenance", async () => {
    const tool = createRunAnalysisTemplateTool({ getRuntime: () => toolContext });
    const r = await tool.execute(
      "attr",
      {
        template: "attribution_dimension",
        table: "attribution_orders",
        user_intent: "2 月销售额比 1 月为什么涨了",
        params: {
          metric_sql: "SUM(amount)",
          dimension: "product",
          time_column: "order_date",
          current_start: "2026-02-01",
          current_end: "2026-02-28",
          previous_start: "2026-01-01",
          previous_end: "2026-01-31",
        },
      },
      undefined,
      undefined,
      mockCtx,
    );
    const details = r.details as Record<string, unknown>;
    expect(details.error).toBeUndefined();
    expect(details.template).toBe("attribution_dimension");
    expect(details.delta).toBe(50);
    expect((details.current as { total: number }).total).toBe(210);
    expect((details.previous as { total: number }).total).toBe(160);

    const contributions = details.contributions as Array<{ factor: string; delta: number; share?: number; note?: string }>;
    const byFactor = new Map(contributions.map((c) => [c.factor, c]));
    expect(byFactor.get("A")!.delta).toBe(60);
    expect(byFactor.get("D")!.note).toBe("new");
    expect(byFactor.get("C")!.note).toBe("disappeared");

    const text = (r.content[0] as { text: string }).text;
    expect(text).toContain("维度贡献度归因");
    expect(text).toContain("总变化：+50");
    expect(details.provenanceId).toMatch(/^prov-/);

    const prov = new ProvenanceStore(join(dir, ".pi-data-agent")).get(details.provenanceId as string);
    expect(prov?.executedBy).toBe("run_analysis_template");
    expect(prov?.sql).toContain("attribution_orders");
  });

  it("注入型 metric_sql 被结构化拒绝，不执行", async () => {
    const tool = createRunAnalysisTemplateTool({ getRuntime: () => toolContext });
    const r = await tool.execute(
      "attr-bad",
      {
        template: "attribution_dimension",
        table: "attribution_orders",
        user_intent: "恶意",
        params: {
          metric_sql: "SUM(amount); DROP TABLE attribution_orders",
          dimension: "product",
          time_column: "order_date",
          current_start: "2026-02-01",
          current_end: "2026-02-28",
          previous_start: "2026-01-01",
          previous_end: "2026-01-31",
        },
      },
      undefined,
      undefined,
      mockCtx,
    );
    expect((r.details as { error?: string }).error).toBe("invalid_params");
    expect(await engine.getTables()).toContain("attribution_orders");
  });

  it("attribution_two_factor 返回分子/分母效应", async () => {
    const tool = createRunAnalysisTemplateTool({ getRuntime: () => toolContext });
    const r = await tool.execute(
      "two",
      {
        template: "attribution_two_factor",
        table: "ratio_metrics",
        user_intent: "转化率为什么下降",
        params: {
          numerator_sql: "SUM(orders)",
          denominator_sql: "SUM(visitors)",
          time_column: "metric_date",
          current_start: "2026-02-01",
          current_end: "2026-02-28",
          previous_start: "2026-01-01",
          previous_end: "2026-01-31",
        },
      },
      undefined,
      undefined,
      mockCtx,
    );
    const details = r.details as Record<string, unknown>;
    expect(details.error).toBeUndefined();
    expect(details.template).toBe("attribution_two_factor");
    expect(details.delta).toBeCloseTo(-0.02, 10);
    const contributions = details.contributions as Array<{ factor: string; delta: number }>;
    expect(contributions.find((c) => c.factor.includes("分子"))!.delta).toBeCloseTo(20 / 1500, 10);
    expect(contributions.find((c) => c.factor.includes("分母"))!.delta).toBeCloseTo(
      100 * (1 / 1500 - 1 / 1000),
      10,
    );
    expect(details.provenanceId).toMatch(/^prov-/);
  });

  it("attribution_lmdi 返回三因子贡献；因子 0 时 fail-closed", async () => {
    const tool = createRunAnalysisTemplateTool({ getRuntime: () => toolContext });
    const ok = await tool.execute(
      "lmdi",
      {
        template: "attribution_lmdi",
        table: "lmdi_metrics",
        user_intent: "GMV 变化拆解",
        params: {
          factors: [
            { name: "A", sql: "SUM(a)" },
            { name: "B", sql: "SUM(b)" },
            { name: "C", sql: "SUM(c)" },
          ],
          time_column: "metric_date",
          current_start: "2026-02-01",
          current_end: "2026-02-28",
          previous_start: "2026-01-01",
          previous_end: "2026-01-31",
        },
      },
      undefined,
      undefined,
      mockCtx,
    );
    const details = ok.details as Record<string, unknown>;
    expect(details.error).toBeUndefined();
    expect(details.supported).toBe(true);
    expect(details.delta).toBe(36);
    const contributions = details.contributions as Array<{ delta: number }>;
    expect(contributions.reduce((sum, c) => sum + c.delta, 0)).toBeCloseTo(36, 8);

    await engine.exec("UPDATE lmdi_metrics SET a = 0 WHERE metric_date = DATE '2026-02-10'");
    const unsupported = await tool.execute(
      "lmdi-zero",
      {
        template: "attribution_lmdi",
        table: "lmdi_metrics",
        user_intent: "GMV 变化拆解",
        params: {
          factors: [
            { name: "A", sql: "SUM(a)" },
            { name: "B", sql: "SUM(b)" },
            { name: "C", sql: "SUM(c)" },
          ],
          time_column: "metric_date",
          current_start: "2026-02-01",
          current_end: "2026-02-28",
          previous_start: "2026-01-01",
          previous_end: "2026-01-31",
        },
      },
      undefined,
      undefined,
      mockCtx,
    );
    const uDetails = unsupported.details as Record<string, unknown>;
    expect(uDetails.supported).toBe(false);
    expect(String(uDetails.reason)).toContain("fail-closed");
    expect((unsupported.content[0] as { text: string }).text).toContain("LMDI 不可用");
  });
});
