/**
 * Pi Data Agent Extension
 *
 * Phase 1 集成入口：
 * - 初始化 PersistenceManager、SecurityChecker、DuckDBEngine
 * - session_start 时恢复 session 状态、连接 DuckDB
 * - session_shutdown 时保存 session 状态、关闭 DuckDB
 * - before_agent_start 注入数据上下文到 system prompt
 */

import type {
  ExtensionFactory,
  ExtensionAPI,
  ExtensionContext,
  BeforeAgentStartEvent,
  BeforeAgentStartEventResult,
  SessionStartEvent,
  SessionShutdownEvent,
} from "@earendil-works/pi-coding-agent";

import { loadConfig, toSecurityConfig, ensureUploadsDir } from "./config.js";
import { PersistenceManager } from "./persistence.js";
import { SecurityChecker } from "./security.js";
import { DuckDBEngine } from "./engine/duckdb.js";
import { PythonStatelessEngine } from "./engine/python-stateless.js";
import { createLogger, setLoggerDebug } from "./utils/logger.js";
import { runEnvCheck, formatWelcomeMessage } from "./utils/env-check.js";
import { createLoadDataTool } from "./tools/load-data.js";
import { createDescribeDataTool } from "./tools/describe-data.js";
import { createQueryDataTool } from "./tools/query-data.js";
import { createTransformDataTool } from "./tools/transform-data.js";
import { createListDatasetsTool } from "./tools/list-datasets.js";
import { createAskClarificationTool } from "./tools/ask-clarification.js";
import { createExportResultTool } from "./tools/export-result.js";
import { createVisualizeTool } from "./tools/visualize.js";
import { createShowImageTool } from "./tools/show-image.js";
import { createConnectDatabaseTool } from "./tools/connect-database.js";
import { createConfirmDictionaryTool } from "./tools/confirm-dictionary.js";
import { createGenerateReportTool } from "./tools/generate-report.js";
import { createGenerateSessionReportTool } from "./tools/generate-session-report.js";
import type { ToolContext } from "./tools/tool-context.js";
import { DataDictionaryManager } from "./hooks/data-dictionary.js";
import { QueryMemoryManager } from "./hooks/query-memory.js";
import { createActiveQuestioningHandler } from "./hooks/active-questioning.js";
import { L2DeliveredState } from "./hooks/l2-injection.js";
import { AuditLogManager } from "./audit-log.js";
import { TableCardStore } from "./table-cards/store.js";
import { listActiveMetricDefinitions } from "./metrics/metric-definitions.js";
import { createGetTableCardTool } from "./tools/get-table-card.js";
import { createUpdateTableCardTool } from "./tools/update-table-card.js";
import { createRunAnalysisTemplateTool } from "./tools/run-analysis-template.js";
// v0.14 RM-2: 远程表物化到本地
import { createMaterializeRemoteTableTool } from "./tools/materialize-remote.js";
// v0.15 VQ: 已验证查询（知识层）
import { VerifiedQueriesManager } from "./hooks/verified-queries.js";
import { ensureDefaultCalibers } from "./metrics/default-calibers.js";
import { createVerifyQueryTool } from "./tools/verify-query.js";
// v0.15 SR: 定时报告
import { createScheduleReportTool } from "./tools/schedule-report.js";
import { generateDatasetFingerprintSync } from "./utils/dataset-fingerprint.js";
import { stopAllDashboards } from "./dashboard/lifecycle.js";
import { startDashboardForProject } from "./dashboard/start-for-project.js";
import type { DashboardDependencies } from "./dashboard/server.js";
import { setDashboardDependencies } from "./runtime-state.js";
import { assemblePromptContext } from "./prompt/assemble.js";
import { recordContextSnapshot, registerContextAssembler, resetContextStore } from "./prompt/snapshot-store.js";
import { getExploreService, cancelAllExplorations } from "./exploration/service.js";
import type { ExploreService } from "./exploration/service.js";
import { openBrowser } from "./utils/open-browser.js";
import { generateAnalysisReport } from "./report/analysis/generate-analysis-report.js";
import { ReportIndexService } from "./dashboard/services/report-index.js";
import { callLLM, resolveLLMConfig } from "./llm/call-llm.js";
import type { CallLLMOptions } from "./llm/call-llm.js";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

/** Phase 1+3 运行时上下文 */
interface RuntimeContext {
  config: ReturnType<typeof loadConfig>;
  security: SecurityChecker;
  persistence: PersistenceManager;
  engine: DuckDBEngine | null;
  sessionData: Map<string, unknown>;
  dataDictionary: DataDictionaryManager;
  queryMemory: QueryMemoryManager;
  /** v0.10 A-3: 表卡片存储（与 Dashboard 共用 .pi-data-agent/table-cards.json） */
  tableCards: TableCardStore;
  auditLog: AuditLogManager;
  /** v0.13 L2-1: 语义附注已交付清单（session 级；session_start 重建自然重置） */
  l2State: L2DeliveredState;
  /** v0.15 VQ-1: 已验证查询管理器（知识层，project 层持久化） */
  verifiedQueries: VerifiedQueriesManager;
  /** LLM 调用函数（session_start 时从 ctx.model 初始化） */
  callLLM?: (prompt: string, systemPrompt?: string) => Promise<string>;
  /** v0.20: 自动探索服务（关系图 + 判断看板；进程级注册表按项目复用） */
  explore?: ExploreService;
}

/**
 * 运行时上下文 → Dashboard 依赖
 *
 * `/dashboard` 命令与 `pida` 入口共用同一投影，保证面板拿到的 engine /
 * 知识层管理器就是当前会话的那一份（同进程不会二次打开 DuckDB）。
 */
function toDashboardDependencies(rt: RuntimeContext): DashboardDependencies {
  return {
    projectDir: rt.config.projectConfigDir,
    cwd: rt.config.cwd,
    engine: rt.engine,
    dictionaryManager: rt.dataDictionary,
    queryMemory: rt.queryMemory,
    callLLM: rt.callLLM,
    uploadsDir: rt.config.uploadsDir,
    globalConfigDir: rt.config.globalConfigDir,
    allowedPaths: rt.config.allowedPaths,
    security: rt.security,
    runtimeConfig: rt.config,
  };
}

/** v0.25: 读取会话 ID（失败不影响注入） */
function safeSessionId(ctx: ExtensionContext): string | undefined {
  try {
    return ctx.sessionManager.getSessionId();
  } catch {
    return undefined;
  }
}

/** v0.25: 提问预览——压平空白后截断，用于快照标题 */
function previewText(text: string, maxChars: number): string {
  const flat = (text ?? "").replace(/\s+/g, " ").trim();
  return flat.length > maxChars ? flat.slice(0, maxChars - 1) + "…" : flat;
}

const factory: ExtensionFactory = async (pi: ExtensionAPI) => {
  let runtime: RuntimeContext | null = null;

  // v0.9 A-4: 日志分级 — 调试日志默认静默（PI_DATA_AGENT_DEBUG=1 或 config.debug 开启）
  const logger = createLogger("index");

  // ========================================================================
  // Session 生命周期
  // ========================================================================

  pi.on("session_start", async (event: SessionStartEvent, ctx: ExtensionContext) => {
    logger.debug("Event: session_start, reason:", event.reason);

    // 1. 加载配置
    const config = loadConfig({ cwd: ctx.cwd });
    // v0.9 A-4: config.debug（含 env PI_DATA_AGENT_DEBUG）合并进 logger 开关
    setLoggerDebug(config.debug);
    logger.debug(`Config loaded: cwd=${config.cwd}`);

    // 1.5 确保上传目录存在
    ensureUploadsDir(config);
    logger.debug(`Uploads dir ready: ${config.uploadsDir}`);

    // 2. 初始化持久化管理器
    const persistence = new PersistenceManager(config.globalConfigDir, config.projectConfigDir);

    // 3. 初始化安全层
    const security = new SecurityChecker(toSecurityConfig(config));

    // 4. 初始化 DuckDB 引擎
    let engine: DuckDBEngine | null = null;
    try {
      engine = new DuckDBEngine({
        dbPath: config.dbPath,
        previewLimit: config.previewLimit,
        outputDir: config.outputDir,
        maxResultRows: config.maxResultRows,
        maxResultBytes: config.maxResultBytes,
        memoryLimit: config.duckdbMemoryLimit,
        tempDirectory: config.duckdbTempDirectory,
        threads: config.duckdbThreads,
        metadataTimeoutMs: config.metadataTimeoutMs,
      });
      await engine.init();
      logger.debug(`DuckDB connected: ${config.dbPath}`);
    } catch (err) {
      logger.error("DuckDB init failed:", err);
      engine = null;
    }

    // 5. 初始化 Phase 3 管理器
    const dataDictionary = new DataDictionaryManager(persistence);
    // F-1（v0.11）：maxQueryMemoryEntries 配置传入生效（此前构造函数固定 5 未消费配置）
    const queryMemory = new QueryMemoryManager(persistence, config.maxQueryMemoryEntries);
    logger.debug("Phase 3 managers initialized");

    // 5.2 v0.10 A-3: 初始化表卡片存储
    const tableCards = new TableCardStore(config.projectConfigDir);

    // 5.3 v0.15 VQ-1: 初始化已验证查询管理器（知识层）
    const verifiedQueries = new VerifiedQueriesManager(persistence, config.maxVerifiedQueries);

    // 5.4 v0.16 DC-1: 默认口径出厂种子幂等入库（仅当 metrics.json 无 default-caliber 条目时写入）
    ensureDefaultCalibers(config.projectConfigDir);

    // 5.5 初始化 Audit Log
    const auditLog = new AuditLogManager(config.projectConfigDir);
    logger.debug("Audit log initialized");

    // 5.6 v0.13 L2-1: 语义附注已交付清单（session 级；键内嵌表 fingerprint，结构变化自动重投递）
    const l2State = new L2DeliveredState();

    // 6. 恢复 session 状态
    const sessionState = persistence.restoreSessionState();
    logger.debug(`Session state restored: dictionary=${sessionState.dataDictionary?.length ?? 0}, memory=${sessionState.queryMemory?.entries.length ?? 0}`);

    // 7. 读取已有 session entries（S0.1 验证点 6）
    try {
      const branch = ctx.sessionManager.getBranch();
      logger.debug(`sessionManager.getBranch() returned ${branch.length} entries`);
    } catch (err) {
      logger.debug("sessionManager.getBranch() error:", err);
    }

    // 8. 构建运行时上下文
    runtime = {
      config,
      security,
      persistence,
      engine,
      sessionData: new Map(),
      dataDictionary,
      queryMemory,
      tableCards,
      auditLog,
      l2State,
      verifiedQueries,
    };
    runtime.sessionData.set("session_start_time", new Date().toISOString());
    runtime.sessionData.set("cwd", ctx.cwd);
    runtime.sessionData.set("reason", event.reason);

    // 8.5 初始化 LLM 调用函数
    const llmConfig = await resolveLLMConfig(ctx);
    if (llmConfig) {
      runtime.callLLM = (prompt: string, systemPrompt?: string) =>
        callLLM(prompt, llmConfig, systemPrompt).then((r) => r.content);
      logger.debug(`LLM configured: ${llmConfig.modelId} via ${llmConfig.api}`);
    } else {
      logger.debug("LLM not configured (no model or API key)");
    }

    const rt = runtime;
    // 8.6 v0.19 P1: 把 Dashboard 依赖交给进程内其它入口（bin/pida）
    setDashboardDependencies(toDashboardDependencies(rt));

    // 8.7 v0.20: 自动探索服务（连接/加载成功后由工具侧触发）
    rt.explore = getExploreService({
      projectDir: rt.config.projectConfigDir,
      cwd: rt.config.cwd,
      callLLM: rt.callLLM,
      autoExplore: rt.config.autoExplore,
      getContextText: () => {
        const lines: string[] = [];
        for (const card of (rt.tableCards?.list().cards ?? []).slice(0, 10)) {
          lines.push(`表 ${card.tableName}: ${card.summary}`);
        }
        for (const metric of listActiveMetricDefinitions(rt.config.projectConfigDir).slice(0, 10)) {
          lines.push(`指标 ${metric.name}: ${metric.definition}`);
        }
        return lines.join("\n");
      },
    });

    // 8.8 v0.25: 注册「预估上下文」组装器（未提问时检查器用；结果缓存 5 秒）
    resetContextStore();
    registerContextAssembler(async () => {
      const current = runtime;
      if (!current) return null;
      const assembled = await assemblePromptContext({
        runtime: current,
        pi,
        systemPrompt: "",
        mode: "estimated",
      });
      return {
        sessionId: safeSessionId(ctx),
        mode: "estimated",
        promptPreview: "",
        sections: assembled.sections,
        tools: assembled.tools,
        skills: assembled.skills,
        totals: assembled.totals,
      };
    });

    // 9. v0.9 A-3: 环境自检 + 欢迎引导（异步执行，不阻塞 session_start）
    void (async () => {
      try {
        // Python 探测脚本路径（src/ 与 dist/ 相对 scripts/ 的层级一致）
        const scriptDir = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts");
        const pythonEngine = new PythonStatelessEngine({
          scriptPath: join(scriptDir, "generate_chart.py"),
        });
        const envCheck = await runEnvCheck({
          engine: rt.engine,
          llmConfigured: !!rt.callLLM,
          checkPython: () => pythonEngine.checkAvailability(),
        });
        rt.sessionData.set("env_check", envCheck);

        // 输出通道：优先 ctx.ui.notify，回退单条 logger.info
        const lines = formatWelcomeMessage(envCheck);
        if (ctx.ui?.notify) {
          ctx.ui.notify(lines.join("\n"), "info");
        } else {
          for (const line of lines) logger.info(line);
        }
      } catch (err) {
        logger.debug("Env check failed:", err);
      }
    })();
  });

  pi.on("session_shutdown", async (event: SessionShutdownEvent, ctx: ExtensionContext) => {
    logger.debug("Event: session_shutdown, reason:", event.reason);

    // v0.25: 快照只在内存里；会话结束即清空（含 estimated 组装器）
    resetContextStore();

    if (!runtime) return;

    // 0. v0.20: 先停探索，避免 engine.close() 撞上进行中的查询
    try {
      const explore = runtime.explore;
      cancelAllExplorations();
      await explore?.waitForIdle(3000);
    } catch {
      // 退出路径尽力而为
    }

    // 1. 保存内存中的数据字典和查询记忆到 project 层
    try {
      const dataDictionaryEntries = runtime.dataDictionary?.getAllDictionaries() ?? [];
      runtime.persistence.saveDataDictionary(dataDictionaryEntries, "project");
      const queryMemory = runtime.queryMemory?.getMemory() ?? {maxEntries: 5, entries: []};
      runtime.persistence.saveQueryMemory(queryMemory, "project");
      runtime.persistence.saveSessionState({ dataDictionary: dataDictionaryEntries, queryMemory });
      logger.debug("Session state saved successfully");
    } catch (err) {
      logger.error("Failed to save session state:", err instanceof Error ? err.message : String(err));
    }

    // 2. 关闭 DuckDB
    if (runtime.engine) {
      try {
        await runtime.engine.close();
        logger.debug("DuckDB disconnected");
      } catch (err) {
        logger.error("DuckDB close failed:", err);
      }
    }

    // 3. 停止 Dashboard
    try {
      await stopAllDashboards();
      logger.debug("Dashboard stopped");
    } catch (err) {
      logger.error("Dashboard stop failed:", err);
    }

    // 4. 清理（会话时长统计归入 debug）
    const startTime = runtime.sessionData.get("session_start_time");
    const endTime = new Date().toISOString();
    logger.debug(`Session duration: ${startTime} -> ${endTime}`);
    setDashboardDependencies(null);
    runtime = null;
  });

  // ========================================================================
  // before_agent_start — 注入数据上下文
  // ========================================================================

  pi.on("before_agent_start", async (
    event: BeforeAgentStartEvent,
    ctx: ExtensionContext
  ): Promise<BeforeAgentStartEventResult> => {
    logger.debug("Event: before_agent_start");

    // v0.25: 九段注入统一由 assemblePromptContext 拼装（逐字等于 v0.23 的硬编码拼接）。
    // 本轮快照写入内存环形缓冲，供 Dashboard 的「AI 注入」检查器读取。
    const assembled = await assemblePromptContext({
      runtime,
      pi,
      systemPrompt: event.systemPrompt,
      systemPromptOptions: event.systemPromptOptions,
      mode: "runtime",
    });

    try {
      recordContextSnapshot({
        sessionId: safeSessionId(ctx),
        mode: "runtime",
        promptPreview: previewText(event.prompt, 60),
        sections: assembled.sections,
        tools: assembled.tools,
        skills: assembled.skills,
        totals: assembled.totals,
      });
    } catch (err) {
      logger.debug("Failed to record context snapshot:", err);
    }

    return { systemPrompt: assembled.rendered };
  });

  // ========================================================================
  // Phase 2 核心工具注册
  // ========================================================================

  const getToolContext = (): ToolContext | null => {
    if (!runtime) return null;
    return {
      engine: runtime.engine,
      security: runtime.security,
      persistence: runtime.persistence,
      cwd: runtime.config.cwd,
      config: runtime.config,
      dataDictionary: runtime.dataDictionary,
      queryMemory: runtime.queryMemory,
      tableCards: runtime.tableCards,
      callLLM: runtime.callLLM,
      l2State: runtime.l2State,
      verifiedQueries: runtime.verifiedQueries,
      explore: runtime.explore,
    };
  };

  const toolParams = { getRuntime: getToolContext };

  pi.registerTool(createLoadDataTool(toolParams));
  pi.registerTool(createDescribeDataTool(toolParams));
  pi.registerTool(createQueryDataTool(toolParams));
  pi.registerTool(createTransformDataTool(toolParams));
  pi.registerTool(createListDatasetsTool(toolParams));
  pi.registerTool(createAskClarificationTool(toolParams));
  pi.registerTool(createExportResultTool(toolParams));
  pi.registerTool(createVisualizeTool(toolParams));
  pi.registerTool(createShowImageTool(toolParams));
  pi.registerTool(createConnectDatabaseTool(toolParams));
  pi.registerTool(createConfirmDictionaryTool(toolParams));
  pi.registerTool(createGenerateReportTool(toolParams));
  pi.registerTool(createGenerateSessionReportTool(toolParams));
  // v0.10 A-4: L1 按需取用层——表卡片/相关指标口径/字段业务含义三源聚合
  pi.registerTool(createGetTableCardTool(toolParams));
  // v0.35: 表卡片写入通道（Agent 写入恒为 ai-drafted，确认权只在 Dashboard）
  pi.registerTool(createUpdateTableCardTool(toolParams));
  // v0.13 TPL-1: PM 分析模板（funnel/cohort，确定性统计；ab_test 阶段三扩展）
  pi.registerTool(createRunAnalysisTemplateTool(toolParams));
  // v0.14 RM-2: 远程表物化到本地（探测→熔断→确认门→tmp→rename）
  pi.registerTool(createMaterializeRemoteTableTool(toolParams));
  pi.registerTool(createVerifyQueryTool(toolParams));
  pi.registerTool(createScheduleReportTool(toolParams));
  logger.debug("Registered 19 tools: load_data, describe_data, query_data, transform_data, list_datasets, ask_clarification, export_result, visualize, show_image, connect_database, confirm_dictionary, generate_report, generate_session_report, get_table_card, update_table_card, run_analysis_template, materialize_remote_table, verify_query, schedule_report");

  // ========================================================================
  // Phase 3: tool_call Hook（主动反问拦截）
  // ========================================================================

  pi.on("tool_call", async (event, ctx) => {
    if (!runtime) return undefined;
    const handler = createActiveQuestioningHandler({
      dictionaryManager: runtime.dataDictionary,
      getEngine: () => runtime?.engine ?? null,
    });
    return handler(event, ctx);
  });
  logger.debug("Registered active-questioning hook");

  // ========================================================================
  // S5.3: Audit Log（tool_execution_start / tool_execution_end）
  // ========================================================================

  pi.on("tool_execution_start", (event) => {
    runtime?.auditLog?.recordStart(event.toolCallId, event.toolName, event.args as Record<string, unknown>);
  });

  pi.on("tool_execution_end", (event) => {
    runtime?.auditLog?.recordEnd({
      toolCallId: event.toolCallId,
      result: event.result,
      isError: event.isError,
    });
  });
  logger.debug("Registered audit log hooks");

  // ========================================================================
  // /dashboard — 打开本地 Dashboard
  // ========================================================================

  pi.registerCommand("dashboard", {
    description: "Open the local web Dashboard for browsing analysis reports, managing data dictionary, and more",
    handler: async (_args, _ctx) => {
      if (!runtime) {
        _ctx.ui?.notify("Dashboard 需要在 session 启动后使用。", "error");
        return;
      }

      try {
        const rt = runtime;
        // v0.19 P1: 与 `pida` 入口共用同一启动逻辑（端口扫描 / 写令牌 / 打开浏览器）
        const handle = await startDashboardForProject(toDashboardDependencies(rt), { open: true });
        _ctx.ui?.notify(`Dashboard 已启动: ${handle.url}`, "info");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        _ctx.ui?.notify(`Dashboard 启动失败: ${msg}`, "error");
      }
    },
  });
  logger.debug("Registered /dashboard command");

  // ========================================================================
  // /report — 基于当前分析生成正式报告
  // ========================================================================

  pi.registerCommand("report", {
    description:
      "基于当前分析生成正式报告（支持 /report executive 或 /report detailed）",
    getArgumentCompletions(argumentPrefix: string) {
      return ["executive", "detailed"]
        .filter((v) => v.startsWith(argumentPrefix))
        .map((v) => ({ value: v, label: v, description: v === "executive" ? "简版报告（3 条核心结论）" : "详细报告（完整分析）" }));
    },
    handler: async (args, ctx) => {
      if (!runtime) {
        ctx.ui?.notify("报告生成需要在 session 启动后使用。", "error");
        return;
      }

      const mode = args === "executive" ? "executive" as const : "detailed" as const;

      ctx.ui?.notify(`正在生成${mode === "executive" ? "简版" : "详细"}分析报告...`, "info");

      try {
        const rt = runtime;
        const sessionEntries = ctx.sessionManager.getBranch();

        if (sessionEntries.length === 0) {
          ctx.ui?.notify("当前会话没有分析内容，无法生成报告。", "error");
          return;
        }

        // 构建 generateAnalysisReport 所需参数
        const sessionId = rt.sessionData.get("session_start_time") as string || `session-${Date.now()}`;
        const reportsDir = join(rt.config.projectConfigDir, "reports");
        const dictionaryEntries = rt.persistence.loadMergedDataDictionary();
        const dictArray = Array.from(dictionaryEntries.values());
        const calibers = rt.persistence.getRecentCalibers(50);

        // 从查询记忆获取相关查询
        const queryMemoryEntries = rt.queryMemory.recallRelevantQueries(20);

        // 找到最新的 session report ID
        const reportService = new ReportIndexService(rt.config.projectConfigDir);
        const sessionReports = reportService.listByType("session");
        const sourceSessionReportId = sessionReports.length > 0 ? sessionReports[0].id : "";

        const result = await generateAnalysisReport({
          sessionEntries: sessionEntries as any[],
          sessionId,
          reportMode: mode,
          dictionaryEntries: dictArray,
          calibers: calibers.map((c) => ({
            id: c.id,
            question: c.question,
            definition: c.definition,
            confirmedAt: c.confirmedAt,
          })),
          queryMemory: queryMemoryEntries.map((q) => ({
            id: q.id,
            naturalLanguageQuery: q.naturalLanguageQuery,
            sql: q.sql,
            timestamp: q.timestamp,
            resultSummary: q.resultSummary,
          })),
          reportsDir,
          sourceSessionReportId,
          callModel: rt.callLLM
            ? (prompt: string, _responseFormat?: object) => rt.callLLM!(prompt)
            : undefined,
        });

        if (result.success && result.reportPath) {
          // 从 evidence 中提取 datasets 和 charts
          const ev = result.evidence;
          const datasets = ev?.scope?.datasets ?? [];
          const charts = (ev?.charts ?? []).map((c) => ({
            id: c.id,
            title: c.title,
            generatedAt: c.generatedAt,
            dataset: c.dataset,
          }));

          // 注册到 manifest
          reportService.addReport({
            id: result.reportId!,
            type: "analysis",
            title: "分析报告",
            summary: `基于会话分析的${mode === "executive" ? "简版" : "详细"}报告`,
            createdAt: new Date().toISOString(),
            file: result.reportPath.replace(reportsDir + "/", ""),
            datasets,
            charts,
            reportMode: mode,
            sourceSessionId: sessionId,
            sourceSessionReportId,
            evidenceCoverage: result.qualityGate?.coverage ?? 0,
            evidencePath: result.evidencePath
              ? result.evidencePath.replace(reportsDir + "/", "")
              : undefined,
          });

          await openBrowser(result.reportPath);
          ctx.ui?.notify(`分析报告已生成并打开。`, "info");
        } else {
          const errorDetail = result.missingItems?.length
            ? `证据不足：${result.missingItems.join("; ")}`
            : result.error || "未知错误";
          ctx.ui?.notify(`报告生成失败：${errorDetail}`, "error");
        }
      } catch (err) {
        ctx.ui?.notify(
          `报告生成异常：${err instanceof Error ? err.message : String(err)}`,
          "error"
        );
      }
    },
  });
  logger.debug("Registered /report command");
};

export default factory;
