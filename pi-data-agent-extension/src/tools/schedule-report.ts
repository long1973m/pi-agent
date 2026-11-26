/**
 * v0.15 SR-2/SR-4 — schedule_report：定时报告任务管理工具
 *
 * 动作：create / update / pause / resume / run_now / list
 * - 执行体复用 src/scheduler/runner.ts（与 headless CLI 同一核心）
 * - 安全红线 1：任务 SQL 入库时逐条 SELECT-only 校验，违例拒绝
 * - 安全红线 4：crontab 写入属系统变更，走确认门；默认只输出安装指引
 */

import type { ToolDefinition, AgentToolResult, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ToolRegisterParams } from "./tool-context.js";
import { SchedulerTaskStore, type ScheduledTask, type ScheduledQuery, type ScheduledCaliberSnapshot } from "../scheduler/task-store.js";
import { runScheduledTask } from "../scheduler/runner.js";
import { runAlertTask, type AlertComparator, type AlertConfig, type AlertType } from "../scheduler/alerts.js";
import { isSelectOnlySql, computeVerifiedFingerprint } from "../hooks/verified-queries.js";
import { extractSqlTableNames } from "../hooks/l2-injection.js";
import { listDefaultCalibers } from "../metrics/default-calibers.js";
import { resolveAnalysisContext, hashSql } from "../trust/index.js";

/** 标准 5 段 cron 基础校验（分钟 小时 日 月 周） */
const CRON_RE = /^(\S+\s+){4}\S+$/;

const ScheduleReportParams = Type.Object({
  action: Type.String({
    description: "操作类型：create | update | pause | resume | run_now | list",
    enum: ["create", "update", "pause", "resume", "run_now", "list"],
  }),
  task_id: Type.Optional(Type.String({ description: "任务 ID（create 必填自定义英文 ID；其余动作必填）" })),
  name: Type.Optional(Type.String({ description: "任务名称（create 必填）" })),
  kind: Type.Optional(Type.Union([Type.Literal("report"), Type.Literal("alert")], {
    description: "任务类型：report（默认，定时报告）| alert（异常哨兵）",
  })),
  alert: Type.Optional(Type.Object({
    type: Type.Union([Type.Literal("threshold"), Type.Literal("empty"), Type.Literal("failure")], {
      description: "告警检测类型：threshold 阈值 | empty 查询 0 行 | failure 查询失败",
    }),
    comparator: Type.Optional(Type.Union([
      Type.Literal("gt"), Type.Literal("lt"), Type.Literal("gte"), Type.Literal("lte"),
      Type.Literal("abs_change_pct"),
    ], { description: "threshold 比较器（abs_change_pct 为相对上期变化比例，如 0.2 = 20%）" })),
    threshold: Type.Optional(Type.Number({ description: "threshold 比较阈值" })),
    min_interval_minutes: Type.Optional(Type.Number({ description: "去重窗口分钟（默认 60）" })),
    mute_windows: Type.Optional(Type.Array(
      Type.Object({
        start: Type.String({ description: "HH:MM" }),
        end: Type.String({ description: "HH:MM；end<start 表示跨夜" }),
      }),
      { description: "静默期：只记录事件不推送" },
    )),
    effective_from: Type.Optional(Type.String({ description: "有效期开始（ISO 时间）" })),
    effective_to: Type.Optional(Type.String({ description: "有效期结束（ISO 时间）" })),
    max_consecutive_failures: Type.Optional(Type.Number({ description: "连续失败自暂停阈值（默认沿用任务，3）" })),
  }, { description: "kind=alert 时必填" })),
  cron: Type.Optional(Type.String({ description: "标准 5 段 cron 表达式（create 必填），如每周一 9 点: '0 9 * * 1'" })),
  queries: Type.Optional(Type.Array(Type.Object({
    title: Type.String({ description: "查询标题（进报告）" }),
    sql: Type.String({ description: "SELECT-only SQL" }),
  }), { description: "跑数查询列表（create 必填，1~10 条）" })),
  note: Type.Optional(Type.String({ description: "口径备注（渲染进报告口径来源区块）" })),
  min_interval_minutes: Type.Optional(Type.Number({ description: "静默期：两次执行最小间隔分钟（默认 10）" })),
  install_cron: Type.Optional(Type.Boolean({ description: "true 时经确认门写入用户 crontab（默认只输出安装指引）" })),
});

export function createScheduleReportTool(params: ToolRegisterParams): ToolDefinition {
  return {
    name: "schedule_report",
    label: "Schedule Report",
    description:
      "Manage scheduled data reports and anomaly alerts (periodic SQL runs). " +
      "Actions: create (task_id/name/cron/queries required), update, pause, resume, run_now, list. " +
      "kind=report (default) renders offline HTML reports into the report library; " +
      "kind=alert runs one SQL and fires on threshold/empty/failure with min-interval dedupe, mute windows and effective range. " +
      "All task SQL must be read-only (SELECT-only). Runs fail-safe: consecutive failures auto-pause the task. " +
      "By default only prints the crontab install line; set install_cron=true to write it (with confirmation).",
    parameters: ScheduleReportParams,
    execute: async (
      toolCallId: string,
      args: {
        action: "create" | "update" | "pause" | "resume" | "run_now" | "list";
        task_id?: string;
        name?: string;
        kind?: "report" | "alert";
        alert?: {
          type: AlertType;
          comparator?: AlertComparator;
          threshold?: number;
          min_interval_minutes?: number;
          mute_windows?: Array<{ start: string; end: string }>;
          effective_from?: string;
          effective_to?: string;
          max_consecutive_failures?: number;
        };
        cron?: string;
        queries?: ScheduledQuery[];
        note?: string;
        min_interval_minutes?: number;
        install_cron?: boolean;
      },
      signal: AbortSignal | undefined,
      onUpdate: ((partialResult: AgentToolResult<unknown>) => void) | undefined,
      ctx: ExtensionContext
    ): Promise<AgentToolResult<unknown>> => {
      const rt = params.getRuntime();
      if (!rt?.engine || !rt.config) {
        return {
          content: [{ type: "text", text: "Error: runtime not available." }],
          details: { toolName: "schedule_report", error: "runtime not available" },
        };
      }
      const store = new SchedulerTaskStore(rt.config.projectConfigDir);
      const reportsDir = join(rt.config.projectConfigDir, "reports");
      const runsDir = join(rt.config.projectConfigDir, "scheduler", "runs");

      /**
       * v0.21 Trust Step 3：创建/更新任务时解析口径并快照。
       * 命中已验证口径且未漂移时，任务实际存已验证 SQL（与对话出口一致）。
       */
      const resolveTaskQueries = async (
        taskName: string,
        note: string | undefined,
        queries: ScheduledQuery[],
      ): Promise<{ queries: ScheduledQuery[]; snapshot: ScheduledCaliberSnapshot[]; error?: string }> => {
        const resolvedQueries: ScheduledQuery[] = [];
        const snapshot: ScheduledCaliberSnapshot[] = [];
        const capturedAt = new Date().toISOString();

        for (const q of queries) {
          let effectiveSql = q.sql.trim();
          let kind = "model";
          let caliberId: string | undefined;
          let caliberName = "模型自定口径";
          let definition = "未命中已验证/默认/字典口径";
          let datasets = extractSqlTableNames(effectiveSql);
          let schemaFingerprint: string | null = null;

          try {
            const dictionary =
              typeof rt.dataDictionary?.getAllDictionaries === "function"
                ? new Map(rt.dataDictionary.getAllDictionaries().map((e) => [e.tableName, e]))
                : undefined;
            const trust = await resolveAnalysisContext(
              {
                intent: `${taskName} ${q.title}${note ? `\n${note}` : ""}`,
                sql: effectiveSql,
                tables: datasets,
                executedBy: "schedule_report",
              },
              {
                verifiedQueries: rt.verifiedQueries ?? null,
                defaultCalibers: listDefaultCalibers(rt.config.projectConfigDir),
                dictionary,
                computeFingerprint: (ds) =>
                  computeVerifiedFingerprint((t) => rt.engine!.getSchema(t), ds),
              },
            );
            if (trust.verifiedDecision === "reused" && trust.verifiedMatch) {
              effectiveSql = trust.verifiedMatch.entry.sql.trim();
              datasets = trust.verifiedMatch.entry.datasets;
              schemaFingerprint = trust.verifiedMatch.entry.schemaFingerprint;
            }
            const primary = trust.calibers[0];
            if (primary) {
              kind = primary.kind;
              caliberId = primary.id;
              caliberName = primary.name;
              definition = primary.definition;
            }
          } catch {
            // 解析失败按模型口径快照，不阻断任务创建
          }

          // 复用已验证 SQL 后必须重新过安全层与 SELECT-only
          if (!isSelectOnlySql(effectiveSql)) {
            return { queries: [], snapshot: [], error: `安全拦截：「${q.title}」复用后的 SQL 不是 SELECT-only` };
          }
          const check = rt.security?.checkSql(effectiveSql);
          if (check && check.action !== "allow") {
            return {
              queries: [],
              snapshot: [],
              error: `安全拦截：「${q.title}」复用后的 SQL 未通过安全检查（${check.reason ?? check.confirmMessage ?? "非 allow"}）`,
            };
          }

          resolvedQueries.push({ title: q.title.trim(), sql: effectiveSql });
          snapshot.push({
            title: q.title.trim(),
            kind,
            caliberId,
            caliberName,
            definition,
            sql: effectiveSql,
            sqlHash: hashSql(effectiveSql),
            datasets,
            schemaFingerprint,
            capturedAt,
          });
        }

        return { queries: resolvedQueries, snapshot };
      };

      try {
        switch (args.action) {
          case "create": {
            if (!args.task_id || !/^[\w-]+$/.test(args.task_id)) {
              return errResult("task_id 必填，且只能是英文/数字/下划线/连字符");
            }
            if (!args.name) return errResult("name 必填");
            if (!args.cron || !CRON_RE.test(args.cron.trim())) {
              return errResult("cron 必填，且为标准 5 段表达式（如 '0 9 * * 1'）");
            }
            if (!args.queries || args.queries.length === 0 || args.queries.length > 10) {
              return errResult("queries 必填，1~10 条");
            }
            for (const q of args.queries) {
              if (!q.title?.trim() || !q.sql?.trim()) return errResult("每条 query 需要 title 与 sql");
              if (!isSelectOnlySql(q.sql)) {
                return errResult(`安全拦截：「${q.title}」不是 SELECT-only SQL（安全红线：定时执行只读）`);
              }
              const check = rt.security?.checkSql(q.sql);
              if (check && check.action !== "allow") {
                return errResult(
                  `安全拦截：「${q.title}」未通过安全检查（${check.reason ?? check.confirmMessage ?? "非 allow"}）`
                );
              }
            }
            if (store.get(args.task_id)) return errResult(`任务已存在: ${args.task_id}（可用 update 修改）`);

            const taskKind = args.kind ?? "report";
            let alertConfig: AlertConfig | undefined;
            if (taskKind === "alert") {
              if (!args.alert) return errResult("kind=alert 时必须提供 alert 配置");
              if (args.queries.length !== 1) return errResult("告警任务只允许 1 条查询 SQL");
              const a = args.alert;
              if (a.type === "threshold") {
                if (!a.comparator || !["gt", "lt", "gte", "lte", "abs_change_pct"].includes(a.comparator)) {
                  return errResult("threshold 告警需要 comparator（gt/lt/gte/lte/abs_change_pct）");
                }
                if (typeof a.threshold !== "number" || !Number.isFinite(a.threshold)) {
                  return errResult("threshold 告警需要数值 threshold");
                }
              }
              for (const w of a.mute_windows ?? []) {
                if (!/^\d{1,2}:\d{2}$/.test(w.start) || !/^\d{1,2}:\d{2}$/.test(w.end)) {
                  return errResult("mute_windows 的 start/end 必须是 HH:MM");
                }
              }
              for (const [key, value] of [
                ["effective_from", a.effective_from],
                ["effective_to", a.effective_to],
              ] as const) {
                if (value && Number.isNaN(new Date(value).getTime())) {
                  return errResult(`${key} 不是合法 ISO 时间`);
                }
              }
              const minInterval = a.min_interval_minutes ?? args.min_interval_minutes ?? 60;
              if (!Number.isFinite(minInterval) || minInterval <= 0) {
                return errResult("min_interval_minutes 必须是正数");
              }
              alertConfig = {
                type: a.type,
                comparator: a.comparator,
                threshold: a.threshold,
                minIntervalMinutes: minInterval,
                muteWindows: a.mute_windows,
                effectiveFrom: a.effective_from,
                effectiveTo: a.effective_to,
                maxConsecutiveFailures: a.max_consecutive_failures ?? 3,
              };
            }

            const resolved = await resolveTaskQueries(args.name, args.note, args.queries);
            if (resolved.error) return errResult(resolved.error);

            const task: ScheduledTask = {
              id: args.task_id,
              name: args.name,
              kind: taskKind,
              alert: alertConfig,
              cron: args.cron.trim(),
              queries: resolved.queries,
              caliberSnapshot: resolved.snapshot,
              note: args.note,
              enabled: true,
              maxConsecutiveFailures: alertConfig?.maxConsecutiveFailures ?? 3,
              consecutiveFailures: 0,
              minIntervalMinutes: alertConfig?.minIntervalMinutes ??
                (args.min_interval_minutes && args.min_interval_minutes > 0 ? args.min_interval_minutes : 10),
              createdAt: new Date().toISOString(),
            };
            store.upsert(task);

            const cronLine = buildCronLine(task, rt.config.projectConfigDir, rt.config.cwd);
            const label = taskKind === "alert" ? "告警" : "报告";
            let text =
              `✅ 已创建定时${label}任务「${task.name}」（${task.id}）：${task.queries.length} 条查询，cron=${task.cron}` +
              (alertConfig ? `｜类型 ${alertConfig.type}` : "") + `\n\n` +
              `安装到 crontab（默认仅指引）：\n${cronLine}\n\n` +
              `提示：headless 执行可选 LLM 叙事（配置 PI_DATA_AGENT_LLM_API_KEY/_BASE_URL/_MODEL）。`;
            if (args.install_cron) {
              const installed = await installCronLine(cronLine, ctx);
              text += `\n\n${installed}`;
            }
            return {
              content: [{ type: "text", text }],
              details: {
                toolName: "schedule_report",
                action: "create",
                taskId: task.id,
                kind: taskKind,
                alert: alertConfig
                  ? { type: alertConfig.type, comparator: alertConfig.comparator, threshold: alertConfig.threshold }
                  : undefined,
                cronLine,
                persisted: true,
                caliberSnapshot: resolved.snapshot.map((s) => ({
                  title: s.title,
                  kind: s.kind,
                  caliberId: s.caliberId,
                })),
              },
            };
          }

          case "update": {
            const task = requireTask(store, args.task_id);
            if ("error" in task) return task.error;
            const patch: Partial<ScheduledTask> = {};
            if (args.name) patch.name = args.name;
            if (args.cron) {
              if (!CRON_RE.test(args.cron.trim())) return errResult("cron 必须是标准 5 段表达式");
              patch.cron = args.cron.trim();
            }
            if (args.queries) {
              if (args.queries.length === 0 || args.queries.length > 10) return errResult("queries 需 1~10 条");
              for (const q of args.queries) {
                if (!q.title?.trim() || !q.sql?.trim()) return errResult("每条 query 需要 title 与 sql");
                if (!isSelectOnlySql(q.sql)) return errResult(`安全拦截：「${q.title}」不是 SELECT-only SQL`);
                const check = rt.security?.checkSql(q.sql);
                if (check && check.action !== "allow") {
                  return errResult(
                    `安全拦截：「${q.title}」未通过安全检查（${check.reason ?? check.confirmMessage ?? "非 allow"}）`
                  );
                }
              }
              const resolved = await resolveTaskQueries(
                args.name ?? task.name,
                args.note ?? task.note,
                args.queries,
              );
              if (resolved.error) return errResult(resolved.error);
              patch.queries = resolved.queries;
              patch.caliberSnapshot = resolved.snapshot;
            }
            if (args.note !== undefined) patch.note = args.note;
            if (args.min_interval_minutes && args.min_interval_minutes > 0) patch.minIntervalMinutes = args.min_interval_minutes;
            store.patch(task.id, patch);
            return okResult(`✏️ 已更新任务「${task.id}」`, "update", task.id);
          }

          case "pause":
          case "resume": {
            const task = requireTask(store, args.task_id);
            if ("error" in task) return task.error;
            store.patch(task.id, {
              enabled: args.action === "resume",
              ...(args.action === "resume" ? { consecutiveFailures: 0, lastError: undefined } : {}),
            });
            return okResult(
              args.action === "resume" ? `▶️ 已恢复任务「${task.id}」（失败计数清零）` : `⏸ 已暂停任务「${task.id}」`,
              args.action,
              task.id
            );
          }

          case "run_now": {
            const task = requireTask(store, args.task_id);
            if ("error" in task) return task.error;

            if (task.kind === "alert") {
              const alertsDir = join(rt.config.projectConfigDir, "alerts");
              const result = await runAlertTask(task, {
                engine: rt.engine,
                alertsDir,
                queryTimeoutMs: rt.config.localQueryTimeoutMs,
              });
              store.upsert(task);
              const text = result.error
                ? `❌ 告警执行失败：${result.error}${task.enabled ? "" : "（连续失败已达阈值，任务已自动暂停）"}`
                : result.suppressed
                  ? `⏭ 告警未触发（${result.suppressed}）；当前值 ${result.value ?? "—"}`
                  : result.fired
                    ? `🚨 ${result.event?.message ?? "告警触发"}`
                    : `✅ 告警检查完成：未触发；当前值 ${result.value ?? "—"}，行数 ${result.rowCount ?? "—"}`;
              return {
                content: [{ type: "text", text }],
                details: {
                  toolName: "schedule_report",
                  action: "run_now",
                  taskId: task.id,
                  kind: "alert",
                  ok: result.ok,
                  fired: result.fired,
                  suppressed: result.suppressed,
                  value: result.value,
                  rowCount: result.rowCount,
                  error: result.error,
                  event: result.event,
                  alertState: result.state,
                },
              };
            }

            const result = await runScheduledTask(task, {
              engine: rt.engine,
              reportsDir,
              runsDir,
              security: rt.security,
              queryTimeoutMs: rt.config.localQueryTimeoutMs,
              loadVerifiedQueries: () => rt.persistence.loadVerifiedQueries(),
            }, { force: true });
            store.upsert(task); // 回写失败计数/自暂停状态
            const text = result.ok
              ? `✅ 执行完成：${result.reportPath}（${result.queryResults.filter((r) => r.ok).length}/${result.queryResults.length} 条查询成功）`
              : `❌ 执行失败：${result.error}${task.enabled ? "" : "（连续失败已达阈值，任务已自动暂停）"}`;
            return {
              content: [{ type: "text", text }],
              details: {
                toolName: "schedule_report",
                action: "run_now",
                taskId: task.id,
                ok: result.ok,
                error: result.error,
                reportPath: result.reportPath,
                queryResults: result.queryResults.map((r) => ({ title: r.title, ok: r.ok, rowCount: r.rowCount, error: r.error })),
              },
            };
          }

          case "list": {
            const tasks = store.list();
            const text = tasks.length === 0
              ? "（暂无定时报告/告警任务）"
              : tasks
                  .map(
                    (t) =>
                      `- [${t.enabled ? "启用" : t.consecutiveFailures >= t.maxConsecutiveFailures ? "自暂停" : "暂停"}] ` +
                      `${t.kind === "alert" ? "[告警]" : "[报告]"} ${t.id} 「${t.name}」` +
                      `｜cron ${t.cron}｜${t.queries.length} 条查询｜失败 ${t.consecutiveFailures}/${t.maxConsecutiveFailures}` +
                      (t.lastRunAt ? `｜最近运行 ${t.lastRunAt.slice(0, 16).replace("T", " ")}` : "") +
                      (t.lastError ? `｜⚠ ${t.lastError}` : "")
                  )
                  .join("\n");
            return {
              content: [{ type: "text", text: `## 定时报告任务\n${text}` }],
              details: { toolName: "schedule_report", action: "list", tasks: tasks.map((t) => ({ id: t.id, enabled: t.enabled, cron: t.cron })) },
            };
          }

          default:
            return errResult(`Unknown action '${args.action}'`);
        }
      } catch (err) {
        return errResult(`schedule_report 执行出错: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  };
}

function requireTask(store: SchedulerTaskStore, taskId?: string): ScheduledTask | { error: AgentToolResult<unknown> } {
  if (!taskId) return { error: errResult("task_id 必填") };
  const task = store.get(taskId);
  if (!task) return { error: errResult(`任务不存在: ${taskId}`) };
  return task;
}

function okResult(text: string, action: string, taskId: string): AgentToolResult<unknown> {
  return {
    content: [{ type: "text", text }],
    details: { toolName: "schedule_report", action, taskId, persisted: true },
  };
}

function errResult(message: string): AgentToolResult<unknown> {
  return {
    content: [{ type: "text", text: `❌ ${message}` }],
    details: { toolName: "schedule_report", error: message },
  };
}

/** 生成 crontab 安装行（SR-4）；所有路径都做 shell 引号，避免含空格的项目路径静默失败 */
function buildCronLine(task: ScheduledTask, projectDir: string, cwd: string): string {
  const runnerJs = join(dirname(fileURLToPath(import.meta.url)), "..", "scheduler", "run-report.js");
  const logPath = join(projectDir, "scheduler", "cron.log");
  return (
    `${task.cron} cd ${shellQuote(cwd)} && ${shellQuote(process.execPath)} ${shellQuote(runnerJs)} ` +
    `--task ${task.id} >> ${shellQuote(logPath)} 2>&1`
  );
}

/** 单引号转义，供 cron 行使用（POSIX shell：' → '\''） */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** 写入用户 crontab（安全红线 4：确认门；无 UI 时拒绝并只给指引） */
async function installCronLine(cronLine: string, ctx: ExtensionContext): Promise<string> {
  // v0.30：用 ctx.hasUI 判定。headless 下 ctx.ui 依然存在（no-op，confirm() 恒 false），
  // 旧的 `!ctx.ui` 判定会把「无 UI」误判成「有 UI」，然后走到 confirm 被静默取消。
  if (!ctx.hasUI) {
    return "⚠️ 无 UI 环境不自动写入 crontab。请手动执行：\n( crontab -l 2>/dev/null; echo " + shellQuote(cronLine) + " ) | crontab -";
  }
  const confirmed = await ctx.ui.confirm("Schedule Report", `将以下行写入你的 crontab？\n\n${cronLine}`, { timeout: 30000 });
  if (!confirmed) return "已取消 crontab 写入（安装指引见上文，可手动执行）。";
  try {
    // 只有「用户还没有 crontab」才按空状态处理；权限/瞬时错误必须让写入失败，
    // 否则后续 `crontab -` 会把用户原有 crontab 覆盖成只剩这一行。
    let existing = "";
    try {
      existing = execFileSync("crontab", ["-l"], { encoding: "utf-8" });
    } catch (err) {
      const detail = String((err as { stderr?: string | Buffer })?.stderr ?? "") +
        String((err as { message?: string })?.message ?? "");
      if (!/no crontab/i.test(detail)) throw err;
    }
    execFileSync("crontab", ["-"], { input: `${existing.trimEnd()}\n${cronLine}\n`, encoding: "utf-8" });
    return "✅ 已写入 crontab。卸载：crontab -e 删除该行。";
  } catch (err) {
    return `⚠️ crontab 写入失败：${err instanceof Error ? err.message : String(err)}（可按上文指引手动安装）`;
  }
}
