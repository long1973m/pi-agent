/**
 * Dashboard Health 路由
 *
 * GET /api/health — 健康检查
 * GET /api/config — 前端配置（非敏感）
 */

import { Router } from "express";
import type { Request, Response } from "express";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";

/**
 * 扩展版本号（v0.27 P3-1：把写死的 v0.23 换成 package.json 的真实值）
 *
 * 相对层级已实测：`dist/dashboard/routes/health.js` 与 `src/dashboard/routes/health.ts`
 * 到扩展根目录都是上 3 层。读失败不抛错——版本号是装饰信息，不能把 /api/config 搞挂。
 */
function readExtensionVersion(): string {
  try {
    const req = createRequire(import.meta.url);
    const pkg = req("../../../package.json") as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : "";
  } catch {
    return "";
  }
}

const EXTENSION_VERSION = readExtensionVersion();

export function createHealthRouter(writeToken: string, projectId = ""): Router {
  const router = Router();

  /** 健康检查 */
  router.get("/api/health", (_req: Request, res: Response) => {
    res.json({
      data: {
        status: "ok",
        timestamp: new Date().toISOString(),
      },
      meta: { requestId: "" },
    });
  });

  /** 前端配置（不返回敏感信息） */
  router.get("/api/config", (_req: Request, res: Response) => {
    res.json({
      data: {
        writeToken, // 前端需要此 token 来发送写请求
        theme: "catppuccin-mocha",
        version: EXTENSION_VERSION,
        // v0.29：本面板绑定的项目。启动器靠它对账，避免把「端口上随便一个面板」
        // 误认成目标项目的面板（端口可能被别的实例抢先占用）。
        projectId,
      },
      meta: { requestId: randomUUID() },
    });
  });

  return router;
}
