/**
 * v0.33 KC-1 — 口径中心聚合
 *
 * 口径散落在四个文件里，页面上却需要一个统一视图：
 * - metrics.json 的普通条目（kind 缺省）      → metric
 * - metrics.json 的 kind="default-caliber"    → default
 * - verified-queries.json 的已验证查询        → verified
 * - data-dictionary.json 用户拍板过的字段定义 → dictionary（只读）
 *
 * 三条聚合原则（spec §6.1）：
 * 1. 同名不合并：id 是唯一键。"销售额"在指标里有一条、在已验证口径里有一条，就是两行。
 * 2. 全部按项目作用域读：不做跨项目聚合。
 * 3. 只读聚合：本模块不写任何定义文件；唯一的写是命中计数（由 recordCaliberHits 显式调用）。
 */

import type { VerifiedQueryEntry } from "../../types.js";
import {
  GRANULARITY_LABELS,
  isDefaultCaliber,
  isDefaultCaliberActive,
} from "../../metrics/default-calibers.js";
import { isLegacyMetric, readMetricsRaw } from "../../metrics/metric-definitions.js";
import type { MetricEntry } from "../types.js";
import { DictionaryStore } from "./dictionary-store.js";
import { MetricStore } from "./metric-store.js";
import { VerifiedQueryStore } from "./verified-query-store.js";

export type CaliberKind = "metric" | "default" | "verified" | "dictionary";

export interface CaliberView {
  id: string;
  kind: CaliberKind;
  name: string;
  definition: string;
  datasets: string[];
  granularity?: string;
  denominator?: string;
  includeReturns?: boolean;
  active: boolean;
  source: "user" | "verified" | "seed" | "dictionary";
  hitCount?: number;
  lastUsedAt?: string;
  updatedAt?: string;
}

/** 页面分组与徽标文案 */
export const CALIBER_KIND_LABELS: Record<CaliberKind, string> = {
  metric: "指标口径",
  default: "默认口径",
  verified: "已验证口径",
  dictionary: "字段定义",
};

/** 展示顺序：用户自定义 → 出厂默认 → 已验证 → 字典（只读垫底） */
const KIND_ORDER: CaliberKind[] = ["metric", "default", "verified", "dictionary"];

export interface CaliberCenterView {
  /** 已按 kind 分组顺序 + 组内 hitCount 倒序排好的扁平列表 */
  items: CaliberView[];
  counts: Record<CaliberKind, number>;
  /**
   * 从未被任何答案用过的【可计数】定义条数（metric/default/verified）。
   * 字典条目没有命中计数，不计入——把只读定义混进"从未使用"会产生误导。
   */
  unusedCount: number;
}

// ===========================================================================
// 聚合
// ===========================================================================

export function listCalibers(projectDir: string): CaliberCenterView {
  const items: CaliberView[] = [
    ...readMetricsRaw(projectDir).metrics.filter((m) => !m.archived && !isLegacyMetric(m)).map(metricView),
    ...safeList(() => new VerifiedQueryStore(projectDir).list()).map(verifiedView),
    ...dictionaryViews(projectDir),
  ];

  items.sort((a, b) => {
    const kindDelta = KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind);
    if (kindDelta !== 0) return kindDelta;
    const hitDelta = (b.hitCount ?? 0) - (a.hitCount ?? 0);
    if (hitDelta !== 0) return hitDelta;
    return a.name.localeCompare(b.name, "zh-CN");
  });

  const counts: Record<CaliberKind, number> = { metric: 0, default: 0, verified: 0, dictionary: 0 };
  for (const item of items) counts[item.kind] += 1;

  const unusedCount = items.filter((item) => item.kind !== "dictionary" && !(item.hitCount ?? 0)).length;

  return { items, counts, unusedCount };
}

function metricView(metric: MetricEntry): CaliberView {
  const isDefault = isDefaultCaliber(metric);
  return {
    id: metric.id,
    kind: isDefault ? "default" : "metric",
    name: metric.name,
    definition: metric.definition,
    datasets: metric.datasets ?? [],
    granularity: metric.granularity ? GRANULARITY_LABELS[metric.granularity] : undefined,
    denominator: metric.denominator,
    includeReturns: metric.includeReturns,
    // 默认口径看 active 开关；普通指标只要没归档就算在册
    active: isDefault ? isDefaultCaliberActive(metric) : metric.status !== "superseded",
    source: "user",
    hitCount: metric.hitCount ?? 0,
    lastUsedAt: metric.lastUsedAt,
    updatedAt: metric.updatedAt,
  };
}

function verifiedView(entry: VerifiedQueryEntry): CaliberView {
  return {
    id: entry.id,
    kind: "verified",
    name: entry.question,
    definition: entry.sql,
    datasets: entry.datasets ?? [],
    active: entry.enabled,
    source: "verified",
    hitCount: entry.hitCount ?? 0,
    lastUsedAt: entry.lastUsedAt,
    updatedAt: entry.verifiedAt,
  };
}

/**
 * 字典 → 字段定义（只读）。
 *
 * 收了 user-confirmed 与 user-corrected 两种状态：确认和修正在流程里是同一件事的两种出口，
 * 都带 userMeaning（用户拍板的含义），只收前者会让"改过措辞的定义"从口径中心消失。
 */
function dictionaryViews(projectDir: string): CaliberView[] {
  const entries = safeList(() => new DictionaryStore(projectDir).read()?.data ?? []);
  const views: CaliberView[] = [];
  for (const entry of entries) {
    for (const column of entry.columns ?? []) {
      if (column.status !== "user-confirmed" && column.status !== "user-corrected") continue;
      if (!column.userMeaning || !column.userMeaning.trim()) continue;
      views.push({
        id: `dict:${entry.tableName}.${column.name}`,
        kind: "dictionary",
        name: `${entry.tableName}.${column.name}`,
        definition: column.userMeaning,
        datasets: [entry.tableName],
        active: true,
        source: "dictionary",
        updatedAt: column.confirmedAt,
      });
    }
  }
  return views;
}

/** 单个来源读失败不拖垮整页：口径中心是只读视图，缺一角也照样可看 */
function safeList<T>(read: () => T[]): T[] {
  try {
    return read();
  } catch {
    return [];
  }
}

// ===========================================================================
// 命中计数（best-effort）
// ===========================================================================

/**
 * 默认口径命中计数入口：给一组 metricId，逐个递增。
 *
 * 编排在查询主链路上，失败必须静默——统计是旁路信息，不能影响查询结果或抛出异常。
 * 返回实际写入成功的条数（只用于日志/测试，业务不依赖）。
 */
export function recordCaliberHits(projectDir: string, metricIds: string[], now: Date = new Date()): number {
  const unique = Array.from(new Set(metricIds.filter(Boolean)));
  if (unique.length === 0) return 0;
  try {
    const store = new MetricStore(projectDir);
    let written = 0;
    for (const id of unique) {
      if (store.recordHit(id, now)) written += 1;
    }
    return written;
  } catch {
    return 0;
  }
}
