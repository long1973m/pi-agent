/**
 * v0.16 DC-5 — active-questioning 误拦校准测试（vitest）
 *
 * 覆盖（spec §4 验收标准）：
 * - '这份数据的总销售额是多少' 不拦（基线拦 5 次的误拦修复）
 * - 明确度量词 + 明确对象 → 豁免；缺对象/缺度量词不豁免
 * - 反例保留：'帮我分析一下这份数据'、'看看数据' 等开放式仍拦截（现行为不回退）
 */

import { describe, it, expect } from "vitest";
import { detectAmbiguity, hasExplicitMetricAndObject } from "../hooks/active-questioning.js";

const SQL = "SELECT SUM(amount) FROM orders";

describe("DC-5 澄清误拦校准", () => {
  it("『这份数据的总销售额是多少』→ 不触发澄清拦截", () => {
    const r = detectAmbiguity("这份数据的总销售额是多少", SQL);
    expect(r.isAmbiguous).toBe(false);
    expect(r.reasons).toHaveLength(0);
    expect(hasExplicitMetricAndObject("这份数据的总销售额是多少")).toBe(true);
  });

  it("『orders 表的平均金额是多少』（表名+度量词）→ 不拦", () => {
    expect(detectAmbiguity("orders表的平均金额是多少", SQL).isAmbiguous).toBe(false);
    expect(detectAmbiguity("这份数据里有几个字段", "SELECT * FROM orders LIMIT 1").isAmbiguous).toBe(false);
    expect(detectAmbiguity("What is the total sales amount in this dataset?", SQL).isAmbiguous).toBe(false);
  });

  it("开放式表达仍拦截（现行为不回退）", () => {
    expect(detectAmbiguity("帮我分析一下这份数据", SQL).isAmbiguous).toBe(true);
    expect(detectAmbiguity("看看数据", SQL).isAmbiguous).toBe(true);
    expect(detectAmbiguity("帮我分析一下这份数据的销售额", SQL).isAmbiguous).toBe(true);
    expect(detectAmbiguity("这份数据整体情况怎么样", SQL).isAmbiguous).toBe(true);
  });

  it("缺对象或缺度量词不豁免（仍按原规则判定）", () => {
    // 有度量词无对象
    expect(hasExplicitMetricAndObject("销售额是多少")).toBe(false);
    expect(detectAmbiguity("销售额是多少", SQL).isAmbiguous).toBe(true);
    // 有对象无度量词
    expect(hasExplicitMetricAndObject("这份数据怎么样")).toBe(false);
    // 模糊关键词仍命中
    expect(detectAmbiguity("这份数据最近的活跃情况", SQL).isAmbiguous).toBe(true);
  });

  it("豁免只作用于澄清拦截，不改变一票触发优先级", () => {
    // 同时含明确度量+对象+开放式表达 → 开放式一票触发优先
    const r = detectAmbiguity("帮我分析一下这份数据的总销售额", SQL);
    expect(r.isAmbiguous).toBe(true);
    expect(r.reasons[0]).toContain("开放式表达");
  });
});
