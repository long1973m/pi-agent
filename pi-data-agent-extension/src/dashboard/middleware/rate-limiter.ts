/**
 * Middleware: 请求频率限制
 *
 * v0.21 P0-6：从「按 socket IP」改为「按写令牌/身份 + 端点」。
 * 所有浏览器请求都来自 127.0.0.1，按 IP 限流会让一个标签页的轮询
 * 把所有人的额度打满；分端点后，单个端点再忙也不会 429 其它端点。
 * 默认每分钟 60 次请求，超过返回 429。
 */

import type { Request, Response, NextFunction } from "express";
import { createHash } from "node:crypto";
import { WRITE_TOKEN_HEADER } from "../config.js";

interface RateLimitEntry {
  count: number;
  windowStart: number;
}

/** 每分钟最大请求数 */
const MAX_REQUESTS_PER_MINUTE = 60;

/** 滑动窗口大小（毫秒） */
const WINDOW_MS = 60_000;

/** 清理间隔（毫秒） */
const CLEANUP_INTERVAL_MS = 5 * 60_000;

const store = new Map<string, RateLimitEntry>();

/** 上次清理时间 */
let lastCleanup = Date.now();

/**
 * 限流 key：写令牌（存在时，哈希后只存前 16 位）或 IP，再按端点分桶。
 * 不用原始令牌做 key，避免密钥在内存表里以明文堆积。
 */
function rateLimitKey(req: Request, ip: string): string {
  const raw = req.headers[WRITE_TOKEN_HEADER.toLowerCase()];
  const token = Array.isArray(raw) ? raw[0] : raw;
  const identity = token
    ? `token:${createHash("sha256").update(token).digest("hex").slice(0, 16)}`
    : `ip:${ip}`;
  const path = String(req.originalUrl || req.url || req.path || "");
  const endpoint = `${req.method ?? "GET"}:${path.split("?")[0]}`;
  return `${identity}|${endpoint}`;
}

/** 请求频率限制中间件 */
export function rateLimiter(req: Request, res: Response, next: NextFunction): void {
  const ip = (req.socket.remoteAddress ?? "").replace(/^::ffff:/, "");

  // 健康检查端点不限流
  if (req.path === "/api/health" || req.path === "/health") {
    next();
    return;
  }

  // 探索状态轮询是前端 2 秒一次的只读探针，豁免以避免长时间生成时自伤 429
  if (req.method === "GET" && (req.path === "/explore/status" || req.path === "/api/explore/status")) {
    next();
    return;
  }

  const now = Date.now();

  // 定期清理过期条目
  if (now - lastCleanup > CLEANUP_INTERVAL_MS) {
    for (const [key, entry] of store) {
      if (now - entry.windowStart > WINDOW_MS) {
        store.delete(key);
      }
    }
    lastCleanup = now;
  }

  const entry = store.get(rateLimitKey(req, ip));

  if (!entry || now - entry.windowStart > WINDOW_MS) {
    // 新窗口
    store.set(rateLimitKey(req, ip), { count: 1, windowStart: now });
    setRateLimitHeaders(res, 1, MAX_REQUESTS_PER_MINUTE, now + WINDOW_MS);
    next();
    return;
  }

  entry.count++;

  if (entry.count > MAX_REQUESTS_PER_MINUTE) {
    const retryAfter = Math.ceil((entry.windowStart + WINDOW_MS - now) / 1000);
    setRateLimitHeaders(res, entry.count, MAX_REQUESTS_PER_MINUTE, entry.windowStart + WINDOW_MS);
    res.status(429).json({
      error: {
        code: "RATE_LIMIT_EXCEEDED",
        message: `请求过于频繁，请在 ${retryAfter} 秒后重试`,
      },
      meta: { requestId: "" },
    });
    return;
  }

  setRateLimitHeaders(res, entry.count, MAX_REQUESTS_PER_MINUTE, entry.windowStart + WINDOW_MS);
  next();
}

/** 设置 Rate Limit 相关响应头 */
function setRateLimitHeaders(
  res: Response,
  current: number,
  limit: number,
  resetAt: number,
): void {
  res.setHeader("X-RateLimit-Limit", String(limit));
  res.setHeader("X-RateLimit-Remaining", String(Math.max(0, limit - current)));
  res.setHeader("X-RateLimit-Reset", String(Math.ceil(resetAt / 1000)));
}
