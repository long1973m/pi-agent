/**
 * v0.32 — 下钻与分析链的前端静态钉子
 *
 * 浏览器行为只能在浏览器里验收，这里钉的是「结构不许悄悄退回」：
 * - 下钻面板只生成 SQL，绝不带执行入口（执行必须回查询页走安全链）
 * - 前端动作清单必须与后端 DRILL_ACTIONS 一致（否则 UI 会给出后端 rejects 的动作）
 * - 入链钉的是快照；删除链要两步确认
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { DRILL_ACTIONS } from "../analysis/drill.js";

const staticDir = join(dirname(fileURLToPath(import.meta.url)), "..", "dashboard", "static");
const appJs = readFileSync(join(staticDir, "app.js"), "utf-8");
const indexHtml = readFileSync(join(staticDir, "index.html"), "utf-8");
const css = readFileSync(join(staticDir, "style.css"), "utf-8");

/** 取 app.js 里从 startMarker 开始的一段（到下一个空行分隔的模块注释为止足够） */
function blockFrom(marker: string, length = 12000): string {
  const start = appJs.indexOf(marker);
  expect(start).toBeGreaterThan(-1);
  return appJs.slice(start, start + length);
}

describe("v0.32 下钻 UI", () => {
  const drillBlock = blockFrom("const DrillModule = {");

  it("动作清单与后端 DRILL_ACTIONS 完全一致", () => {
    const specBlock = blockFrom("const DRILL_ACTION_SPECS = [", 1200);
    const uiActions = [...specBlock.matchAll(/id:\s*"([a-z_]+)",\s*label:/g)].map((m) => m[1]);
    expect(uiActions.sort()).toEqual([...DRILL_ACTIONS].sort());
  });

  it("生成走 /chat/drill，面板里没有直接执行 SQL 的入口", () => {
    expect(drillBlock).toContain('api.fetch("/chat/drill"');
    expect(drillBlock).not.toContain("/sql/run");
    // 只填不跑：运行交给查询页
    expect(drillBlock).toContain("QueryModule.fill(");
  });

  it("字段按动作显隐，且换动作后旧结果收起", () => {
    expect(drillBlock).toContain("syncFields()");
    expect(drillBlock).toContain("data-drill-action");
    expect(drillBlock).toContain("resultBox.hidden = true");
  });

  it("对比动作把 start/end 映射成 current_start/current_end", () => {
    expect(drillBlock).toContain('key === "start" ? "current_start"');
    expect(drillBlock).toContain('key === "end" ? "current_end"');
  });
});

describe("v0.32 分析链 UI", () => {
  const chainBlock = blockFrom("const ChainsModule = {");

  it("入链走 /chains 与 /chains/:id/items，提交整张卡片（服务端再深拷贝）", () => {
    expect(chainBlock).toContain('api.fetch("/chains"');
    expect(chainBlock).toContain("/items`");
    expect(chainBlock).toContain("card,");
  });

  it("产物页读清单与确定性草稿", () => {
    expect(chainBlock).toContain('api.fetch("/chains")');
    expect(chainBlock).toContain("/draft`");
    expect(chainBlock).toContain("chain-draft");
  });

  it("删除是两步确认，不会一点就删", () => {
    expect(chainBlock).toContain('dataset.armed !== "1"');
    expect(chainBlock).toContain("确认删除");
  });

  it("index.html 有分析链子 Tab 与面板容器", () => {
    expect(indexHtml).toContain('data-subtab="chains"');
    expect(indexHtml).toContain('id="assets-sub-chains"');
    expect(indexHtml).toContain('id="chains-panel"');
  });

  it("子 Tab 切换与懒加载都挂上了 ChainsModule", () => {
    const switchHook = appJs.slice(appJs.indexOf("function switchSubTab"), appJs.indexOf("function switchSubTab") + 2000);
    expect(switchHook).toContain('subId === "chains"');
    expect(switchHook).toContain("ChainsModule.load()");
  });

  it("样式齐了：面板 / 字段 / 链行", () => {
    for (const sel of [".ac-act", ".ac-panel", ".ac-field", ".chain-row", ".chain-draft"]) {
      expect(css).toContain(sel);
    }
  });
});
