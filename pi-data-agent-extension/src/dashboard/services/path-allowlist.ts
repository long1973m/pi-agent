/**
 * v0.28 — 路径白名单判定（从 routes/projects.ts 提出来共用）
 *
 * 两个调用方必须用同一套规则，否则会出现「能注册项目、但供给器拒绝」的错位：
 * - POST /api/projects/register（项目目录白名单）
 * - provisionSqliteProject（本地 SQLite 文件白名单）
 *
 * 语义（fail-closed）：resolve + realpath 后比较，相等或在其下才算放行；
 * 目标路径无法解析（不存在、权限不足）→ 拒绝。
 */

import { resolve } from "node:path";
import { resolveRealPath } from "../../security.js";

/** 路径白名单判定（resolve + realpath 后比较，相等或在其下） */
export function isPathAllowed(target: string, allowed: string[]): boolean {
  const norm = (p: string) => p.replace(/\/+$/, "");
  const realTarget = resolveRealPath(target);
  if (!realTarget) return false; // 无法解析真实路径 → fail-closed
  const t = norm(realTarget);
  return allowed.some((a) => {
    const realAllowed = resolveRealPath(a) ?? resolve(a);
    const n = norm(realAllowed);
    return t === n || t.startsWith(`${n}/`);
  });
}
