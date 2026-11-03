/**
 * Dashboard — QueryMemory AtomicStore 适配器
 *
 * 职责：
 * 1. 封装 AtomicStore 管理 query-memory.json
 * 2. 旧版 { entries, revision?, maxEntries? } 格式由 AtomicStore 读取时归一化
 * 3. 为 sql-history.ts PATCH 路由提供原子写入 + 乐观锁能力
 */

import { join } from "node:path";
import { AtomicStore, RevisionConflictError } from "./atomic-store.js";
import type { RevisionedData } from "../types.js";
import type { QueryMemory } from "../../types.js";

export { RevisionConflictError };

export class QueryMemoryStore {
  private atomicStore: AtomicStore<QueryMemory>;

  constructor(projectDir: string) {
    const filePath = join(projectDir, "query-memory.json");
    this.atomicStore = new AtomicStore<QueryMemory>(filePath);
  }

  /**
   * 读取数据（RevisionedData 包装）
   */
  read(): RevisionedData<QueryMemory> | null {
    return this.atomicStore.read();
  }

  /**
   * 原子写入
   *
   * @param memory - 查询记忆数据
   * @param expectedRevision - 期望版本号（-1 跳过检查）
   */
  write(memory: QueryMemory, expectedRevision: number): RevisionedData<QueryMemory> {
    return this.atomicStore.write(memory, expectedRevision, "query-memory");
  }
}
