/**
 * v0.15 SR-1/SR-2/SR-3 — 定时报告执行核心（headless 可复用）
 *
 * 设计（spec D-4）：
 * - 与 Pi 会话解耦：engine + reportsDir + 可选 callLLM 注入，headless CLI 与
 *   schedule_report(run_now) 共用本模块
 * - 安全红线 1：任务 SQL 全部 SELECT-only（入库校验 + 执行前再校验），违例整任务 abort 并留痕
 * - 失败自暂停：连续失败达 maxConsecutiveFailures → enabled=false（对齐 Deepnote 做法）
 * - 静默期：距上次执行不足 minIntervalMinutes 则跳过（防 cron 配错狂跑）
 * - SR-3：每期结果落 runs/{taskId}.json（保留上一期）；报告内渲染同名查询的两期对比
 */

import { join } from "node:path";
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { isSelectOnlySql } from "../hooks/verified-queries.js";
import type { ScheduledTask } from "./task-store.js";

/** 执行核心依赖（engine 结构子集；headless 与工具运行时都满足） */
export interface SchedulerRunDeps {
  engine: { executeQueryWithLimit(sql: string): Promise<SchedulerQueryResult> };
  reportsDir: string;
  runsDir: string;
  /** 可选 LLM 叙事（headless 由 env 配置；缺失时报告只含确定性汇总） */
  callLLM?: (prompt: string, systemPrompt?: string) => Promise<string>;
}

export interface SchedulerQueryResult {
  columns: Array<{ name: string; type?: string }>;
  rows: unknown[][];
  totalRowCount: number;
  returnedRowCount: number;
  truncated: boolean;
  csvPath?: string;
  executionTimeMs?: number;
}

export interface QueryRunResult {
  title: string;
  sql: string;
  ok: boolean;
  error?: string;
  rowCount?: number;
  executionTimeMs?: number;
  columns?: string[];
  /** 预览行（最多 20，进报告） */
  previewRows?: unknown[][];
  truncated?: boolean;
}

export interface TaskRunResult {
  taskId: string;
  ok: boolean;
  skipped?: "quiet-period";
  reportPath?: string;
  error?: string;
  queryResults: QueryRunResult[];
  ranAt: string;
}

interface RunRecord {
  ranAt: string;
  queryResults: QueryRunResult[];
}

/** 执行一个定时任务（含静默期/失败自暂停状态更新） */
export async function runScheduledTask(
  task: ScheduledTask,
  deps: SchedulerRunDeps,
  opts?: { force?: boolean }
): Promise<TaskRunResult> {
  const ranAt = new Date().toISOString();

  // 静默期（SR-2）；run_now 等手动触发走 force 跳过
  if (!opts?.force && task.lastRunAt && task.minIntervalMinutes > 0) {
    const elapsedMs = Date.now() - new Date(task.lastRunAt).getTime();
    if (elapsedMs < task.minIntervalMinutes * 60_000) {
      return { taskId: task.id, ok: true, skipped: "quiet-period", queryResults: [], ranAt };
    }
  }

  // 安全红线 1：执行前逐条 SELECT-only 再校验（入库后文件可能被手改）
  for (const q of task.queries) {
    if (!isSelectOnlySql(q.sql)) {
      const error = `安全拦截：任务「${task.name}」查询「${q.title}」非只读 SQL，整任务中止执行`;
      return await finishRun(task, deps, { taskId: task.id, ok: false, error, queryResults: [], ranAt }, null);
    }
  }

  const queryResults: QueryRunResult[] = [];
  for (const q of task.queries) {
    try {
      const result = await deps.engine.executeQueryWithLimit(q.sql);
      queryResults.push({
        title: q.title,
        sql: q.sql,
        ok: true,
        rowCount: result.totalRowCount,
        executionTimeMs: result.executionTimeMs,
        columns: result.columns.map((c) => c.name),
        previewRows: result.rows.slice(0, 20),
        truncated: result.truncated,
      });
    } catch (err) {
      queryResults.push({
        title: q.title,
        sql: q.sql,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const allFailed = queryResults.length > 0 && queryResults.every((r) => !r.ok);
  const runResult: TaskRunResult = {
    taskId: task.id,
    ok: !allFailed,
    queryResults,
    ranAt,
    error: allFailed ? "全部查询执行失败" : undefined,
  };

  // 读上一期（SR-3 对比）
  let previous: RunRecord | null = null;
  try {
    const recordPath = join(deps.runsDir, `${task.id}.json`);
    if (existsSync(recordPath)) {
      previous = JSON.parse(readFileSync(recordPath, "utf-8")) as RunRecord;
    }
  } catch {
    previous = null;
  }

  const html = renderSchedulerReport(task, runResult, previous);
  mkdirSync(deps.reportsDir, { recursive: true });
  const safeStamp = ranAt.replace(/[:.]/g, "-");
  const reportPath = join(deps.reportsDir, `sched-${task.id}-${safeStamp}.html`);
  writeFileSync(reportPath, html, "utf-8");
  runResult.reportPath = reportPath;

  // 写本期记录（保留本期为下一期的 previous）
  try {
    mkdirSync(deps.runsDir, { recursive: true });
    const record: RunRecord = { ranAt, queryResults };
    writeFileSync(join(deps.runsDir, `${task.id}.json`), JSON.stringify(record, null, 2), "utf-8");
  } catch {
    // 记录失败不影响报告产出
  }

  return finishRun(task, deps, runResult, reportPath);
}

/** 更新任务状态：失败计数 + 自暂停（SR-2） */
function finishRun(
  task: ScheduledTask,
  _deps: SchedulerRunDeps,
  result: TaskRunResult,
  reportPath: string | null
): TaskRunResult {
  if (result.skipped) return result;

  task.lastRunAt = result.ranAt;
  if (result.ok) {
    task.consecutiveFailures = 0;
    task.lastError = undefined;
    if (reportPath) task.lastReportPath = reportPath;
  } else {
    task.consecutiveFailures += 1;
    task.lastError = result.error ?? "执行失败";
    if (task.consecutiveFailures >= task.maxConsecutiveFailures) {
      task.enabled = false; // 连续失败自暂停
      task.lastError = `${task.lastError}（连续失败 ${task.consecutiveFailures} 次，已自动暂停）`;
    }
  }
  return result;
}

/** 报告 HTML：四段式可信链路（口径来源 → SQL → 数字溯源 → 局限）+ 逐期对比（SR-3） */
function renderSchedulerReport(task: ScheduledTask, run: TaskRunResult, previous: RunRecord | null): string {
  const esc = (s: unknown): string =>
    String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

  const prevByTitle = new Map((previous?.queryResults ?? []).map((r) => [r.title, r]));

  const sections = run.queryResults
    .map((r) => {
      const prev = prevByTitle.get(r.title);
      const diffLine =
        prev && prev.ok && r.ok && prev.rowCount !== undefined && r.rowCount !== undefined
          ? `<div class="meta">上一期（${esc(prev.title === r.title ? previous!.ranAt : "")}）行数 ${prev.rowCount} → 本期 ${r.rowCount}${prev.rowCount === r.rowCount ? "（持平）" : `（${r.rowCount - prev.rowCount > 0 ? "+" : ""}${r.rowCount - prev.rowCount}）`}</div>`
          : "";
      const table = r.ok
        ? `<table><thead><tr>${(r.columns ?? []).map((c) => `<th>${esc(c)}</th>`).join("")}</tr></thead>
           <tbody>${(r.previewRows ?? []).map((row) => `<tr>${row.map((v) => `<td>${esc(v)}</td>`).join("")}</tr>`).join("")}</tbody></table>
           ${r.truncated ? '<div class="meta">结果已截断，仅展示前 20 行</div>' : ""}`
        : `<div class="error">执行失败：${esc(r.error)}</div>`;
      return `
      <section>
        <h2>${esc(r.title)}</h2>
        ${diffLine}
        ${table}
        <details><summary>SQL（数字溯源）</summary><pre>${esc(r.sql)}</pre></details>
        <div class="meta">行数 ${r.rowCount ?? "-"}｜耗时 ${r.executionTimeMs ?? "-"}ms｜${esc(run.ranAt)}</div>
      </section>`;
    })
    .join("\n");

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<title>${esc(task.name)} · ${esc(run.ranAt.slice(0, 10))}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 24px auto; max-width: 920px; color: #1a1a1a; }
  h1 { font-size: 20px; } h2 { font-size: 15px; margin: 18px 0 6px; }
  table { border-collapse: collapse; width: 100%; font-size: 13px; }
  th, td { border: 1px solid #e0e0e0; padding: 4px 8px; text-align: left; }
  pre { background: #f6f6f6; padding: 8px; overflow-x: auto; font-size: 12px; }
  .meta { color: #888; font-size: 12px; margin: 4px 0; }
  .error { color: #c62828; font-size: 13px; }
  .trust { border-left: 3px solid #90caf9; padding-left: 12px; margin: 16px 0; }
  details summary { cursor: pointer; color: #555; font-size: 12px; }
</style>
</head>
<body>
<h1>${esc(task.name)} <span class="meta">定时报告 · ${esc(run.ranAt)}</span></h1>
<div class="trust">
  <strong>口径来源</strong>
  <div class="meta">${esc(task.note ?? "（任务未填口径备注，结果解释请以 SQL 为准）")}</div>
  <strong>局限</strong>
  <div class="meta">数据为任务定义时点的 SQL 直查结果；表结构/口径变化后请更新任务 SQL。LLM 未参与数字计算，仅可能参与叙述。</div>
</div>
${sections}
</body>
</html>`;
}
