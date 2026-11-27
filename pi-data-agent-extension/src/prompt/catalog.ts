/**
 * v0.25 P0-1 — 九段目录 + 硬约束清单
 *
 * 这里是「注入对照表」的代码化版本：只描述每段的身份、来源、预算与跳转目标，
 * 不含实际文本。文本由 `assemble.ts` 生成，字段由本文件的常量控制。
 *
 * 来源：`pi-design/prompt-injection-map.md` §1、`specs/v0.25-P0-P1-EXECUTION_SPEC.md` §4.4
 */

import type { HardConstraintInfo, PromptSection, PromptSectionSource } from "./types.js";
import {
  NAV_CHAR_BUDGET,
  QUERY_MEMORY_CHAR_BUDGET,
  CALIBER_CHAR_BUDGET,
  PINNED_INJECTION_LIMIT,
  METRICS_INJECTION_LIMIT,
} from "../navigation/nav-context.js";

/** 九段静态元数据（不含 text / chars / tokens 等运行期字段） */
export interface PromptSectionSpec {
  id: string;
  title: string;
  source: PromptSectionSource;
  alwaysOn: boolean;
  /** 字符预算；无则为 undefined */
  budget?: number;
  /** 条目上限 */
  limit?: number;
  editRoute?: string;
  emptyReason?: string;
  /** 数据导航组（P-02/P-03/P-04 共享预算）的分组名 */
  group?: "navigation";
}

/** 九段目录，顺序即注入顺序（P-01 → P-10） */
export const PROMPT_SECTION_SPECS: readonly PromptSectionSpec[] = [
  {
    id: "P-01",
    title: "固定身份与规则",
    source: "builtin",
    alwaysOn: true,
  },
  {
    id: "P-02",
    title: "数据导航",
    source: "project",
    alwaysOn: false,
    budget: NAV_CHAR_BUDGET,
    editRoute: "/data?sub=card",
    emptyReason: "尚未加载数据表",
    group: "navigation",
  },
  {
    id: "P-03",
    title: "高频/固定分析",
    source: "user",
    alwaysOn: false,
    limit: PINNED_INJECTION_LIMIT,
    editRoute: "/sql-history",
    emptyReason: "没有固定或高频分析",
    group: "navigation",
  },
  {
    id: "P-04",
    title: "指标定义",
    source: "user",
    alwaysOn: false,
    limit: METRICS_INJECTION_LIMIT,
    editRoute: "/knowledge?sub=metrics",
    emptyReason: "没有启用的指标定义",
    group: "navigation",
  },
  {
    id: "P-05",
    title: "查询记忆",
    source: "auto",
    alwaysOn: false,
    budget: QUERY_MEMORY_CHAR_BUDGET,
    editRoute: "/sql-history",
    emptyReason: "没有召回到相似查询",
  },
  {
    id: "P-06",
    title: "用户确认口径",
    source: "user",
    alwaysOn: false,
    budget: CALIBER_CHAR_BUDGET,
    limit: 10,
    editRoute: "/knowledge?sub=metrics",
    emptyReason: "没有已确认的历史口径",
  },
  {
    id: "P-07",
    title: "已验证口径",
    source: "user",
    alwaysOn: false,
    budget: QUERY_MEMORY_CHAR_BUDGET,
    limit: 5,
    editRoute: "/knowledge?sub=verified",
    emptyReason: "没有已验证口径",
  },
  {
    id: "P-08",
    title: "字典状态权重",
    source: "builtin",
    alwaysOn: true,
  },
  {
    id: "P-09",
    title: "会话报告规则",
    source: "builtin",
    alwaysOn: true,
  },
  {
    id: "P-10",
    title: "分析上下文",
    source: "auto",
    alwaysOn: false,
    budget: 300,
    emptyReason: "本轮尚无分析上下文",
  },
] as const;

/** 按 ID 查目录项；未知 ID 返回 undefined */
export function getSectionSpec(id: string): PromptSectionSpec | undefined {
  return PROMPT_SECTION_SPECS.find((s) => s.id === id);
}

/**
 * 硬约束清单（不属于 sections）。
 *
 * 取值以运行时配置为准，直接传 `AppConfig`；这里只负责把配置翻译成可展示的行。
 */
export function buildHardConstraintCatalog(config: {
  allowedPaths?: string[];
  maxResultRows?: number;
  maxResultBytes?: number;
  duckdbMemoryLimit?: string;
  trustPipelineEnabled?: boolean;
}): HardConstraintInfo[] {
  const rows: HardConstraintInfo[] = [
    { id: "sql-readonly", label: "SQL 只读校验", value: "开启", enabled: true },
    {
      id: "path-whitelist",
      label: "路径白名单",
      value: `${config.allowedPaths?.length ?? 0} 个路径`,
      enabled: (config.allowedPaths?.length ?? 0) > 0,
    },
    { id: "destructive-sql", label: "危险语句拦截", value: "开启", enabled: true },
    {
      id: "result-rows",
      label: "单次结果行数上限",
      value: formatLimit(config.maxResultRows, "行"),
      enabled: (config.maxResultRows ?? 0) > 0,
    },
    {
      id: "result-bytes",
      label: "单次结果字节上限",
      value: formatBytesLimit(config.maxResultBytes),
      enabled: (config.maxResultBytes ?? 0) > 0,
    },
    {
      id: "duckdb-memory",
      label: "DuckDB 内存上限",
      value: config.duckdbMemoryLimit?.trim() || "引擎默认",
      enabled: true,
    },
    {
      id: "trust-pipeline",
      label: "确定性检查",
      value: config.trustPipelineEnabled === false ? "关闭" : "开启",
      enabled: config.trustPipelineEnabled !== false,
    },
  ];
  return rows;
}

function formatLimit(value: number | undefined, unit: string): string {
  if (!value || value <= 0) return `不限（0）`;
  return `${value.toLocaleString("en-US")} ${unit}`;
}

function formatBytesLimit(value: number | undefined): string {
  if (!value || value <= 0) return "不限（0）";
  if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(0)} MB`;
  if (value >= 1024) return `${(value / 1024).toFixed(0)} KB`;
  return `${value} B`;
}

/** 由目录项构造一个"空段"骨架（text 由 assemble 填充） */
export function createSectionFromSpec(spec: PromptSectionSpec): PromptSection {
  return {
    id: spec.id,
    title: spec.title,
    source: spec.source,
    layer: "soft",
    alwaysOn: spec.alwaysOn,
    text: "",
    chars: 0,
    tokens: 0,
    budget: spec.budget,
    truncated: false,
    editable: false,
    editRoute: spec.editRoute,
    emptyReason: spec.emptyReason,
  };
}
