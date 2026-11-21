/**
 * v0.25 P0-5 — 上下文快照存储（内存环形缓冲）
 *
 * 单进程内共享：扩展（`dist/index.js`）写入快照，Dashboard 路由（`dist/dashboard/...`）
 * 读取；与 `src/runtime-state.ts` 是同一个「模块级单例」模式。
 *
 * 不写盘、不回放：
 * - 环形缓冲只存 **runtime** 快照，最近 20 条；estimated 单独占一个槽位
 *   （页面反复刷新不该把真实轮次挤掉，P2 的「最近 20 轮」只应有真实轮次）
 * - `rendered` 不入快照（几十 KB 没必要常驻）；需要全文时按 section 取
 * - estimated 分支由 `session_start` 注册的 assembler 生成，结果缓存 5 秒
 *   （扫全表很贵，打开抽屉不该每次都付这个代价）
 */

import type { ContextSnapshot } from "./types.js";

/** 环形缓冲容量（runtime 快照） */
export const MAX_SNAPSHOTS = 20;

/** estimated 快照缓存时长 */
export const ESTIMATED_CACHE_MS = 5000;

type SnapshotInput = Omit<ContextSnapshot, "seq" | "createdAt">;
type ContextAssembler = () => Promise<SnapshotInput | null>;

let seq = 0;
let snapshots: ContextSnapshot[] = [];
/** 当前预估快照（只保留最新一条，不进环形缓冲） */
let estimatedSnapshot: ContextSnapshot | null = null;
let assembler: ContextAssembler | null = null;

let estimatedPromise: Promise<ContextSnapshot | null> | null = null;
let estimatedAt = 0;

/**
 * 写入一条快照。
 *
 * runtime 进环形缓冲；estimated 只替换单槽位——否则长时间不提问、页面反复刷新，
 * 20 个槽位会被预估快照填满，真实轮次的历史就丢了。
 *
 * seq 只由真实轮次递增：新会话打开面板会先生成一条预估快照，如果它消耗序号，
 * 用户提的第一个问题就会显示成「第 2 轮」。界面的 seq 语义是「第几轮」，
 * 预估不是一轮，所以不占用。estimated 沿用当前 seq（界面在预估模式不显示 seq）。
 */
export function recordContextSnapshot(input: SnapshotInput): ContextSnapshot {
  const snapshot: ContextSnapshot = {
    ...input,
    seq: input.mode === "runtime" ? ++seq : seq,
    createdAt: new Date().toISOString(),
  };
  if (input.mode === "estimated") {
    estimatedSnapshot = snapshot;
    return snapshot;
  }
  snapshots.push(snapshot);
  if (snapshots.length > MAX_SNAPSHOTS) {
    snapshots = snapshots.slice(snapshots.length - MAX_SNAPSHOTS);
  }
  return snapshot;
}

/** 最新一条：优先环形缓冲（runtime），没有真实轮次时回落到预估 */
export function getLatestSnapshot(): ContextSnapshot | null {
  if (snapshots.length > 0) return snapshots[snapshots.length - 1];
  return estimatedSnapshot;
}

/** 最新一条 runtime 快照；没有则 null（界面用它在 estimated 之前优先展示真实轮次） */
export function getLatestRuntimeSnapshot(): ContextSnapshot | null {
  for (let i = snapshots.length - 1; i >= 0; i--) {
    if (snapshots[i].mode === "runtime") return snapshots[i];
  }
  return null;
}

/** 历史摘要（不含 sections / tools / skills） */
export function listSnapshotSummaries(): Array<{
  seq: number;
  createdAt: string;
  mode: ContextSnapshot["mode"];
  promptPreview: string;
  totals: ContextSnapshot["totals"];
}> {
  return snapshots.map((s) => ({
    seq: s.seq,
    createdAt: s.createdAt,
    mode: s.mode,
    promptPreview: s.promptPreview,
    totals: s.totals,
  }));
}

/** 注册 estimated 组装器（session_start 调用）；传 null 注销 */
export function registerContextAssembler(fn: ContextAssembler | null): void {
  assembler = fn;
  estimatedPromise = null;
  estimatedAt = 0;
}

/** 是否已注册组装器（路由据此决定返回 null 还是预算） */
export function hasContextAssembler(): boolean {
  return assembler !== null;
}

/**
 * 生成（或复用缓存）estimated 快照。
 *
 * - 未注册 assembler → null
 * - 5 秒内重复调用复用同一结果
 * - 生成失败 → null（不缓存失败，下次重试）
 */
export async function assembleEstimatedSnapshot(): Promise<ContextSnapshot | null> {
  if (!assembler) return null;

  const now = Date.now();
  if (estimatedPromise && now - estimatedAt < ESTIMATED_CACHE_MS) {
    return estimatedPromise;
  }

  const fn = assembler;
  estimatedAt = now;
  estimatedPromise = (async () => {
    try {
      const result = await fn();
      if (!result) return null;
      return recordContextSnapshot(result);
    } catch {
      return null;
    }
  })();

  const value = await estimatedPromise;
  if (value === null) {
    // 失败不缓存，下次重试
    estimatedPromise = null;
    estimatedAt = 0;
  }
  return value;
}

/** 清空缓冲与序号（session_shutdown / 测试） */
export function clearContextSnapshots(): void {
  snapshots = [];
  estimatedSnapshot = null;
  seq = 0;
  estimatedPromise = null;
  estimatedAt = 0;
}

/** 注销 assembler 并清空（session_shutdown） */
export function resetContextStore(): void {
  assembler = null;
  clearContextSnapshots();
}

/** 测试用：直接读缓冲长度 */
export function snapshotCount(): number {
  return snapshots.length;
}
