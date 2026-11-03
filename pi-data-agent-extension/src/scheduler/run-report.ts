#!/usr/bin/env node
/**
 * v0.15 SR-1 — 定时报告 headless 入口（不依赖 Pi 会话）
 *
 * 用法：
 *   node dist/scheduler/run-report.js --all
 *   node dist/scheduler/run-report.js --task <taskId>
 *
 * 由 crontab 调用（schedule_report 生成安装指引；写入 crontab 需用户确认，spec 安全红线 4）。
 * LLM 叙事可选：配置 PI_DATA_AGENT_LLM_API_KEY / PI_DATA_AGENT_LLM_BASE_URL /
 * PI_DATA_AGENT_LLM_MODEL（/ PI_DATA_AGENT_LLM_API）后启用；缺配置则报告只含确定性汇总。
 */

import { loadConfig, toSecurityConfig } from "../config.js";
import { DuckDBEngine } from "../engine/duckdb.js";
import { SecurityChecker } from "../security.js";
import { SchedulerTaskStore } from "./task-store.js";
import { runScheduledTask } from "./runner.js";
import { runAlertTask } from "./alerts.js";
import { PersistenceManager } from "../persistence.js";
import { join } from "node:path";
import { callLLM } from "../llm/call-llm.js";
import type { CallLLMOptions } from "../llm/call-llm.js";

function resolveEnvLLM(): CallLLMOptions | null {
  const apiKey = process.env.PI_DATA_AGENT_LLM_API_KEY;
  const baseUrl = process.env.PI_DATA_AGENT_LLM_BASE_URL;
  const modelId = process.env.PI_DATA_AGENT_LLM_MODEL;
  if (!apiKey || !baseUrl || !modelId) return null;
  return {
    baseUrl,
    apiKey,
    api: process.env.PI_DATA_AGENT_LLM_API ?? "openai-compatible",
    modelId,
    maxTokens: 2048,
  };
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const taskIdx = args.indexOf("--task");
  const taskId = taskIdx >= 0 ? args[taskIdx + 1] : null;
  const runAll = args.includes("--all");

  if (!taskId && !runAll) {
    console.error("Usage: run-report.js --all | --task <taskId>");
    return 2;
  }

  const cwd = process.env.PI_DATA_AGENT_CWD ?? process.cwd();
  const config = loadConfig({ cwd });
  const store = new SchedulerTaskStore(config.projectConfigDir);
  const persistence = new PersistenceManager(config.globalConfigDir, config.projectConfigDir);
  const tasks = runAll ? store.list().filter((t) => t.enabled) : store.list().filter((t) => t.id === taskId);

  if (tasks.length === 0) {
    console.error(taskId ? `Task not found: ${taskId}` : "No enabled tasks");
    return 2;
  }

  const engine = new DuckDBEngine({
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

  const security = new SecurityChecker(toSecurityConfig(config));
  const llmOptions = resolveEnvLLM();
  const reportsDir = `${config.projectConfigDir}/reports`;
  const runsDir = `${config.projectConfigDir}/scheduler/runs`;

  let failures = 0;
  try {
    for (const task of tasks) {
      if (task.kind === "alert") {
        const result = await runAlertTask(task, {
          engine,
          alertsDir: join(config.projectConfigDir, "alerts"),
          queryTimeoutMs: config.localQueryTimeoutMs,
        });
        store.upsert(task);
        if (result.error) {
          failures++;
          console.error(`[fail] ${task.id}: ${result.error}`);
        } else if (result.fired) {
          console.log(`[alert] ${task.id}: ${result.event?.message}`);
        } else {
          console.log(`[ok]   ${task.id}: not fired${result.suppressed ? ` (${result.suppressed})` : ""}`);
        }
        continue;
      }

      const result = await runScheduledTask(task, {
        engine,
        reportsDir,
        runsDir,
        security,
        queryTimeoutMs: config.localQueryTimeoutMs,
        loadVerifiedQueries: () => persistence.loadVerifiedQueries(),
        callLLM: llmOptions ? (prompt, system) => callLLM(prompt, llmOptions, system).then((r) => r.content) : undefined,
      });
      // 状态回写（失败计数/自暂停/最近一次产物）
      store.upsert(task);
      if (result.skipped) {
        console.log(`[skip] ${task.id}: ${result.skipped}`);
      } else if (result.ok) {
        console.log(`[ok]   ${task.id}: ${result.reportPath}`);
      } else {
        failures++;
        console.error(`[fail] ${task.id}: ${result.error}`);
      }
    }
  } finally {
    await engine.close();
  }

  return failures > 0 ? 1 : 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error("[run-report] fatal:", err);
    process.exit(1);
  });
