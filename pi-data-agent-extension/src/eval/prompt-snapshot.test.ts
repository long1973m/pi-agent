/**
 * v0.25 P0-5 — 快照环形缓冲
 *
 * 断言执行说明 §7.2：20 条淘汰、seq 单调、清空后 latest 为 null、estimated 5 秒缓存。
 */

import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import {
  MAX_SNAPSHOTS,
  ESTIMATED_CACHE_MS,
  recordContextSnapshot,
  getLatestSnapshot,
  getLatestRuntimeSnapshot,
  listSnapshotSummaries,
  registerContextAssembler,
  hasContextAssembler,
  assembleEstimatedSnapshot,
  clearContextSnapshots,
  resetContextStore,
  snapshotCount,
} from "../prompt/snapshot-store.js";
import type { ContextSnapshot } from "../prompt/types.js";

function makeInput(mode: "runtime" | "estimated" = "runtime"): Omit<ContextSnapshot, "seq" | "createdAt"> {
  return {
    mode,
    promptPreview: `preview-${mode}`,
    sections: [],
    tools: [],
    skills: [],
    totals: { chars: 1, tokens: 1, sections: 0, truncatedSections: 0 },
  };
}

beforeEach(() => {
  resetContextStore();
});

afterEach(() => {
  resetContextStore();
  vi.useRealTimers();
});

describe("v0.25 快照存储", () => {
  it("seq 从 1 开始单调递增", () => {
    expect(recordContextSnapshot(makeInput()).seq).toBe(1);
    expect(recordContextSnapshot(makeInput()).seq).toBe(2);
    // estimated 不是一轮，不消耗轮次序号
    expect(recordContextSnapshot(makeInput("estimated")).seq).toBe(2);
  });

  it("estimated 不消耗轮次序号：先预估再首轮，首轮仍是第 1 轮", () => {
    // 新会话打开面板 → 记录一条预估快照
    expect(recordContextSnapshot(makeInput("estimated")).seq).toBe(0);
    // 用户提第一个问题 → 真实轮次从 1 开始
    expect(recordContextSnapshot(makeInput("runtime")).seq).toBe(1);
    expect(recordContextSnapshot(makeInput("runtime")).seq).toBe(2);
  });

  it(`超过 ${MAX_SNAPSHOTS} 条淘汰最旧`, () => {
    for (let i = 0; i < MAX_SNAPSHOTS + 5; i++) recordContextSnapshot(makeInput());
    expect(snapshotCount()).toBe(MAX_SNAPSHOTS);
    expect(getLatestSnapshot()?.seq).toBe(MAX_SNAPSHOTS + 5);
    expect(listSnapshotSummaries()[0].seq).toBe(6);
  });

  it("历史摘要按写入顺序，且不含 sections / estimated", () => {
    recordContextSnapshot(makeInput());
    recordContextSnapshot(makeInput("estimated"));
    recordContextSnapshot(makeInput());
    const summaries = listSnapshotSummaries();
    // estimated 不进环形缓冲，也不消耗序号：历史只留真实轮次
    expect(summaries.map((s) => s.seq)).toEqual([1, 2]);
    expect(summaries.every((s) => s.mode === "runtime")).toBe(true);
    expect(summaries[0]).not.toHaveProperty("sections");
  });

  it("getLatestRuntimeSnapshot 跳过 estimated；没有 runtime 时返回 null", () => {
    recordContextSnapshot(makeInput("runtime"));
    recordContextSnapshot(makeInput("estimated"));
    expect(getLatestRuntimeSnapshot()?.seq).toBe(1);
    expect(getLatestSnapshot()?.seq).toBe(1);

    resetContextStore();
    recordContextSnapshot(makeInput("estimated"));
    expect(getLatestRuntimeSnapshot()).toBeNull();
    expect(getLatestSnapshot()?.mode).toBe("estimated");
  });

  it("estimated 不占环形缓冲：刷 30 次预估也不挤掉真实轮次", () => {
    for (let i = 0; i < MAX_SNAPSHOTS; i++) recordContextSnapshot(makeInput());
    const before = getLatestRuntimeSnapshot();
    for (let i = 0; i < 30; i++) recordContextSnapshot(makeInput("estimated"));

    expect(snapshotCount()).toBe(MAX_SNAPSHOTS);
    expect(getLatestRuntimeSnapshot()?.seq).toBe(before?.seq);
    expect(listSnapshotSummaries()).toHaveLength(MAX_SNAPSHOTS);
    // 预估仍然可读，只是存在单独的槽位里
    expect(getLatestSnapshot()?.mode).toBe("runtime");
    expect(getLatestSnapshot()?.seq).toBe(before?.seq);
  });

  it("clearContextSnapshots 后 latest 为 null，序号重新从 1 开始", () => {
    recordContextSnapshot(makeInput());
    clearContextSnapshots();
    expect(getLatestSnapshot()).toBeNull();
    expect(snapshotCount()).toBe(0);
    expect(recordContextSnapshot(makeInput()).seq).toBe(1);
  });

  it("未注册 assembler：estimated 返回 null，且 hasContextAssembler=false", async () => {
    expect(hasContextAssembler()).toBe(false);
    await expect(assembleEstimatedSnapshot()).resolves.toBeNull();
  });

  it("estimated 结果落在独立槽位，并在缓存期内复用（不重复调用 assembler）", async () => {
    const assembler = vi.fn(async () => makeInput("estimated"));
    registerContextAssembler(assembler);

    const first = await assembleEstimatedSnapshot();
    const second = await assembleEstimatedSnapshot();

    expect(first?.mode).toBe("estimated");
    expect(second?.seq).toBe(first?.seq);
    expect(assembler).toHaveBeenCalledTimes(1);
    // 不进环形缓冲
    expect(snapshotCount()).toBe(0);
    expect(listSnapshotSummaries()).toHaveLength(0);
    expect(getLatestSnapshot()?.seq).toBe(first?.seq);
  });

  it("缓存过期后重新生成", async () => {
    vi.useFakeTimers();
    const assembler = vi.fn(async () => makeInput("estimated"));
    registerContextAssembler(assembler);

    await assembleEstimatedSnapshot();
    vi.advanceTimersByTime(ESTIMATED_CACHE_MS + 1);
    await assembleEstimatedSnapshot();

    expect(assembler).toHaveBeenCalledTimes(2);
    expect(snapshotCount()).toBe(0);
  });

  it("assembler 抛错时返回 null 且不缓存失败", async () => {
    const assembler = vi.fn(async () => {
      throw new Error("boom");
    });
    registerContextAssembler(assembler);

    await expect(assembleEstimatedSnapshot()).resolves.toBeNull();
    expect(snapshotCount()).toBe(0);

    await assembleEstimatedSnapshot();
    expect(assembler).toHaveBeenCalledTimes(2);
  });

  it("resetContextStore 同时注销 assembler", async () => {
    registerContextAssembler(async () => makeInput("estimated"));
    expect(hasContextAssembler()).toBe(true);
    resetContextStore();
    expect(hasContextAssembler()).toBe(false);
    await expect(assembleEstimatedSnapshot()).resolves.toBeNull();
  });
});
