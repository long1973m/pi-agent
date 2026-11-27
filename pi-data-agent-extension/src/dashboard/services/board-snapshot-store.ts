/**
 * v0.33 EX-3 — 看板快照的读写入口（路由层用）
 *
 * 三件事：读到 ECharts 资源、把现有看板跑成快照、按 id 取回。
 * 生成物只落在 <projectDir>/reports/board-snapshots/，文件名由服务端决定，
 * 回取时只接受符合命名规则的 id（不给路径任何机会）。
 */

import { existsSync, readFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";

import { DashboardStore } from "../../exploration/store.js";
import type { DashboardCard } from "../../exploration/types.js";
import {
  renderBoardSnapshot,
  saveBoardSnapshot,
  type SnapshotCardInput,
  type SavedSnapshot,
} from "./board-snapshot.js";

/** 快照 id 只认自己生成的格式：board-YYYYMMDD-HHmmss-<6hex> */
const SNAPSHOT_ID_RE = /^board-\d{8}-\d{6}-[0-9a-f]{6}$/;

/** static/vendor/echarts.min.js 的位置（dist 与开发态都在 dashboard/static 下） */
export function readEchartsSource(staticDir: string): string {
  const path = join(staticDir, "vendor", "echarts.min.js");
  if (!existsSync(path)) return "";
  try {
    return readFileSync(path, "utf-8");
  } catch {
    return "";
  }
}

export function dashboardCards(projectDir: string): DashboardCard[] {
  return new DashboardStore(projectDir).read()?.payload.cards ?? [];
}

export interface CreateSnapshotOptions {
  projectDir: string;
  projectName: string;
  staticDir: string;
  cards: SnapshotCardInput[];
  now?: Date;
}

export function createSnapshot(options: CreateSnapshotOptions): SavedSnapshot {
  const html = renderBoardSnapshot({
    projectName: options.projectName,
    generatedAt: options.now ?? new Date(),
    cards: options.cards,
    echartsJs: readEchartsSource(options.staticDir),
  });
  return saveBoardSnapshot(options.projectDir, html, options.now ?? new Date());
}

/** 读取已生成的快照；id 不合法或文件不存在都返回 null */
export function readSnapshot(projectDir: string, id: string): { html: string; absolutePath: string } | null {
  if (!SNAPSHOT_ID_RE.test(id)) return null;
  const dir = resolve(join(projectDir, "reports", "board-snapshots"));
  const abs = resolve(dir, `${id}.html`);
  if (!abs.startsWith(dir + sep)) return null;
  if (!existsSync(abs)) return null;
  try {
    return { html: readFileSync(abs, "utf-8"), absolutePath: abs };
  } catch {
    return null;
  }
}
