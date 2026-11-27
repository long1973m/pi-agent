/**
 * v0.31 — 从工具结果里读答案卡
 *
 * 工具结果按约定是**外部数据**：它可能来自旧版本、被截断、甚至被改写。
 * 所以读卡片必须显形校验，形状不对就当没有，绝不让半个对象流到前端或报告里。
 *
 * 三个消费方共用这一份判定：对话时间线、分析报告、会话报告。
 */

import type { AnswerCard } from "./answer-card.js";

/**
 * 判定一个值是不是完整的答案卡。
 *
 * 只查「用得到且不能缺」的字段：版本号、口径、出口。
 * 其余字段按可省略处理——卡片本来就允许缺字段（未知就不写）。
 */
export function isAnswerCard(value: unknown): value is AnswerCard {
  if (!value || typeof value !== "object") return false;
  const card = value as Partial<AnswerCard>;
  if (card.cardVersion !== 1) return false;
  if (!card.caliber || typeof card.caliber !== "object") return false;
  if (typeof card.outlet !== "string") return false;
  if (typeof card.sql !== "string") return false;
  if (typeof card.rowCount !== "number") return false;
  return true;
}

/**
 * 从工具结果的 `details` 里取卡片；取不到返回 undefined。
 */
export function readAnswerCard(details: unknown): AnswerCard | undefined {
  if (!details || typeof details !== "object") return undefined;
  const card = (details as { answerCard?: unknown }).answerCard;
  return isAnswerCard(card) ? card : undefined;
}
