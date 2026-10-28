/**
 * v0.16 DC-1/DC-2/DC-3 — 项目级默认口径（可声明的项目级约定，不是硬编码）
 *
 * 职责（spec §2）：
 * - 出厂 4 个通用度量种子（销售额/客单价/复购率/退货率），幂等入库：
 *   仅当 metrics.json 不存在任何 kind:"default-caliber" 条目时写入（尊重用户编辑/停用）
 * - 命中匹配：user_intent/SQL 提及默认度量名 → 生成「📐 默认口径：…（粒度：每单）」标注
 * - 粒度校验（DC-3）：每单/每人粒度问法 + SQL 粒度与口径定义不符 → 警示（不拦截）
 *
 * 安全红线（spec §0/§7）：默认口径只注入与标注，不改写用户显式口径；
 * 冲突时以用户/已验证口径为准并提示差异。粒度校验只警示不拦截（模型可声明例外）。
 */

import { existsSync, readFileSync, writeFileSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { MetricEntry, MetricGranularity } from "../dashboard/types.js";
import { readMetricsRaw } from "./metric-definitions.js";

// ============================================================================
// 粒度标签（D-2：结果标注格式「口径：XXX（粒度：每单）」）
// ============================================================================

export const GRANULARITY_LABELS: Record<MetricGranularity, string> = {
  "per-row": "每行",
  "per-order": "每单",
  "per-customer": "每位客户",
  "per-product": "每件商品",
};

// ============================================================================
// 出厂种子（D-1：通用度量，不绑定具体数据集；数据集相关口径走 v0.15 已验证口径）
// ============================================================================

export interface DefaultCaliberSeed {
  id: string;
  name: string;
  definition: string;
  granularity: MetricGranularity;
  denominator?: string;
  includeReturns?: boolean;
}

export const DEFAULT_CALIBER_SEEDS: readonly DefaultCaliberSeed[] = [
  {
    id: "cal_sales",
    name: "销售额",
    definition: "剔除取消/退货订单后 SUM(数量 × 单价)",
    granularity: "per-order",
    denominator: "有效订单",
    includeReturns: false,
  },
  {
    id: "cal_aov",
    name: "客单价",
    definition: "销售额 ÷ 有效订单数",
    granularity: "per-order",
    denominator: "有效订单数",
    includeReturns: false,
  },
  {
    id: "cal_repurchase_rate",
    name: "复购率",
    definition: "下单 ≥2 次的客户数 ÷ 有客户标识的客户数",
    granularity: "per-customer",
    denominator: "有客户标识的客户数",
    includeReturns: false,
  },
  {
    id: "cal_return_rate",
    name: "退货率",
    definition: "取消/退货订单数 ÷ 全部订单数",
    granularity: "per-order",
    denominator: "全部订单数",
    includeReturns: true,
  },
];

/** 是否为默认口径条目 */
export function isDefaultCaliber(m: MetricEntry): boolean {
  return m.kind === "default-caliber";
}

/** 默认口径是否可用（未归档且未被用户停用） */
export function isDefaultCaliberActive(m: MetricEntry): boolean {
  return isDefaultCaliber(m) && !m.archived && m.active !== false;
}

// ============================================================================
// 幂等入库（DC-1）
// ============================================================================

/**
 * 出厂种子幂等入库：metrics.json 无任何 kind:"default-caliber" 条目时写入 4 个种子。
 * 已存在该 kind 条目（含用户编辑/停用后的条目）→ 一律不动，尊重用户修改。
 *
 * @returns 本次是否写入
 */
export function ensureDefaultCalibers(projectDir: string): boolean {
  try {
    const filePath = join(projectDir, "metrics.json");
    const { metrics, revision } = readMetricsRaw(projectDir);
    if (metrics.some(isDefaultCaliber)) return false;

    // 文件存在但解析不出任何条目 → 可能是损坏文件，绝不用种子覆盖
    if (existsSync(filePath) && metrics.length === 0) {
      const raw = readFileSync(filePath, "utf-8");
      if (raw.trim().length > 0) {
        try {
          JSON.parse(raw);
        } catch {
          return false;
        }
      }
    }

    const now = new Date().toISOString();
    const seeds: MetricEntry[] = DEFAULT_CALIBER_SEEDS.map((s) => ({
      id: s.id,
      kind: "default-caliber",
      name: s.name,
      definition: s.definition,
      granularity: s.granularity,
      denominator: s.denominator,
      includeReturns: s.includeReturns,
      active: true,
      datasets: [],
      status: "user-confirmed",
      source: "user",
      revision: 0,
      updatedAt: now,
      archived: false,
    }));

    const wrapped = {
      data: [...metrics, ...seeds],
      revision: revision + 1,
      updatedAt: now,
    };
    const tmpPath = `${filePath}.tmp_${randomUUID()}`;
    writeFileSync(tmpPath, JSON.stringify(wrapped, null, 2), "utf-8");
    try {
      JSON.parse(readFileSync(tmpPath, "utf-8"));
    } catch {
      unlinkSync(tmpPath);
      return false;
    }
    renameSync(tmpPath, filePath);
    return true;
  } catch {
    // 种子入库失败不阻塞启动（默认口径标注自然静默）
    return false;
  }
}

/** 读取全部可用默认口径（未归档、未停用） */
export function listDefaultCalibers(projectDir: string): MetricEntry[] {
  return readMetricsRaw(projectDir).metrics.filter(isDefaultCaliberActive);
}

// ============================================================================
// 命中匹配 + 标注（DC-2）
// ============================================================================

/** 指标名命中的最小长度（避免单字误命中） */
const CALIBER_NAME_MIN_LENGTH = 2;

/**
 * user_intent/SQL 命中默认度量名（长名优先，去重）。
 */
export function matchDefaultCalibers(
  userIntent: string,
  sql: string,
  metrics: MetricEntry[],
): MetricEntry[] {
  const haystack = `${userIntent}\n${sql}`;
  return metrics
    .filter((m) => isDefaultCaliberActive(m) && m.name.length >= CALIBER_NAME_MIN_LENGTH && haystack.includes(m.name))
    .sort((a, b) => b.name.length - a.name.length);
}

/**
 * 用户显式口径检测（安全红线：默认口径不改写用户显式口径，冲突以用户口径为准并提示）。
 * 宁缺勿滥：只认高置信的口径指定表达。
 */
export function hasExplicitCaliberOverride(userIntent: string): boolean {
  return /(口径|定义为|按.{0,8}口径|不含退货|含退货|剔除退货|剔除取消|不考虑退货)/.test(userIntent);
}

/**
 * 单条默认口径标注：「📐 默认口径：客单价 = 销售额 ÷ 有效订单数（粒度：每单）」。
 * granularity 缺失的老口径视为 per-row 并提示补全（D-2）。
 */
export function formatCaliberNoteLine(m: MetricEntry): string {
  const gran: MetricGranularity = m.granularity ?? "per-row";
  const granLabel = GRANULARITY_LABELS[gran] + (m.granularity ? "" : "（缺省，请补全 granularity 字段）");
  const extras: string[] = [];
  if (m.denominator) extras.push(`分母：${m.denominator}`);
  if (m.includeReturns === false) extras.push("不含退货/取消单");
  else if (m.includeReturns === true) extras.push("含退货/取消单");
  return `📐 默认口径：${m.name} = ${m.definition}（粒度：${granLabel}${extras.length ? `；${extras.join("；")}` : ""}）`;
}

/**
 * 组装默认口径头部标注（多条各占一行）。
 * userOverride=true 时加用户口径优先提示（不改写、只对照）。
 */
export function formatDefaultCaliberNote(
  matched: MetricEntry[],
  opts?: { userOverride?: boolean },
): string {
  if (matched.length === 0) return "";
  const lines = matched.map(formatCaliberNoteLine);
  const prefix = opts?.userOverride
    ? "👤 已按用户指定口径执行，以下默认口径仅作对照（冲突以用户口径为准）：\n"
    : "";
  return `${prefix}${lines.join("\n")}\n\n`;
}

// ============================================================================
// 粒度校验（DC-3：警示不拦截）
// ============================================================================

/** 每单/每人/每件粒度的问法（触发校验的前提） */
const PER_UNIT_PHRASE =
  /每\s*(单|笔|张|订单|位|人|客户|用户|件|商品)|客单价|单均|人均|件均|per[\s-](order|invoice|customer|user|item)/i;

/** 各粒度的"单位标识列"命名模式（用于识别 SQL 的分组/去重证据） */
const UNIT_ID_PATTERNS: Record<MetricGranularity, RegExp | null> = {
  "per-row": null,
  "per-order": /(invoice_no|invoiceno|invoice_id|invoiceid|order_id|orderid|order_no|orderno|订单号|订单编号|订单id)/i,
  "per-customer": /(customer_id|customerid|user_id|userid|member_id|客户id|客户编号|用户id|会员id)/i,
  "per-product": /(product_id|productid|sku|item_id|商品id|商品编号|货号)/i,
};

export interface GranularityWarning {
  expected: MetricGranularity;
  sqlLooksLike: "per-row" | "per-unit-aggregation-missing";
  message: string;
}

/**
 * 粒度校验（DC-3）：
 * 命中"每单/每笔/每人"类问法且口径定义粒度 ≠ per-row 时，检查 SQL 是否有对应粒度的
 * 聚合证据（按单位标识列 GROUP BY 或 COUNT(DISTINCT 单位列)）；缺失且 SQL 含行级
 * 聚合（AVG/SUM）→ 返回警示。只警示不拦截（模型可声明例外）。
 */
export function checkGranularity(
  metric: MetricEntry,
  userIntent: string,
  sql: string,
): GranularityWarning | null {
  const expected: MetricGranularity = metric.granularity ?? "per-row";
  const unitPattern = UNIT_ID_PATTERNS[expected];
  if (!unitPattern) return null;
  if (!PER_UNIT_PHRASE.test(userIntent)) return null;

  // 粒度一致的聚合证据：按单位标识列分组，或对单位标识去重计数（分母）
  const groupedByUnit = new RegExp(`\\bgroup\\s+by\\b[\\s\\S]*?(?:${unitPattern.source})`, "i").test(sql);
  const distinctUnit = new RegExp(`count\\s*\\(\\s*distinct\\s+[^)]*?(?:${unitPattern.source})`, "i").test(sql);
  if (groupedByUnit || distinctUnit) return null;

  // 行级聚合嫌疑才警示（无聚合的明细查询不构成粒度冒充）
  if (!/\b(avg|sum)\s*\(/i.test(sql)) return null;

  const label = GRANULARITY_LABELS[expected];
  return {
    expected,
    sqlLooksLike: "per-unit-aggregation-missing",
    message:
      `⚠ 粒度不符：口径定义为「${label}」，当前 SQL 看起来按「每行」聚合` +
      `（未见按${label}粒度分组或去重计数）。本次不拦截执行；` +
      `若确为行均值，请在结论中声明例外口径。`,
  };
}
