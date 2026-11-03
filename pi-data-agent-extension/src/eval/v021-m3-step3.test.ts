/**
 * v0.21 M3 Step 3 回归：模板 / 报告证据门 / 定时任务口径快照
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadConfig, toSecurityConfig } from "../config.js";
import { SecurityChecker } from "../security.js";
import { DuckDBEngine } from "../engine/duckdb.js";
import { PersistenceManager } from "../persistence.js";
import { DataDictionaryManager } from "../hooks/data-dictionary.js";
import { QueryMemoryManager } from "../hooks/query-memory.js";
import { VerifiedQueriesManager } from "../hooks/verified-queries.js";
import { ProvenanceStore } from "../trust/index.js";
import { renderReport } from "../report/render-report.js";
import { SchedulerTaskStore } from "../scheduler/task-store.js";
import { createRunAnalysisTemplateTool } from "../tools/run-analysis-template.js";
import { createGenerateReportTool } from "../tools/generate-report.js";
import { createScheduleReportTool } from "../tools/schedule-report.js";
import { createQueryDataTool } from "../tools/query-data.js";
import type { ToolContext } from "../tools/tool-context.js";

let tmp: string;
let engine: DuckDBEngine;
let persistence: PersistenceManager;
let toolContext: ToolContext;
let verifiedQueries: VerifiedQueriesManager;

const mockCtx = {
  ui: null,
  sessionManager: { getBranch: () => [], appendEntry: () => {} },
} as never;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "v021-m3-step3-"));
  const config = loadConfig({ cwd: tmp, allowedPaths: [tmp], autoConfirmWrite: true });
  persistence = new PersistenceManager(config.globalConfigDir, config.projectConfigDir);
  engine = new DuckDBEngine({
    dbPath: config.dbPath,
    previewLimit: config.previewLimit,
    outputDir: config.outputDir,
  });
  await engine.init();
  await engine.exec("CREATE TABLE orders (order_id INTEGER, status VARCHAR, amount DECIMAL(10,2))");
  await engine.exec("INSERT INTO orders VALUES (1, 'new', 10.0), (2, 'paid', 20.0), (3, 'paid', 30.0)");
});

beforeEach(() => {
  const config = loadConfig({ cwd: tmp, allowedPaths: [tmp], autoConfirmWrite: true });
  persistence.saveQueryMemory({ maxEntries: 10, entries: [] }, "project");
  persistence.saveVerifiedQueries([]);
  rmSync(join(tmp, ".pi-data-agent", "scheduler"), { recursive: true, force: true });
  verifiedQueries = new VerifiedQueriesManager(persistence, 200);
  toolContext = {
    engine,
    security: new SecurityChecker(toSecurityConfig(config)),
    persistence,
    cwd: tmp,
    config,
    dataDictionary: new DataDictionaryManager(persistence),
    queryMemory: new QueryMemoryManager(persistence, 10),
    verifiedQueries,
  };
  vi.unstubAllEnvs();
});

afterAll(async () => {
  try {
    await engine.close();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// 模板
// ============================================================================

describe("M3 Step 3 run_analysis_template", () => {
  it("模板结果写入 provenance 并带 caliber", async () => {
    const tool = createRunAnalysisTemplateTool({ getRuntime: () => toolContext });
    const r = await tool.execute(
      "tpl",
      {
        template: "funnel",
        table: "orders",
        user_intent: "看订单漏斗",
        params: {
          steps: [
            { label: "全部", condition: "status IS NOT NULL" },
            { label: "大额", condition: "amount >= 20" },
          ],
          user_key: "order_id",
        },
      },
      undefined,
      undefined,
      mockCtx,
    );
    const details = r.details as Record<string, unknown>;
    expect(details.error).toBeUndefined();
    expect(details.provenanceId).toMatch(/^prov-/);

    const entry = new ProvenanceStore(join(tmp, ".pi-data-agent")).get(details.provenanceId as string);
    expect(entry?.executedBy).toBe("run_analysis_template");
    expect((entry?.sql.length ?? 0)).toBeGreaterThan(0);
    expect(entry?.calibers.length).toBeGreaterThan(0);
  });
});

// ============================================================================
// 报告证据门
// ============================================================================

describe("M3 Step 3 generate_report 证据门", () => {
  it("有 provenance 的查询被标注；没 provenance 的进入证据缺口", async () => {
    // 先用 query_data 产生一条 provenance
    const queryTool = createQueryDataTool({ getRuntime: () => toolContext });
    const tracedSql = "SELECT SUM(amount) AS total FROM orders";
    const qr = await queryTool.execute(
      "q",
      { sql: tracedSql, user_intent: "订单总额" },
      undefined,
      undefined,
      mockCtx,
    );
    const provenanceId = (qr.details as { provenanceId?: string }).provenanceId!;
    expect(provenanceId).toMatch(/^prov-/);

    const reportTool = createGenerateReportTool({ getRuntime: () => toolContext });
    const rr = await reportTool.execute(
      "rep",
      {
        title: "订单分析",
        question: "订单总额和订单数",
        data_scope: { tables: ["orders"] },
        sql_queries: [
          { description: "订单总额", sql: tracedSql, result_summary: "60" },
          { description: "订单数", sql: "SELECT COUNT(*) AS cnt FROM orders", result_summary: "3" },
        ],
        output_path: join(tmp, "report.md"),
      },
      undefined,
      undefined,
      mockCtx,
    );
    const details = rr.details as Record<string, unknown>;
    expect(details.provenanceCoverage).toBeCloseTo(0.5, 5);
    expect(details.untracedQueries).toEqual(["订单数"]);

    const md = readFileSync(join(tmp, "report.md"), "utf-8");
    expect(md).toContain(`\`${provenanceId}\``);
    expect(md).toContain("证据缺口");
    expect(md).toContain("1/2");
  });

  it("全部查询可追溯时 coverage=1 且无缺口", async () => {
    const sql = "SELECT COUNT(*) AS cnt FROM orders";
    const queryTool = createQueryDataTool({ getRuntime: () => toolContext });
    await queryTool.execute("q2", { sql, user_intent: "订单数" }, undefined, undefined, mockCtx);

    const reportTool = createGenerateReportTool({ getRuntime: () => toolContext });
    const rr = await reportTool.execute(
      "rep2",
      {
        title: "订单数",
        question: "订单数",
        data_scope: { tables: ["orders"] },
        sql_queries: [{ description: "订单数", sql }],
        output_path: join(tmp, "report2.md"),
      },
      undefined,
      undefined,
      mockCtx,
    );
    const details = rr.details as Record<string, unknown>;
    expect(details.provenanceCoverage).toBe(1);
    expect(details.untracedQueries).toEqual([]);
    const md = readFileSync(join(tmp, "report2.md"), "utf-8");
    expect(md).toContain("1/1");
    expect(md).not.toContain("证据缺口");
  });
});

// ============================================================================
// 会话报告证据覆盖
// ============================================================================

describe("M3 Step 3 session report 证据覆盖", () => {
  it("渲染 provenance 覆盖面板", () => {
    const r = renderReport({
      entries: [],
      title: "会话",
      generatedAt: "2026-01-01",
      provenance: { total: 2, traced: 1, ids: ["prov-20260101-abcdef"] },
    });
    expect(r.html).toContain("证据覆盖");
    expect(r.html).toContain("1/2");
    expect(r.html).toContain("prov-20260101-abcdef");
  });
});

describe("M3 Step 3 schedule_report 口径快照与漂移", () => {
  const verifiedSql = "SELECT SUM(amount) AS total FROM orders";
  const submittedSql = "SELECT SUM(amount) * 2 AS total FROM orders";

  async function createTask() {
    const confirmed = verifiedQueries.confirm({
      question: "订单总额",
      sql: verifiedSql,
      datasets: ["orders"],
    });
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) throw new Error(confirmed.error);

    const tool = createScheduleReportTool({ getRuntime: () => toolContext });
    const r = await tool.execute(
      "s1",
      {
        action: "create",
        task_id: "daily_total",
        name: "订单总额",
        cron: "0 9 * * *",
        queries: [{ title: "总额", sql: submittedSql }],
      },
      undefined,
      undefined,
      mockCtx,
    );
    const details = r.details as Record<string, unknown>;
    expect(details.error).toBeUndefined();
    return { tool, id: confirmed.id };
  }

  it("创建任务时快照已验证口径，并存入其 SQL", async () => {
    await createTask();

    const store = new SchedulerTaskStore(join(tmp, ".pi-data-agent"));
    const task = store.get("daily_total")!;
    expect(task.caliberSnapshot).toHaveLength(1);
    expect(task.caliberSnapshot![0].kind).toBe("verified");
    expect(task.caliberSnapshot![0].caliberId).toBeTruthy();
    expect(task.queries[0].sql).toBe(verifiedSql);
  });

  it("口径未变时 run_now 成功", async () => {
    const { tool } = await createTask();
    const r = await tool.execute(
      "s2",
      { action: "run_now", task_id: "daily_total" },
      undefined,
      undefined,
      mockCtx,
    );
    const details = r.details as Record<string, unknown>;
    expect(details.ok).toBe(true);
    expect(details.error).toBeUndefined();
    expect(details.reportPath && existsSync(details.reportPath as string)).toBe(true);
  });

  it("已验证口径 SQL 被更新 → 运行前判定漂移并失败", async () => {
    const { tool, id } = await createTask();

    // 模拟口径变更：已验证条目 SQL 更新
    const updated = verifiedQueries.update(id, {
      sql: "SELECT SUM(amount) * 3 AS total FROM orders",
    });
    expect(updated.ok).toBe(true);

    const r = await tool.execute(
      "s3",
      { action: "run_now", task_id: "daily_total" },
      undefined,
      undefined,
      mockCtx,
    );
    const details = r.details as Record<string, unknown>;
    expect(details.ok).toBe(false);
    expect(String(details.error)).toContain("口径漂移");
    expect((r.content[0] as { text: string }).text).toContain("口径漂移");
    expect(details.reportPath).toBeUndefined();
  });
});
