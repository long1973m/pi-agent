/**
 * v0.25 P0-3 — 九段拼装的段级语义
 *
 * 覆盖执行说明 §7.2：chars 一致、truncated / omitted 判定、emptyReason、导航组预算。
 * 逐字一致性由 `prompt-characterization.test.ts` 负责，这里只看结构字段。
 */

import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { assemblePromptContext } from "../prompt/assemble.js";
import type { PromptRuntime } from "../prompt/assemble.js";
import { NAV_CHAR_BUDGET } from "../navigation/nav-context.js";

const tmpDirs: string[] = [];

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Options {
  tables?: Array<{ name: string; rowCount: number; columnCount: number }>;
  cards?: Array<{ tableName: string; summary?: string; tags?: string[] }>;
  pinned?: Array<{ naturalLanguageQuery: string; sql: string }>;
  metrics?: Array<{ id: string; name: string; definition: string }>;
  memoryText?: string;
  calibers?: Array<{ question: string; definition: string; appliedAssumption: string; confirmedAt: string }>;
  verified?: Array<{ question: string; note?: string; verifiedAt: string }>;
  withEngine?: boolean;
}

async function assemble(opts: Options = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi-prompt-assemble-"));
  tmpDirs.push(root);
  const projectConfigDir = join(root, ".pi-data-agent");
  mkdirSync(projectConfigDir, { recursive: true });
  if (opts.metrics) {
    writeFileSync(
      join(projectConfigDir, "metrics.json"),
      JSON.stringify({
        data: opts.metrics.map((m) => ({ ...m, datasets: [], status: "user-confirmed" })),
        revision: 1,
        updatedAt: new Date().toISOString(),
      }),
      "utf-8",
    );
  }

  const tables = opts.tables ?? [];
  const runtime: PromptRuntime = {
    config: { projectConfigDir } as PromptRuntime["config"],
    engine:
      opts.withEngine === false
        ? null
        : {
            getTables: async () => tables.map((t) => t.name),
            getTableOverview: async (name: string) => {
              const t = tables.find((x) => x.name === name);
              if (!t) throw new Error("missing");
              return t;
            },
          },
    tableCards: { list: () => ({ cards: opts.cards ?? [] }) },
    queryMemory: {
      getPinnedEntries: () => opts.pinned ?? [],
      generatePromptInjection: () => opts.memoryText ?? "",
      setDatasetFingerprint: () => {},
    },
    persistence: { getRecentCalibers: () => opts.calibers ?? [] },
    verifiedQueries: { getTop: () => opts.verified ?? [] },
    dataDictionary: { getAllDictionaries: () => [], computeFingerprint: async () => "fp" },
  };

  const assembled = await assemblePromptContext({
    runtime,
    pi: { getAllTools: () => [], getActiveTools: () => [] },
    systemPrompt: "BASE",
    mode: "runtime",
  });
  return {
    ...assembled,
    byId: new Map(assembled.sections.map((s) => [s.id, s])),
  };
}

describe("v0.25 段级字段", () => {
  it("每段 chars = text.length，tokens > 0 仅当有文本", async () => {
    const { sections } = await assemble({
      tables: [{ name: "orders", rowCount: 1, columnCount: 2 }],
      memoryText: "## Query Memory\n- a",
    });
    for (const s of sections) {
      expect(s.chars).toBe(s.text.length);
      expect(s.layer).toBe("soft");
      expect(s.editable).toBe(false);
      if (s.text.length > 0) expect(s.tokens).toBeGreaterThan(0);
      else expect(s.tokens).toBe(0);
    }
  });

  it("P-02：表多到折叠时 collapsed + truncated，items = 表数", async () => {
    const tables = Array.from({ length: 40 }, (_, i) => ({ name: `t_${i}`, rowCount: i, columnCount: 3 }));
    const cards = Array.from({ length: 40 }, (_, i) => ({
      tableName: `t_${i}`,
      summary: "长摘要".repeat(30),
      tags: [`分类${i % 6}`],
    }));
    const { byId } = await assemble({ tables, cards });
    const p02 = byId.get("P-02")!;
    expect(p02.collapsed).toBe(true);
    expect(p02.truncated).toBe(true);
    expect(p02.items).toBe(40);
    expect(p02.text).toContain("已折叠为分类标签");
  });

  it("P-03：pinned 超 10 条 → items=10, omitted=N-10, truncated", async () => {
    const pinned = Array.from({ length: 15 }, (_, i) => ({
      naturalLanguageQuery: `问题 ${i}`,
      sql: "SELECT 1 FROM orders",
    }));
    const { byId } = await assemble({
      tables: [{ name: "orders", rowCount: 1, columnCount: 2 }],
      pinned,
    });
    const p03 = byId.get("P-03")!;
    expect(p03.items).toBe(10);
    expect(p03.omitted).toBe(5);
    expect(p03.truncated).toBe(true);
    expect(p03.text.match(/^- "/gm)?.length).toBe(10);
  });

  it("P-04：指标超 20 条 → items=20, omitted=N-20, truncated", async () => {
    const metrics = Array.from({ length: 25 }, (_, i) => ({
      id: `m${i}`,
      name: `指标${i}`,
      definition: `定义 ${i}`,
    }));
    const { byId } = await assemble({
      tables: [{ name: "orders", rowCount: 1, columnCount: 2 }],
      metrics,
    });
    const p04 = byId.get("P-04")!;
    expect(p04.items).toBe(20);
    expect(p04.omitted).toBe(5);
    expect(p04.truncated).toBe(true);
    expect(p04.text).toContain("另有 5 条指标未列出");
  });

  it("P-04：指标 ≤20 条时不标记截断", async () => {
    const metrics = Array.from({ length: 3 }, (_, i) => ({
      id: `m${i}`,
      name: `指标${i}`,
      definition: `定义 ${i}`,
    }));
    const { byId } = await assemble({
      tables: [{ name: "orders", rowCount: 1, columnCount: 2 }],
      metrics,
    });
    expect(byId.get("P-04")!.truncated).toBe(false);
    expect(byId.get("P-04")!.omitted).toBe(0);
  });

  it("P-05 / P-06 / P-07：超预算 → truncated 且长度等于预算", async () => {
    const { byId } = await assemble({
      withEngine: false,
      memoryText: "x".repeat(2000),
      calibers: [
        {
          question: "很长的口径问题".repeat(20),
          definition: "很长的定义".repeat(240),
          appliedAssumption: "假设".repeat(20),
          confirmedAt: "2026-01-01",
        },
      ],
      verified: [
        {
          question: "很长的问法".repeat(20),
          note: "很长的备注".repeat(200),
          verifiedAt: "2026-03-01T00:00:00.000Z",
        },
      ],
    });
    expect(byId.get("P-05")!.truncated).toBe(true);
    expect(byId.get("P-05")!.text.length).toBe(1500);
    expect(byId.get("P-06")!.truncated).toBe(true);
    expect(byId.get("P-06")!.text.length).toBe(1200);
    expect(byId.get("P-07")!.truncated).toBe(true);
    expect(byId.get("P-07")!.text.length).toBe(1500);
  });

  it("条件不满足时填 emptyReason；固定段没有 emptyReason", async () => {
    const { byId, sections } = await assemble({ withEngine: false });
    for (const id of ["P-02", "P-03", "P-04"]) {
      expect(byId.get(id)!.text).toBe("");
      expect(byId.get(id)!.emptyReason).toBe("尚未加载数据表");
    }
    expect(byId.get("P-05")!.emptyReason).toBe("没有召回到相似查询");
    expect(byId.get("P-06")!.emptyReason).toBe("没有已确认的历史口径");
    expect(byId.get("P-07")!.emptyReason).toBe("没有已验证口径");
    for (const id of ["P-01", "P-08", "P-09"]) {
      expect(byId.get(id)!.emptyReason).toBeUndefined();
      expect(byId.get(id)!.text.length).toBeGreaterThan(0);
    }
    // v0.32 CT-1：P-10 在无上下文时是空段（带 emptyReason），所以空段数是 7
    expect(byId.get("P-10")!.text).toBe("");
    expect(byId.get("P-10")!.emptyReason).toBe("本轮尚无分析上下文");
    expect(sections.filter((s) => s.text === "")).toHaveLength(7);
  });

  it("有表但无 pinned / 指标：导航段只注入表清单", async () => {
    const { byId } = await assemble({ tables: [{ name: "orders", rowCount: 1, columnCount: 2 }] });
    expect(byId.get("P-02")!.text).toContain("orders");
    expect(byId.get("P-03")!.text).toBe("");
    expect(byId.get("P-03")!.emptyReason).toBe("没有固定或高频分析");
    expect(byId.get("P-04")!.emptyReason).toBe("没有启用的指标定义");
  });

  it("导航组预算：P-02 + P-03 + P-04 ≤ 1600", async () => {
    const tables = Array.from({ length: 40 }, (_, i) => ({ name: `t_${i}`, rowCount: i, columnCount: 3 }));
    const cards = Array.from({ length: 40 }, (_, i) => ({
      tableName: `t_${i}`,
      summary: "长摘要".repeat(30),
      tags: [`分类${i % 6}`],
    }));
    const { byId } = await assemble({
      tables,
      cards,
      pinned: Array.from({ length: 3 }, (_, i) => ({ naturalLanguageQuery: `问题 ${i}`, sql: "SELECT 1 FROM orders" })),
      metrics: Array.from({ length: 4 }, (_, i) => ({ id: `m${i}`, name: `指标${i}`, definition: "定义" })),
    });
    const navChars = byId.get("P-02")!.chars + byId.get("P-03")!.chars + byId.get("P-04")!.chars;
    expect(navChars).toBeLessThanOrEqual(NAV_CHAR_BUDGET);
  });

  it("totals 与 sections 汇总一致", async () => {
    const result = await assemble({ memoryText: "## Query Memory\n- a" });
    expect(result.totals.sections).toBe(10);
    expect(result.totals.chars).toBe(result.sections.reduce((sum, s) => sum + s.chars, 0));
    expect(result.totals.tokens).toBe(result.sections.reduce((sum, s) => sum + s.tokens, 0));
    expect(result.totals.truncatedSections).toBe(result.sections.filter((s) => s.truncated).length);
  });
});
