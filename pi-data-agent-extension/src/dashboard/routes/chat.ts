/**
 * v0.19 P2 — 对话路由
 *
 * GET  /api/chat/state    → 当前快照（含 available，前端据此决定是否建立 SSE）
 * GET  /api/chat/stream   → SSE 事件流（Last-Event-ID 续传，gap 回退快照）
 * GET  /api/chat/skills   → 技能清单
 * POST /api/chat/message  → 发送消息（文本 + 附件 + 技能；忙碌时排队）
 * POST /api/chat/stop     → 中断当前回合
 * POST /api/chat/dialog   → 确认门 / 选择 / 输入应答
 *
 * 对话挂在项目作用域之前：会话绑定的是 pida 启动时的项目，切换浏览项目不影响对话。
 */

import { Router } from "express";
import type { Request, Response } from "express";
import { randomUUID } from "node:crypto";

import { ChatService, ClientError } from "../chat/service.js";
import type { ChatAttachment, ChatSendInput } from "../chat/types.js";
import { buildDrillSql, type DrillAction } from "../../analysis/drill.js";

/** 单轮最多附件数 */
const MAX_ATTACHMENTS = 4;

/** 单张图片 base64 长度上限（约 6MB 原图） */
const MAX_ATTACHMENT_CHARS = 9_000_000;

/** 允许的图片 MIME */
const ALLOWED_IMAGE_MIME = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

/** 单条消息文本上限 */
const MAX_MESSAGE_CHARS = 20_000;

const UNAVAILABLE_MESSAGE =
  "对话仅在 `npx pida` 启动的面板中可用；当前面板由 TUI 的 /dashboard 启动，请回终端对话";

function fail(res: Response, status: number, code: string, message: string): void {
  res.status(status).json({ error: { code, message }, meta: { requestId: randomUUID() } });
}

function requireChat(chat: ChatService | null, res: Response): chat is ChatService {
  if (!chat) {
    fail(res, 409, "CHAT_UNAVAILABLE", UNAVAILABLE_MESSAGE);
    return false;
  }
  return true;
}

/** 校验并规范化附件（不落盘，只作为本轮 PromptOptions.images） */
function parseAttachments(raw: unknown): ChatAttachment[] | { error: string } {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) return { error: "附件格式错误" };
  if (raw.length > MAX_ATTACHMENTS) return { error: `最多 ${MAX_ATTACHMENTS} 张图片` };

  const result: ChatAttachment[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") return { error: "附件格式错误" };
    const candidate = entry as { name?: unknown; mimeType?: unknown; dataUrl?: unknown };
    const mimeType = typeof candidate.mimeType === "string" ? candidate.mimeType : "";
    const dataUrl = typeof candidate.dataUrl === "string" ? candidate.dataUrl : "";
    if (!ALLOWED_IMAGE_MIME.has(mimeType)) return { error: `不支持的图片类型: ${mimeType || "未知"}` };
    if (!dataUrl.startsWith(`data:${mimeType};base64,`)) return { error: "图片数据格式错误" };
    if (dataUrl.length > MAX_ATTACHMENT_CHARS) return { error: "单张图片超过大小限制（约 6MB）" };
    result.push({
      name: typeof candidate.name === "string" ? candidate.name.slice(0, 120) : undefined,
      mimeType,
      dataUrl,
    });
  }
  return result;
}

export function createChatRouter(chat: ChatService | null): Router {
  const router = Router();

  /** 快照（不建立长连接） */
  router.get("/api/chat/state", (_req: Request, res: Response) => {
    if (!chat) {
      res.json({ data: { available: false, message: UNAVAILABLE_MESSAGE }, meta: { requestId: randomUUID() } });
      return;
    }
    res.json({ data: chat.snapshot(), meta: { requestId: randomUUID() } });
  });

  /** 技能清单 */
  router.get("/api/chat/skills", (_req: Request, res: Response) => {
    if (!requireChat(chat, res)) return;
    res.json({ data: { skills: chat.listSkills() }, meta: { requestId: randomUUID() } });
  });

  /** SSE 事件流 */
  router.get("/api/chat/stream", (req: Request, res: Response) => {
    if (!chat) {
      res.status(503).type("text/plain").send(UNAVAILABLE_MESSAGE);
      return;
    }
    chat.stream(req, res);
  });

  /**
   * v0.23 W-4：显式接管编辑租约。
   * SSE 连接不再自动抢占；前端「接管编辑」按钮调用本接口。
   */
  router.post("/api/chat/lease", (req: Request, res: Response) => {
    if (!requireChat(chat, res)) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const clientId = typeof body.clientId === "string" ? body.clientId : "";
    if (!clientId) {
      fail(res, 400, "CLIENT_ID_REQUIRED", "缺少 clientId");
      return;
    }
    chat.claimLease(clientId);
    res.json({ data: { leaseHolder: chat.snapshot().leaseHolder }, meta: { requestId: randomUUID() } });
  });

  /** 附件按引用读取（时间线不再携带 base64） */
  router.get("/api/chat/attachment/:id", (req: Request, res: Response) => {
    if (!requireChat(chat, res)) return;
    const attachment = chat.getAttachment(String(req.params.id));
    if (!attachment) {
      fail(res, 404, "ATTACHMENT_NOT_FOUND", "附件不存在或已过期");
      return;
    }
    res.setHeader("Content-Type", attachment.mimeType);
    res.setHeader("Cache-Control", "no-store");
    res.send(Buffer.from(attachment.data, "base64"));
  });

  /** 发送消息 */
  router.post("/api/chat/message", (req: Request, res: Response) => {
    if (!requireChat(chat, res)) return;

    const body = (req.body ?? {}) as Record<string, unknown>;
    const clientId = typeof body.clientId === "string" ? body.clientId : "";
    if (!clientId) {
      fail(res, 400, "CLIENT_ID_REQUIRED", "缺少 clientId");
      return;
    }
    if (!chat.isWritable(clientId)) {
      fail(res, 409, "LEASE_REQUIRED", "另一个标签页正在编辑对话，请在该标签页操作");
      return;
    }

    const text = typeof body.text === "string" ? body.text.trim() : "";
    const skill = typeof body.skill === "string" && body.skill.trim() ? body.skill.trim() : undefined;
    if (text.length > MAX_MESSAGE_CHARS) {
      fail(res, 400, "MESSAGE_TOO_LONG", `消息超过 ${MAX_MESSAGE_CHARS} 字`);
      return;
    }

    const attachments = parseAttachments(body.images);
    if (!Array.isArray(attachments)) {
      fail(res, 400, "INVALID_ATTACHMENT", attachments.error);
      return;
    }

    const input: ChatSendInput = { text, skill, images: attachments, clientId };
    chat.sendMessage(input)
      .then((result) => {
        res.json({ data: { queued: result.queued }, meta: { requestId: randomUUID() } });
      })
      .catch((err: unknown) => {
        if (err instanceof ClientError) {
          fail(res, 400, "INVALID_MESSAGE", err.message);
          return;
        }
        fail(res, 500, "CHAT_SEND_FAILED", err instanceof Error ? err.message : "发送失败");
      });
  });

  /** 中断当前回合 */
  router.post("/api/chat/stop", (req: Request, res: Response) => {
    if (!requireChat(chat, res)) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const clientId = typeof body.clientId === "string" ? body.clientId : "";
    if (!clientId) {
      fail(res, 400, "CLIENT_ID_REQUIRED", "缺少 clientId");
      return;
    }
    if (!chat.isWritable(clientId)) {
      fail(res, 409, "LEASE_REQUIRED", "另一个标签页正在编辑对话，请在该标签页操作");
      return;
    }
    chat.abort()
      .then(() => res.json({ data: { stopped: true }, meta: { requestId: randomUUID() } }))
      .catch((err: unknown) => {
        fail(res, 500, "CHAT_STOP_FAILED", err instanceof Error ? err.message : "中断失败");
      });
  });

  /**
   * v0.32 CT-1：分析上下文。
   * 命名走 /api/chat/*，与 v0.25 的 /api/context/*（注入检查器，只读）区分开。
   */
  router.get("/api/chat/context", (_req: Request, res: Response) => {
    if (!requireChat(chat, res)) return;
    res.json({ data: chat.getAnalysisContext(), meta: { requestId: randomUUID() } });
  });

  router.patch("/api/chat/context", (req: Request, res: Response) => {
    if (!requireChat(chat, res)) return;

    const body = (req.body ?? {}) as Record<string, unknown>;
    const clientId = typeof body.clientId === "string" ? body.clientId : "";
    if (!clientId) {
      fail(res, 400, "CLIENT_ID_REQUIRED", "缺少 clientId");
      return;
    }
    if (!chat.isWritable(clientId)) {
      fail(res, 409, "LEASE_REQUIRED", "另一个标签页正在编辑对话，请在该标签页操作");
      return;
    }

    const result = chat.applyAnalysisContext(body as Parameters<typeof chat.applyAnalysisContext>[0]);
    if (!result.ok) {
      fail(res, 400, "INVALID_CONTEXT", result.reason);
      return;
    }
    res.json({ data: result.state, meta: { requestId: randomUUID() } });
  });

  /**
   * v0.32 CT-2：下钻 SQL 生成。
   *
   * 纯计算、不执行、不改状态——所以不走租约，也不需要写令牌；
   * 生成结果由前端交给查询页执行，执行路径原有的安全链一条不少。
   */
  router.post("/api/chat/drill", (req: Request, res: Response) => {
    if (!requireChat(chat, res)) return;

    const body = (req.body ?? {}) as Record<string, unknown>;
    const baseSql = typeof body.baseSql === "string" ? body.baseSql : "";
    const action = typeof body.action === "string" ? (body.action as DrillAction) : ("" as DrillAction);
    const params = body.params && typeof body.params === "object"
      ? (body.params as Record<string, unknown>)
      : undefined;

    const result = buildDrillSql({ baseSql, action, params });
    if (!result.ok) {
      fail(res, 400, "DRILL_UNSUPPORTED", result.reason);
      return;
    }
    res.json({ data: result, meta: { requestId: randomUUID() } });
  });

  /** 对话框应答 */
  router.post("/api/chat/dialog", (req: Request, res: Response) => {
    if (!requireChat(chat, res)) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const clientId = typeof body.clientId === "string" ? body.clientId : "";
    if (!clientId) {
      fail(res, 400, "CLIENT_ID_REQUIRED", "缺少 clientId");
      return;
    }
    if (!chat.isWritable(clientId)) {
      fail(res, 409, "LEASE_REQUIRED", "另一个标签页正在编辑对话，请在该标签页操作");
      return;
    }
    const id = typeof body.id === "string" ? body.id : "";
    if (!id) {
      fail(res, 400, "INVALID_DIALOG", "缺少对话框 id");
      return;
    }
    const value = body.value as boolean | string | undefined;
    if (!chat.respondDialog(id, value)) {
      fail(res, 404, "DIALOG_NOT_FOUND", "该对话框已失效（可能已超时）");
      return;
    }
    res.json({ data: { ok: true }, meta: { requestId: randomUUID() } });
  });

  return router;
}
