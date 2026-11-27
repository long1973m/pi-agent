/**
 * v0.31 AC-3 — 答案卡到前端的通路
 *
 * 断点原本在 `toolResultContent`：只读 content，完全忽略 details，
 * 所以卡片在工具层生成得再好也到不了时间线。
 *
 * 覆盖：
 * - C1: tool_execution_end 的 details.answerCard → tool.card
 * - C2: 一轮多张卡按顺序挂到收尾的助手消息上（中间 toolUse 消息不挂）
 * - C3: 形状不对的 details 一律忽略（工具结果是不可信数据）
 * - C4: 没有 details 时不产生空 cards 字段
 * - C5: 一轮没正常收尾（用户插话）→ 卡片补挂到最后一条助手消息
 */

import { describe, it, expect, afterEach } from "vitest";

import { ChatService } from "../dashboard/chat/service.js";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { AnswerCard } from "../trust/answer-card.js";

function makeFakeSession(): {
  session: AgentSession;
  emit: (event: unknown) => void;
} {
  const listeners: Array<(event: unknown) => void> = [];
  const session = {
    subscribe: (listener: (event: unknown) => void) => {
      listeners.push(listener);
      return () => {
        const index = listeners.indexOf(listener);
        if (index >= 0) listeners.splice(index, 1);
      };
    },
    isStreaming: false,
    model: { provider: "test", id: "test-model", name: "Test Model" },
    getSteeringMessages: () => [] as string[],
    getFollowUpMessages: () => [] as string[],
    getContextUsage: () => ({ tokens: 0, contextWindow: 8000, percent: 0 }),
    resourceLoader: { getSkills: () => ({ skills: [], diagnostics: [] }) },
    sessionManager: {
      getCwd: () => "/tmp/project",
      getBranch: () => [],
    },
    entries: [],
  } as unknown as AgentSession;
  return {
    session,
    emit: (event) => {
      for (const listener of [...listeners]) listener(event);
    },
  };
}

const services: ChatService[] = [];
function makeService() {
  const fake = makeFakeSession();
  const chat = new ChatService(fake.session);
  services.push(chat);
  return { chat, fake };
}

afterEach(() => {
  for (const chat of services) chat.dispose();
  services.length = 0;
});

function card(id: string): AnswerCard {
  return {
    cardVersion: 1,
    id,
    createdAt: "2026-11-27T00:00:00.000Z",
    outlet: "query_data",
    caliber: { kind: "model", name: "销售额", definition: "SUM(amount)" },
    checks: [],
    sample: { rowCount: 1, unit: "行" },
    rowCount: 1,
    truncated: false,
    sql: "SELECT 1",
    tables: ["orders"],
  };
}

const toolEnd = (callId: string, result: unknown) => ({
  type: "tool_execution_end",
  toolCallId: callId,
  toolName: "query_data",
  result,
  isError: false,
});
const assistantEnd = (text: string, stopReason = "stop") => ({
  type: "message_end",
  message: { role: "assistant", content: [{ type: "text", text }], stopReason, usage: {}, timestamp: Date.now() },
});
const assistantStart = () => ({
  type: "message_start",
  message: { role: "assistant", content: [], timestamp: Date.now() },
});

describe("答案卡通路（AC-3）", () => {
  it("C1: details.answerCard → tool.card", () => {
    const { chat, fake } = makeService();
    fake.emit({ type: "tool_execution_start", toolCallId: "c1", toolName: "query_data", args: {} });
    fake.emit(
      toolEnd("c1", {
        content: [{ type: "text", text: "1 行" }],
        details: { toolName: "query_data", answerCard: card("card-c1") },
      }),
    );

    const tool = chat.snapshot().items.find((item) => item.role === "tool");
    expect(tool?.tool?.card?.id).toBe("card-c1");
    expect(tool?.tool?.card?.caliber.name).toBe("销售额");
  });

  it("C2: 一轮两张卡按顺序挂到收尾消息，中间 toolUse 消息不挂", () => {
    const { chat, fake } = makeService();
    fake.emit(assistantStart());
    fake.emit(assistantEnd("", "toolUse"));
    fake.emit(toolEnd("a", { content: [], details: { answerCard: card("card-1") } }));
    fake.emit(assistantStart());
    fake.emit(assistantEnd("", "toolUse"));
    fake.emit(toolEnd("b", { content: [], details: { answerCard: card("card-2") } }));
    fake.emit(assistantStart());
    fake.emit(assistantEnd("两个数分别是…"));

    const assistant = chat.snapshot().items.filter((item) => item.role === "assistant");
    expect(assistant).toHaveLength(3);
    expect(assistant[0].cards).toBeUndefined();
    expect(assistant[1].cards).toBeUndefined();
    expect(assistant[2].cards?.map((c) => c.id)).toEqual(["card-1", "card-2"]);
  });

  it("C3: 形状不对的卡一律忽略", () => {
    const { chat, fake } = makeService();
    const bad = [
      { details: { answerCard: { cardVersion: 2, caliber: {}, outlet: "x" } } },
      { details: { answerCard: { cardVersion: 1, outlet: "x" } } },
      { details: { answerCard: "not-an-object" } },
      { details: null },
      { details: { answerCard: null } },
      { noDetails: true },
      "plain string",
      null,
    ];
    bad.forEach((result, index) => {
      fake.emit(toolEnd(`bad-${index}`, result));
    });

    const tools = chat.snapshot().items.filter((item) => item.role === "tool");
    expect(tools).toHaveLength(bad.length);
    expect(tools.every((item) => item.tool?.card === undefined)).toBe(true);
  });

  it("C4: 没有卡时助手消息不产生空 cards 字段", () => {
    const { chat, fake } = makeService();
    fake.emit(assistantStart());
    fake.emit(assistantEnd("普通回答"));
    const assistant = chat.snapshot().items.find((item) => item.role === "assistant");
    expect(assistant?.cards).toBeUndefined();
  });

  it("C5: 本轮没正常收尾 → 用户插话时补挂到最后一条助手消息", () => {
    const { chat, fake } = makeService();
    fake.emit(assistantStart());
    fake.emit(assistantEnd("", "toolUse"));
    fake.emit(toolEnd("x", { content: [], details: { answerCard: card("card-orphan") } }));
    // 用户直接插话（例如中断后重问）
    fake.emit({
      type: "message_start",
      message: { role: "user", content: [{ type: "text", text: "算了，换一个问题" }], timestamp: Date.now() },
    });

    const assistant = chat.snapshot().items.find((item) => item.role === "assistant");
    expect(assistant?.cards?.map((c) => c.id)).toEqual(["card-orphan"]);
  });

  it("C6: 页面刷新走 snapshot 恢复，卡片仍在（Spec §3.6 case 3）", () => {
    const { chat, fake } = makeService();
    fake.emit(assistantStart());
    fake.emit(assistantEnd("", "toolUse"));
    fake.emit(toolEnd("s", { content: [], details: { answerCard: card("card-snap") } }));
    fake.emit(assistantStart());
    fake.emit(assistantEnd("查完了。"));

    // 新页面连接后只拿到 snapshot：工具条目与助手条目都要带卡
    const snap = chat.snapshot();
    const tool = snap.items.find((item) => item.role === "tool");
    const assistant = snap.items.filter((item) => item.role === "assistant").pop();
    expect(tool?.tool?.card?.id).toBe("card-snap");
    expect(assistant?.cards?.map((c) => c.id)).toEqual(["card-snap"]);
  });
});

describe("归因推测护栏接入（AC-4）", () => {
  it("A1: 无证据因果句 → assistant.speculation，正文不改", () => {
    const { chat, fake } = makeService();
    fake.emit(assistantStart());
    fake.emit(assistantEnd("销售额下滑是因为退款率高。"));

    const assistant = chat.snapshot().items.find((item) => item.role === "assistant");
    expect(assistant?.speculation?.phrases).toContain("因为");
    // 原文一字不改
    expect(assistant?.text).toBe("销售额下滑是因为退款率高。");
  });

  it("A2: 本轮跑过 run_analysis_template → 整轮豁免", () => {
    const { chat, fake } = makeService();
    fake.emit(assistantStart());
    fake.emit(assistantEnd("", "toolUse"));
    fake.emit({
      type: "tool_execution_end",
      toolCallId: "tpl",
      toolName: "run_analysis_template",
      result: { content: [] },
      isError: false,
    });
    fake.emit(assistantStart());
    fake.emit(assistantEnd("因为退款率高，所以销售额下滑。"));

    const assistant = chat.snapshot().items.filter((item) => item.role === "assistant").pop();
    expect(assistant?.speculation).toBeUndefined();
  });

  it("A3: 带数字比较的说法不算编因果", () => {
    const { chat, fake } = makeService();
    fake.emit(assistantStart());
    fake.emit(assistantEnd("11 月销售额 12.8 万元，因为促销导致环比上升 35%。"));
    const assistant = chat.snapshot().items.find((item) => item.role === "assistant");
    expect(assistant?.speculation).toBeUndefined();
  });
});
