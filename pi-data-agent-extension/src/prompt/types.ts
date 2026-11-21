/**
 * v0.25 P0-1 — 上下文拼装的结构化类型
 *
 * 设计来源：`specs/v0.25-P0-P1-EXECUTION_SPEC.md` §4
 *
 * 这一层只描述"拼装结果长什么样"，不含任何拼装逻辑；唯一的拼装入口是
 * `assemblePromptContext()`（P0-3）。检查器（P1）读的是同一份结构。
 */

/** 来源：内置（代码里写死）/ 项目（表卡片、指标）/ 用户（手工维护）/ 自动（运行时召回） */
export type PromptSectionSource = "builtin" | "project" | "user" | "auto";

/** 约束强度：软约束（可截断，本轮九段全是）/ 硬约束（运行时校验，不在 sections 里） */
export type PromptSectionLayer = "soft" | "hard";

/** 九段中的一段 */
export interface PromptSection {
  /** 稳定 ID，对应注入对照表 P-01 ~ P-09 */
  id: string;
  title: string;
  source: PromptSectionSource;
  layer: PromptSectionLayer;
  /** true = 每轮固定注入；false = 条件注入 */
  alwaysOn: boolean;
  /** 实际注入文本；未命中时为 "" */
  text: string;
  chars: number;
  tokens: number;
  /** 该段预算（字符）；无预算则为 undefined */
  budget?: number;
  /** 注入层是否发生截断 */
  truncated: boolean;
  /** 导航段是否折叠为分类标签 */
  collapsed?: boolean;
  /** 条目数（指标 / 口径 / 记忆 / pinned） */
  items?: number;
  /** 因上限未列出的条目数 */
  omitted?: number;
  /** v1 恒为 false；P2 打开 */
  editable: boolean;
  /** 跳到已有编辑页，如 "/knowledge?sub=metrics" */
  editRoute?: string;
  /** 空段原因，用于界面文案 */
  emptyReason?: string;
  /** API 层截断（非注入层），防止单段撑爆响应 */
  textTruncated?: boolean;
}

/** 工具投影：本轮模型可调用的工具清单（P-10 ~ P-27） */
export interface ContextToolInfo {
  name: string;
  /** 一句话说明：description 首行，超 80 字截断 */
  description: string;
  /** 本轮是否对模型可见 */
  active: boolean;
  hasPromptSnippet: boolean;
  /** 依赖它的技能名 */
  requiredBySkills: string[];
}

/** 技能投影：本轮注入的技能目录（P-28 ~ P-32） */
export interface ContextSkillInfo {
  name: string;
  description: string;
  location?: string;
  requires: string[];
  /** SKILL.md 正文行数；读不到则 undefined */
  bodyLines?: number;
}

/** 拼装结果 */
export interface AssembledContext {
  /** 真正传给 Pi 的 systemPrompt = input.systemPrompt + extensionText */
  rendered: string;
  /** 扩展追加部分，逐字等于 v0.23 的拼接结果 */
  extensionText: string;
  sections: PromptSection[];
  tools: ContextToolInfo[];
  skills: ContextSkillInfo[];
  totals: ContextTotals;
}

export interface ContextTotals {
  chars: number;
  tokens: number;
  sections: number;
  truncatedSections: number;
}

/** 一次 turn 的注入快照（内存环形缓冲，最近 20 条） */
export interface ContextSnapshot {
  /** 单调递增，从 1 开始 */
  seq: number;
  /** ctx.sessionManager.getSessionId() */
  sessionId?: string;
  /** ISO 时间 */
  createdAt: string;
  mode: "runtime" | "estimated";
  /** 触发问题前 60 字；estimated 时为 "" */
  promptPreview: string;
  sections: PromptSection[];
  tools: ContextToolInfo[];
  skills: ContextSkillInfo[];
  totals: ContextTotals;
}

/** 硬约束（不属于 sections，界面只读展示） */
export interface HardConstraintInfo {
  id: string;
  label: string;
  value: string;
  enabled: boolean;
}
