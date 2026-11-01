/**
 * v0.15 SR — 定时报告测试
 *
 * 覆盖：SELECT-only 双重校验、报告产出（进报告库可见）、失败自暂停、静默期、
 * 逐期对比（SR-3）、schedule_report 工具动作。
 */

import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { mkdtempSync, rmSync, readFileSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SchedulerTaskStore, type ScheduledTask } from "../scheduler/task-store.js";
import { runScheduledTask, type SchedulerQueryResult, type SchedulerRunDeps } from "../scheduler/runner.js";
import { createScheduleReportTool } from "../tools/schedule-report.js";
import type { ToolContext } from "../tools/tool-context.js";

const tmp = mkdtempSync(join(tmpdir(), "scheduler-test-"));
const projectDir = join(tmp, ".pi-data-agent");
const reportsDir = join(projectDir, "reports");
const runsDir = join(projectDir, "scheduler", "runs");

function makeEngine(resultFor: (sql: string) => SchedulerQueryResult | Error) {
  return {
    executeQueryWithLimit: async (sql: string) => {
      const r = resultFor(sql);
      if (r instanceof Error) throw r;
      return r;
    },
  };
}

function okResult(rows: unknown[][] = [["app", 5]]): SchedulerQueryResult {
  return {
    columns: [{ name: "channel" }, { name: "cnt" }],
    rows,
    totalRowCount: rows.length,
    returnedRowCount: rows.length,
    truncated: false,
    executionTimeMs: 3,
  };
}

function makeTask(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: "task_w1",
    name: "渠道周报",
    cron: "0 9 * * 1",
    queries: [{ title: "渠道付费用户数", sql: "SELECT channel, count(*) AS cnt FROM orders GROUP BY channel" }],
    note: "付费=支付成功时间",
    enabled: true,
    maxConsecutiveFailures: 3,
    consecutiveFailures: 0,
    minIntervalMinutes: 10,
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

function makeDeps(resultFor: (sql: string) => SchedulerQueryResult | Error): SchedulerRunDeps {
  return { engine: makeEngine(resultFor), reportsDir, runsDir };
}

beforeEach(() => {
  rmSync(projectDir, { recursive: true, force: true });
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("scheduler runner", () => {
  it("执行成功产出离线 HTML 报告（含四段式可信链路）并进报告目录", async () => {
    const task = makeTask();
    const res = await runScheduledTask(task, makeDeps(() => okResult()));
    expect(res.ok).toBe(true);
    expect(res.reportPath && existsSync(res.reportPath)).toBe(true);

    const html = readFileSync(res.reportPath!, "utf-8");
    expect(html).toContain("<title>渠道周报");
    expect(html).toContain("口径来源");
    expect(html).toContain("数字溯源");
    expect(html).toContain("局限");
    expect(html).toContain("付费=支付成功时间");
    // 报告库 fallback 扫描 reports/*.html —— 产物确实在该目录
    expect(readdirSync(reportsDir).some((f) => f.endsWith(".html"))).toBe(true);
  });

  it("配置 callLLM 时报告包含 LLM 自动叙述", async () => {
    const task = makeTask();
    const deps = {
      ...makeDeps(() => okResult()),
      callLLM: async () => "本期渠道分布稳定，未发现异常。",
    };
    const res = await runScheduledTask(task, deps);
    expect(res.reportPath && existsSync(res.reportPath)).toBe(true);
    const html = readFileSync(res.reportPath!, "utf-8");
    expect(html).toContain("自动叙述");
    expect(html).toContain("本期渠道分布稳定");
  });

  it("任务 SQL 非只读时整任务中止（安全红线 1，执行前再校验）", async () => {
    const task = makeTask({
      queries: [{ title: "坏查询", sql: "DELETE FROM orders" }],
    });
    const res = await runScheduledTask(task, makeDeps(() => okResult()));
    expect(res.ok).toBe(false);
    expect(res.error).toContain("安全拦截");
    expect(res.reportPath).toBeFalsy();
  });

  it("连续失败 3 次自动暂停", async () => {
    const task = makeTask();
    const deps = makeDeps(() => new Error("boom"));
    for (let i = 0; i < 3; i++) {
      const res = await runScheduledTask(task, deps, { force: true });
      expect(res.ok).toBe(false);
    }
    expect(task.enabled).toBe(false);
    expect(task.consecutiveFailures).toBe(3);
    expect(task.lastError).toContain("自动暂停");
  });

  it("一次失败不清暂停、成功后失败计数清零", async () => {
    const task = makeTask();
    await runScheduledTask(task, makeDeps(() => new Error("boom")), { force: true });
    expect(task.enabled).toBe(true);
    expect(task.consecutiveFailures).toBe(1);

    await runScheduledTask(task, makeDeps(() => okResult()), { force: true });
    expect(task.consecutiveFailures).toBe(0);
  });

  it("静默期内跳过，force 可越过", async () => {
    const task = makeTask();
    await runScheduledTask(task, makeDeps(() => okResult()));
    const second = await runScheduledTask(task, makeDeps(() => okResult()));
    expect(second.skipped).toBe("quiet-period");

    const forced = await runScheduledTask(task, makeDeps(() => okResult()), { force: true });
    expect(forced.skipped).toBeFalsy();
    expect(forced.ok).toBe(true);
  });

  it("SR-3: 第二期报告含与上一期的行数对比", async () => {
    const task = makeTask();
    await runScheduledTask(task, makeDeps(() => okResult([["app", 5]])), { force: true });
    const second = await runScheduledTask(task, makeDeps(() => okResult([["app", 5], ["web", 3]])), { force: true });
    const html = readFileSync(second.reportPath!, "utf-8");
    expect(html).toContain("上一期");
    expect(html).toContain("行数 1 → 本期 2");
  });
});

describe("schedule_report 工具", () => {
  const mockCtx = { ui: null, sessionManager: { getBranch: () => [], appendEntry: () => {} } } as never;

  function makeToolContext(resultFor: (sql: string) => SchedulerQueryResult | Error): ToolContext {
    return {
      engine: makeEngine(resultFor),
      config: { projectConfigDir: projectDir, cwd: tmp },
    } as unknown as ToolContext;
  }

  it("create 拒绝非 SELECT 查询；run_now 全链路出报告", async () => {
    const tool = createScheduleReportTool({ getRuntime: () => makeToolContext(() => okResult()) });

    const bad = await tool.execute(
      "t1",
      {
        action: "create",
        task_id: "bad_task",
        name: "坏任务",
        cron: "0 9 * * 1",
        queries: [{ title: "q", sql: "DROP TABLE orders" }],
      },
      undefined,
      undefined,
      mockCtx
    );
    expect((bad.content[0] as { text: string }).text).toContain("安全拦截");

    const created = await tool.execute(
      "t2",
      {
        action: "create",
        task_id: "weekly",
        name: "渠道周报",
        cron: "0 9 * * 1",
        queries: [{ title: "渠道付费用户数", sql: "SELECT channel, count(*) AS cnt FROM orders GROUP BY channel" }],
        note: "付费=支付成功时间",
      },
      undefined,
      undefined,
      mockCtx
    );
    const createdText = (created.content[0] as { text: string }).text;
    expect(createdText).toContain("已创建定时报告任务");
    expect(createdText).toContain("crontab");
    expect((created.details as { cronLine: string }).cronLine).toContain("--task weekly");

    const ran = await tool.execute("t3", { action: "run_now", task_id: "weekly" }, undefined, undefined, mockCtx);
    expect((ran.content[0] as { text: string }).text).toContain("执行完成");
    expect((ran.details as { ok: boolean }).ok).toBe(true);

    const listed = await tool.execute("t4", { action: "list" }, undefined, undefined, mockCtx);
    expect((listed.content[0] as { text: string }).text).toContain("weekly");

    // pause / resume
    await tool.execute("t5", { action: "pause", task_id: "weekly" }, undefined, undefined, mockCtx);
    const store = new SchedulerTaskStore(projectDir);
    expect(store.get("weekly")!.enabled).toBe(false);
    await tool.execute("t6", { action: "resume", task_id: "weekly" }, undefined, undefined, mockCtx);
    expect(store.get("weekly")!.enabled).toBe(true);
  });

  it("create 校验 cron 与重复 ID", async () => {
    const tool = createScheduleReportTool({ getRuntime: () => makeToolContext(() => okResult()) });
    const badCron = await tool.execute(
      "t1",
      { action: "create", task_id: "x", name: "x", cron: "every monday", queries: [{ title: "q", sql: "SELECT 1" }] },
      undefined,
      undefined,
      mockCtx
    );
    expect((badCron.content[0] as { text: string }).text).toContain("cron");

    await tool.execute(
      "t2",
      { action: "create", task_id: "dup", name: "x", cron: "0 9 * * 1", queries: [{ title: "q", sql: "SELECT 1" }] },
      undefined,
      undefined,
      mockCtx
    );
    const dup = await tool.execute(
      "t3",
      { action: "create", task_id: "dup", name: "x", cron: "0 9 * * 1", queries: [{ title: "q", sql: "SELECT 1" }] },
      undefined,
      undefined,
      mockCtx
    );
    expect((dup.content[0] as { text: string }).text).toContain("已存在");
  });
});
