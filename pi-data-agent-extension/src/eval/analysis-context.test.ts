/**
 * v0.32 CT-1 — 分析上下文
 *
 * 覆盖四条底线：
 * 1. 合并只认答案卡里的表/口径/数据源，时间窗与过滤不自动推断；
 * 2. 上限与去重（表 20、口径 5、新口径在前）；
 * 3. PATCH 校验（表名/运算符/日期/粒度/列存在性）失败即整体拒绝；
 * 4. P-10 注入 ≤300 字符，空上下文不占位，且有上下文时确实进 extensionText。
 *
 * 外加路由层：GET/PATCH /api/chat/context 的租约与参数校验。
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Request } from "express";

import {
  AnalysisContextStore,
  CONTEXT_CHAR_BUDGET,
  MAX_CONTEXT_CALIBERS,
  MAX_CONTEXT_TABLES,
  renderContextText,
  type AnalysisContextState,
} from "../analysis/context.js";
import type { AnswerCard } from "../trust/answer-card.js";
import { assemblePromptContext, type PromptRuntime } from "../prompt/assemble.js";
import { ChatService } from "../dashboard/chat/service.js";
import { createChatRouter } from "../dashboard/routes/chat.js";
import type { AgentSession } from "@earendil-works/pi-coding-agent";

const PROJECT = "/tmp/ctx-project";
const OTHER_PROJECT = "/tmp/ctx-other";

/** 最小答案卡：只填本模块读的字段 */
function card(overrides: Partial<AnswerCard> = {}): AnswerCard {
  return {
    cardVersion: 1,
    id: "card-1",
    createdAt: "2026-11-01T00:00:00.000Z",
    outlet: "query_data",
    rowCount: 1,
    truncated: false,
    caliber: { kind: "default", name: "默认口径", definition: "定义" },
    sample: { rowCount: 1, unit: "行" },
    checks: [],
    sql: "SELECT 1",
    tables: ["orders"],
    ...overrides,
  } as AnswerCard;
}

describe("v0.32 CT-1 分析上下文存储", () => {
  let store: AnalysisContextStore;

  beforeEach(() => {
    store = new AnalysisContextStore();
  });

  it("合并答案卡：表并集去重，口径新在前，数据源去重", () => {
    store.mergeCard(PROJECT, card({
      tables: ["orders", "users"],
      dataSources: [{ kind: "mysql", label: "erp" }],
      caliber: { kind: "user", name: "口径 A", definition: "A" },
    }));
    store.mergeCard(PROJECT, card({
      tables: ["users", "items"],
      dataSources: [{ kind: "mysql", label: "erp" }],
      caliber: { kind: "verified", id: "v1", name: "口径 B", definition: "B" },
    }));

    const state = store.get(PROJECT);
    expect(state.tables).toEqual(["orders", "users", "items"]);
    // 最近用的口径排在第一位
    expect(state.calibers.map((c) => c.name)).toEqual(["口径 B", "口径 A"]);
    expect(state.dataSources).toEqual([{ kind: "mysql", label: "erp" }]);
  });

  it("卡片里的时间窗与过滤不并入会话上下文", () => {
    store.mergeCard(PROJECT, card({
      window: { column: "dt", start: "2026-01-01", end: "2026-01-31" },
      // window/filters 均不来自卡片合并
    }));
    const state = store.get(PROJECT);
    expect(state.timeWindow).toBeUndefined();
    expect(state.filters).toEqual([]);
  });

  it("上限：表 20 个、口径 5 条", () => {
    store.mergeCard(PROJECT, card({
      tables: Array.from({ length: 30 }, (_, i) => `t_${i}`),
      caliber: { kind: "model", name: "口径 0", definition: "d" },
    }));
    for (let i = 1; i < 10; i++) {
      store.mergeCard(PROJECT, card({ caliber: { kind: "model", id: `m${i}`, name: `口径 ${i}`, definition: "d" } }));
    }
    const state = store.get(PROJECT);
    expect(state.tables).toHaveLength(MAX_CONTEXT_TABLES);
    expect(state.calibers).toHaveLength(MAX_CONTEXT_CALIBERS);
    // 最新的口径仍然在第一位
    expect(state.calibers[0].name).toBe("口径 9");
  });

  it("按项目隔离，reset 只清当前项目", () => {
    store.mergeCard(PROJECT, card({ tables: ["orders"] }));
    store.mergeCard(OTHER_PROJECT, card({ tables: ["items"] }));

    expect(store.get(PROJECT).tables).toEqual(["orders"]);
    expect(store.get(OTHER_PROJECT).tables).toEqual(["items"]);

    store.reset(PROJECT);
    expect(store.get(PROJECT).tables).toEqual([]);
    expect(store.get(OTHER_PROJECT).tables).toEqual(["items"]);
  });

  it("卡片里的远程数据源与粒度带进状态", () => {
    store.mergeCard(PROJECT, card({
      dataSources: [{ kind: "sqlite", label: "crm" }],
      caliber: { kind: "default", name: "每单", definition: "d", granularity: "每单" },
    }));
    const state = store.get(PROJECT);
    expect(state.dataSources).toEqual([{ kind: "sqlite", label: "crm" }]);
    expect(state.granularity).toBe("每单");
  });
});

describe("v0.32 CT-1 PATCH 校验", () => {
  let store: AnalysisContextStore;

  beforeEach(() => {
    store = new AnalysisContextStore();
  });

  it("合法 patch 保留未涉及字段，null 清空时间窗", () => {
    store.patch(PROJECT, {
      tables: ["orders"],
      timeWindow: { start: "2026-01-01", end: "2026-01-31" },
      filters: [{ column: "region", op: "=", value: "华东" }],
    });

    const result = store.patch(PROJECT, { timeWindow: null });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.state.timeWindow).toBeUndefined();
    expect(result.state.tables).toEqual(["orders"]);
    expect(result.state.filters).toHaveLength(1);
  });

  it("非法表名被拒", () => {
    const result = store.patch(PROJECT, { tables: ["orders; DROP TABLE x"] });
    expect(result.ok).toBe(false);
  });

  it("表超过 20 个被拒（PATCH 不做静默截断）", () => {
    const result = store.patch(PROJECT, { tables: Array.from({ length: 21 }, (_, i) => `t_${i}`) });
    expect(result.ok).toBe(false);
  });

  it("不支持的运算符 / 过滤值超长被拒", () => {
    expect(store.patch(PROJECT, { filters: [{ column: "region", op: "like" as never, value: "x" }] }).ok).toBe(false);
    expect(store.patch(PROJECT, { filters: [{ column: "region", op: "=", value: "x".repeat(201) }] }).ok).toBe(false);
  });

  it("开始日期晚于结束日期被拒", () => {
    const result = store.patch(PROJECT, { timeWindow: { start: "2026-03-01", end: "2026-02-01" } });
    expect(result.ok).toBe(false);
  });

  it("knownColumns 存在时校验列是否存在", () => {
    const known = new Set(["region", "dt"]);
    const bad = store.patch(PROJECT, { filters: [{ column: "nope", op: "=", value: "x" }] }, { knownColumns: known });
    expect(bad.ok).toBe(false);

    const good = store.patch(PROJECT, { filters: [{ column: "region", op: "=", value: "x" }] }, { knownColumns: known });
    expect(good.ok).toBe(true);
  });

  it("非法粒度被拒", () => {
    expect(store.patch(PROJECT, { granularity: "每单 or 1=1" }).ok).toBe(false);
  });

  it("非法口径来源被拒", () => {
    const result = store.patch(PROJECT, { calibers: [{ kind: "hack" as never, name: "x" }] });
    expect(result.ok).toBe(false);
  });
});

describe("v0.32 CT-1 P-10 渲染", () => {
  const full: AnalysisContextState = {
    tables: ["orders", "users"],
    dataSources: [{ kind: "mysql", label: "erp" }],
    timeWindow: { column: "dt", start: "2026-01-01", end: "2026-01-31", dataCutoff: "2026-02-02" },
    filters: [{ column: "region", op: "=", value: "华东" }],
    calibers: [{ kind: "user", name: "复购窗口 90 天" }],
    granularity: "每单",
    updatedAt: "2026-11-01T00:00:00.000Z",
  };

  it("空上下文返回空串且不标记截断", () => {
    const empty: AnalysisContextState = { tables: [], filters: [], calibers: [], updatedAt: "x" };
    expect(renderContextText(empty)).toEqual({ text: "", truncated: false });
  });

  it("完整上下文渲染出表/数据源/时间窗/口径/过滤", () => {
    const { text, truncated } = renderContextText(full);
    expect(truncated).toBe(false);
    expect(text).toContain("【分析上下文】");
    expect(text).toContain("orders、users");
    expect(text).toContain("MySQL:erp");
    expect(text).toContain("2026-01-01~2026-01-31");
    expect(text).toContain("复购窗口 90 天");
    expect(text).toContain("region = 华东");
  });

  it("超预算时 ≤300 字符，表名与时间窗保底", () => {
    const huge: AnalysisContextState = {
      ...full,
      tables: Array.from({ length: 20 }, (_, i) => `very_long_table_name_${i}`),
      filters: Array.from({ length: 10 }, (_, i) => ({ column: `col_${i}`, op: "=" as const, value: "x".repeat(100) })),
      calibers: Array.from({ length: 5 }, (_, i) => ({ kind: "user" as const, name: `口径名称很长很长 ${i}` })),
    };
    const { text, truncated } = renderContextText(huge);
    expect(truncated).toBe(true);
    expect(text.length).toBeLessThanOrEqual(CONTEXT_CHAR_BUDGET);
    expect(text).toContain("very_long_table_name_0");
  });
});

// ============================================================================
// P-10 注入
// ============================================================================

function makeRuntime(): PromptRuntime {
  return {
    config: { cwd: PROJECT } as PromptRuntime["config"],
  };
}

function makePi() {
  return { getAllTools: () => [], getActiveTools: () => [] };
}

describe("v0.32 CT-1 P-10 注入", () => {
  beforeEach(async () => {
    // assemble 读的是进程单例；每个用例前清空，避免串味
    const { analysisContextStore } = await import("../analysis/context.js");
    analysisContextStore.reset(PROJECT);
  });

  afterEach(async () => {
    const { analysisContextStore } = await import("../analysis/context.js");
    analysisContextStore.reset(PROJECT);
  });

  it("有上下文时 P-10 文本进入 extensionText", async () => {
    const { analysisContextStore } = await import("../analysis/context.js");
    analysisContextStore.mergeCard(PROJECT, card({ tables: ["orders"], caliber: { kind: "user", name: "口径 A", definition: "d" } }));

    const assembled = await assemblePromptContext({
      runtime: makeRuntime(),
      pi: makePi(),
      systemPrompt: "BASE",
      mode: "runtime",
    });
    const p10 = assembled.sections.find((s) => s.id === "P-10")!;
    expect(p10.text).toContain("【分析上下文】");
    expect(p10.text).toContain("orders");
    expect(assembled.extensionText).toContain(p10.text);
    expect(p10.emptyReason).toBeUndefined();
  });

  it("空上下文时 P-10 为空段且带 emptyReason，不改变 extensionText 内容", async () => {
    const assembled = await assemblePromptContext({
      runtime: makeRuntime(),
      pi: makePi(),
      systemPrompt: "BASE",
      mode: "runtime",
    });
    const p10 = assembled.sections.find((s) => s.id === "P-10")!;
    expect(p10.text).toBe("");
    expect(p10.emptyReason).toBe("本轮尚无分析上下文");
    // 空段不贡献字符
    expect(p10.chars).toBe(0);
    expect(assembled.extensionText).not.toContain("【分析上下文】");
  });
});

// ============================================================================
// 路由：GET / PATCH /api/chat/context
// ============================================================================

interface FakeSession {
  session: AgentSession;
}

function makeFakeSession(cwd: string): FakeSession {
  const session = {
    subscribe: () => () => {},
    get isStreaming() { return false; },
    model: { provider: "test", id: "test-model", name: "Test" },
    getSteeringMessages: () => [],
    getFollowUpMessages: () => [],
    getContextUsage: () => ({ tokens: 0, contextWindow: 8000, percent: 0 }),
    resourceLoader: { getSkills: () => ({ skills: [] }) },
    sessionManager: { getCwd: () => cwd, getEntries: () => [] },
    getAllTools: () => [],
    getActiveTools: () => [],
    prompt: async () => {},
    abort: async () => {},
    dispose: () => {},
  } as unknown as AgentSession;
  return { session };
}

function makeResponse() {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) { res.statusCode = code; return res; },
    json(payload: unknown) { res.body = payload; return res; },
  };
  return res as unknown as { statusCode: number; body: unknown; status(c: number): unknown; json(p: unknown): unknown };
}

function findHandler(router: ReturnType<typeof createChatRouter>, method: string, path: string) {
  const stack = (router as unknown as {
    stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: unknown }> } }>;
  }).stack;
  for (const layer of stack) {
    if (!layer.route || layer.route.path !== path || !layer.route.methods[method]) continue;
    return layer.route.stack[0].handle as (req: Request, res: unknown) => void;
  }
  throw new Error(`route not found: ${method.toUpperCase()} ${path}`);
}

describe("v0.32 CT-1 /api/chat/context 路由", () => {
  const services: ChatService[] = [];

  afterEach(() => {
    for (const chat of services) chat.dispose();
    services.length = 0;
  });

  function makeChat(cwd = PROJECT): ChatService {
    const chat = new ChatService(makeFakeSession(cwd).session);
    services.push(chat);
    return chat;
  }

  it("GET 返回当前上下文（空态也能读）", () => {
    const chat = makeChat(OTHER_PROJECT);
    const router = createChatRouter(chat);
    const res = makeResponse();
    findHandler(router, "get", "/api/chat/context")({} as Request, res);
    const data = (res.body as { data: AnalysisContextState }).data;
    expect(data.tables).toEqual([]);
    expect(data.filters).toEqual([]);
  });

  it("PATCH 缺 clientId → 400", () => {
    const chat = makeChat(OTHER_PROJECT);
    const router = createChatRouter(chat);
    const res = makeResponse();
    findHandler(router, "patch", "/api/chat/context")({ body: { tables: ["orders"] } } as Request, res);
    expect(res.statusCode).toBe(400);
    expect((res.body as { error: { code: string } }).error.code).toBe("CLIENT_ID_REQUIRED");
  });

  it("PATCH 非租约持有者 → 409", () => {
    const chat = makeChat(OTHER_PROJECT);
    chat.claimLease("tab-a");
    const router = createChatRouter(chat);
    const res = makeResponse();
    findHandler(router, "patch", "/api/chat/context")(
      { body: { tables: ["orders"], clientId: "tab-b" } } as Request,
      res,
    );
    expect(res.statusCode).toBe(409);
    expect((res.body as { error: { code: string } }).error.code).toBe("LEASE_REQUIRED");
  });

  it("PATCH 合法 → 200 并写回状态", () => {
    const chat = makeChat(OTHER_PROJECT);
    chat.claimLease("tab-a");
    const router = createChatRouter(chat);
    const res = makeResponse();
    findHandler(router, "patch", "/api/chat/context")(
      { body: { clientId: "tab-a", tables: ["orders"], timeWindow: { start: "2026-01-01", end: "2026-01-31" } } } as Request,
      res,
    );
    expect(res.statusCode).toBe(200);
    const data = (res.body as { data: AnalysisContextState }).data;
    expect(data.tables).toEqual(["orders"]);
    expect(data.timeWindow?.start).toBe("2026-01-01");
  });

  it("PATCH 非法 → 400 INVALID_CONTEXT", () => {
    const chat = makeChat(OTHER_PROJECT);
    chat.claimLease("tab-a");
    const router = createChatRouter(chat);
    const res = makeResponse();
    findHandler(router, "patch", "/api/chat/context")(
      { body: { clientId: "tab-a", tables: ["bad table;"] } } as Request,
      res,
    );
    expect(res.statusCode).toBe(400);
    expect((res.body as { error: { code: string } }).error.code).toBe("INVALID_CONTEXT");
  });

  it("快照带 analysisContext 字段", () => {
    const chat = makeChat(OTHER_PROJECT);
    expect(chat.snapshot()).toHaveProperty("analysisContext");
  });
});
