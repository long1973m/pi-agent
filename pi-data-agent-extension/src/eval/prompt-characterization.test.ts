/**
 * v0.25 P0-4 — 拼装重构的逐字一致性（characterization test）
 *
 * 目的：证明 `assemblePromptContext()` 与 v0.23 `before_agent_start` 的拼接结果
 * **逐字相同**。这里保留一份旧逻辑的副本（`legacyAssemble`），8 组 fixture 覆盖
 * 空 / 有表 / 卡片 / 折叠 / pinned / 记忆 / 口径 / 全空八种形态。
 *
 * 旧逻辑来源：`git show 0613fb1:pi-data-agent-extension/src/index.ts` 的
 * `before_agent_start`（339–520 行），只做了最小 mock 适配（去掉 logger、保留副作用）。
 *
 * 这份副本在 v0.25 发布后删除，后续用快照测试替代（见执行说明 §7.1）。
 */

import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { createHash } from "node:crypto";
import type { BuildSystemPromptOptions, ToolInfo } from "@earendil-works/pi-coding-agent";

import { assemblePromptContext } from "../prompt/assemble.js";
import type { PromptRuntime } from "../prompt/assemble.js";
import {
  renderNavContext,
  truncateToBudget,
  QUERY_MEMORY_CHAR_BUDGET,
  CALIBER_CHAR_BUDGET,
  type NavCardInfo,
} from "../navigation/nav-context.js";
import { listActiveMetricDefinitions } from "../metrics/metric-definitions.js";

// ============================================================================
// v0.23 旧拼装逻辑（逐字副本）
// ============================================================================

/* eslint-disable @typescript-eslint/no-explicit-any */
async function legacyAssemble(runtime: any, event: { systemPrompt: string }): Promise<string> {
  let navContext = "";
  if (runtime?.engine) {
    const engine = runtime.engine;
    try {
      const tables = await engine.getTables();
      if (tables.length > 0) {
        const overviews = await Promise.all(
          tables.map((t: string) => engine.getTableOverview(t).catch(() => null))
        );
        const navTables = overviews
          .filter((o: any): o is NonNullable<any> => o !== null)
          .map((o: any) => ({
            name: o.name,
            rowCount: o.rowCount,
            columnCount: o.columnCount,
          }));

        const cards = new Map<string, NavCardInfo>();
        if (runtime.tableCards) {
          for (const card of runtime.tableCards.list().cards) {
            cards.set(card.tableName, { summary: card.summary, tags: card.tags, stale: card.stale });
          }
        }

        const pinned = runtime.queryMemory?.getPinnedEntries(10) ?? [];
        const metrics = runtime.config
          ? listActiveMetricDefinitions(runtime.config.projectConfigDir).map((m: any) => ({
              name: m.name,
              definition: m.definition,
              updatedAt: m.updatedAt,
            }))
          : [];

        navContext = renderNavContext({ tables: navTables, cards, pinned, metrics });
      }
    } catch {
      /* legacy 里是 logger.debug */
    }
  }

  const dd = runtime?.dataDictionary;
  const qm = runtime?.queryMemory;
  const eng = runtime?.engine;
  if (qm && dd && eng) {
    try {
      const dictionaries = dd.getAllDictionaries();
      if (dictionaries.length > 0) {
        const fingerprints = await Promise.all(
          dictionaries.map(async (d: any) => {
            const fp = await dd.computeFingerprint(d.tableName, eng);
            return `${d.tableName}:${fp}`;
          })
        );
        const globalFingerprint = createHash("md5").update(fingerprints.join("|")).digest("hex");
        qm.setDatasetFingerprint(globalFingerprint);
      }
    } catch {
      /* legacy 里是 logger.debug */
    }
  }

  let queryMemoryContext = "";
  if (runtime?.queryMemory) {
    queryMemoryContext = truncateToBudget(
      runtime.queryMemory.generatePromptInjection(),
      QUERY_MEMORY_CHAR_BUDGET,
    );
  }

  let caliberContext = "";
  if (runtime?.persistence) {
    const calibers = runtime.persistence.getRecentCalibers(10);
    if (calibers.length > 0) {
      caliberContext =
        "\n\n## User Confirmed Calibers\n\n" +
        "The user has previously confirmed the following analysis calibers. " +
        "Do NOT re-ask about these questions — apply the confirmed assumption directly.\n\n" +
        calibers
          .map((c: any) => `- **Q: ${c.question}** → ${c.definition} (${c.appliedAssumption}) [${c.confirmedAt}]`)
          .join("\n");
      caliberContext = truncateToBudget(caliberContext, CALIBER_CHAR_BUDGET);
    }
  }

  let verifiedContext = "";
  if (runtime?.verifiedQueries) {
    try {
      const top = runtime.verifiedQueries.getTop(5);
      if (top.length > 0) {
        verifiedContext =
          "\n\n## Verified Calibers (已验证口径)\n" +
          "The user has verified the following query calibers (knowledge layer):\n" +
          top
            .map((e: any) => `- **Q: ${e.question}**${e.note ? ` → ${e.note}` : ""} [${e.verifiedAt.slice(0, 10)}]`)
            .join("\n") +
          "\nRules:\n" +
          "- When a question clearly matches a verified caliber, query_data automatically executes the verified SQL and labels the result. Do NOT silently rewrite these calibers.\n" +
          "- If the user intends to CHANGE a caliber, run the corrected query with use_verified:\"off\", then call verify_query(action=update) to update the entry.\n" +
          "- When the user explicitly confirms a caliber (e.g. '就按这个口径', '记住这个口径'), call verify_query(action=confirm) ONCE to promote it into the knowledge layer.";
        verifiedContext = truncateToBudget(verifiedContext, QUERY_MEMORY_CHAR_BUDGET);
      }
    } catch {
      /* legacy 里是 logger.debug */
    }
  }

  const dictionaryStatusRules =
    "\n\n### Data Dictionary Status Weights\n"
    + "When referencing field meanings from the data dictionary, respect the following priority:\n"
    + "- [已修正] user-corrected: Highest reliability. Always use userMeaning.\n"
    + "- [已确认] user-confirmed: High reliability. Use userMeaning if available, else inferredMeaning.\n"
    + "- [AI推测] ai-guessed: Medium reliability. Can assist understanding but MUST mark as unconfirmed in outputs.\n"
    + "- [不确定] uncertain: Low reliability. MUST NOT be used as definitive business semantics. Ask user to clarify when critical.\n"
    + "- When generating formal reports (Analysis Reports), fields with unconfirmed status must be noted in the limitations section.\n";

  const sessionReportRules =
    "\n\n### Session Report Rules\n"
    + "- After completing a full analysis task (e.g., user asked a data question and you provided a complete answer with SQL + results + charts), proactively call generate_session_report to generate a visual session report.\n"
    + "- When the user explicitly says \"生成报告\" / \"给我看看结果\" / \"整理分析结果\" / \"generate report\", call generate_session_report.\n"
    + "- Do NOT call generate_session_report after every single tool call — only after a complete analysis cycle (>= 2 tool calls have been made AND the user's question has been answered).\n"
    + "- For data-specific reports (focused on a single query's results), use generate_report instead.";

  return event.systemPrompt
    + "\n\n## Pi Data Agent Extension\n\n"
    + "You are a data analysis assistant powered by DuckDB. "
    + "You can load CSV files, query data with SQL, describe datasets, transform data, export results, and list loaded datasets. "
    + "Always use the provided tools rather than writing raw SQL in responses."
    + "\n\n### Important Rules for query_data tool\n"
    + "- When calling query_data, you MUST provide both `sql` and `user_intent`.\n"
    + "- `user_intent` must be the user's original natural language question. Never leave it empty.\n"
    + "- If the user's request is open-ended (e.g., 'analyze these data', 'take a look', 'what do you see'), "
    + "DO NOT call query_data directly. Instead, call ask_clarification FIRST to clarify the analysis direction.\n"
    + "- Only call query_data when the user's intent is clear and specific."
    + "\n\n### Table Knowledge Rule\n"
    + "- Before writing SQL, if you are unsure about a table's purpose, boundaries, or field meanings, "
    + "call get_table_card with the table name FIRST. Do not guess table contents."
    + navContext
    + queryMemoryContext
    + caliberContext
    + verifiedContext
    + dictionaryStatusRules
    + sessionReportRules;
}
/* eslint-enable @typescript-eslint/no-explicit-any */

// ============================================================================
// fixture 工具
// ============================================================================

const tmpDirs: string[] = [];

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeDirs(): { root: string; projectConfigDir: string } {
  const root = mkdtempSync(join(tmpdir(), "pi-prompt-char-"));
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

function makeRuntime(projectConfigDir: string, opts: FakeOptions): {
  runtime: PromptRuntime;
  legacyRuntime: Record<string, unknown>;
} {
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

  const queryMemory = {
    getPinnedEntries: () => opts.pinned ?? [],
    generatePromptInjection: () => opts.memoryText ?? "",
    setDatasetFingerprint: () => {},
  };

  const persistence = {
    getRecentCalibers: () => opts.calibers ?? [],
  };

  const verifiedQueries = {
    getTop: () => opts.verified ?? [],
  };

  const tableCards = {
    list: () => ({ cards: opts.cards ?? [], revision: 0 }),
  };

  const dataDictionary = {
    getAllDictionaries: () => opts.dictionaries ?? [],
    computeFingerprint: async (_table: string, _engine: unknown) => "fp-1",
  };

  const config = { projectConfigDir, cwd: projectConfigDir } as unknown as PromptRuntime["config"];

  const runtime: PromptRuntime = {
    config,
    engine,
    queryMemory,
    persistence,
    verifiedQueries,
    tableCards,
    dataDictionary,
  };

  return {
    runtime,
    legacyRuntime: {
      config,
      engine,
      queryMemory,
      persistence,
      verifiedQueries,
      tableCards,
      dataDictionary,
    },
  };
}

function makePi(toolNames: string[], promptGuidelines?: Record<string, string>): {
  pi: { getAllTools(): ToolInfo[]; getActiveTools(): string[] };
  options: BuildSystemPromptOptions;
} {
  const tools = toolNames.map((name) => ({
    name,
    description: `${name} 的说明\n第二行不展示`,
    parameters: {},
    promptGuidelines: promptGuidelines?.[name],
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

// ============================================================================
// 断言
// ============================================================================

describe("v0.25 P0-4 拼装逐字一致性", () => {
  for (const fixture of buildFixtures()) {
    it(`fixture ${fixture.name}：rendered 与 v0.23 逐字一致`, async () => {
      const { projectConfigDir } = makeDirs();
      const { runtime, legacyRuntime } = makeRuntime(projectConfigDir, { ...fixture.opts });
      const { pi, options } = makePi(["load_data", "query_data", "describe_data"]);

      const assembled = await assemblePromptContext({
        runtime,
        pi,
        systemPrompt: fixture.systemPrompt,
        systemPromptOptions: options,
        mode: "runtime",
      });

      const legacy = await legacyAssemble(legacyRuntime, { systemPrompt: fixture.systemPrompt });
      expect(assembled.rendered).toBe(legacy);
      expect(assembled.sections.map((s) => s.id)).toEqual([
        "P-01", "P-02", "P-03", "P-04", "P-05", "P-06", "P-07", "P-08", "P-09",
      ]);
      expect(assembled.sections.map((s) => s.text).join("")).toBe(assembled.extensionText);
      expect(assembled.rendered).toBe(fixture.systemPrompt + assembled.extensionText);
    });
  }

  it("estimated 模式：systemPrompt 为空，扩展段仍与旧逻辑一致", async () => {
    const { projectConfigDir } = makeDirs();
    const { runtime, legacyRuntime } = makeRuntime(projectConfigDir, {});
    const { pi } = makePi(["load_data"]);

    const assembled = await assemblePromptContext({
      runtime,
      pi,
      systemPrompt: "",
      mode: "estimated",
    });
    expect(assembled.rendered).toBe(await legacyAssemble(legacyRuntime, { systemPrompt: "" }));
    expect(assembled.rendered).toBe(assembled.extensionText);
  });

  it("tools / skills 投影：active 按 selectedTools，requires 来自 SKILL.md", async () => {
    const { projectConfigDir } = makeDirs();
    const { runtime } = makeRuntime(projectConfigDir, {});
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
    const { runtime } = makeRuntime(projectConfigDir, {});
    const { pi } = makePi(["load_data", "query_data", "describe_data"]);

    const assembled = await assemblePromptContext({
      runtime,
      pi,
      systemPrompt: "BASE",
      mode: "runtime",
    });
    expect(assembled.tools.map((t) => t.active)).toEqual([true, true, true]);
  });
});
