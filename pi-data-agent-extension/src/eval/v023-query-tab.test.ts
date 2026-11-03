/**
 * v0.23 W-2 — 查询 Tab 后端支撑回归
 *
 * - 存为已验证口径（VerifiedQueryStore.create）：只读校验、幂等、容量
 * - 固定到看板（ExploreService.addCard）：走 validateCard、上限、失败不落盘
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DuckDBEngine } from "../engine/duckdb.js";
import { loadConfig } from "../config.js";
import { VerifiedQueryStore } from "../dashboard/services/verified-query-store.js";
import { DashboardStore } from "../exploration/store.js";
import { ExploreService, ExploreError } from "../exploration/service.js";
import type { DashboardCard } from "../exploration/types.js";

let dir: string;
let projectDir: string;
let engine: DuckDBEngine;
let service: ExploreService;

const VALID_SQL = "SELECT region, SUM(amount) AS total FROM sales GROUP BY region";

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "v023-querytab-"));
  const config = loadConfig({ cwd: dir, allowedPaths: [dir] });
  projectDir = config.projectConfigDir;
  engine = new DuckDBEngine({
    dbPath: config.dbPath,
    previewLimit: config.previewLimit,
    outputDir: config.outputDir,
  });
  await engine.init();
  await engine.exec("CREATE TABLE sales (region VARCHAR, amount DOUBLE)");
  await engine.exec("INSERT INTO sales VALUES ('北京', 10), ('北京', 20), ('上海', 5)");

  service = new ExploreService({ projectDir, cwd: dir });
});

afterAll(async () => {
  try {
    await engine.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function seedDashboard(cards: DashboardCard[] = []): void {
  new DashboardStore(projectDir).write({
    generatedAt: "2026-01-01",
    status: "ready",
    fingerprint: "fp",
    cards,
    rejected: [],
  });
}

describe("W-2 存为已验证口径", () => {
  it("只读 SQL 入库，带数据集与指纹", () => {
    const store = new VerifiedQueryStore(projectDir);
    const result = store.create({
      question: "各区域销售额",
      sql: VALID_SQL,
      schemaFingerprint: "fp-1",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.updated).toBe(false);

    const entries = store.list();
    const entry = entries.find((item) => item.id === result.id);
    expect(entry?.question).toBe("各区域销售额");
    expect(entry?.datasets).toEqual(["sales"]);
    expect(entry?.schemaFingerprint).toBe("fp-1");
    expect(entry?.verifiedBy).toBe("dashboard");
    expect(entry?.enabled).toBe(true);
  });

  it("同一 SQL 重复入库是更新而非新增", () => {
    const store = new VerifiedQueryStore(projectDir);
    const before = store.list().length;
    const result = store.create({ question: "各区域销售额（更新）", sql: VALID_SQL });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.updated).toBe(true);
    expect(store.list().length).toBe(before);

    const entry = store.list().find((item) => item.id === result.id);
    expect(entry?.question).toBe("各区域销售额（更新）");
    expect(entry?.questionVariants).toContain("各区域销售额");
  });

  it("非只读 SQL 被拒绝", () => {
    const store = new VerifiedQueryStore(projectDir);
    const before = store.list().length;
    const result = store.create({ question: "删表", sql: "DROP TABLE sales" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("只读");
    expect(store.list().length).toBe(before);
  });

  it("空 question 被拒绝", () => {
    const store = new VerifiedQueryStore(projectDir);
    const result = store.create({ question: "  ", sql: VALID_SQL });
    expect(result.ok).toBe(false);
  });

  it("超过容量上限时拒绝新条目", () => {
    const store = new VerifiedQueryStore(projectDir);
    const result = store.create({ question: "新口径", sql: "SELECT 42 AS answer" }, 1);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("上限");
  });
});

describe("W-2 固定到看板", () => {
  it("合法 SQL 追加一张卡片并递增 revision", async () => {
    seedDashboard([]);
    const view = await service.addCard(engine, {
      title: "区域销售额",
      type: "table",
      sql: VALID_SQL,
    });
    expect(view.cards).toHaveLength(1);
    expect(view.revision).toBeGreaterThan(0);
    expect(view.cards[0].title).toBe("区域销售额");
    expect(view.cards[0].type).toBe("table");
    expect(view.cards[0].rationale).toBe("从查询 Tab 固定");

    const stored = new DashboardStore(projectDir).read();
    expect(stored?.payload.cards).toHaveLength(1);
  });

  it("KPI 卡片可指定指标列 y", async () => {
    seedDashboard([]);
    const view = await service.addCard(engine, {
      title: "北京销售额",
      type: "kpi",
      sql: "SELECT region, SUM(amount) AS total FROM sales GROUP BY region HAVING region = '北京'",
      y: "total",
    });
    expect(view.cards[0].type).toBe("kpi");
    expect(view.cards[0].y).toBe("total");
  });

  it("引用不存在的表被拒绝，看板不变", async () => {
    seedDashboard([]);
    await expect(
      service.addCard(engine, {
        title: "坏卡片",
        type: "table",
        sql: "SELECT * FROM no_such_table",
      }),
    ).rejects.toBeInstanceOf(ExploreError);
    expect(new DashboardStore(projectDir).read()?.payload.cards).toHaveLength(0);
  });

  it("写 SQL 被安全层拒绝", async () => {
    seedDashboard([]);
    await expect(
      service.addCard(engine, {
        title: "写操作",
        type: "table",
        sql: "DELETE FROM sales",
      }),
    ).rejects.toBeInstanceOf(ExploreError);
    expect(new DashboardStore(projectDir).read()?.payload.cards).toHaveLength(0);
  });

  it("卡片已达上限时拒绝新增", async () => {
    const cards: DashboardCard[] = Array.from({ length: 8 }, (_, index) => ({
      id: `card_seed_${index}`,
      title: `卡片 ${index}`,
      rationale: "seed",
      type: "table",
      sql: "SELECT 1",
      limit: 100,
      updatedAt: "2026-01-01",
    }));
    seedDashboard(cards);
    await expect(
      service.addCard(engine, { title: "第 9 张", type: "table", sql: VALID_SQL }),
    ).rejects.toMatchObject({ code: "CARD_LIMIT_REACHED" });
  });
});
