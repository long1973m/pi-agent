/**
 * v0.34 MP-1 — 答案卡快照（链与地图共用）
 *
 * 一句话：把「钉住那一刻」的卡片整份拷贝下来，之后的任何修改都影响不到它。
 *
 * 从 `src/chains/chain-store.ts` 提取而来（v0.32 CT-3 私有实现），行为逐字保持一致：
 * - 只认 `cardVersion === 1` 且 `sql` 是字符串的卡片，其余一律返回 undefined（不猜、不补）；
 * - 深拷贝走 `JSON.parse(JSON.stringify())`，既能断开引用，也顺手把 Date / undefined 之类
 *   不可落盘的类型拍平成纯 JSON——地图文件要能直接写盘、直接导出。
 *
 * 这里刻意不做 `rowCount` 之类的业务校验：链对卡片的宽严程度与 v0.32 一致；
 * 地图要求的更严格条件（sql 非空、rowCount 为数字）在 map-store 里单独把关。
 */

import type { AnswerCard } from "../trust/answer-card.js";

/**
 * 校验并深拷贝一张答案卡。
 *
 * @param value 来自请求体 / 链步骤的未知值
 * @returns 深拷贝后的卡片；不合法时返回 undefined
 */
export function snapshotAnswerCard(value: unknown): AnswerCard | undefined {
  if (!value || typeof value !== "object") return undefined;
  const card = value as Partial<AnswerCard>;
  if (card.cardVersion !== 1 || typeof card.sql !== "string") return undefined;
  try {
    return JSON.parse(JSON.stringify(card)) as AnswerCard;
  } catch {
    return undefined;
  }
}
