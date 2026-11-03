/**
 * v0.19 P2 — 对话服务与对话路由
 *
 * 覆盖：
 * - 事件归并：assistant 文本/思考增量、工具调用开始结束、用户消息回显
 * - 确认门：SSE 下发 ui_request → 应答 resolve；超时按 fail-closed
 * - 编辑租约：首个标签页可写，新标签页夺取后旧标签页只读
 * - 发送：技能以 `/skill:<name>` 注入，忙碌时 followUp
 * - 路由：pida 未启动对话时返回 CHAT_UNAVAILABLE；非法附件被拒
 *
 * 会话用鸭子类型替身，不启动真实 AgentSession（不调 LLM、不碰 DuckDB）。
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import type { Request, Response } from "express";

import { ChatService } from "../dashboard/chat/service.js";
import { createChatRouter } from "../dashboard/routes/chat.js";
import type { AgentSession } from "@earendil-works/pi-coding-agent";

interface FakeSession {
  session: AgentSession;
  emit: (event: unknown) => void;
  prompts: Array<{ text: string; options: Record<string, unknown> }>;
  setStreaming: (value: boolean) => void;
}

/** 构造最小 AgentSession 替身（只实现 ChatService 用到的成员） */
function makeFakeSession(options: {
  streaming?: boolean;
  skills?: Array<{ name: string; description: string; owned?: boolean }>;
  entries?: unknown[];
  promptImpl?: (text: string, opts: Record<string, unknown>) => Promise<void>;
} = {}): FakeSession {
  const listeners: Array<(event: unknown) => void> = [];
  const prompts: Array<{ text: string; options: Record<string, unknown> }> = [];
  const state = { streaming: options.streaming === true };

  const session = {
    subscribe: (listener: (event: unknown) => void) => {
      listeners.push(listener);
      return () => {
        const index = listeners.indexOf(listener);
        if (index >= 0) listeners.splice(index, 1);
      };
    },
    get isStreaming() {
      return state.streaming;
    },
    model: { provider: "test", id: "test-model", name: "Test Model" },
    getSteeringMessages: () => [] as string[],
    getFollowUpMessages: () => [] as string[],
    getContextUsage: () => ({ tokens: 128, contextWindow: 8000, percent: 2 }),
    resourceLoader: {
      getSkills: () => ({
        skills: (options.skills ?? []).map((skill) => ({
          name: skill.name,
          description: skill.description,
          filePath: `/tmp/${skill.name}/SKILL.md`,
          baseDir: `/tmp/${skill.name}`,
          disableModelInvocation: false,
          sourceInfo: { path: `/tmp/${skill.name}`, scope: "project" },
        })),
        diagnostics: [],
      }),
    },
    prompt: async (text: string, promptOptions: Record<string, unknown>) => {
      prompts.push({ text, options: promptOptions });
      (promptOptions.preflightResult as ((ok: boolean) => void) | undefined)?.(true);
      if (options.promptImpl) return options.promptImpl(text, promptOptions);
      // 默认模拟整轮执行：接受后一直挂起（sendMessage 只等 preflight）
      return new Promise<void>(() => {});
    },
    abort: async () => {},
    sessionManager: {
      getCwd: () => "/tmp/project",
      getBranch: () => options.entries ?? [],
    },
  } as unknown as AgentSession;

  return {
    session,
    emit: (event) => { for (const listener of [...listeners]) listener(event); },
    prompts,
    setStreaming: (value) => { state.streaming = value; },
  };
}

const assistantStart = (text = "") => ({
  type: "message_start",
  message: { role: "assistant", content: text ? [{ type: "text", text }] : [], timestamp: Date.now() },
});
const assistantDelta = (delta: string) => ({
  type: "message_update",
  message: { role: "assistant", content: [], timestamp: Date.now() },
  assistantMessageEvent: { type: "text_delta", delta },
});
const assistantEnd = (text: string, stopReason = "stop") => ({
  type: "message_end",
  message: { role: "assistant", content: [{ type: "text", text }], stopReason, usage: {}, timestamp: Date.now() },
});

const services: ChatService[] = [];
function makeService(options?: Parameters<typeof makeFakeSession>[0]): { chat: ChatService; fake: FakeSession } {
  const fake = makeFakeSession(options);
  const chat = new ChatService(fake.session);
  services.push(chat);
  return { chat, fake };
}

afterEach(() => {
  for (const chat of services) chat.dispose();
  services.length = 0;
  vi.useRealTimers();
});

// ============================================================================
// 事件归并
// ============================================================================

describe("ChatService 事件归并", () => {
  it("assistant 增量累积，message_end 以最终内容为准", () => {
    const { chat, fake } = makeService();
    fake.emit(assistantStart());
    fake.emit(assistantDelta("你"));
    fake.emit(assistantDelta("好"));

    const snapshot = chat.snapshot();
    expect(snapshot.available).toBe(true);
    expect(snapshot.items).toHaveLength(1);
    expect(snapshot.items[0].role).toBe("assistant");
    expect(snapshot.items[0].text).toBe("你好");
    expect(snapshot.items[0].streaming).toBe(true);

    fake.emit(assistantEnd("你好，我是助手"));
    const after = chat.snapshot();
    expect(after.items[0].text).toBe("你好，我是助手");
    expect(after.items[0].streaming).toBe(false);
  });

  it("thinking 增量单独折叠存储", () => {
    const { chat, fake } = makeService();
    fake.emit(assistantStart());
    fake.emit({
      type: "message_update",
      message: { role: "assistant", content: [], timestamp: Date.now() },
      assistantMessageEvent: { type: "thinking_delta", delta: "先看表结构" },
    });
    expect(chat.snapshot().items[0].thinking).toBe("先看表结构");
    expect(chat.snapshot().items[0].text).toBe("");
  });

  it("工具调用开始 → 完成，结果文本截断可读", () => {
    const { chat, fake } = makeService();
    fake.emit({ type: "tool_execution_start", toolCallId: "call-1", toolName: "query_data", args: { sql: "select 1" } });
    const running = chat.snapshot().items.find((item) => item.role === "tool");
    expect(running?.tool?.running).toBe(true);
    expect(running?.tool?.name).toBe("query_data");

    fake.emit({
      type: "tool_execution_end",
      toolCallId: "call-1",
      toolName: "query_data",
      result: { content: [{ type: "text", text: "1 行结果" }] },
      isError: false,
    });
    const done = chat.snapshot().items.find((item) => item.role === "tool");
    expect(done?.tool?.running).toBe(false);
    expect(done?.tool?.resultText).toBe("1 行结果");

    // 同一 callId 不会重复插条目
    expect(chat.snapshot().items.filter((item) => item.role === "tool")).toHaveLength(1);
  });

  it("工具返回图片 → 附件引用 + 可取回（v0.23）", () => {
    const { chat, fake } = makeService();
    fake.emit({ type: "tool_execution_start", toolCallId: "call-img", toolName: "visualize", args: { sql: "select 1" } });
    fake.emit({
      type: "tool_execution_end",
      toolCallId: "call-img",
      toolName: "visualize",
      result: {
        content: [
          { type: "text", text: "图表已生成" },
          { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUg==" },
        ],
      },
      isError: false,
    });

    const done = chat.snapshot().items.find((item) => item.role === "tool");
    expect(done?.tool?.resultText).toBe("图表已生成");
    expect(done?.tool?.images).toHaveLength(1);
    expect(done?.tool?.images?.[0].mimeType).toBe("image/png");

    const stored = chat.getAttachment(done!.tool!.images![0].id);
    expect(stored?.mimeType).toBe("image/png");
    expect(stored?.data).toBe("iVBORw0KGgoAAAANSUhEUg==");
  });

  it("外部送达的用户消息（非本面板发送）正常入流", () => {
    const { chat, fake } = makeService();
    fake.emit({
      type: "message_start",
      message: { role: "user", content: [{ type: "text", text: "帮我看看销售数据" }], timestamp: Date.now() },
    });
    const items = chat.snapshot().items;
    expect(items[0].role).toBe("user");
    expect(items[0].text).toBe("帮我看看销售数据");
  });

  it("session 关闭后 dispose 幂等且不再收事件", () => {
    const { chat, fake } = makeService();
    fake.emit(assistantStart());
    chat.dispose();
    chat.dispose();
    fake.emit(assistantDelta("x"));
    expect(chat.snapshot().items).toHaveLength(1);
  });
});

// ============================================================================
// 发送
// ============================================================================

describe("ChatService 发送", () => {
  it("技能以 /skill:<name> 注入，并带 clientId 回显", async () => {
    const { chat, fake } = makeService({
      skills: [{ name: "data-exploration", description: "探索数据" }],
    });
    await chat.sendMessage({ text: "看下分布", skill: "data-exploration", clientId: "c1" });

    expect(fake.prompts[0].text).toBe("/skill:data-exploration 看下分布");
    const item = chat.snapshot().items[0];
    expect(item.role).toBe("user");
    expect(item.text).toBe("看下分布");
    expect(item.skill).toBe("data-exploration");
  });

  it("忙碌时以 followUp 排队", async () => {
    const { chat, fake } = makeService({ streaming: true });
    await chat.sendMessage({ text: "下一轮" });
    expect(fake.prompts[0].options.streamingBehavior).toBe("followUp");
  });

  it("图片附件转成 ImageContent 传入", async () => {
    const { chat, fake } = makeService();
    const dataUrl = "data:image/png;base64,iVBORw0KGgo=";
    await chat.sendMessage({
      text: "看这张图",
      images: [{ mimeType: "image/png", dataUrl }],
    });
    const images = fake.prompts[0].options.images as Array<{ type: string; data: string; mimeType: string }>;
    expect(images[0]).toEqual({ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" });
    // 时间线只保留引用（不含 base64），原图从服务端缓存按 id 取
    const ref = chat.snapshot().items[0].attachments?.[0];
    expect(ref?.id).toBeTruthy();
    expect(chat.getAttachment(ref!.id)).toEqual({ mimeType: "image/png", data: "iVBORw0KGgo=" });
  });

  it("空消息与未知技能被拒", async () => {
    const { chat } = makeService({ skills: [{ name: "data-exploration", description: "x" }] });
    await expect(chat.sendMessage({ text: "   " })).rejects.toThrow("消息不能为空");
    await expect(chat.sendMessage({ text: "hi", skill: "nope" })).rejects.toThrow("未知技能");
  });

  it("未配置模型时直接报错（不发起请求）", async () => {
    const fake = makeFakeSession();
    (fake.session as unknown as { model: unknown }).model = undefined;
    const chat = new ChatService(fake.session);
    services.push(chat);
    await expect(chat.sendMessage({ text: "hi" })).rejects.toThrow("尚未配置模型");
    expect(fake.prompts).toHaveLength(0);
  });
});

// ============================================================================
// 确认门
// ============================================================================

describe("ChatService 确认门", () => {
  it("confirm 应答 true 后 resolve 为 true", async () => {
    const { chat } = makeService();
    const pending = chat.request({ method: "confirm", title: "写入 crontab", message: "确认？", timeout: 60_000 });
    const dialog = chat.snapshot().pendingDialogs[0];
    expect(dialog.method).toBe("confirm");

    expect(chat.respondDialog(dialog.id, true)).toBe(true);
    await expect(pending).resolves.toBe(true);
    expect(chat.snapshot().pendingDialogs).toHaveLength(0);
  });

  it("select 只接受候选项；confirm 非 true 视为拒绝", async () => {
    const { chat } = makeService();
    const selectPromise = chat.request({ method: "select", title: "选择方向", options: ["A", "B"] });
    const id = chat.snapshot().pendingDialogs[0].id;
    chat.respondDialog(id, "C");
    await expect(selectPromise).resolves.toBeUndefined();

    const confirmPromise = chat.request({ method: "confirm", title: "确认" });
    chat.respondDialog(chat.snapshot().pendingDialogs[0].id, "yes");
    await expect(confirmPromise).resolves.toBe(false);
  });

  it("超时 fail-closed（confirm → false，input → undefined）", async () => {
    vi.useFakeTimers();
    const { chat } = makeService();
    const confirmPromise = chat.request({ method: "confirm", title: "确认", timeout: 1_000 });
    const inputPromise = chat.request({ method: "input", title: "密码", timeout: 1_000 });

    vi.advanceTimersByTime(1_100);
    await expect(confirmPromise).resolves.toBe(false);
    await expect(inputPromise).resolves.toBeUndefined();
    expect(chat.snapshot().pendingDialogs).toHaveLength(0);
  });
});

// ============================================================================
// 会话恢复（v0.23 W-4）
// ============================================================================

describe("ChatService 历史回填", () => {
  it("从 getBranch 重建 user/assistant/tool 时间线，含工具图片与参数", () => {
    const { chat } = makeService({
      entries: [
        {
          type: "message",
          id: "u1",
          timestamp: "2026-01-01T00:00:00Z",
          message: { role: "user", content: [{ type: "text", text: "看看销售" }] },
        },
        {
          type: "message",
          id: "a1",
          timestamp: "2026-01-01T00:00:01Z",
          message: {
            role: "assistant",
            content: [
              { type: "text", text: "我来查询" },
              { type: "toolCall", id: "tc1", name: "query_data", arguments: { sql: "select 1" } },
            ],
          },
        },
        {
          type: "message",
          id: "t1",
          timestamp: "2026-01-01T00:00:02Z",
          message: {
            role: "toolResult",
            toolCallId: "tc1",
            toolName: "query_data",
            content: [
              { type: "text", text: "1 行结果" },
              { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUg==" },
            ],
          },
        },
        {
          type: "message",
          id: "a2",
          timestamp: "2026-01-01T00:00:03Z",
          message: { role: "assistant", content: [{ type: "text", text: "完成了" }] },
        },
      ],
    });

    const items = chat.snapshot().items;
    expect(items.map((item) => item.role)).toEqual(["user", "assistant", "tool", "assistant"]);
    expect(items[0].text).toBe("看看销售");
    expect(items[1].text).toBe("我来查询");
    expect(items[2].tool?.name).toBe("query_data");
    expect(items[2].tool?.args).toEqual({ sql: "select 1" });
    expect(items[2].tool?.resultText).toBe("1 行结果");
    expect(items[2].tool?.images).toHaveLength(1);
    expect(items[3].text).toBe("完成了");
  });
});

// ============================================================================
// 编辑租约
// ============================================================================

describe("ChatService 编辑租约", () => {
  it("SSE 连接只注册不抢占；显式接管后才可写，新 client 接管后旧的只读", () => {
    const { chat } = makeService();
    const a = makeSSERequest("tab-a");
    chat.stream(a.req, makeSSEResponse());

    // v0.23 W-4: 建连不再自动拿租约
    expect(chat.snapshot().leaseHolder).toBeNull();
    expect(chat.isWritable("tab-a")).toBe(false);

    chat.claimLease("tab-a");
    expect(chat.isWritable("tab-a")).toBe(true);
    expect(chat.snapshot().leaseHolder).toBe("tab-a");

    chat.claimLease("tab-b");
    expect(chat.snapshot().leaseHolder).toBe("tab-b");
    expect(chat.isWritable("tab-a")).toBe(false);
  });

  it("无 clientId 的调用一律只读", () => {
    const { chat } = makeService();
    expect(chat.isWritable("")).toBe(false);
    expect(chat.snapshot().leaseHolder).toBeNull();
  });

  it("写标签页断开后租约清空，不自动移交给其它标签页", () => {
    const { chat } = makeService();
    const a = makeSSERequest("tab-a");
    chat.stream(a.req, makeSSEResponse());
    const b = makeSSERequest("tab-b");
    chat.stream(b.req, makeSSEResponse());
    chat.claimLease("tab-b");
    expect(chat.snapshot().leaseHolder).toBe("tab-b");

    b.close();
    expect(chat.snapshot().leaseHolder).toBeNull();
    expect(chat.isWritable("tab-b")).toBe(false);
    expect(chat.isWritable("tab-a")).toBe(false);
  });
});

/** 最小 SSE 请求/响应替身（只满足 ChatService.stream 的调用） */
function makeSSERequest(clientId: string) {
  let closeHandler: (() => void) | null = null;
  const req = {
    query: { clientId },
    headers: {},
    on(event: string, handler: () => void) {
      if (event === "close") closeHandler = handler;
    },
  };
  return {
    req: req as unknown as Request,
    close: () => closeHandler?.(),
  };
}

function makeSSEResponse(): Response {
  return {
    writeHead() {},
    write() { return true; },
    end() {},
  } as unknown as Response;
}

// ============================================================================
// 路由
// ============================================================================

interface FakeResponse extends Response {
  body: unknown;
  statusCode: number;
}

function makeResponse(): FakeResponse {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) { res.statusCode = code; return res; },
    json(payload: unknown) { res.body = payload; return res; },
  };
  return res as unknown as FakeResponse;
}

/** 取路由栈里匹配 method + path 的处理器（express Router 内部结构） */
function findHandler(router: ReturnType<typeof createChatRouter>, method: string, path: string) {
  const stack = (router as unknown as { stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: unknown }> } }> }).stack;
  for (const layer of stack) {
    if (!layer.route) continue;
    if (layer.route.path !== path) continue;
    if (!layer.route.methods[method]) continue;
    return layer.route.stack[0].handle as (req: Request, res: Response) => void;
  }
  throw new Error(`route not found: ${method.toUpperCase()} ${path}`);
}

describe("对话路由参数校验", () => {
  it("没有 pida 对话时返回 CHAT_UNAVAILABLE", () => {
    const router = createChatRouter(null);
    const res = makeResponse();
    findHandler(router, "get", "/api/chat/state")({} as Request, res);
    expect(res.statusCode).toBe(200);
    expect((res.body as { data: { available: boolean } }).data.available).toBe(false);

    const postRes = makeResponse();
    findHandler(router, "post", "/api/chat/message")({ body: { text: "hi" } } as Request, postRes);
    expect(postRes.statusCode).toBe(409);
    expect((postRes.body as { error: { code: string } }).error.code).toBe("CHAT_UNAVAILABLE");
  });

  it("超过 4 张图片 / 非法 MIME / 超长消息被拒", () => {
    const { chat } = makeService();
    chat.claimLease("tab-a");
    const router = createChatRouter(chat);

    const tooMany = makeResponse();
    findHandler(router, "post", "/api/chat/message")(
      { body: { text: "x", clientId: "tab-a", images: new Array(5).fill({ mimeType: "image/png", dataUrl: "data:image/png;base64,AA" }) } } as Request,
      tooMany,
    );
    expect(tooMany.statusCode).toBe(400);
    expect((tooMany.body as { error: { code: string } }).error.code).toBe("INVALID_ATTACHMENT");

    const badMime = makeResponse();
    findHandler(router, "post", "/api/chat/message")(
      { body: { text: "x", clientId: "tab-a", images: [{ mimeType: "image/svg+xml", dataUrl: "data:image/svg+xml;base64,AA" }] } } as Request,
      badMime,
    );
    expect((badMime.body as { error: { code: string } }).error.code).toBe("INVALID_ATTACHMENT");

    const tooLong = makeResponse();
    findHandler(router, "post", "/api/chat/message")({ body: { text: "x".repeat(20_001), clientId: "tab-a" } } as Request, tooLong);
    expect((tooLong.body as { error: { code: string } }).error.code).toBe("MESSAGE_TOO_LONG");
  });

  it("非租约持有者发送被拒（LEASE_REQUIRED）", () => {
    const { chat } = makeService();
    const router = createChatRouter(chat);
    chat.claimLease("tab-a");

    const res = makeResponse();
    findHandler(router, "post", "/api/chat/message")({ body: { text: "hi", clientId: "tab-b" } } as Request, res);
    expect(res.statusCode).toBe(409);
    expect((res.body as { error: { code: string } }).error.code).toBe("LEASE_REQUIRED");
  });

  it("对话框应答：未知 id 返回 404，已知 id resolve", () => {
    const { chat } = makeService();
    chat.claimLease("tab-a");
    const router = createChatRouter(chat);
    void chat.request({ method: "confirm", title: "确认" });
    const id = chat.snapshot().pendingDialogs[0].id;

    const okRes = makeResponse();
    findHandler(router, "post", "/api/chat/dialog")({ body: { id, value: true, clientId: "tab-a" } } as Request, okRes);
    expect((okRes.body as { data: { ok: boolean } }).data.ok).toBe(true);

    const missingRes = makeResponse();
    findHandler(router, "post", "/api/chat/dialog")({ body: { id: "dlg-missing", value: true, clientId: "tab-a" } } as Request, missingRes);
    expect(missingRes.statusCode).toBe(404);
  });
});
