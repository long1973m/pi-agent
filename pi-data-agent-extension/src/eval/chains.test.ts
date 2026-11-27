/**
 * v0.32 CT-3 — 分析链
 *
 * 三条要守的：卡片快照钉住后不再变、链/步有界且超限明确报错、
 * 草稿是纯模板拼装（同一份数据两次导出逐字相同）。
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ChainInvalidError,
  ChainLimitError,
  ChainNotFoundError,
  ChainStore,
  MAX_CHAIN_ITEMS,
  MAX_CHAINS,
  renderChainMarkdown,
} from "../chains/chain-store.js";
import { RevisionConflictError } from "../store/revisioned-store.js";
import type { AnswerCard } from "../trust/answer-card.js";

function card(overrides: Partial<AnswerCard> = {}): AnswerCard {
  return {
    cardVersion: 1,
    id: "card-1",
    createdAt: "2026-11-01T00:00:00.000Z",
    outlet: "query_data",
    rowCount: 12,
    truncated: false,
    caliber: { kind: "user", name: "复购窗口 90 天", definition: "d" },
    window: { column: "dt", start: "2026-01-01", end: "2026-03-31" },
    headline: { label: "GMV", value: 1234, unit: "元" },
    sample: { rowCount: 12, unit: "行" },
    checks: [{ id: "partial_period", status: "warn", severity: "warning", message: "目标周期未走完" }],
    caveats: ["样本量偏小"],
    sql: "SELECT SUM(amount) AS gmv FROM orders",
    tables: ["orders"],
    ...overrides,
  } as AnswerCard;
}

describe("v0.32 CT-3 分析链存储", () => {
  let dir: string;
  let store: ChainStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "chain-test-"));
    store = new ChainStore(dir);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("落盘到 <projectDir>/chains/index.json", () => {
    store.create("复购率下钻");
    const file = join(dir, "chains", "index.json");
    expect(existsSync(file)).toBe(true);
    const parsed = JSON.parse(readFileSync(file, "utf-8")) as { data: { chains: unknown[] }; revision: number };
    expect(parsed.data.chains).toHaveLength(1);
    expect(parsed.revision).toBe(1);
  });

  it("新建 / 改名 / 删除", () => {
    const created = store.create("第一条");
    expect(created.chain.title).toBe("第一条");

    const renamed = store.rename(created.chain.id, "改名后");
    expect(renamed.chain.title).toBe("改名后");

    store.remove(created.chain.id);
    expect(store.list().chains).toHaveLength(0);
  });

  it("标题为空 / 非字符串被拒", () => {
    expect(() => store.create("")).toThrow(ChainInvalidError);
    expect(() => store.create(123 as unknown as string)).toThrow(ChainInvalidError);
  });

  it("不存在的链 → ChainNotFoundError", () => {
    expect(() => store.rename("chain-nope", "x")).toThrow(ChainNotFoundError);
    expect(() => store.remove("chain-nope")).toThrow(ChainNotFoundError);
    expect(store.get("chain-nope")).toBeUndefined();
  });

  it("入链时卡片被深拷贝：之后改原对象不影响已钉步骤", () => {
    const { chain } = store.create("快照");
    const source = card();
    store.addItem(chain.id, { question: "上季度 GMV", sql: source.sql, card: source });

    // 篡改原对象及其嵌套结构
    source.caliber.name = "被改掉了";
    source.caveats!.push("污染");
    (source.rows as unknown[] | undefined)?.push([]);

    const saved = store.get(chain.id)!.items[0].card!;
    expect(saved.caliber.name).toBe("复购窗口 90 天");
    expect(saved.caveats).toEqual(["样本量偏小"]);
  });

  it("既无 SQL 也无卡片的一步被拒", () => {
    const { chain } = store.create("空步");
    expect(() => store.addItem(chain.id, { note: "只有备注" })).toThrow(ChainInvalidError);
  });

  it("非法卡片被静默丢弃，但有 SQL 仍可入链", () => {
    const { chain } = store.create("坏卡");
    const { item } = store.addItem(chain.id, {
      sql: "SELECT 1",
      card: { cardVersion: 2, foo: "bar" } as unknown as AnswerCard,
    });
    expect(item.card).toBeUndefined();
    expect(item.sql).toBe("SELECT 1");
  });

  it("步数上限：第 51 步被拒（不静默丢弃）", () => {
    const { chain } = store.create("长链");
    for (let i = 0; i < MAX_CHAIN_ITEMS; i++) {
      store.addItem(chain.id, { sql: `SELECT ${i}` });
    }
    expect(() => store.addItem(chain.id, { sql: "SELECT 999" })).toThrow(ChainLimitError);
  });

  it("链数上限：第 51 条被拒", () => {
    for (let i = 0; i < MAX_CHAINS; i++) {
      store.create(`链 ${i}`);
    }
    expect(() => store.create("超额")).toThrow(ChainLimitError);
  });

  it("显式 expectedRevision 冲突时报 RevisionConflictError", () => {
    const { chain } = store.create("并发");
    const rev = store.list().revision;
    // 拿当前版本写成功；同一版本再写一次就冲突了
    expect(() => store.rename(chain.id, "新名", rev)).not.toThrow();
    expect(() => store.rename(chain.id, "又改名", rev)).toThrow(RevisionConflictError);
  });

  it("删除某一步只动该步", () => {
    const { chain } = store.create("删步");
    const a = store.addItem(chain.id, { sql: "SELECT 1" }).item;
    store.addItem(chain.id, { sql: "SELECT 2" });

    const after = store.removeItem(chain.id, a.id).chain;
    expect(after.items).toHaveLength(1);
    expect(after.items[0].sql).toBe("SELECT 2");

    expect(() => store.removeItem(chain.id, "step-nope")).toThrow(ChainNotFoundError);
  });
});

describe("v0.32 CT-3 确定性草稿", () => {
  let dir: string;
  let store: ChainStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "chain-draft-"));
    store = new ChainStore(dir);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("空链给出占位说明，不是空字符串", () => {
    const { chain } = store.create("空链");
    const md = renderChainMarkdown(chain);
    expect(md).toContain("# 空链");
    expect(md).toContain("还没有步骤");
  });

  it("同一份数据两次导出逐字相同", () => {
    const { chain } = store.create("复购率分析");
    store.addItem(chain.id, { question: "上季度 GMV", sql: "SELECT 1", card: card() });
    store.addItem(chain.id, { question: "按区域拆", sql: "SELECT 2", note: "华东占比最高" });

    const saved = store.get(chain.id)!;
    expect(renderChainMarkdown(saved)).toBe(renderChainMarkdown(saved));
  });

  it("卡片字段进正文：口径 / 时间窗 / 样本 / 结论 / 提醒", () => {
    const { chain } = store.create("卡片渲染");
    store.addItem(chain.id, { question: "上季度 GMV", card: card() });

    const md = renderChainMarkdown(store.get(chain.id)!);
    expect(md).toContain("## 1. 上季度 GMV");
    expect(md).toContain("口径：复购窗口 90 天（用户指定）");
    expect(md).toContain("时间窗：2026-01-01~2026-03-31");
    expect(md).toContain("样本：12 行");
    expect(md).toContain("结论：GMV = 1234 元");
    expect(md).toContain("```sql");
    expect(md).toContain("样本量偏小");
    expect(md).toContain("[warn] 目标周期未走完");
  });

  it("缺字段就整行省略，不出现占位符", () => {
    const { chain } = store.create("极简");
    store.addItem(chain.id, { sql: "SELECT 1" });

    const md = renderChainMarkdown(store.get(chain.id)!);
    expect(md).toBeDefined();
    expect(md).not.toContain("口径：");
    expect(md).not.toContain("时间窗：");
    expect(md).not.toContain("结论：");
    // 没卡片的步骤仍要留下 SQL，否则这一步就没意义了
    expect(md).toContain("SELECT 1");
  });

  it("长问题在标题里被压成一行", () => {
    const { chain } = store.create("长问题");
    store.addItem(chain.id, { question: "请 帮 我 看\n\n一下".repeat(20), sql: "SELECT 1" });

    const md = renderChainMarkdown(store.get(chain.id)!);
    const heading = md.split("\n").find((l) => l.startsWith("## 1."))!;
    expect(heading.length).toBeLessThan(100);
    expect(heading).not.toContain("\n");
  });
});
