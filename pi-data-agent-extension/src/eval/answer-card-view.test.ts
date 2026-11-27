/**
 * v0.31 AC-3 — 答案卡渲染（answer-card.js）
 *
 * 直接加载前端脚本做断言：
 * - 卡片里没有的字段不渲染（不猜、不补）
 * - 模型可控文本一律转义，HTML 注入路径堵死
 * - 弱口径（model / dictionary）要显式标出来，不能伪装成已确认口径
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type { AnswerCard } from "../trust/answer-card.js";

interface AnswerCardApi {
  render(card: unknown, options?: { compact?: boolean }): string;
  renderAll(cards: unknown[], options?: { compact?: boolean }): string;
}function loadView(): AnswerCardApi {
  const file = join(fileURLToPath(new URL(".", import.meta.url)), "..", "dashboard", "static", "answer-card.js");
  const sandbox: { window: Record<string, unknown> } = { window: {} };
  new Function("window", readFileSync(file, "utf8"))(sandbox.window);
  return sandbox.window.AnswerCardView as AnswerCardApi;
}

const view = loadView();

function card(over: Partial<AnswerCard> = {}): AnswerCard {
  return {
    cardVersion: 1,
    id: "card-1",
    createdAt: "2026-11-27T00:00:00.000Z",
    outlet: "query_data",
    caliber: { kind: "default", name: "销售额", definition: "SUM(amount)", granularity: "每单" },
    checks: [],
    sample: { rowCount: 2, unit: "单" },
    rowCount: 2,
    truncated: false,
    sql: "SELECT 1",
    tables: ["orders"],
    ...over,
  };
}

describe("答案卡渲染", () => {
  it("A1: 有 headline 就显示，没有就不生成大数字区", () => {
    const withHead = view.render(card({ headline: { label: "sales", value: 12345.6 } }));
    expect(withHead).toContain("12,345.6");
    expect(withHead).toContain("sales");

    const without = view.render(card());
    expect(without).not.toContain("ac-headline");
  });

  it("A2: 没有 window / dataSources 就不渲染对应 chip（不猜）", () => {
    const html = view.render(card());
    expect(html).not.toContain("时间窗");
    expect(html).not.toContain("数据源");
    // 样本量总能算，必须有
    expect(html).toContain("样本量");
  });

  it("A3: 模型口径显式标弱，默认口径标强", () => {
    const weak = view.render(card({ caliber: { kind: "model", name: "m", definition: "d" } }));
    expect(weak).toContain("ac-kind-weak");
    expect(weak).toContain("模型口径");

    const strong = view.render(card());
    expect(strong).toContain("ac-kind-strong");
    expect(strong).toContain("默认口径");
  });

  it("A4: 检查全部通过 → 一行汇总；有 warn/fail → 逐项列", () => {
    const pass = view.render(card({
      checks: [{ id: "granularity", status: "pass", severity: "info", message: "ok" }],
    }));
    expect(pass).toContain("确定性检查 1 项通过");

    const warn = view.render(card({
      checks: [
        { id: "partial_period", status: "warn", severity: "warning", message: "周期未走完" },
        { id: "granularity", status: "pass", severity: "info", message: "ok" },
      ],
    }));
    expect(warn).toContain("周期不完整提醒");
    expect(warn).not.toContain("确定性检查 2 项通过");
  });

  it("A5: caveats 与假设分开呈现，caveats 用警示样式", () => {
    const html = view.render(card({ caveats: ["11 月只到 15 日"], assumptions: ["按订单去重"] }));
    expect(html).toContain("ac-caveats");
    expect(html).toContain("11 月只到 15 日");
    expect(html).toContain("前提假设（1）");
    expect(html).toContain("按订单去重");
  });

  it("A6: 预览表 <= 行数时不说「前 N 行」，超了才说", () => {
    const full = view.render(card({ columns: [{ name: "a" }], rows: [[1], [2]], rowCount: 2 }));
    expect(full).toContain("结果预览（2 行）");

    const cut = view.render(card({ columns: [{ name: "a" }], rows: [[1]], rowCount: 99, truncated: true }));
    expect(cut).toContain("前 1 行，共 99 行");
  });

  it("A7: compact 模式不渲染预览表与 SQL（时间线折叠用）", () => {
    const c = card({ columns: [{ name: "a" }], rows: [[1]] });
    expect(view.render(c, { compact: true })).not.toContain("ac-table-wrap");
    expect(view.render(c, { compact: true })).not.toContain("ac-sql");
    expect(view.render(c)).toContain("ac-table-wrap");
  });

  it("A8: 模型可控文本全部转义", () => {
    const html = view.render(card({
      caliber: { kind: "model", name: "<img src=x onerror=alert(1)>", definition: "<script>alert(2)</script>" },
      caveats: ['<svg onload=alert(3)>'],
      columns: [{ name: '<b>x</b>' }],
      rows: [['<img src=y onerror=alert(4)>']],
      sql: "<script>alert(5)</script>",
    }));
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<svg");
    expect(html).not.toContain("<b>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("A9: 形状不对的卡不渲染（版本不符 / 非对象）", () => {
    expect(view.render(null)).toBe("");
    expect(view.render({ cardVersion: 2 })).toBe("");
    expect(view.render("card")).toBe("");
  });

  it("A10: 多张卡按顺序拼接", () => {
    const html = view.renderAll([card({ id: "a" }), card({ id: "b" })]);
    expect(html.indexOf('data-card-id="a"')).toBeLessThan(html.indexOf('data-card-id="b"'));
  });

  it("A11: 数据源中文标签：本地 / MySQL 别名", () => {
    const html = view.render(card({
      dataSources: [{ kind: "local" }, { kind: "mysql", label: "salesdb" }],
    }));
    expect(html).toContain("本地 DuckDB");
    expect(html).toContain("MySQL:salesdb");
  });

  it("A12: v0.32 完整卡带下钻 / 入链按钮与空面板", () => {
    const html = view.render(card());
    expect(html).toContain('data-drill-card="card-1"');
    expect(html).toContain('data-chain-card="card-1"');
    expect(html).toContain('data-panel-for="card-1"');
    // 面板默认收起：里面不预渲染任何内容
    expect(html).toMatch(/<div class="ac-panel"[^>]*hidden><\/div>/);
  });

  it("A13: 没有 SQL 的卡下钻按钮置灰，但入链仍可用", () => {
    const html = view.render(card({ sql: "" }));
    expect(html).toMatch(/data-drill-card="card-1" disabled/);
    expect(html).toContain('data-chain-card="card-1"');
    expect(html).not.toContain('data-chain-card="card-1" disabled');
  });

  it("A14: compact 模式不给卡片头加按钮，也不加面板容器", () => {
    const html = view.render(card(), { compact: true });
    expect(html).not.toContain("data-drill-card");
    expect(html).not.toContain("data-chain-card");
    expect(html).not.toContain("ac-panel");
  });
});
