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
import { SchedulerTaskStore, type ScheduledTask, type ScheduledQuery } from "../scheduler/task-store.js";
import { runScheduledTask } from "../scheduler/runner.js";
import { isSelectOnlySql } from "../hooks/verified-queries.js";

/** 标准 5 段 cron 基础校验（分钟 小时 日 月 周） */
const CRON_RE = /^(\S+\s+){4}\S+$/;

const ScheduleReportParams = Type.Object({
  action: Type.String({
    description: "操作类型：create | update | pause | resume | run_now | list",
    enum: ["create", "update", "pause", "resume", "run_now", "list"],
  }),
  task_id: Type.Optional(Type.String({ description: "任务 ID（create 必填自定义英文 ID；其余动作必填）" })),
  name: Type.Optional(Type.String({ description: "任务名称（create 必填）" })),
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
      "Manage scheduled data reports (periodic SQL runs rendered as offline HTML reports into the report library). " +
      "Actions: create (task_id/name/cron/queries required), update, pause, resume, run_now (force a run immediately), list. " +
      "All task SQL must be read-only (SELECT-only). Runs fail-safe: consecutive failures auto-pause the task, " +
      "and a quiet period prevents rapid re-runs. By default only prints the crontab install line; " +
      "set install_cron=true to write it into the user crontab (with confirmation).",
    parameters: ScheduleReportParams,
    execute: async (
      toolCallId: string,
      args: {
        action: "create" | "update" | "pause" | "resume" | "run_now" | "list";
        task_id?: string;
        name?: string;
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

            const task: ScheduledTask = {
              id: args.task_id,
              name: args.name,
              cron: args.cron.trim(),
              queries: args.queries.map((q) => ({ title: q.title.trim(), sql: q.sql.trim() })),
              note: args.note,
              enabled: true,
              maxConsecutiveFailures: 3,
              consecutiveFailures: 0,
              minIntervalMinutes: args.min_interval_minutes && args.min_interval_minutes > 0 ? args.min_interval_minutes : 10,
              createdAt: new Date().toISOString(),
            };
            store.upsert(task);

            const cronLine = buildCronLine(task, rt.config.projectConfigDir, rt.config.cwd);
            let text =
              `✅ 已创建定时报告任务「${task.name}」（${task.id}）：${task.queries.length} 条查询，cron=${task.cron}\n\n` +
              `安装到 crontab（默认仅指引）：\n${cronLine}\n\n` +
              `提示：headless 执行可选 LLM 叙事（配置 PI_DATA_AGENT_LLM_API_KEY/_BASE_URL/_MODEL）。`;
            if (args.install_cron) {
              const installed = await installCronLine(cronLine, ctx);
              text += `\n\n${installed}`;
            }
            return {
              content: [{ type: "text", text }],
              details: { toolName: "schedule_report", action: "create", taskId: task.id, cronLine, persisted: true },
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
              patch.queries = args.queries.map((q) => ({ title: q.title.trim(), sql: q.sql.trim() }));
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
            const result = await runScheduledTask(task, {
              engine: rt.engine,
              reportsDir,
              runsDir,
              security: rt.security,
              queryTimeoutMs: rt.config.localQueryTimeoutMs,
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
                reportPath: result.reportPath,
                queryResults: result.queryResults.map((r) => ({ title: r.title, ok: r.ok, rowCount: r.rowCount, error: r.error })),
              },
            };
          }

          case "list": {
            const tasks = store.list();
            const text = tasks.length === 0
              ? "（暂无定时报告任务）"
              : tasks
                  .map(
                    (t) =>
                      `- [${t.enabled ? "启用" : t.consecutiveFailures >= t.maxConsecutiveFailures ? "自暂停" : "暂停"}] ${t.id} 「${t.name}」` +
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
  if (!ctx.ui) {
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
