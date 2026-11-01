/**
 * v0.15 SR-2 — 定时报告任务存储
 *
 * 数据住 .pi-data-agent/scheduler/tasks.json（数组）。
 * 每次操作读盘写盘（与 Dashboard/工具共写同文件的安全模式，同 VerifiedQueryStore）。
 */

import { join } from "node:path";
import { existsSync, readFileSync, writeFileSync, renameSync, unlinkSync, mkdirSync } from "node:fs";

/** 单条跑数查询（SQL 一律 SELECT-only，入库与执行双重校验） */
export interface ScheduledQuery {
  title: string;
  sql: string;
}

/** 定时报告任务 */
export interface ScheduledTask {
  id: string;
  name: string;
  /** 标准 5 段 cron 表达式（仅作 crontab 安装指引的来源；进程内不解析执行） */
  cron: string;
  queries: ScheduledQuery[];
  /** 口径备注（渲染进报告"口径来源"区块） */
  note?: string;
  /** 停用（含连续失败自暂停） */
  enabled: boolean;
  /** 连续失败自暂停阈值（默认 3，spec SR-2） */
  maxConsecutiveFailures: number;
  consecutiveFailures: number;
  /** 静默期：两次执行最小间隔（分钟，默认 10） */
  minIntervalMinutes: number;
  lastRunAt?: string;
  lastReportPath?: string;
  lastError?: string;
  createdAt: string;
}

export class SchedulerTaskStore {
  private path: string;

  constructor(projectDir: string) {
    this.path = join(projectDir, "scheduler", "tasks.json");
  }

  list(): ScheduledTask[] {
    return this.read();
  }

  get(id: string): ScheduledTask | null {
    return this.read().find((t) => t.id === id) ?? null;
  }

  upsert(task: ScheduledTask): void {
    const tasks = this.read();
    const idx = tasks.findIndex((t) => t.id === task.id);
    if (idx >= 0) tasks[idx] = task;
    else tasks.push(task);
    this.write(tasks);
  }

  /** 更新任务局部字段（不存在返回 false） */
  patch(id: string, patch: Partial<ScheduledTask>): boolean {
    const tasks = this.read();
    const task = tasks.find((t) => t.id === id);
    if (!task) return false;
    Object.assign(task, patch);
    this.write(tasks);
    return true;
  }

  remove(id: string): boolean {
    const tasks = this.read();
    const idx = tasks.findIndex((t) => t.id === id);
    if (idx < 0) return false;
    tasks.splice(idx, 1);
    this.write(tasks);
    return true;
  }

  private read(): ScheduledTask[] {
    if (!existsSync(this.path)) return [];
    try {
      const parsed = JSON.parse(readFileSync(this.path, "utf-8")) as unknown;
      return Array.isArray(parsed) ? (parsed as ScheduledTask[]) : [];
    } catch {
      // 解析失败：先备份损坏文件，避免下一次写入把用户原任务列表直接覆盖掉
      try {
        renameSync(this.path, `${this.path}.corrupt-${Date.now()}`);
      } catch {
        // 备份失败也无法继续，保持空列表
      }
      return [];
    }
  }

  private write(tasks: ScheduledTask[]): void {
    mkdirSync(join(this.path, ".."), { recursive: true });
    // 临时文件 + rename：避免写一半崩溃导致整个任务列表丢失
    const tmp = `${this.path}.tmp-${process.pid}-${Date.now()}`;
    try {
      writeFileSync(tmp, JSON.stringify(tasks, null, 2), "utf-8");
      renameSync(tmp, this.path);
    } catch (err) {
      try { unlinkSync(tmp); } catch { /* 清理失败忽略 */ }
      throw err;
    }
  }
}
