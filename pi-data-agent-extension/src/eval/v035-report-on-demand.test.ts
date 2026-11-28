/**
 * v0.35 — 会话报告只在用户明确要求时生成（静态钉子）
 *
 * 背景：P-09 之前写的是「After completing a full analysis task … proactively call
 * generate_session_report」。这不是一段说明，是一道指令——模型照做，于是每轮完整
 * 分析结束后都会写一份 HTML 并弹浏览器。用户没要报告，却每次都收到一个网页。
 *
 * 这个文件守住三条：
 * 1. 提示词里没有「主动调用」的措辞，只有「用户明确要求时才调」
 * 2. 明确写出「完成分析 / 给出完整答案 / 调过几次工具」都不算要求
 * 3. 工具描述同样是收敛口径（模型读工具描述，那是第二条鼓励自动调用的路）
 *
 * 提示词文案另外由 prompt-injection-baseline 快照逐字冻结；这里钉的是语义方向，
 * 快照失配时能立刻看出是哪一类变化。
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const srcDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const assembleTs = readFileSync(join(srcDir, "prompt", "assemble.ts"), "utf-8");
const toolTs = readFileSync(join(srcDir, "tools", "generate-session-report.ts"), "utf-8");

/** 取 P09_TEXT 常量的整段源码（到下一个顶层 const 为止） */
function p09Block(): string {
  const start = assembleTs.indexOf("const P09_TEXT");
  expect(start).toBeGreaterThan(-1);
  const end = assembleTs.indexOf("\nconst ", start + 1);
  return assembleTs.slice(start, end === -1 ? undefined : end);
}

describe("v0.35 会话报告：不主动生成", () => {
  it("P-09 不再包含任何「主动调用」措辞", () => {
    const block = p09Block();
    expect(block).not.toContain("proactively");
    expect(block).not.toMatch(/after completing a full analysis task/i);
    expect(block).not.toMatch(/after every single tool call/i);
  });

  it("P-09 明确要求「只有用户明确提出时」才调用", () => {
    const block = p09Block();
    expect(block).toMatch(/ONLY when the user explicitly asks/i);
    // 反面条件必须写清楚，否则模型会把「分析做完了」当成隐含要求
    expect(block).toMatch(/Never call it on your own initiative/i);
    expect(block).toMatch(/is NOT a request for a report/i);
  });

  it("提示词说明了代价：会弹浏览器，未请求就是打断", () => {
    expect(p09Block()).toMatch(/opens a browser window/i);
  });

  it("工具描述与提示词口径一致，不再鼓励分析完成后调用", () => {
    expect(toolTs).toMatch(/ONLY call this when the user explicitly asks/i);
    expect(toolTs).not.toMatch(/Use after completing a full analysis cycle/i);
  });

  it("用户可能说的说法都列进了触发示例", () => {
    const block = p09Block();
    for (const phrase of ["生成报告", "导出报告", "整理成报告", "generate report"]) {
      expect(block).toContain(phrase);
    }
  });
});
