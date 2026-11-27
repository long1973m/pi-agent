/**
 * Pi Data Agent Dashboard — 主 Server
 *
 * 职责：
 * 1. 创建 Express 应用并装配所有中间件和路由
 * 2. 提供静态资源服务
 * 3. 挂载所有 API 路由
 * 4. 导出 createApp 供 lifecycle.ts 调用
 *
 * 路由挂载顺序：
 * - 中间件：local-only → origin-check → upload 专用 json parser(70MB) → 413 错误码转换 → 全局 json parser(256kb) → write-token
 * - 路由：health → upload → reports → dictionaries → datasets → charts → sql-history → metrics → table-cards
 * - 静态资源：/ → dashboard 首页
 * - 错误处理：errorHandler（最后）
 */

import express from "express";
import type { Server } from "node:http";
import { createServer } from "node:http";
import { join } from "node:path";

// 中间件
import { localOnly } from "./middleware/local-only.js";
import { createHostCheck, dashboardAllowedHosts } from "./middleware/host-check.js";
import { originCheck } from "./middleware/origin-check.js";
import { writeTokenGuard, setWriteToken } from "./middleware/write-token.js";
import { errorHandler, sanitizeErrorResponses } from "./middleware/error-handler.js";
import { rateLimiter } from "./middleware/rate-limiter.js";
import { securityHeaders } from "./middleware/security-headers.js";

// 配置
import { BODY_SIZE_LIMIT, UPLOAD_BODY_SIZE_LIMIT, CHAT_BODY_SIZE_LIMIT } from "./config.js";

// 路由
import { createHealthRouter } from "./routes/health.js";
import { createReportsRouter } from "./routes/reports.js";
import { createDictionariesRouter } from "./routes/dictionaries.js";
import { createDatasetsRouter } from "./routes/datasets.js";
import { createChartsRouter } from "./routes/charts.js";
import { createMaterializationsRouter } from "./routes/materializations.js";
import { createSqlHistoryRouter } from "./routes/sql-history.js";
import { createMetricsRouter } from "./routes/metrics.js";
import { createVerifiedQueriesRouter } from "./routes/verified-queries.js";
import { createUploadRouter } from "./routes/upload.js";
import { createTableCardsRouter } from "./routes/table-cards.js";
import { createConnectionProvisionRouter, createConnectionsRouter } from "./routes/connections.js";
import { createOverviewRouter } from "./routes/overview.js";
import { createContextRouter } from "./routes/context.js";
import { createScheduledTasksRouter } from "./routes/scheduled-tasks.js";
import { createProjectsRouter } from "./routes/projects.js";
import { createChatRouter } from "./routes/chat.js";
import { createChainsRouter } from "./routes/chains.js";
import { createMapsRouter } from "./routes/maps.js";
import { createExploreRouter } from "./routes/explore.js";
import { createSqlRunnerRouter } from "./routes/sql-runner.js";
import { createCalibersRouter } from "./routes/calibers.js";
import { createProjectContext } from "./middleware/project-context.js";
import { ProjectRegistry, makeProjectId } from "./services/project-registry.js";
import { ProjectEnginePool } from "./services/project-scope.js";
import { ConnectionConfigStore } from "./services/connection-config-store.js";

import type { DuckDBEngine } from "../engine/duckdb.js";
import type { DataDictionaryManager } from "../hooks/data-dictionary.js";
import type { QueryMemoryManager } from "../hooks/query-memory.js";
import type { ChatService } from "./chat/service.js";
import type { AppConfig } from "../config.js";
import type { SecurityChecker } from "../security.js";
import { createLogger } from "../utils/logger.js";

const logger = createLogger("dashboard");

/**
 * Dashboard Server 依赖
 * 由 index.ts 在注册 /dashboard 命令时注入
 */
export interface DashboardDependencies {
  /** 项目数据目录（.pi-data-agent/） */
  projectDir: string;
  /** 项目根目录（cwd） */
  cwd: string;
  /** DuckDB 引擎（只读连接，可为 null） */
  engine: DuckDBEngine | null;
  /** 数据字典管理器（可选，用于 AI 推断和审核） */
  dictionaryManager?: DataDictionaryManager;
  /** 查询记忆管理器（可选，v0.10 A-3/A-5：表卡片起草召回 / SQL 历史固定） */
  queryMemory?: QueryMemoryManager;
  /** LLM 调用函数（可选，用于 AI 推断） */
  callLLM?: (prompt: string, systemPrompt?: string) => Promise<string>;
  /** 上传目录路径 */
  uploadsDir: string;
  /** v0.18: 全局配置目录（项目注册表所在，默认 ~/.config/pi-data-agent） */
  globalConfigDir?: string;
  /** v0.18: 允许注册项目的路径白名单（默认 [cwd]） */
  allowedPaths?: string[];
  /** v0.19: 面板对话服务（仅 `pida` 入口注入；TUI 的 /dashboard 为 undefined） */
  chat?: ChatService;
  /** v0.23: 运行时安全层（SQL Runner 等写入口复用，避免按磁盘配置重建） */
  security?: SecurityChecker;
  /** v0.23: 运行时配置（超时/结果上限；缺省时按项目配置重建） */
  runtimeConfig?: AppConfig;
}

/**
 * 创建 Dashboard HTTP Server
 *
 * @param port - 监听端口
 * @param writeToken - 写令牌
 * @param deps - 外部依赖
 * @returns Promise<Server>
 */
export async function createDashboardServer(
  port: number,
  writeToken: string,
  deps: DashboardDependencies,
): Promise<Server> {
  const app = express();

  // 设置写令牌
  setWriteToken(writeToken);

  // ======== 全局中间件 ========
  // hostCheck 需要真实绑定端口（port=0 时由系统分配），而中间件挂载在 listen 之前，
  // 故通过闭包持有 server 实例、每次请求时从 address() 动态解析端口
  let boundServer: Server | null = null;
  const resolvePort = (): number => {
    const addr = boundServer?.address();
    return typeof addr === "object" && addr !== null ? addr.port : port;
  };

  app.use(securityHeaders);   // 安全响应头
  // 统一收口路由内 500 响应的 err.message 路径脱敏（不改变 4xx 业务提示）
  app.use(sanitizeErrorResponses);
  app.use(localOnly);         // 限制本地访问（socket.remoteAddress）
  // v0.11 S-3: Host 头校验——DNS rebinding 时 remoteAddress 恰为 127.0.0.1，
  // localOnly 拦不住；GET 接口无 Origin 校验，靠 Host 白名单兜底
  app.use(createHostCheck(() => dashboardAllowedHosts(resolvePort())));
  // 只对 /api 限流：静态资源与页面本身不占额度（否则生成期间 2 秒一次的轮询
  // 会把同一 IP 的静态请求一起打到 429）
  app.use("/api", rateLimiter);
  app.use(originCheck);       // Origin 校验

  // v0.10.1: 上传路由专用 body parser（70MB）——必须挂在全局 256kb 解析器之前；
  // body-parser 解析成功后置 req._body=true，全局解析器会自动跳过，不会二次解析
  app.use("/api/upload", express.json({ limit: UPLOAD_BODY_SIZE_LIMIT }));
  // v0.19: 对话消息可带图片，同样需要先于全局解析器挂载
  app.use("/api/chat/message", express.json({ limit: CHAT_BODY_SIZE_LIMIT }));

  app.use(express.json({ limit: BODY_SIZE_LIMIT }));

  // v0.10.1: body 超限（413）统一转成可识别错误码，避免落入兜底 INTERNAL_ERROR
  // （错误处理中间件需挂在两个 body parser 之后才能捕获其抛出的错误）
  app.use((err: Error & { statusCode?: number; status?: number }, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    const status = err.statusCode ?? err.status;
    if (status === 413) {
      res.status(413).json({
        error: { code: "PAYLOAD_TOO_LARGE", message: "request entity too large" },
        meta: { requestId: "" },
      });
      return;
    }
    next(err);
  });

  app.use(writeTokenGuard);   // 写令牌验证

  // ======== v0.18 项目作用域 ========
  // 注册表 + 活跃项目自动注册：Dashboard 启动即以「当前 Pi 会话所在项目」为默认上下文
  const globalConfigDir = deps.globalConfigDir
    ?? join(process.env.HOME ?? "~", ".config", "pi-data-agent");
  const registry = new ProjectRegistry(globalConfigDir);
  const activeProjectId = makeProjectId(deps.projectDir);
  try {
    const conn = new ConnectionConfigStore(deps.projectDir).read();
    registry.upsert({
      projectDir: deps.projectDir,
      cwd: deps.cwd,
      kind: conn?.kind ?? "local",
      source: conn?.source,
    });
  } catch (err) {
    logger.warn(`活跃项目自动注册失败（不影响 Dashboard 启动）: ${err instanceof Error ? err.message : String(err)}`);
  }
  const pool = new ProjectEnginePool(activeProjectId, deps.engine);

  // 项目路由挂在作用域之前（它们本身管理项目列表，不需要作用域）
  app.use(createProjectsRouter({
    registry,
    pool,
    activeProjectId,
    allowedPaths: deps.allowedPaths ?? [deps.cwd],
  }));
  // v0.26 P1-4: 「连接即建项目」——必须挂在 createProjectContext 之前。
  // 建项目时活跃项目作用域与本次请求无关，多一次解析只会多一条失败路径；
  // 而 project-context 只豁免 /api/projects*，会把 /api/connections 卷进作用域。
  app.use(createConnectionProvisionRouter({
    globalConfigDir,
    // v0.28：SQLite 文件路径白名单与项目注册同源（缺省 [cwd]）
    allowedPaths: deps.allowedPaths ?? [deps.cwd],
  }));
  // v0.19: 对话绑定 pida 启动时的会话项目，同样不经过项目作用域（切换浏览项目不影响对话）
  app.use(createChatRouter(deps.chat ?? null));
  // 其余 /api 请求解析项目作用域
  app.use(createProjectContext({
    registry,
    pool,
    activeProjectId,
    activeUploadsDir: deps.uploadsDir,
  }));
  // v0.20: 自动探索产物（关系图 / 看板）按项目作用域读写
  app.use(createExploreRouter(deps));
  // v0.23 W-1: 只读 SQL Runner
  app.use(createSqlRunnerRouter(deps));

  // ======== API 路由 ========
  app.use(createHealthRouter(writeToken, activeProjectId));
  // v0.12 M-8: 连接视图（活跃远程连接 + 白名单，只读无需写令牌）
  app.use(createConnectionsRouter(deps.cwd));
  // v0.17: 概览聚合（首页一次拉齐全项目状态） + 定时任务只读清单
  app.use(createOverviewRouter(deps));
  // v0.25: 上下文注入检查器（只读，GET 无需写令牌）
  app.use(createContextRouter(deps));
  // v0.32 CT-3: 分析链（按项目作用域读写，走写令牌）
  app.use(createChainsRouter(deps));
  // v0.34 MP-2: 分析地图（同一套项目作用域与写令牌；须在 createProjectContext 之后）
  app.use(createMapsRouter(deps));
  app.use(createScheduledTasksRouter(deps));

  // v0.10.1: 上传成功后不再自动触发表卡片 LLM 起草（前端 AI 入口已撤除）；
  // draft API 路由与 ensureTableCard/draftCardWithLLM 函数保留，get_table_card 无卡片时仍有骨架卡兜底
  app.use(createUploadRouter({
    uploadsDir: deps.uploadsDir,
    engine: deps.engine,
    dataDictionary: deps.dictionaryManager ?? null,
    globalConfigDir,
  }));
  app.use(createReportsRouter(deps));
  app.use(createDictionariesRouter(deps));
  app.use(createDatasetsRouter(deps));
  app.use(createChartsRouter(deps));
  app.use(createMaterializationsRouter(deps));
  app.use(createSqlHistoryRouter(deps));
  app.use(createMetricsRouter(deps));
  // v0.33 KC-1: 口径中心（四类定义聚合，只读 GET）
  app.use(createCalibersRouter(deps));
  app.use(createVerifiedQueriesRouter(deps));
  app.use(createTableCardsRouter(deps));

  // ======== 静态资源（开发模式禁用缓存） ========
  const staticDir = join(import.meta.dirname, "static");
  const indexHtmlPath = join(staticDir, "index.html");
  app.use((req, res, next) => {
    // 对 HTML/JS/CSS 文件设置 no-cache，确保每次加载最新版本
    if (/\.(html|js|css|map)$/.test(req.path)) {
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      res.setHeader("Pragma", "no-cache");
      res.setHeader("Expires", "0");
    }
    next();
  });
  app.use(express.static(staticDir, { index: "index.html" }));

  // SPA fallback：所有未匹配的 GET 请求返回 index.html
  // 使用中间件而非路由，避免 Express 5 的 path-to-regexp 兼容性问题
  app.use((req, res, next) => {
    if (req.method === "GET" && !req.path.startsWith("/api/")) {
      res.sendFile(indexHtmlPath);
    } else {
      next();
    }
  });

  // ======== 错误处理 ========
  app.use(errorHandler);

  // ======== 启动 HTTP Server ========
  return new Promise<Server>((resolve, reject) => {
    const server = createServer(app);
    boundServer = server;

    server.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE") {
        reject(new Error(`Port ${port} is already in use`));
      } else {
        reject(err);
      }
    });

    // v0.18: 服务关闭时释放池内 engine（避免 DuckDB 文件锁残留）
    server.on("close", () => { void pool.dispose(); });

    server.listen(port, "127.0.0.1", () => {
      logger.debug(`HTTP server listening on 127.0.0.1:${port}`);
      resolve(server);
    });
  });
}
