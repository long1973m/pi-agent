/**
 * v0.19 P2 — 面板对话服务
 *
 * 职责：
 * 1. 订阅 AgentSession 事件，归并成「消息流条目 + 增量事件」
 * 2. 维护 SSE 客户端与事件游标（Last-Event-ID 续传，gap 时回退权威快照）
 * 3. 实现 WebUIBridge：把 ctx.ui.confirm/select/input 转发到面板，超时 fail-closed
 * 4. 编辑租约：最新标签页夺取写权限，其余只读
 *
 * 事件流与时间线是两套视图：时间线用于新连接的快照，事件流用于在线增量。
 */

import type { Request, Response } from "express";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { parseSkillBlock } from "@earendil-works/pi-coding-agent";

import type {
  UIDialogRequest,
  UIDialogResponse,
  WebUIBridge,
} from "../../bin/web-ui-context.js";
import type {
  ChatAttachment,
  ChatAttachmentRef,
  ChatEventEnvelope,
  ChatEventType,
  ChatItem,
  ChatSendInput,
  ChatSkillInfo,
  ChatSnapshot,
  PendingDialog,
} from "./types.js";
import type { AnswerCard } from "../../trust/answer-card.js";
import { analysisContextStore } from "../../analysis/context.js";
import type { AnalysisContextPatch, AnalysisContextState } from "../../analysis/context.js";
import { readAnswerCard } from "../../trust/card-read.js";
import { detectUnsupportedCausality } from "../../trust/speculation.js";
import { createLogger } from "../../utils/logger.js";

const logger = createLogger("dashboard-chat");

/** 事件缓冲区容量（超出后最旧的被丢弃；客户端游标落在缓冲区之前时改用快照） */
const EVENT_BUFFER_LIMIT = 1500;

/** 工具结果文本落库上限（避免长结果撑爆快照） */
const TOOL_RESULT_LIMIT = 2000;

/** 本扩展自带的数据技能（「技能 ▾」默认只列这些） */
const DATA_SKILL_NAMES = new Set([
  "data-cleaning",
  "data-exploration",
  "database-analysis",
  "statistical-analysis",
  "visualization",
]);

/** SSE 心跳间隔 */
const HEARTBEAT_MS = 25_000;

/** 对话框默认超时（毫秒） */
const DEFAULT_DIALOG_TIMEOUT_MS = 120_000;

/** 附件 base64 缓存上限（字符数，约 48MB）；超出后淘汰最旧的附件 */
const ATTACHMENT_STORE_LIMIT = 48_000_000;

/** 只允许真实图片进入附件缓存（防止历史消息里的 svg/html 变成同源存储型 XSS） */
const ALLOWED_ATTACHMENT_MIME = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

interface StoredAttachment {
  mimeType: string;
  /** 纯 base64（不含 data URL 前缀） */
  data: string;
  bytes: number;
}

interface PendingEntry {
  request: PendingDialog;
  resolve: (value: UIDialogResponse) => void;
  timer: NodeJS.Timeout;
}

interface SSEClient {
  clientId: string;
  res: Response;
  heartbeat: NodeJS.Timeout;
}

export class ChatService implements WebUIBridge {
  private readonly session: AgentSession;

  private items: ChatItem[] = [];
  private nextItemId = 1;
  private seq = 1;
  private events: ChatEventEnvelope[] = [];
  /** 附件 base64 的有界缓存（时间线只保存引用，snapshot 不携带大图） */
  private attachmentStore = new Map<string, StoredAttachment>();
  private attachmentBytes = 0;

  private clients = new Set<SSEClient>();
  private pending = new Map<string, PendingEntry>();

  /** 编辑租约持有者（标签页 id） */
  private lease: string | null = null;

  private unsubscribe: (() => void) | null = null;
  private currentAssistantId: string | null = null;
  /**
   * v0.31 AC-3：本轮（从最近一条用户消息起）攒下的答案卡。
   * 助手消息结束时挂到 `item.cards`，再清空。
   */
  private turnCards: AnswerCard[] = [];
  /** v0.31 AC-4：本轮是否跑过分析模板（跑了就整轮豁免归因标注） */
  private turnUsedAnalysisTemplate = false;
  /** 已发出但尚未被 message_start 回显的用户消息数量 */
  private pendingUserEcho = 0;
  private disposed = false;

  constructor(session: AgentSession) {
    this.session = session;
    this.rebuildFromHistory();
    this.unsubscribe = session.subscribe((event) => this.handleSessionEvent(event));
  }

  /**
   * v0.23 W-4：从 session.messages（getBranch）回填历史时间线。
   *
   * `pida --session` 恢复会话时，items 不能从空开始；按 user/assistant/toolResult
   * 重建为 ChatItem，工具图片仍走有界附件缓存（时间线只存引用）。
   */
  private rebuildFromHistory(): void {
    try {
      const manager = (this.session as {
        sessionManager?: { getBranch?: () => unknown[] };
      }).sessionManager;
      const entries = manager?.getBranch?.() ?? [];
      if (!Array.isArray(entries) || entries.length === 0) return;

      const toolCalls = new Map<string, { name: string; args: unknown }>();
      for (const entry of entries) {
        const e = entry as { type?: string; message?: ChatMessageLike };
        if (e.type !== "message" || !e.message || e.message.role !== "assistant") continue;
        const content = Array.isArray(e.message.content) ? e.message.content : [];
        for (const block of content) {
          const typed = block as ChatContentBlock & { id?: string; name?: string; arguments?: unknown };
          if (typed.type === "toolCall" && typed.id) {
            toolCalls.set(typed.id, { name: String(typed.name ?? ""), args: typed.arguments });
          }
        }
      }

      for (const entry of entries) {
        const e = entry as {
          type?: string;
          id?: string;
          timestamp?: string;
          message?: ChatMessageLike;
        };
        if (e.type !== "message" || !e.message) continue;
        const at = e.timestamp ? Date.parse(e.timestamp) || Date.now() : Date.now();
        const role = e.message.role;

        if (role === "user") {
          const parsed = parseUserMessage(e.message);
          const attachments = parsed.attachments
            .map((attachment) => {
              try {
                return this.storeAttachment(attachment);
              } catch {
                return null;
              }
            })
            .filter((ref): ref is ChatAttachmentRef => ref !== null);
          if (!parsed.text && attachments.length === 0) continue;
          this.items.push({
            id: `hist-${e.id ?? this.nextItemId++}`,
            role: "user",
            at,
            text: parsed.text,
            skill: parsed.skill,
            attachments: attachments.length > 0 ? attachments : undefined,
          });
          continue;
        }

        if (role === "assistant") {
          const parsed = parseAssistantMessage(e.message);
          if (!parsed.text && !parsed.thinking && !parsed.error) continue;
          this.items.push({
            id: `hist-${e.id ?? this.nextItemId++}`,
            role: "assistant",
            at,
            text: parsed.text,
            thinking: parsed.thinking,
            error: parsed.error,
          });
          continue;
        }

        if (role === "toolResult") {
          const callId = String(e.message.toolCallId ?? e.id ?? "");
          if (!callId) continue;
          const call = toolCalls.get(callId);
          const content = toolResultContent({ content: e.message.content });
          const images = content.images
            .map((attachment) => {
              try {
                return this.storeAttachment(attachment);
              } catch {
                return null;
              }
            })
            .filter((ref): ref is ChatAttachmentRef => ref !== null);
          this.items.push({
            id: `tool-${callId}`,
            role: "tool",
            at,
            tool: {
              callId,
              name: String(e.message.toolName ?? call?.name ?? "工具"),
              args: call?.args,
              resultText: truncate(content.text),
              images: images.length > 0 ? images : undefined,
              isError: Boolean(e.message.isError),
              running: false,
            },
          });
        }
      }
    } catch {
      // 历史回填是增强；失败时保持空时间线，不影响新对话
    }
  }

  // ==========================================================================
  // 生命周期
  // ==========================================================================

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    this.unsubscribe?.();
    this.unsubscribe = null;

    // 断开所有 SSE，避免 server.close 被长连接挂住
    for (const client of this.clients) {
      clearInterval(client.heartbeat);
      try {
        client.res.end();
      } catch { /* 已断开 */ }
    }
    this.clients.clear();

    // 挂起的对话框按拒绝处理（fail-closed）
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.resolve(defaultDialogValue(entry.request.method));
      this.pending.delete(id);
    }

    this.attachmentStore.clear();
    this.attachmentBytes = 0;
  }

  // ==========================================================================
  // 附件缓存
  // ==========================================================================

  /** 把附件 base64 放进有界缓存，时间线只保留引用 */
  private storeAttachment(attachment: ChatAttachment): ChatAttachmentRef {
    const match = attachment.dataUrl.match(/^data:([^;,]+);base64,(.*)$/);
    if (!match) throw new ClientError("附件格式不是 base64 data URL");
    const mimeType = match[1].toLowerCase();
    if (!ALLOWED_ATTACHMENT_MIME.has(mimeType)) {
      throw new ClientError(`不支持的图片类型: ${mimeType}`);
    }
    const id = `att-${this.nextItemIdValue()}`;
    const stored: StoredAttachment = { mimeType, data: match[2], bytes: match[2].length };
    this.attachmentStore.set(id, stored);
    this.attachmentBytes += stored.bytes;
    this.evictAttachments();
    return { id, name: attachment.name, mimeType: stored.mimeType };
  }

  /** 超出上限时淘汰最旧的附件（至少保留最新一张） */
  private evictAttachments(): void {
    while (this.attachmentBytes > ATTACHMENT_STORE_LIMIT && this.attachmentStore.size > 1) {
      const oldest = this.attachmentStore.keys().next();
      if (oldest.done) break;
      const stored = this.attachmentStore.get(oldest.value);
      this.attachmentStore.delete(oldest.value);
      if (stored) this.attachmentBytes -= stored.bytes;
    }
  }

  /** 前端按引用取图（找不到说明已过期/被淘汰） */
  getAttachment(id: string): { mimeType: string; data: string } | null {
    const stored = this.attachmentStore.get(id);
    return stored ? { mimeType: stored.mimeType, data: stored.data } : null;
  }

  // ==========================================================================
  // 状态与快照
  // ==========================================================================

  /**
   * v0.32 CT-1：分析上下文挂在这个会话所在的项目上。
   * 与 snapshot 的 sessionCwd 同源，切项目时不会串。
   */
  projectDir(): string {
    return this.session.sessionManager.getCwd();
  }

  /** 当前分析上下文（只读；PATCH 走 route 层校验） */
  getAnalysisContext(): AnalysisContextState {
    return analysisContextStore.get(this.projectDir());
  }

  /** 直接覆盖上下文（仅供路由层在校验通过后调用） */
  applyAnalysisContext(patch: AnalysisContextPatch, knownColumns?: Set<string>) {
    return analysisContextStore.patch(this.projectDir(), patch, { knownColumns });
  }

  snapshot(): ChatSnapshot {
    const model = this.session.model;
    return {
      available: true,
      sessionCwd: this.session.sessionManager.getCwd(),
      model: model ? { provider: model.provider, id: model.id, name: model.name ?? model.id } : undefined,
      streaming: this.session.isStreaming,
      queue: {
        steering: this.session.getSteeringMessages().length,
        followUp: this.session.getFollowUpMessages().length,
      },
      contextUsage: this.session.getContextUsage(),
      items: this.items.slice(),
      pendingDialogs: [...this.pending.values()].map((entry) => entry.request),
      skills: this.listSkills(),
      leaseHolder: this.lease,
      analysisContext: this.getAnalysisContext(),
      seq: this.seq - 1,
    };
  }

  /** 技能清单（含 owned 标记，前端默认只列本扩展的 5 个数据技能） */
  listSkills(): ChatSkillInfo[] {
    try {
      return this.session.resourceLoader.getSkills().skills.map((skill) => ({
        name: skill.name,
        description: skill.description,
        owned: DATA_SKILL_NAMES.has(skill.name),
      }));
    } catch (err) {
      logger.warn(`技能清单读取失败: ${errorText(err)}`);
      return [];
    }
  }

  // ==========================================================================
  // SSE
  // ==========================================================================

  /**
   * 建立 SSE 连接。
   *
   * - `clientId` 非空时即夺取编辑租约（最新标签页可写，旧标签收到 state 后转只读）
   * - `Last-Event-ID` 落在缓冲区内 → 只补发该 id 之后的事件；否则下发完整快照
   */
  stream(req: Request, res: Response): void {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write("retry: 3000\n\n");

    const clientId = String(req.query.clientId ?? "");
    // v0.23 W-4：SSE 连接只注册，不自动抢占编辑租约。
    // 用户需要显式点击「接管编辑」（POST /api/chat/lease）。

    // 每次新连接都先发权威快照。
    // 只靠 Last-Event-ID 续传在「进程重启后 id 落在新序列内」时仍会漏事件，
    // 而快照现在只含附件引用，体积可控，直接发快照是最稳的语义。
    writeEvent(res, { seq: this.seq - 1, type: "snapshot", payload: this.snapshot() });

    const client: SSEClient = {
      clientId,
      res,
      heartbeat: setInterval(() => {
        try {
          res.write(": ping\n\n");
        } catch { /* 连接已断 */ }
      }, HEARTBEAT_MS),
    };
    this.clients.add(client);

    req.on("close", () => {
      clearInterval(client.heartbeat);
      this.clients.delete(client);
      if (this.lease !== null && this.lease === client.clientId) {
        // v0.23 W-4：持有者断开后不自动移交给别的标签页，
        // 由用户在新标签页显式点击「接管编辑」。
        this.lease = null;
        this.emitState();
      }
    });
  }

  // ==========================================================================
  // 发送 / 中断 / 对话框
  // ==========================================================================

  /**
   * 发送一轮消息。
   *
   * - 空闲 → 立即开始新一轮
   * - 忙碌 → 以 followUp 排队（「打断」是独立的 stop 接口）
   * - 选技能 → 用 `/skill:<name>` 让 SDK 按原生格式注入技能块
   *
   * 注意：`session.prompt()` 会等到整轮结束才 resolve，因此这里用
   * `preflightResult` 只等「是否被接受」，接受后转入后台执行。
   */
  async sendMessage(input: ChatSendInput): Promise<{ queued: boolean }> {
    if (this.disposed) throw new Error("对话已关闭");

    const text = (input.text ?? "").trim();
    const skillName = input.skill?.trim() || undefined;
    const attachments = input.images ?? [];
    if (!text && !skillName && attachments.length === 0) {
      throw new ClientError("消息不能为空");
    }

    if (skillName && !this.listSkills().some((skill) => skill.name === skillName)) {
      throw new ClientError(`未知技能: ${skillName}`);
    }

    const promptText = skillName
      ? `/skill:${skillName}${text ? ` ${text}` : ""}`
      : text;

    // 乐观回显：队列中的消息也能立刻看到（附件只回显引用，原图进有界缓存）
    const attachmentRefs = attachments.length > 0
      ? attachments.map((attachment) => this.storeAttachment(attachment))
      : undefined;
    this.addItem({
      id: this.nextItemIdValue(),
      role: "user",
      at: Date.now(),
      text,
      skill: skillName,
      attachments: attachmentRefs,
    });
    this.pendingUserEcho += 1;

    const streaming = this.session.isStreaming;
    if (!streaming && !this.session.model) {
      this.notice("尚未配置模型，无法发送消息", "error");
      throw new ClientError("尚未配置模型，无法发送消息");
    }

    const images = attachments.map(toImageContent);
    await new Promise<void>((resolve, reject) => {
      let accepted = false;
      let settled = false;
      const running = this.session.prompt(promptText, {
        ...(images.length > 0 ? { images } : {}),
        ...(streaming ? { streamingBehavior: "followUp" as const } : {}),
        preflightResult: (ok: boolean) => {
          if (ok && !settled) {
            settled = true;
            accepted = true;
            resolve();
          }
        },
      });
      void running.catch((err: unknown) => {
        const text = errorText(err);
        if (!accepted) {
          settled = true;
          reject(new ClientError(text));
          return;
        }
        this.notice(`执行失败: ${text}`, "error");
      });
    });

    return { queued: streaming };
  }

  /** 中断当前回合（等价 TUI 的 Esc） */
  async abort(): Promise<void> {
    try {
      await this.session.abort();
    } finally {
      this.emitState();
    }
  }

  /** 前端应答某个对话框（找不到则返回 false） */
  respondDialog(id: string, value: UIDialogResponse): boolean {
    const entry = this.pending.get(id);
    if (!entry) return false;

    const normalized = normalizeDialogValue(entry.request, value);
    this.finishDialog(id, normalized, "answered");
    return true;
  }

  isWritable(clientId: string): boolean {
    // v0.23 W-4：没有租约时一律只读，必须显式 claimLease（接管编辑）。
    if (!clientId) return false;
    return this.lease === clientId;
  }

  /** 夺取编辑租约（需用户显式触发；旧标签收到 state 后转只读） */
  claimLease(clientId: string): void {
    if (!clientId || this.lease === clientId) return;
    this.lease = clientId;
    this.emitState();
  }

  // ==========================================================================
  // WebUIBridge：对话框 + 通知
  // ==========================================================================

  request(request: UIDialogRequest): Promise<UIDialogResponse> {
    if (this.disposed) return Promise.resolve(defaultDialogValue(request.method));

    return new Promise<UIDialogResponse>((resolve) => {
      const id = `dlg-${this.nextItemIdValue()}`;
      const timeout = request.timeout && request.timeout > 0 ? request.timeout : DEFAULT_DIALOG_TIMEOUT_MS;
      const pending: PendingDialog = {
        id,
        method: request.method,
        title: request.title,
        message: request.message,
        options: request.options,
        placeholder: request.placeholder,
        timeout,
        requestedAt: Date.now(),
      };
      const timer = setTimeout(() => {
        this.finishDialog(id, defaultDialogValue(request.method), "timeout");
      }, timeout);
      timer.unref?.();

      this.pending.set(id, { request: pending, resolve, timer });
      this.emit("ui_request", pending);
    });
  }

  notify(message: string, level: "info" | "warning" | "error" = "info"): void {
    this.notice(message, level);
  }

  // ==========================================================================
  // 内部：事件归并
  // ==========================================================================

  private handleSessionEvent(event: unknown): void {
    if (this.disposed) return;
    const typed = event as { type: string } & Record<string, unknown>;

    switch (typed.type) {
      case "agent_start":
        this.emitState();
        break;
      case "agent_end":
        this.emitState();
        break;

      case "message_start":
        this.handleMessageStart(typed.message as ChatMessageLike);
        break;
      case "message_update":
        this.handleMessageUpdate(
          typed.message as ChatMessageLike,
          typed.assistantMessageEvent as { type: string; delta?: string },
        );
        break;
      case "message_end":
        this.handleMessageEnd(typed.message as ChatMessageLike);
        break;

      case "tool_execution_start":
        this.handleToolStart(
          String(typed.toolCallId ?? ""),
          String(typed.toolName ?? ""),
          typed.args,
        );
        break;
      case "tool_execution_end":
        this.handleToolEnd(
          String(typed.toolCallId ?? ""),
          String(typed.toolName ?? ""),
          typed.result,
          typed.isError === true,
        );
        break;

      case "queue_update":
        this.emitState();
        break;

      default:
        break;
    }
  }

  private handleMessageStart(message: ChatMessageLike): void {
    if (message?.role === "user") {
      // v0.31 AC-3：上一轮若没收尾（中断/直接停在工具结果上），
      // 把攒下的卡片补挂到最后一条助手消息上，再开新一轮。
      this.flushTurnCards();
      if (this.pendingUserEcho > 0) {
        this.pendingUserEcho -= 1;
        return;
      }
      const { text, skill, attachments } = parseUserMessage(message);
      let attachmentRefs: ChatAttachmentRef[] | undefined;
      if (attachments.length > 0) {
        try {
          attachmentRefs = attachments.map((attachment) => this.storeAttachment(attachment));
        } catch {
          // 历史消息里的异常图片格式不影响时间线重建
          attachmentRefs = undefined;
        }
      }
      this.addItem({
        id: this.nextItemIdValue(),
        role: "user",
        at: message.timestamp ?? Date.now(),
        text,
        skill,
        attachments: attachmentRefs,
      });
      return;
    }

    if (message?.role === "assistant") {
      const item: ChatItem = {
        id: this.nextItemIdValue(),
        role: "assistant",
        at: message.timestamp ?? Date.now(),
        text: "",
        thinking: "",
        streaming: true,
      };
      this.currentAssistantId = item.id;
      this.addItem(item);
    }
  }

  private handleMessageUpdate(
    _message: ChatMessageLike,
    delta: { type: string; delta?: string },
  ): void {
    const id = this.currentAssistantId;
    if (!id || !delta) return;
    const item = this.findItem(id);
    if (!item) return;

    if (delta.type === "text_delta" && delta.delta) {
      item.text = `${item.text ?? ""}${delta.delta}`;
      this.emit("delta", { itemId: id, kind: "text", delta: delta.delta });
    } else if (delta.type === "thinking_delta" && delta.delta) {
      item.thinking = `${item.thinking ?? ""}${delta.delta}`;
      this.emit("delta", { itemId: id, kind: "thinking", delta: delta.delta });
    }
  }

  private handleMessageEnd(message: ChatMessageLike): void {
    if (message?.role !== "assistant") return;

    const id = this.currentAssistantId;
    this.currentAssistantId = null;
    if (!id) return;
    const item = this.findItem(id);
    if (!item) return;

    const final = parseAssistantMessage(message);
    item.text = final.text;
    item.thinking = final.thinking;
    item.streaming = false;
    item.error = final.error;
    // v0.31 AC-3：卡片只挂在「这一轮的收尾消息」上。
    // stopReason=toolUse 的中间消息只是工具调用的载体，不挂卡，
    // 否则一张卡会散落在几个空壳气泡上。
    if (final.stopReason !== "toolUse" && this.turnCards.length > 0) {
      item.cards = this.turnCards;
      this.turnCards = [];
    }

    // v0.31 AC-4：只在收尾消息上检查归因推测；
    // 本轮跑过分析模板时整轮豁免（模板自己的归因有数据支撑）。
    if (final.stopReason !== "toolUse" && item.text) {
      const speculation = detectUnsupportedCausality(item.text, {
        templateAttribution: this.turnUsedAnalysisTemplate,
      });
      if (speculation.detected) {
        item.speculation = { phrases: speculation.phrases, sentences: speculation.sentences };
      }
    }
    if (final.stopReason !== "toolUse") this.turnUsedAnalysisTemplate = false;

    this.emit("item_end", {
      itemId: id,
      text: item.text,
      thinking: item.thinking,
      error: item.error ?? null,
      stopReason: final.stopReason,
      cards: item.cards ?? null,
      speculation: item.speculation ?? null,
    });
    this.emitState();
  }

  /**
   * v0.31 AC-3：把攒下的卡片挂到最后一条助手消息上。
   *
   * 正常路径是 `handleMessageEnd` 自己消费；这里是兜底——一轮里有卡片但助手消息
   * 没有正常收尾（用户中断、模型报错）时，卡不能凭空消失。
   */
  private flushTurnCards(): void {
    this.turnUsedAnalysisTemplate = false;
    if (this.turnCards.length === 0) return;
    const cards = this.turnCards;
    this.turnCards = [];
    for (let i = this.items.length - 1; i >= 0; i -= 1) {
      const item = this.items[i];
      if (item.role === "assistant") {
        item.cards = [...(item.cards ?? []), ...cards];
        return;
      }
      // 工具条目可以被跳过；遇到用户消息说明本轮没有助手消息可挂，放弃
      if (item.role === "user") return;
    }
  }

  private handleToolStart(callId: string, name: string, args: unknown): void {
    if (!callId) return;
    const item: ChatItem = {
      id: `tool-${callId}`,
      role: "tool",
      at: Date.now(),
      tool: { callId, name, args, running: true },
    };
    const existing = this.findItem(item.id);
    if (existing) {
      existing.tool = item.tool;
      this.emit("item", existing);
      return;
    }
    this.items.push(item);
    this.emit("item", item);
  }

  private handleToolEnd(callId: string, name: string, result: unknown, isError: boolean): void {
    const id = `tool-${callId}`;
    const item = this.findItem(id);
    const parsed = toolResultContent(result);
    const images = parsed.images
      .map((attachment) => {
        try {
          return this.storeAttachment(attachment);
        } catch {
          return null;
        }
      })
      .filter((ref): ref is ChatAttachmentRef => ref !== null);
    const tool: ChatItem["tool"] = {
      callId,
      name: item?.tool?.name ?? name,
      args: item?.tool?.args,
      resultText: truncate(parsed.text),
      images: images.length > 0 ? images : undefined,
      isError,
      running: false,
      card: parsed.card,
    };

    // v0.31 AC-3：卡片攒到本轮，等助手消息结束时一起挂上去。
    // 放在这里而不是像素级地挂到助手 item 上，是因为工具结束时助手消息可能还没开始。
    if (parsed.card) this.turnCards.push(parsed.card);
    // v0.32 CT-1：卡片里的表/口径/数据源并进会话分析上下文，
    // 下一轮注入 P-10 时模型就知道「还在看这些表、用的这个口径」。
    if (parsed.card) {
      try {
        analysisContextStore.mergeCard(this.projectDir(), parsed.card);
      } catch (err) {
        logger.warn(`分析上下文合并失败: ${errorText(err)}`);
      }
    }
    // v0.31 AC-4：跑过分析模板 → 本轮归因豁免
    if ((item?.tool?.name ?? name) === "run_analysis_template") {
      this.turnUsedAnalysisTemplate = true;
    }

    if (item) {
      item.tool = tool;
      this.emit("tool_end", item);
      return;
    }

    const created: ChatItem = { id, role: "tool", at: Date.now(), tool };
    this.items.push(created);
    this.emit("tool_end", created);
  }

  // ==========================================================================
  // 内部：时间线 / 事件
  // ==========================================================================

  private nextItemIdValue(): string {
    const id = `item-${this.nextItemId}`;
    this.nextItemId += 1;
    return id;
  }

  private addItem(item: ChatItem): void {
    this.items.push(item);
    this.emit("item", item);
  }

  private findItem(id: string): ChatItem | undefined {
    return this.items.find((item) => item.id === id);
  }

  private notice(message: string, level: "info" | "warning" | "error"): void {
    logger.debug(`[chat] ${level}: ${message}`);
    const prefix = level === "error" ? "[错误]" : level === "warning" ? "[注意]" : "";
    // 终端仍可见（pida 启动日志），同时进面板消息流
    console.log(`[pida]${prefix ? ` ${prefix}` : ""} ${message}`);

    const item: ChatItem = {
      id: this.nextItemIdValue(),
      role: "notice",
      at: Date.now(),
      text: message,
      noticeLevel: level,
    };
    this.items.push(item);
    this.emit("notice", item);
  }

  private emitState(): void {
    if (this.disposed) return;
    this.emit("state", {
      streaming: this.session.isStreaming,
      queue: {
        steering: this.session.getSteeringMessages().length,
        followUp: this.session.getFollowUpMessages().length,
      },
      contextUsage: this.session.getContextUsage(),
      leaseHolder: this.lease,
      // v0.32 CT-1：卡片合并后上下文会变，前端上下文条跟着刷新
      analysisContext: analysisContextStore.get(this.projectDir()),
    });
  }

  private emit(type: ChatEventType, payload: unknown): void {
    const envelope: ChatEventEnvelope = { seq: this.seq, type, payload };
    this.seq += 1;
    this.events.push(envelope);
    if (this.events.length > EVENT_BUFFER_LIMIT) {
      this.events.splice(0, this.events.length - EVENT_BUFFER_LIMIT);
    }
    for (const client of this.clients) {
      writeEvent(client.res, envelope);
    }
  }

  private finishDialog(id: string, value: UIDialogResponse, reason: "answered" | "timeout"): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(id);
    this.emit("ui_closed", { id, value, reason });
    entry.resolve(value);
  }
}

/** 参数错误（路由映射为 400） */
export class ClientError extends Error {}

// ============================================================================
// 辅助
// ============================================================================

interface ChatContentBlock {
  type: string;
  text?: string;
  thinking?: string;
  data?: string;
  mimeType?: string;
  id?: string;
  name?: string;
  arguments?: unknown;
}

interface ChatMessageLike {
  role?: string;
  timestamp?: number;
  content?: string | ChatContentBlock[];
  stopReason?: string;
  errorMessage?: string;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
}

function parseUserMessage(message: ChatMessageLike): {
  text: string;
  skill?: string;
  attachments: ChatAttachment[];
} {
  const blocks = Array.isArray(message.content) ? message.content : [];
  const textBlocks = Array.isArray(message.content)
    ? message.content.filter((block) => block.type === "text").map((block) => block.text ?? "")
    : [String(message.content ?? "")];
  const rawText = textBlocks.join("\n").trim();

  let text = rawText;
  let skill: string | undefined;
  const parsed = parseSkillBlock(rawText);
  if (parsed) {
    text = parsed.userMessage ?? "";
    skill = parsed.name;
  }

  const attachments: ChatAttachment[] = blocks
    .filter((block) => block.type === "image" && block.data)
    .map((block) => ({
      mimeType: block.mimeType ?? "image/png",
      dataUrl: `data:${block.mimeType ?? "image/png"};base64,${block.data}`,
    }));

  return { text, skill, attachments };
}

function parseAssistantMessage(message: ChatMessageLike): {
  text: string;
  thinking: string;
  error?: string;
  stopReason?: string;
} {
  const blocks = Array.isArray(message.content) ? message.content : [];
  const text = blocks.filter((block) => block.type === "text").map((block) => block.text ?? "").join("");
  const thinking = blocks.filter((block) => block.type === "thinking").map((block) => block.thinking ?? "").join("");
  return {
    text,
    thinking,
    error: message.stopReason === "error" ? message.errorMessage ?? "模型调用失败" : undefined,
    stopReason: message.stopReason,
  };
}

/**
 * v0.23：工具结果拆成文本 + 图片。
 *
 * 图片只保留 dataUrl 供调用方写入有界附件缓存，避免把 base64 塞进时间线/SSE。
 */
function toolResultContent(result: unknown): {
  text: string;
  images: ChatAttachment[];
  card?: AnswerCard;
} {
  const card = result && typeof result === "object"
    ? readAnswerCard((result as { details?: unknown }).details)
    : undefined;
  if (!result || typeof result !== "object") return { text: "", images: [], card };
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return { text: "", images: [], card };

  const texts: string[] = [];
  const images: ChatAttachment[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const typed = block as ChatContentBlock;
    if (typed.type === "text") {
      if (typed.text) texts.push(typed.text);
    } else if (typed.type === "image" && typed.data) {
      images.push({
        mimeType: typed.mimeType ?? "image/png",
        dataUrl: `data:${typed.mimeType ?? "image/png"};base64,${typed.data}`,
      });
    }
  }
  return { text: texts.join("\n"), images, card };
}

function truncate(text: string): string {
  if (text.length <= TOOL_RESULT_LIMIT) return text;
  return `${text.slice(0, TOOL_RESULT_LIMIT)}\n…（已截断，共 ${text.length} 字）`;
}

function toImageContent(attachment: ChatAttachment): { type: "image"; data: string; mimeType: string } {
  const match = attachment.dataUrl.match(/^data:([^;,]+);base64,(.*)$/);
  if (!match) throw new ClientError("附件格式不是 base64 data URL");
  return { type: "image", data: match[2], mimeType: match[1] };
}

function defaultDialogValue(method: UIDialogRequest["method"]): UIDialogResponse {
  return method === "confirm" ? false : undefined;
}

function normalizeDialogValue(entry: PendingDialog, value: UIDialogResponse): UIDialogResponse {
  if (entry.method === "confirm") return value === true;
  if (typeof value !== "string") return undefined;
  if (entry.method === "select") {
    return entry.options?.includes(value) ? value : undefined;
  }
  return value;
}

function writeEvent(res: Response, envelope: ChatEventEnvelope): void {
  try {
    res.write(`id: ${envelope.seq}\ndata: ${JSON.stringify(envelope)}\n\n`);
  } catch (err) {
    logger.debug(`SSE 写入失败: ${errorText(err)}`);
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
