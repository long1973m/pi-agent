/**
 * v0.25 — 注入文本基线快照（替代 characterization test）
 *
 * 背景：P0-4 阶段这里曾保留一份 v0.23 `before_agent_start` 的逐字副本
 * （`legacyAssemble`），用 8 组 fixture 断言「重构前后逐字相同」。那份副本随
 * v0.25 发布删除（执行说明 §7.1 / §9），改由本文件的快照承担同样的守卫作用：
 *
 * - 快照是在「已证明与 v0.23 逐字一致」的那次运行上生成的，因此它冻结的
 *   就是 v0.23 的注入文本。
 * - 以后任何对提示词文案、顺序、预算的改动都会让快照失配——那正是需要人工
 *   确认的地方（`npx vitest -u` 只应在本意修改提示词时执行）。
 *
 * 8 组 fixture 对应执行说明 §7.1 的表：无表 / 有表无卡片 / 有卡片标签 /
 * 表多到折叠 / pinned+指标 / 查询记忆 / 口径 / 全空。
 */

import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import type { BuildSystemPromptOptions, ToolInfo } from "@earendil-works/pi-coding-agent";

import { assemblePromptContext } from "../prompt/assemble.js";
import type { PromptRuntime } from "../prompt/assemble.js";

const tmpDirs: string[] = [];

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeDirs(): { root: string; projectConfigDir: string } {
  const root = mkdtempSync(join(tmpdir(), "pi-prompt-baseline-"));
  tmpDirs.push(root);
  const projectConfigDir = join(root, ".pi-data-agent");
  mkdirSync(projectConfigDir, { recursive: true });
  return { root, projectConfigDir };
}

function writeMetrics(projectConfigDir: string, metrics: unknown[]): void {
  writeFileSync(
    join(projectConfigDir, "metrics.json"),
    JSON.stringify({ data: metrics, revision: 1, updatedAt: new Date().toISOString() }, null, 2),
    "utf-8",
  );
}

interface FakeOptions {
  tables?: Array<{ name: string; rowCount: number; columnCount: number }>;
  cards?: Array<{ tableName: string; summary?: string; tags?: string[]; stale?: boolean }>;
  pinned?: Array<{ naturalLanguageQuery: string; sql: string }>;
  metricsFile?: unknown[];
  memoryText?: string;
  calibers?: Array<{ question: string; definition: string; appliedAssumption: string; confirmedAt: string }>;
  verified?: Array<{ question: string; note?: string; verifiedAt: string }>;
  dictionaries?: Array<{ tableName: string }>;
  withEngine?: boolean;
}

function makeRuntime(projectConfigDir: string, opts: FakeOptions): PromptRuntime {
  const tables = opts.tables ?? [];
  if (opts.metricsFile) writeMetrics(projectConfigDir, opts.metricsFile);

  const engine =
    opts.withEngine === false
      ? null
      : {
          getTables: async () => tables.map((t) => t.name),
          getTableOverview: async (name: string) => {
            const found = tables.find((t) => t.name === name);
            if (!found) throw new Error(`missing ${name}`);
            return found;
          },
        };

  return {
    config: { projectConfigDir, cwd: projectConfigDir } as unknown as PromptRuntime["config"],
    engine,
    queryMemory: {
      getPinnedEntries: () => opts.pinned ?? [],
      generatePromptInjection: () => opts.memoryText ?? "",
      setDatasetFingerprint: () => {},
    },
    persistence: { getRecentCalibers: () => opts.calibers ?? [] },
    verifiedQueries: { getTop: () => opts.verified ?? [] },
    tableCards: { list: () => ({ cards: opts.cards ?? [], revision: 0 }) },
    dataDictionary: {
      getAllDictionaries: () => opts.dictionaries ?? [],
      computeFingerprint: async () => "fp-1",
    },
  } as unknown as PromptRuntime;
}

function makePi(toolNames: string[]): {
  pi: { getAllTools(): ToolInfo[]; getActiveTools(): string[] };
  options: BuildSystemPromptOptions;
} {
  const tools = toolNames.map((name) => ({
    name,
    description: `${name} 的说明\n第二行不展示`,
    parameters: {},
    sourceInfo: { source: "extension" },
  })) as unknown as ToolInfo[];
  return {
    pi: { getAllTools: () => tools, getActiveTools: () => toolNames.slice(0, 3) },
    options: {
      cwd: "/tmp",
      selectedTools: toolNames.slice(0, 2),
      skills: [
        {
          name: "data-cleaning",
          description: "数据清洗",
          filePath: "/pkg/skills/data-cleaning/SKILL.md",
          baseDir: "/pkg/skills/data-cleaning",
          sourceInfo: { source: "package" },
          disableModelInvocation: false,
        },
      ],
    } as unknown as BuildSystemPromptOptions,
  };
}

interface Fixture {
  name: string;
  opts: FakeOptions;
  systemPrompt: string;
}

function buildFixtures(): Fixture[] {
  return [
    { name: "1 无数据表（无引擎）", opts: { withEngine: false }, systemPrompt: "BASE" },
    { name: "2 有表、无卡片", opts: { tables: [{ name: "orders", rowCount: 10, columnCount: 3 }] }, systemPrompt: "BASE" },
    {
      name: "3 有表 + 卡片 + 标签",
      opts: {
        tables: [
          { name: "orders", rowCount: 10, columnCount: 3 },
          { name: "users", rowCount: 20, columnCount: 4 },
        ],
        cards: [{ tableName: "orders", summary: "订单主表", tags: ["订单", "交易"] }],
      },
      systemPrompt: "BASE",
    },
    {
      name: "4 表多到折叠",
      opts: {
        tables: Array.from({ length: 40 }, (_, i) => ({ name: `t_${i}`, rowCount: i, columnCount: 5 })),
        cards: Array.from({ length: 40 }, (_, i) => ({
          tableName: `t_${i}`,
          summary: "长摘要".repeat(30),
          tags: [`分类${i % 6}`],
        })),
      },
      systemPrompt: "BASE",
    },
    {
      name: "5 有 pinned + 指标",
      opts: {
        tables: [{ name: "orders", rowCount: 10, columnCount: 3 }],
        pinned: [{ naturalLanguageQuery: "上个月复购率", sql: "SELECT 1 FROM orders" }],
        metricsFile: [{ id: "m1", name: "复购率", definition: "窗口内 ≥2 次购买", datasets: [], status: "user-confirmed" }],
      },
      systemPrompt: "BASE",
    },
    {
      name: "6 有查询记忆（超预算截断）",
      opts: { withEngine: false, memoryText: "## Query Memory\n" + "- x".repeat(800) },
      systemPrompt: "BASE",
    },
    {
      name: "7 有确认口径 + 已验证口径",
      opts: {
        withEngine: false,
        calibers: [
          { question: "复购率怎么算", definition: "窗口法", appliedAssumption: "90 天", confirmedAt: "2026-01-01" },
          { question: "GMV 含税吗", definition: "含税", appliedAssumption: "含税", confirmedAt: "2026-02-01" },
        ],
        verified: [
          { question: "上个月 GMV", note: "已核对", verifiedAt: "2026-03-01T00:00:00.000Z" },
          { question: "活跃用户", verifiedAt: "2026-03-02T00:00:00.000Z" },
        ],
      },
      systemPrompt: "BASE",
    },
    { name: "8 全部为空，仅固定段", opts: {}, systemPrompt: "BASE" },
  ];
}

describe("v0.25 注入文本基线快照", () => {
  for (const fixture of buildFixtures()) {
    it(`fixture ${fixture.name}：完整注入文本未变`, async () => {
      const { projectConfigDir } = makeDirs();
      const runtime = makeRuntime(projectConfigDir, { ...fixture.opts });
      const { pi, options } = makePi(["load_data", "query_data", "describe_data"]);

      const assembled = await assemblePromptContext({
        runtime,
        pi,
        systemPrompt: fixture.systemPrompt,
        systemPromptOptions: options,
        mode: "runtime",
      });

      expect(assembled.rendered).toMatchSnapshot();
      // 结构不变量：段顺序固定，extensionText 就是各段拼接
      // （v0.32 CT-1 起为十段；P-10 无上下文时为空串，不影响 rendered）
      expect(assembled.sections.map((s) => s.id)).toEqual([
        "P-01", "P-02", "P-03", "P-04", "P-05", "P-06", "P-07", "P-08", "P-09", "P-10",
      ]);
      expect(assembled.sections.map((s) => s.text).join("")).toBe(assembled.extensionText);
      expect(assembled.rendered).toBe(fixture.systemPrompt + assembled.extensionText);
    });
  }

  it("estimated 模式：systemPrompt 为空，注入文本与 runtime 相同", async () => {
    const { projectConfigDir } = makeDirs();
    const runtime = makeRuntime(projectConfigDir, {});
    const { pi } = makePi(["load_data"]);

    const assembled = await assemblePromptContext({ runtime, pi, systemPrompt: "", mode: "estimated" });
    expect(assembled.rendered).toMatchSnapshot();
    expect(assembled.rendered).toBe(assembled.extensionText);
  });

  it("tools / skills 投影：active 按 selectedTools，requires 来自 SKILL.md", async () => {
    const { projectConfigDir } = makeDirs();
    const runtime = makeRuntime(projectConfigDir, {});
    const { pi, options } = makePi(["load_data", "query_data", "describe_data"]);

    const assembled = await assemblePromptContext({
      runtime,
      pi,
      systemPrompt: "BASE",
      systemPromptOptions: options,
      mode: "runtime",
    });

    expect(assembled.tools.map((t) => t.name)).toEqual(["load_data", "query_data", "describe_data"]);
    expect(assembled.tools[0].active).toBe(true);
    expect(assembled.tools[2].active).toBe(false);
    expect(assembled.tools[0].description).not.toContain("\n");

    const cleaning = assembled.skills.find((s) => s.name === "data-cleaning");
    expect(cleaning?.requires).toEqual(["describe_data", "query_data", "transform_data", "ask_clarification"]);
    expect(cleaning?.bodyLines).toBeGreaterThan(0);
  });

  it("未选 selectedTools 时回落 getActiveTools()", async () => {
    const { projectConfigDir } = makeDirs();
    const runtime = makeRuntime(projectConfigDir, {});
    const { pi } = makePi(["load_data", "query_data", "describe_data"]);

    const assembled = await assemblePromptContext({ runtime, pi, systemPrompt: "BASE", mode: "runtime" });
    expect(assembled.tools.map((t) => t.active)).toEqual([true, true, true]);
  });
});
