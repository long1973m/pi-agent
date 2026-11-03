/**
 * v0.15 SR-2 — 定时报告任务存储
 *
 * 数据住 .pi-data-agent/scheduler/tasks.json。
 * v0.21 P0-7：从裸数组迁移到统一 revisioned store（schemaVersion + 原子写 + .bak 恢复），
 * 读取仍兼容旧裸数组，下一次写入自动升级。
 */

import { join } from "node:path";
import { AtomicStore } from "../dashboard/services/atomic-store.js";
import type { AlertConfig } from "./alerts.js";

/** 任务类型：定时报告 / 异常哨兵 */
export type ScheduledTaskKind = "report" | "alert";

/** 单条跑数查询（SQL 一律 SELECT-only，入库与执行双重校验） */
export interface ScheduledQuery {
  title: string;
  sql: string;
}

/**
 * v0.21 Trust Step 3：任务创建时的口径快照。
 * 每次运行前比对；已验证口径被撤销/停用/改 SQL 或表结构漂移时默认失败。
 */
export interface ScheduledCaliberSnapshot {
  /** 对应 ScheduledQuery.title */
  title: string;
  /** user | verified | default | dictionary | model */
  kind: string;
  caliberId?: string;
  caliberName: string;
  definition: string;
  /** 创建时实际存入任务的 SQL */
  sql: string;
  sqlHash: string;
  datasets: string[];
  /** 已验证口径的结构指纹（null = 未入库指纹，跳过结构漂移检查） */
  schemaFingerprint: string | null;
  capturedAt: string;
}

/** 定时报告任务 */
export interface ScheduledTask {
  id: string;
  name: string;
  /** v0.22：report（默认）| alert */
  kind?: ScheduledTaskKind;
  /** v0.22：kind=alert 时的检测配置 */
  alert?: AlertConfig;
  /** 标准 5 段 cron 表达式（仅作 crontab 安装指引的来源；进程内不解析执行） */
  cron: string;
  queries: ScheduledQuery[];
  /** v0.21：任务创建/更新时的口径快照（缺席 = 旧任务，不做漂移检查） */
  caliberSnapshot?: ScheduledCaliberSnapshot[];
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
  private store: AtomicStore<ScheduledTask[]>;

  constructor(projectDir: string) {
    this.store = new AtomicStore<ScheduledTask[]>(join(projectDir, "scheduler", "tasks.json"));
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
    return this.store.read()?.data ?? [];
  }

  private write(tasks: ScheduledTask[]): void {
    this.store.write(tasks, -1, "scheduler:tasks");
  }
}
