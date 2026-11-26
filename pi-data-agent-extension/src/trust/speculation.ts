/**
 * v0.31 AC-4 — 归因推测护栏
 *
 * 一句话：模型把「相关」说成「因果」时，在卡片旁边标一行，但不改正文。
 *
 * 设计原则（宁缺毋滥）：
 * - 词表小而准，漏报可以接受，误报很伤信任；
 * - 句子级判断，不是整段判断——一整段里只要有一句无证据归因就标；
 * - 有任何一点证据（数字对比 / 模板归因结果 / 显式不确定词）就放过；
 * - 只做提示，绝不修改模型原文，也不阻断输出。
 */

/** 高精度因果词表：出现这些词才认为模型在"解释原因" */
const CAUSAL_PATTERNS: Array<{ phrase: string; re: RegExp }> = [
  { phrase: "原因是由于", re: /原因是由于/g },
  { phrase: "原因是", re: /原因是/g },
  { phrase: "归因于", re: /归因于/g },
  { phrase: "这说明", re: /这说明/g },
  { phrase: "因为", re: /因为/g },
  { phrase: "由于", re: /由于/g },
  { phrase: "导致", re: /导致/g },
];

/** 具体数字（允许千分位与小数） */
const NUMBER_RE = /\d[\d,]*(?:\.\d+)?/;

/** 比较词 / 变化词：有数字 + 比较，通常是「读数据」而不是「编原因」 */
const COMPARISON_RE = /(高于|低于|上升|下降|增长|减少|提升|下滑|回落|翻倍)/;

/** 百分比 / 百分点 */
const PERCENT_RE = /\d[\d,]*(?:\.\d+)?\s*(%|％|个百分点|pp)/i;

/** 显式不确定词：模型自己已经在说「这是猜的」 */
const UNCERTAINTY_RE = /(推测|可能|假设|也许|或许|大概|估计|疑似|推测是)/;

export interface SpeculationOptions {
  /** 本轮有 run_analysis_template 产出的归因/对比结果 */
  templateAttribution?: boolean;
}

export interface SpeculationResult {
  detected: boolean;
  /** 命中的因果词（去重，按出现顺序） */
  phrases: string[];
  /** 被标注的句子（截断后），供前端展示 */
  sentences: string[];
}

export interface DetectOptions extends SpeculationOptions {
  /** 跳过开关判断（测试用）；默认按环境变量 */
  forceEnabled?: boolean;
}

/** `PI_DATA_AGENT_SPECULATION_GUARD=off` 关闭护栏 */
export function isSpeculationGuardEnabled(): boolean {
  const raw = process.env.PI_DATA_AGENT_SPECULATION_GUARD;
  if (raw === undefined) return true;
  return !["off", "0", "false"].includes(raw.trim().toLowerCase());
}

/**
 * 把文本切成句子。
 *
 * 中文标点为主，英文句点也认；保留换行作为句子边界（Markdown 列表每行一条）。
 */
export function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[。！？!?；;\n])|(?<=\.\s)/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function isExempt(sentence: string): boolean {
  // 一是「读数」：有具体数字 + 比较表达（或百分比），属于描述差异而不是编原因
  if (NUMBER_RE.test(sentence) && COMPARISON_RE.test(sentence)) return true;
  if (PERCENT_RE.test(sentence) && COMPARISON_RE.test(sentence)) return true;
  // 二是模型自己已经声明这是推测
  if (UNCERTAINTY_RE.test(sentence)) return true;
  return false;
}

const MAX_SENTENCE_CHARS = 120;

/**
 * 检测一段模型输出里「没有证据的因果表述」。
 *
 * 返回命中词与句子；`detected=false` 时其余字段为空数组。
 */
export function detectUnsupportedCausality(
  text: string,
  options: DetectOptions = {},
): SpeculationResult {
  const enabled = options.forceEnabled ?? isSpeculationGuardEnabled();
  if (!enabled) return { detected: false, phrases: [], sentences: [] };
  if (typeof text !== "string" || text.trim().length === 0) {
    return { detected: false, phrases: [], sentences: [] };
  }
  // 模板已经做过归因/对比分析 → 整轮豁免
  if (options.templateAttribution) return { detected: false, phrases: [], sentences: [] };

  const phrases: string[] = [];
  const sentences: string[] = [];

  for (const sentence of splitSentences(text)) {
    if (isExempt(sentence)) continue;
    const hits = CAUSAL_PATTERNS.filter((pattern) => pattern.re.test(sentence)).map((p) => p.phrase);
    if (hits.length === 0) continue;
    for (const hit of hits) {
      if (!phrases.includes(hit)) phrases.push(hit);
    }
    if (sentences.length < 3) {
      sentences.push(
        sentence.length > MAX_SENTENCE_CHARS ? `${sentence.slice(0, MAX_SENTENCE_CHARS)}…` : sentence,
      );
    }
  }

  return { detected: phrases.length > 0, phrases, sentences };
}
