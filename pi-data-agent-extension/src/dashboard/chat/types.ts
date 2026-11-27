/**
 * v0.19 P2 — 对话 Tab 共享类型
 */

import type { UIDialogMethod } from "../../bin/web-ui-context.js";
import type { AnswerCard } from "../../trust/answer-card.js";
import type { AnalysisContextState } from "../../analysis/context.js";

/** 时间线条目角色 */
export type ChatItemRole = "user" | "assistant" | "tool" | "notice";

/** 用户上传的图片附件（dataUrl 含 `data:image/...;base64,` 前缀） */
export interface ChatAttachment {
  name?: string;
  mimeType: string;
  dataUrl: string;
}

/**
 * 时间线里的附件引用（不含 base64）。
 *
 * base64 只保存在 ChatService 的有界缓存里，前端通过 /api/chat/attachment/:id 取图，
 * 这样 snapshot / SSE 不会反复传输完整图片，长时间会话也不会无限增长。
 */
export interface ChatAttachmentRef {
  id: string;
  name?: string;
  mimeType: string;
}

/** 工具调用状态 */
export interface ChatToolState {
  callId: string;
  name: string;
  args?: unknown;
  /** 结果文本（截断后） */
  resultText?: string;
  /** v0.23：工具返回的图片（引用，不含 base64） */
  images?: ChatAttachmentRef[];
  isError?: boolean;
  running: boolean;
  /** v0.31 AC-3：工具回传的答案卡（目前 query_data / sql_runner / visualize / export_result / run_analysis_template） */
  card?: AnswerCard;
}

/** 消息流中的一条记录 */
export interface ChatItem {
  id: string;
  role: ChatItemRole;
  at: number;
  /** 用户输入 / 助手 Markdown 文本 */
  text?: string;
  /** 助手思考过程（可折叠） */
  thinking?: string;
  /** 本轮选中的技能名 */
  skill?: string;
  /** 用户附件（仅引用，不含 base64） */
  attachments?: ChatAttachmentRef[];
  /** 工具调用详情 */
  tool?: ChatToolState;
  /** notice 级别 */
  noticeLevel?: "info" | "warning" | "error";
  /** 助手消息错误（stopReason=error 时的 errorMessage） */
  error?: string;
  /** 助手消息是否仍在流式输出 */
  streaming?: boolean;
  /**
   * v0.31 AC-3：本轮工具调用产生的答案卡（按产生顺序）。
   * 卡片由代码构造，助手文本改不动它；一轮里多次查询就按顺序堆。
   */
  cards?: AnswerCard[];
  /**
   * v0.31 AC-4：正文里出现无证据的因果表述（只标注，不改原文）。
   * 前端提示「含未验证归因」。
   */
  speculation?: { phrases: string[]; sentences?: string[] };
}

/** 等待应答的对话框 */
export interface PendingDialog {
  id: string;
  method: UIDialogMethod;
  title: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  timeout?: number;
  requestedAt: number;
}

/** 技能清单项 */
export interface ChatSkillInfo {
  name: string;
  description: string;
  /** 是否为本扩展自带的数据技能 */
  owned: boolean;
}

/** 连接建立 / 断线恢复时的权威快照 */
export interface ChatSnapshot {
  available: boolean;
  /** 会话所属项目目录（面板浏览项目可能不同） */
  sessionCwd?: string;
  model?: { provider: string; id: string; name: string };
  streaming: boolean;
  queue: { steering: number; followUp: number };
  contextUsage?: { tokens: number | null; contextWindow: number; percent: number | null };
  items: ChatItem[];
  pendingDialogs: PendingDialog[];
  skills: ChatSkillInfo[];
  /** 当前持有编辑租约的标签页 id（null = 无主） */
  leaseHolder: string | null;
  /** v0.32 CT-1：会话级分析上下文（前端上下文条据此渲染） */
  analysisContext?: AnalysisContextState;
  seq: number;
}

export type ChatEventType =
  | "snapshot"
  | "item"
  | "delta"
  | "item_end"
  | "tool_end"
  | "state"
  | "ui_request"
  | "ui_closed"
  | "notice"
  | "error";

/** SSE 事件封包（`seq` 同时作为 SSE 的 id 字段，支持 Last-Event-ID 续传） */
export interface ChatEventEnvelope {
  seq: number;
  type: ChatEventType;
  payload: unknown;
}

/** POST /api/chat/message 请求体 */
export interface ChatSendInput {
  text?: string;
  skill?: string;
  images?: ChatAttachment[];
  clientId?: string;
}
