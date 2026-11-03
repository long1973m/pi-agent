/**
 * v0.21 M3 Step 2 集成：同一道口径题在 query_data / export_result / visualize 三出口一致
 *
 * 核心断言：
 * - 三出口都复用同一条已验证口径 SQL（sql / sqlHash 相同）
 * - 三出口写出的 provenance 都指向同一 caliber
 * - query_data 文本、导出 CSV、图表数据 CSV 中的数值一致
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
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
import { createQueryDataTool } from "../tools/query-data.js";
import { createExportResultTool } from "../tools/export-result.js";
import { createVisualizeTool } from "../tools/visualize.js";
import type { ToolContext } from "../tools/tool-context.js";

let tmp: string;
let engine: DuckDBEngine;
let toolContext: ToolContext;
let verifiedQueries: VerifiedQueriesManager;

const mockCtx = { ui: null, sessionManager: { getBranch: () => [], appendEntry: () => {} } } as never;

/** 从单列 CSV 中取第一条数据行的数值 */
function readSingleValueCsv(path: string): number {
  const lines = readFileSync(path, "utf-8").trim().split(/\r?\n/);
  expect(lines.length).toBeGreaterThanOrEqual(2);
  return Number(lines[1].split(",")[0]);
}

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "v021-m3-cross-"));
  const config = loadConfig({
    cwd: tmp,
    allowedPaths: [tmp],
    autoConfirmWrite: true,
  });
  const persistence = new PersistenceManager(config.globalConfigDir, config.projectConfigDir);
  engine = new DuckDBEngine({
    dbPath: config.dbPath,
    previewLimit: config.previewLimit,
    outputDir: config.outputDir,
  });
  await engine.init();
  await engine.exec("CREATE TABLE orders (order_id INTEGER, amount DECIMAL(10,2))");
  await engine.exec("INSERT INTO orders VALUES (1, 10.0), (2, 20.0), (3, 30.0)");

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
});

afterAll(async () => {
  try {
    await engine.close();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

describe("M3 三出口一致性", () => {
  it("query_data / export_result / visualize 复用同一已验证口径且数值一致", async () => {
    const question = "订单总额是多少";
    const verifiedSql = "SELECT SUM(amount) AS total FROM orders";
    const submittedSql = "SELECT SUM(amount) * 2 AS total FROM orders";

    const confirmed = verifiedQueries.confirm({
      question,
      sql: verifiedSql,
      datasets: ["orders"],
    });
    expect(confirmed.ok).toBe(true);

    // 1) 对话出口
    const queryTool = createQueryDataTool({ getRuntime: () => toolContext });
    const qr = await queryTool.execute(
      "q",
      { sql: submittedSql, user_intent: question },
      undefined,
      undefined,
      mockCtx,
    );
    const qDetails = qr.details as Record<string, unknown>;
    const qText = (qr.content[0] as { text: string }).text;
    expect((qDetails.verified as { reused?: boolean }).reused).toBe(true);
    expect(qDetails.provenanceId).toMatch(/^prov-/);
    expect(qText).toContain("60");

    // 2) 导出出口
    const exportTool = createExportResultTool({ getRuntime: () => toolContext });
    const csvPath = join(tmp, "orders-total.csv");
    const er = await exportTool.execute(
      "e",
      {
        sql: submittedSql,
        user_intent: question,
        format: "csv",
        output_path: csvPath,
      },
      undefined,
      undefined,
      mockCtx,
    );
    const eDetails = er.details as Record<string, unknown>;
    expect(eDetails.provenanceId).toMatch(/^prov-/);
    expect(existsSync(csvPath)).toBe(true);
    const exportedValue = readSingleValueCsv(csvPath);
    expect(exportedValue).toBe(60);

    // CSV sidecar
    const sidecarPath = `${csvPath}.provenance.json`;
    expect(existsSync(sidecarPath)).toBe(true);
    const sidecar = JSON.parse(readFileSync(sidecarPath, "utf-8")) as {
      id: string;
      sql: string;
      calibers: Array<{ kind: string; id?: string }>;
    };
    expect(sidecar.id).toBe(eDetails.provenanceId);
    expect(sidecar.sql).toBe(verifiedSql);
    expect(sidecar.calibers[0].kind).toBe("verified");

    // 3) 图表出口（interactive 走 ECharts，不依赖 Python）
    const vizTool = createVisualizeTool({ getRuntime: () => toolContext });
    const vr = await vizTool.execute(
      "v",
      {
        sql: submittedSql,
        user_intent: question,
        chart_type: "bar",
        x_column: "total",
        interactive: true,
        output_path: join(tmp, "orders-total.html"),
      },
      undefined,
      undefined,
      mockCtx,
    );
    const vDetails = vr.details as Record<string, unknown>;
    expect(vDetails.success).toBe(true);
    expect(vDetails.provenanceId).toMatch(/^prov-/);
    const vText = (vr.content[0] as { text: string }).text;
    expect(vText).toContain("Caliber:");
    expect(vText).toContain("🔍 provenance:");
    expect(typeof vDetails.csvPath).toBe("string");
    const chartValue = readSingleValueCsv(vDetails.csvPath as string);
    expect(chartValue).toBe(60);

    // 4) provenance 一致性：同一 SQL / 同一 hash / 同一口径
    const store = new ProvenanceStore(join(tmp, ".pi-data-agent"));
    const qp = store.get(qDetails.provenanceId as string)!;
    const ep = store.get(eDetails.provenanceId as string)!;
    const vp = store.get(vDetails.provenanceId as string)!;

    expect([qp, ep, vp].map((p) => p.executedBy)).toEqual([
      "query_data",
      "export_result",
      "visualize",
    ]);
    expect(new Set([qp.sql, ep.sql, vp.sql])).toEqual(new Set([verifiedSql]));
    expect(new Set([qp.sqlHash, ep.sqlHash, vp.sqlHash]).size).toBe(1);
    for (const p of [qp, ep, vp]) {
      expect(p.calibers[0].kind).toBe("verified");
      expect(p.calibers[0].id).toBe(confirmed.ok ? confirmed.id : undefined);
    }
  });

  it("Trust 关闭时导出仍可用，但不写 sidecar/provenance", async () => {
    const previous = process.env.PI_DATA_AGENT_TRUST_PIPELINE;
    process.env.PI_DATA_AGENT_TRUST_PIPELINE = "off";
    try {
      const exportTool = createExportResultTool({ getRuntime: () => toolContext });
      const out = join(tmp, "trust-off.csv");
      const r = await exportTool.execute(
        "e2",
        { sql: "SELECT COUNT(*) AS cnt FROM orders", format: "csv", output_path: out },
        undefined,
        undefined,
        mockCtx,
      );
      const details = r.details as Record<string, unknown>;
      expect(details.provenanceId).toBeUndefined();
      expect(existsSync(out)).toBe(true);
      expect(existsSync(`${out}.provenance.json`)).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.PI_DATA_AGENT_TRUST_PIPELINE;
      else process.env.PI_DATA_AGENT_TRUST_PIPELINE = previous;
    }
  });
});
