/**
 * Middleware: 安全响应头
 *
 * 设置标准的 HTTP 安全头，防止 MIME 嗅探、点击劫持等攻击。
 */

import type { Request, Response, NextFunction } from "express";

/** 安全响应头中间件 */
export function securityHeaders(req: Request, res: Response, next: NextFunction): void {
  // 防止 MIME 类型嗅探
  res.setHeader("X-Content-Type-Options", "nosniff");

  // v0.21 P0-6: 渐进 CSP。
  //
  // app.js 与 index.html 仍有大量内联 onclick（约 110 处），
  // script-src 暂时必须保留 'unsafe-inline' 才不会打断现有 UI。
  // 这一步先锁住：外部脚本、外连、插件对象、表单目标、被嵌入。
  // 移除 unsafe-inline 作为后续前端改造项（先把内联 handler 换成 addEventListener）。
  res.setHeader(
    "Content-Security-Policy",
    [
      "default-src 'self'",
      "base-uri 'self'",
      "object-src 'none'",
      "frame-ancestors 'none'",
      "form-action 'self'",
      "img-src 'self' data: blob:",
      "style-src 'self' 'unsafe-inline'",
      "script-src 'self' 'unsafe-inline'",
      "connect-src 'self'",
      "font-src 'self'",
      "worker-src 'self' blob:",
    ].join("; "),
  );

  // 防止页面被 iframe 嵌入（点击劫持防护）
  res.setHeader("X-Frame-Options", "DENY");

  // 控制 Referrer 信息泄露
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");

  // 禁用不必要的缓存（API 响应不应被缓存）
  if (req.path.startsWith("/api/")) {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
  }

  // XSS 保护（虽然现代浏览器已内置，但作为纵深防御保留）
  res.setHeader("X-XSS-Protection", "1; mode=block");

  // HSTS（仅在 HTTPS 下有效，localhost HTTP 下浏览器会忽略）
  res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");

  next();
}
