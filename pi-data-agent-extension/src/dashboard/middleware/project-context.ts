/**
 * v0.18 PJ-3 — 项目上下文中间件
 *
 * 每个 /api 请求解析一次项目作用域，写入 res.locals.scope：
 * - X-Project-Id 缺省 → 活跃项目（Pi 会话所在）
 * - 命中注册表 → 用该项目的 projectDir / engine
 * - 未命中 → 400（禁止路径穿越与任意目录访问）
 *
 * 为什么放中间件而不是每个路由各写一遍：
 * 14 个路由都需要 projectDir / engine，逐个改造容易漏；集中解析后
 * 路由只需 scopeOf(res)，降级逻辑也只有一处。
 */

import type { Request, Response, NextFunction } from "express";
import { join } from "node:path";
import type { ProjectRegistry, ProjectRecord } from "../services/project-registry.js";
import type { ProjectEnginePool, ProjectScope } from "../services/project-scope.js";
import { createLogger } from "../../utils/logger.js";

const logger = createLogger("project-context");

export const PROJECT_HEADER = "X-Project-Id";

export interface ProjectContextOptions {
  registry: ProjectRegistry;
  pool: ProjectEnginePool;
  /** 活跃项目 id（Pi 会话所在项目） */
  activeProjectId: string;
  /**
   * 活跃项目的上传目录（来自 Pi 运行时配置）。
   *
   * 必须显式传入而不是固定用 <projectDir>/uploads：Pi 的 uploadsDir 可由
   * PI_DATA_AGENT_* 配置指向别处，写死会让上传落到另一个目录。
   */
  activeUploadsDir: string;
}

/**
 * 从 res.locals 取作用域（路由内统一入口）。
 *
 * fallback 用于「未挂载中间件」的场景——主要是单元测试直接挂载 router。
 * 生产路径始终由 createProjectContext 写入 res.locals.scope，fallback 不生效。
 */
export function scopeOf(res: Response, fallback?: ProjectScope): ProjectScope {
  return (res.locals?.scope as ProjectScope | undefined) ?? (fallback as ProjectScope);
}

/**
 * 由构造期 deps 生成兜底作用域（仅测试路径使用）。
 *
 * 传入的 projectDir / engine 与 v0.17 行为一致：单项目、固定目录。
 */
export function fallbackScope(deps: {
  projectDir: string;
  cwd: string;
  uploadsDir?: string;
  engine?: unknown;
}): ProjectScope {
  return {
    project: {
      id: "fallback",
      name: "（未指定项目）",
      projectDir: deps.projectDir,
      cwd: deps.cwd,
      kind: "local",
      createdAt: "",
      lastOpenedAt: "",
    },
    projectDir: deps.projectDir,
    cwd: deps.cwd,
    uploadsDir: deps.uploadsDir ?? join(deps.projectDir, "uploads"),
    engine: (deps.engine ?? null) as ProjectScope["engine"],
    isActive: true,
  };
}

/**
 * 需要 engine 的接口调用它守卫；降级时直接返回 503 并说明原因。
 *
 * @returns true = 可用（继续执行）；false = 已写响应（调用方立即 return）
 */
export function requireEngine(res: Response): boolean {
  const scope = scopeOf(res);
  if (scope.engine) return true;

  res.status(503).json({
    error: {
      code: "PROJECT_ENGINE_UNAVAILABLE",
      message: scope.degradedMessage ?? "该项目数据库暂不可用",
      degraded: scope.degraded,
    },
    meta: { requestId: "" },
  });
  return false;
}

export function createProjectContext(opts: ProjectContextOptions) {
  const { registry, pool, activeProjectId, activeUploadsDir } = opts;

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    // 项目列表与注册接口无需作用域（它们本身就是在管理项目）
    if (req.path === "/api/projects" || req.path.startsWith("/api/projects/")) {
      next();
      return;
    }

    try {
      const requestedId = headerValue(req, PROJECT_HEADER);
      let project: ProjectRecord | null;

      if (requestedId && requestedId !== activeProjectId) {
        project = registry.get(requestedId);
        if (!project) {
          res.status(400).json({
            error: {
              code: "UNKNOWN_PROJECT",
              message: `项目 ${requestedId} 未注册。请在侧栏重新选择项目。`,
            },
            meta: { requestId: "" },
          });
          return;
        }
      } else {
        // 活跃项目（含未传 header 的情况）
        project = registry.get(activeProjectId);
        if (!project) {
          res.status(500).json({
            error: {
              code: "ACTIVE_PROJECT_MISSING",
              message: "当前会话项目未注册，请重启 Dashboard（/dashboard）。",
            },
            meta: { requestId: "" },
          });
          return;
        }
      }

      const acquired = await pool.acquire(project);
      const isActive = project.id === activeProjectId;
      if (!isActive) {
        // 请求期间持有该 engine 的在途引用；切项目时池不会直接关闭在用的 engine
        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          pool.release(project.id);
        };
        res.once("finish", release);
        res.once("close", release);
      }
      const scope: ProjectScope = {
        project,
        projectDir: project.projectDir,
        cwd: project.cwd,
        // 活跃项目沿用 Pi 配置的上传目录；其它项目用其自身目录
        uploadsDir: isActive ? activeUploadsDir : join(project.projectDir, "uploads"),
        engine: acquired.engine,
        isActive,
        degraded: acquired.degraded,
        degradedMessage: acquired.degradedMessage,
      };

      res.locals.scope = scope;
      next();
    } catch (err) {
      logger.warn(`解析项目上下文失败: ${err instanceof Error ? err.message : String(err)}`);
      res.status(500).json({
        error: { code: "PROJECT_CONTEXT_ERROR", message: "项目上下文解析失败" },
        meta: { requestId: "" },
      });
    }
  };
}

/** 取 header 值（字符串化，去空白） */
function headerValue(req: Request, name: string): string {
  const raw = req.headers[name.toLowerCase()];
  if (Array.isArray(raw)) return (raw[0] ?? "").trim();
  return typeof raw === "string" ? raw.trim() : "";
}
