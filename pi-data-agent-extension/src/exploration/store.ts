/**
 * v0.20 — 探索产物存储
 *
 * 沿用 v0.10 的 AtomicStore（临时文件 → 校验 → 原子替换 + revision），
 * 与指标口径 / 数据字典同一套并发语义：客户端带 expectedRevision，冲突返回 409。
 */

import { join } from "node:path";
import type { RevisionedData } from "../dashboard/types.js";
import { AtomicStore } from "../dashboard/services/atomic-store.js";
import type { DashboardPayload, RelationsPayload } from "./types.js";

export const RELATIONS_FILE = "relations.json";
export const DASHBOARD_FILE = "dashboard.json";

export interface StoredRelations {
  payload: RelationsPayload;
  revision: number;
  updatedAt: string;
}

export interface StoredDashboard {
  payload: DashboardPayload;
  revision: number;
  updatedAt: string;
}

export class RelationsStore {
  private store: AtomicStore<RelationsPayload>;

  constructor(projectDir: string) {
    this.store = new AtomicStore<RelationsPayload>(join(projectDir, RELATIONS_FILE));
  }

  read(): StoredRelations | null {
    const stored = this.store.read();
    return toStored<RelationsPayload>(stored);
  }

  write(payload: RelationsPayload, expectedRevision = -1): StoredRelations {
    const stored = this.store.write(payload, expectedRevision, "explore-relations");
    return toStored<RelationsPayload>(stored)!;
  }
}

export class DashboardStore {
  private store: AtomicStore<DashboardPayload>;

  constructor(projectDir: string) {
    this.store = new AtomicStore<DashboardPayload>(join(projectDir, DASHBOARD_FILE));
  }

  read(): StoredDashboard | null {
    const stored = this.store.read();
    return toStored<DashboardPayload>(stored);
  }

  write(payload: DashboardPayload, expectedRevision = -1): StoredDashboard {
    const stored = this.store.write(payload, expectedRevision, "explore-dashboard");
    return toStored<DashboardPayload>(stored)!;
  }
}

function toStored<T>(stored: RevisionedData<T> | null): { payload: T; revision: number; updatedAt: string } | null {
  if (!stored) return null;
  return { payload: stored.data, revision: stored.revision, updatedAt: stored.updatedAt };
}
