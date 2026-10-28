/**
 * v0.15 EX-2 — 交互式图表离线自包含测试
 *
 * 断言产物不再依赖 CDN（BACKLOG 标红欠账），ECharts 库内联进 HTML。
 */

import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateEChartsHtml } from "../utils/echarts-template.js";

describe("ECharts 离线自包含（EX-2）", () => {
  const tmp = mkdtempSync(join(tmpdir(), "echarts-offline-"));

  afterAll(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("生成的 HTML 不含 CDN 引用且内联 ECharts 库", () => {
    const csvPath = join(tmp, "data.csv");
    const outPath = join(tmp, "chart.html");
    writeFileSync(csvPath, "month,amount\n1月,10\n2月,20\n3月,15\n", "utf-8");

    const res = generateEChartsHtml(csvPath, outPath, { chartType: "bar", title: "测试" });
    expect(res.success).toBe(true);

    const html = readFileSync(outPath, "utf-8");
    expect(html).not.toContain("cdn.jsdelivr.net");
    expect(html).not.toContain("https://cdn");
    expect(html).toContain("echarts.init");
    // 内联库本体（min 包含 ECharts 版权标记）
    expect(html).toContain("Apache License");
    // 仅两个 script 块（内联库 + 图表初始化），库内的 </script 已转义不截断
    expect(html.match(/<script>/g)?.length).toBe(2);
  });
});
