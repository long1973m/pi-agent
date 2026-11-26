/**
 * v0.31 AC-4 — 归因推测护栏
 *
 * 核心取舍：宁可漏报，不可误报。模型正常说「由于筛选了已取消订单，所以…」
 * 这种是在描述口径，不该被标；真正要标的是「因为物流延迟，所以评分下降」
 * 这类凭空给出的因果。五条覆盖对应当前 spec §3.6。
 */

import { describe, it, expect } from "vitest";

import {
  detectUnsupportedCausality,
  isSpeculationGuardEnabled,
  splitSentences,
} from "../trust/speculation.js";

describe("detectUnsupportedCausality", () => {
  it("S1: 纯因果句命中，返回词与句子", () => {
    const result = detectUnsupportedCausality("销售额下滑是因为退款率高。", { forceEnabled: true });
    expect(result.detected).toBe(true);
    expect(result.phrases).toContain("因为");
    expect(result.sentences[0]).toContain("退款率高");
  });

  it("S2: 带具体数字 + 比较词 → 豁免（描述差异，不是编原因）", () => {
    const text = "11 月销售额 12.8 万元，因为促销导致比 10 月上升 35%。";
    const result = detectUnsupportedCausality(text, { forceEnabled: true });
    // 句子同时含数字、比较词、百分比 → 判断为读数，不标
    expect(result.detected).toBe(false);
  });

  it("S3: 含显式不确定词 → 豁免", () => {
    const result = detectUnsupportedCausality("可能是因为物流延迟导致评分下降。", { forceEnabled: true });
    expect(result.detected).toBe(false);
  });

  it("S4: 本轮有模板归因结果 → 整轮豁免", () => {
    const result = detectUnsupportedCausality("因为退款率高所以销售额下滑。", {
      forceEnabled: true,
      templateAttribution: true,
    });
    expect(result.detected).toBe(false);
  });

  it("S5: 开关关闭不标注", () => {
    const original = process.env.PI_DATA_AGENT_SPECULATION_GUARD;
    process.env.PI_DATA_AGENT_SPECULATION_GUARD = "off";
    try {
      expect(isSpeculationGuardEnabled()).toBe(false);
      const result = detectUnsupportedCausality("因为退款率高所以销售额下滑");
      expect(result.detected).toBe(false);
    } finally {
      if (original === undefined) delete process.env.PI_DATA_AGENT_SPECULATION_GUARD;
      else process.env.PI_DATA_AGENT_SPECULATION_GUARD = original;
    }
  });
});

describe("边界", () => {
  it("没有因果词 → 不命中", () => {
    const result = detectUnsupportedCausality("11 月共 44,375 单，客单价 137.66 元。", { forceEnabled: true });
    expect(result.detected).toBe(false);
    expect(result.phrases).toEqual([]);
  });

  it("多个因果词去重且按出现顺序", () => {
    const result = detectUnsupportedCausality(
      "由于退款率高，导致销售额下滑。这说明售后有问题。",
      { forceEnabled: true },
    );
    expect(result.phrases).toEqual(["由于", "导致", "这说明"]);
    expect(result.sentences).toHaveLength(2);
  });

  it("空输入不抛错", () => {
    expect(detectUnsupportedCausality("", { forceEnabled: true }).detected).toBe(false);
    expect(detectUnsupportedCausality(undefined as never, { forceEnabled: true }).detected).toBe(false);
  });

  it("长句截断到 120 字，避免把整段塞进时间线", () => {
    const long = `因为${"很长的解释".repeat(40)}。`;
    const result = detectUnsupportedCausality(long, { forceEnabled: true });
    expect(result.sentences[0].length).toBeLessThanOrEqual(121);
    expect(result.sentences[0].endsWith("…")).toBe(true);
  });

  it("句子切分认中文标点与换行", () => {
    expect(splitSentences("第一句。第二句！第三句？")).toHaveLength(3);
    expect(splitSentences("第一行\n第二行")).toHaveLength(2);
  });

  it("最多报 3 句，避免长回答刷屏", () => {
    const text = Array.from({ length: 6 }, (_, i) => `因为原因${i}，结论${i}。`).join("");
    const result = detectUnsupportedCausality(text, { forceEnabled: true });
    expect(result.detected).toBe(true);
    expect(result.sentences).toHaveLength(3);
  });
});
