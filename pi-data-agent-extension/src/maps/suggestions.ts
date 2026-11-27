/**
 * v0.34 MP-5 — 建议边评分（纯计算，不落盘）
 *
 * 一句话：看两个节点「像不像同一条推理线上的东西」，只用一个确定的分数表，
 * 不调 LLM、不做语义相似度、不比较自由文本。
 *
 * 评分表（spec §4.4）：
 * | 信号 | 分值 | 依据文案 |
 * |---|---|---|
 * | 同口径 | +3 | 同口径 |
 * | 表集合相同（非空） | +2 | 同表 |
 * | SQL 归一化骨架相同 | +2 | 同查询结构 |
 * | 时间窗重叠 ≥50% | +1 | 时间窗重叠 |
 * | 数据源相同 | +1 | 同数据源 |
 *
 * 只取 ≥3 分，按分数降序、再按 pinnedAt 降序（新节点优先），最多 3 条。
 * 方向固定为「旧节点 → 新节点」，kind 固定 `related`。
 */

import { normalizeSql } from "../utils/sql-normalizer.js";
import type { AnalysisMap, MapNode } from "./types.js";

/** 进入建议的门槛分 */
export const SUGGEST_MIN_SCORE = 3;

/** 单次最多返回的候选数 */
export const SUGGEST_MAX_RESULTS = 3;

export interface EdgeSuggestion {
  from: string;
  to: string;
  kind: "related";
  score: number;
  /** 命中信号的依据文案，按分值从高到低 */
  basis: string[];
  /** 建议边的默认备注（拼接依据） */
  label: string;
}

/**
 * SQL 骨架：先走共享的 normalizeSql（去注释、压空白、大写），
 * 再把字符串字面量与数字换成占位符，只留结构。
 *
 * 这样「同一条查询换个日期/阈值」仍然算同结构，而表、列、聚合方式不同则不算。
 */
export function sqlSkeleton(sql: string): string {
  return normalizeSql(sql ?? "")
    .replace(/'(?:[^']|'')*'/g, "?")
    .replace(/"(?:[^"]|"")*"/g, "?")
    .replace(/\b\d+(?:\.\d+)?\b/g, "?");
}

/** 两个时间窗重叠是否 ≥50%（以较短的窗口为分母） */
function windowOverlapAtLeastHalf(node: MapNode, other: MapNode): boolean {
  const a = node.card?.window;
  const b = other.card?.window;
  const aStart = a?.start ? Date.parse(a.start) : NaN;
  const aEnd = a?.end ? Date.parse(a.end) : NaN;
  const bStart = b?.start ? Date.parse(b.start) : NaN;
  const bEnd = b?.end ? Date.parse(b.end) : NaN;
  if (![aStart, aEnd, bStart, bEnd].every((v) => Number.isFinite(v))) return false;

  const overlap = Math.min(aEnd, bEnd) - Math.max(aStart, bStart);
  if (overlap < 0) return false;
  const shorter = Math.min(aEnd - aStart, bEnd - bStart);
  // 单日窗口（长度为 0）只要日期相同就算完全重叠
  if (shorter === 0) return overlap === 0;
  return overlap / shorter >= 0.5;
}

/** 口径是否相同：优先比 id，其次比 kind + name */
function sameCaliber(node: MapNode, other: MapNode): boolean {
  const a = node.card?.caliber;
  const b = other.card?.caliber;
  if (!a || !b) return false;
  if (a.id && b.id) return a.id === b.id;
  return a.kind === b.kind && a.name === b.name;
}

/** 表集合相同且非空（顺序无关） */
function sameTables(node: MapNode, other: MapNode): boolean {
  const a = [...new Set(node.card?.tables ?? [])];
  const b = [...new Set(other.card?.tables ?? [])];
  if (a.length === 0 || a.length !== b.length) return false;
  const setB = new Set(b);
  return a.every((table) => setB.has(table));
}

/** 数据源相同且非空（按 kind+label 集合比较） */
function sameDataSources(node: MapNode, other: MapNode): boolean {
  const key = (source: { kind: string; label?: string }) => `${source.kind}:${source.label ?? ""}`;
  const a = [...new Set((node.card?.dataSources ?? []).map(key))];
  const b = [...new Set((other.card?.dataSources ?? []).map(key))];
  if (a.length === 0 || a.length !== b.length) return false;
  const setB = new Set(b);
  return a.every((source) => setB.has(source));
}

function sameSqlSkeleton(node: MapNode, other: MapNode): boolean {
  const a = node.card?.sql;
  const b = other.card?.sql;
  if (typeof a !== "string" || typeof b !== "string") return false;
  const skeletonA = sqlSkeleton(a);
  if (!skeletonA) return false;
  return skeletonA === sqlSkeleton(b);
}

/** 给一个候选节点打分 */
export function scorePair(node: MapNode, other: MapNode): { score: number; basis: string[] } {
  const hits: Array<{ score: number; label: string }> = [];
  if (sameCaliber(node, other)) hits.push({ score: 3, label: "同口径" });
  if (sameTables(node, other)) hits.push({ score: 2, label: "同表" });
  if (sameSqlSkeleton(node, other)) hits.push({ score: 2, label: "同查询结构" });
  if (windowOverlapAtLeastHalf(node, other)) hits.push({ score: 1, label: "时间窗重叠" });
  if (sameDataSources(node, other)) hits.push({ score: 1, label: "同数据源" });

  hits.sort((a, b) => b.score - a.score);
  return {
    score: hits.reduce((sum, hit) => sum + hit.score, 0),
    basis: hits.map((hit) => hit.label),
  };
}

/**
 * 计算节点 `nodeId` 的建议边。
 *
 * 方向：旧节点 → 新节点（pinnedAt 早的是 from）；同 pinnedAt 时按 id 兜底，
 * 保证同一份数据每次算出完全相同的顺序与方向。
 */
export function suggestEdges(map: AnalysisMap, nodeId: string): EdgeSuggestion[] {
  const target = map.nodes.find((node) => node.id === nodeId);
  if (!target) return [];

  const scored: Array<{ other: MapNode; score: number; basis: string[] }> = [];
  for (const other of map.nodes) {
    if (other.id === nodeId) continue;
    const { score, basis } = scorePair(target, other);
    if (score >= SUGGEST_MIN_SCORE) scored.push({ other, score, basis });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.other.pinnedAt !== b.other.pinnedAt) {
      return a.other.pinnedAt < b.other.pinnedAt ? 1 : -1;
    }
    return a.other.id < b.other.id ? 1 : -1;
  });

  return scored.slice(0, SUGGEST_MAX_RESULTS).map(({ other, score, basis }) => {
    const older = other.pinnedAt < target.pinnedAt
      || (other.pinnedAt === target.pinnedAt && other.id < target.id);
    const from = older ? other.id : target.id;
    const to = older ? target.id : other.id;
    return {
      from,
      to,
      kind: "related" as const,
      score,
      basis,
      label: basis.join("、"),
    };
  });
}
