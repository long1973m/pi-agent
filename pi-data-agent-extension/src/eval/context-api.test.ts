/**
 * v0.25 P1-1 — 上下文检查器 API
 *
 * 不起真实端口：直接调用 Express Router 的 handler（沿用 middleware 测试的 stub 方式）。
 * 覆盖执行说明 §7.2 的 context-api 断言。
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Request, Response } from "express";
import type { Router } from "express";

import { createContextRouter, API_TEXT_LIMIT } from "../dashboard/routes/context.js";
import type { DashboardDependencies } from "../dashboard/server.js";
import {
  recordContextSnapshot,
  registerContextAssembler,
  resetContextStore,
} from "../prompt/snapshot-store.js";
import type { ContextSnapshot, PromptSection } from "../prompt/types.js";

function makeRes() {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(payload: unknown) {
      res.body = payload;
      return res;
    },
  };
  return res as unknown as Response & { statusCode: number; body: unknown };
}

async function invoke(
  router: Router,
  method: "get",
  path: string,
  params: Record<string, string> = {},
): Promise<{ statusCode: number; body: any }> {
  const stack = (router as unknown as { stack: any[] }).stack;
  const layer = stack.find((l) => l.route?.path === path && l.route.methods?.[method]);
  if (!layer) throw new Error(`route not found: ${method} ${path}`);
  const req = { method: method.toUpperCase(), path, params, query: {}, headers: {} } as unknown as Request;
  const res = makeRes();
  for (const entry of layer.route.stack) {
    await entry.handle(req, res, (err?: unknown) => {
      if (err) throw err;
    });
  }
  return { statusCode: res.statusCode, body: res.body };
}

function makeDeps(): DashboardDependencies {
  return {
    projectDir: "/tmp/pi-context-api-test/.pi-data-agent",
    cwd: "/tmp/pi-context-api-test",
    engine: null,
    uploadsDir: "/tmp/pi-context-api-test/uploads",
    runtimeConfig: {
      allowedPaths: ["/tmp/a", "/tmp/b"],
      maxResultRows: 200_000,
      maxResultBytes: 1024 * 1024,
      duckdbMemoryLimit: "2GB",
    } as DashboardDependencies["runtimeConfig"],
  };
}

function section(id: string, text: string): PromptSection {
  return {
    id,
    title: `段落 ${id}`,
    source: "builtin",
    layer: "soft",
    alwaysOn: true,
    text,
    chars: text.length,
    tokens: 1,
    truncated: false,
    editable: false,
  };
}

function snapshotInput(over: Partial<Omit<ContextSnapshot, "seq" | "createdAt">> = {}) {
  const sections = Array.from({ length: 9 }, (_, i) => section(`P-0${i + 1}`, `text-${i + 1}`));
  return {
    mode: "runtime" as const,
    promptPreview: "上个月 GMV 是多少",
    sections,
    tools: [],
    skills: [],
    totals: { chars: 100, tokens: 50, sections: 9, truncatedSections: 0 },
    ...over,
  };
}

beforeEach(() => {
  resetContextStore();
});

afterEach(() => {
  resetContextStore();
});

describe("v0.25 /api/context", () => {
  it("无快照：latest 返回 data:null，仍带 requestId", async () => {
    const router = createContextRouter(makeDeps());
    const { statusCode, body } = await invoke(router, "get", "/api/context/latest");
    expect(statusCode).toBe(200);
    expect(body.data).toBeNull();
    expect(typeof body.meta.requestId).toBe("string");
  });

  it("latest：九段齐全，超 4000 字段被 API 截断并标记 textTruncated", async () => {
    const long = "长".repeat(API_TEXT_LIMIT + 500);
    const sections = Array.from({ length: 9 }, (_, i) =>
      section(`P-0${i + 1}`, i === 1 ? long : `text-${i + 1}`),
    );
    recordContextSnapshot(snapshotInput({ sections }));

    const router = createContextRouter(makeDeps());
    const { body } = await invoke(router, "get", "/api/context/latest");

    expect(body.data.sections).toHaveLength(9);
    const p02 = body.data.sections.find((s: PromptSection) => s.id === "P-02");
    expect(p02.text.length).toBe(API_TEXT_LIMIT);
    expect(p02.text.endsWith("…")).toBe(true);
    expect(p02.textTruncated).toBe(true);
    expect(body.data.promptPreview).toBe("上个月 GMV 是多少");
  });

  it("latest 优先返回 runtime，即使其后又生成了 estimated", async () => {
    recordContextSnapshot(snapshotInput({ mode: "runtime" }));
    recordContextSnapshot(snapshotInput({ mode: "estimated" }));

    const router = createContextRouter(makeDeps());
    const { body } = await invoke(router, "get", "/api/context/latest");
    expect(body.data.mode).toBe("runtime");
    // latest 里带 mode，前端据此决定「直接用」还是「回 /estimated 重算」
    expect(typeof body.data.seq).toBe("number");
  });

  it("sections/:id 返回全文，不受 4000 字限制；未知 id → 404", async () => {
    const long = "长".repeat(API_TEXT_LIMIT + 500);
    recordContextSnapshot(snapshotInput({ sections: [section("P-02", long)] }));

    const router = createContextRouter(makeDeps());
    const found = await invoke(router, "get", "/api/context/sections/:id", { id: "P-02" });
    expect(found.statusCode).toBe(200);
    expect(found.body.data.text.length).toBe(long.length);
    expect(found.body.data.mode).toBe("runtime");

    const missing = await invoke(router, "get", "/api/context/sections/:id", { id: "P-99" });
    expect(missing.statusCode).toBe(404);
    expect(missing.body.error.code).toBe("CONTEXT_SECTION_NOT_FOUND");
  });

  it("catalog：十段元数据（不含文本）+ 7 条硬约束", async () => {
    const router = createContextRouter(makeDeps());
    const { body } = await invoke(router, "get", "/api/context/catalog");

    expect(body.data.sections.map((s: { id: string }) => s.id)).toEqual([
      "P-01", "P-02", "P-03", "P-04", "P-05", "P-06", "P-07", "P-08", "P-09", "P-10",
    ]);
    expect(body.data.sections[0]).not.toHaveProperty("text");
    expect(body.data.sections[1].budget).toBe(1600);
    expect(body.data.hardConstraints).toHaveLength(7);
    expect(body.data.hardConstraints.find((h: { id: string }) => h.id === "path-whitelist").value).toBe(
      "2 个路径",
    );
  });

  it("estimated：未注册 assembler → null；注册后返回 estimated 快照", async () => {
    const router = createContextRouter(makeDeps());
    const before = await invoke(router, "get", "/api/context/estimated");
    expect(before.body.data).toBeNull();

    registerContextAssembler(async () => snapshotInput({ mode: "estimated" }));
    const after = await invoke(router, "get", "/api/context/estimated");
    expect(after.body.data.mode).toBe("estimated");
    expect(after.body.data.sections).toHaveLength(9);
  });

  it("history：最多 20 条摘要，且不含 sections", async () => {
    for (let i = 0; i < 25; i++) recordContextSnapshot(snapshotInput());

    const router = createContextRouter(makeDeps());
    const { body } = await invoke(router, "get", "/api/context/history");

    expect(body.data).toHaveLength(20);
    expect(body.data[0]).not.toHaveProperty("sections");
    expect(body.data[19].seq).toBe(25);
  });

  it("history 只含真实轮次：反复生成预估不会灌满历史", async () => {
    for (let i = 0; i < 3; i++) recordContextSnapshot(snapshotInput());
    for (let i = 0; i < 40; i++) recordContextSnapshot(snapshotInput({ mode: "estimated" }));

    const router = createContextRouter(makeDeps());
    const { body } = await invoke(router, "get", "/api/context/history");
    expect(body.data).toHaveLength(3);
    expect(body.data.every((s: { mode: string }) => s.mode === "runtime")).toBe(true);
  });
});
