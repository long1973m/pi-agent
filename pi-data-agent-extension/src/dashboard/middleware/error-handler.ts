/**
 * Middleware: 统一错误处理
 *
 * - 捕获所有未处理的错误
 * - 不泄露本机路径、堆栈和令牌
 * - 统一错误响应格式
 */

import type { Request, Response, NextFunction } from "express";

export interface ApiError extends Error {
  statusCode?: number;
  code?: string;
  details?: Record<string, unknown>;
}

export function errorHandler(
  err: Error,
  _req: Request,
  res: Response,
  _next: NextFunction
): void {
  const apiErr = err as ApiError;
  const statusCode = apiErr.statusCode ?? 500;
  const code = apiErr.code ?? "INTERNAL_ERROR";

  // 不泄露敏感信息
  const message = statusCode === 500
    ? "内部服务器错误"
    : err.message;

  // 不泄露堆栈和路径
  const safeMessage = sanitizeMessage(message);

  console.error(`[Dashboard] Error ${statusCode} ${code}: ${safeMessage}`);

  res.status(statusCode).json({
    error: {
      code,
      message: safeMessage,
      details: apiErr.details,
    },
    meta: { requestId: "" },
  });
}

/** 移除错误消息中的绝对路径和堆栈信息（路由自行返回 500 时也应复用） */
export function sanitizeMessage(msg: string): string {
  return msg
    .replace(/\/(?:Users|home|tmp|var)\//g, ".../")
    .replace(/\n/g, " ")
    .slice(0, 200);
}

/**
 * 统一收口 500 响应里的 err.message。
 *
 * 很多路由是 `res.status(500).json({ error: { message: err.message } })`，
 * 绕过 errorHandler 的脱敏。这里包一层 res.json：仅对 >=500 的 error.message
 * 做路径脱敏，4xx 的明确业务提示（如白名单路径）保持原样。
 */
export function sanitizeErrorResponses(
  _req: Request,
  res: Response,
  next: NextFunction
): void {
  const originalJson = res.json.bind(res);
  res.json = ((body: unknown) => {
    if (res.statusCode >= 500 && body && typeof body === "object") {
      const error = (body as { error?: { message?: unknown; details?: unknown } }).error;
      if (error) {
        if (typeof error.message === "string") error.message = sanitizeMessage(error.message);
        if (error.details !== undefined) error.details = sanitizeDeep(error.details);
      }
    }
    return originalJson(body);
  }) as Response["json"];
  next();
}

/** 递归脱敏 details 里的字符串（限制深度，避免异常结构导致遍历爆炸） */
function sanitizeDeep(value: unknown, depth = 0): unknown {
  if (depth > 3) return value;
  if (typeof value === "string") return sanitizeMessage(value);
  if (Array.isArray(value)) return value.map((item) => sanitizeDeep(item, depth + 1));
  if (value && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      result[key] = sanitizeDeep(item, depth + 1);
    }
    return result;
  }
  return value;
}
