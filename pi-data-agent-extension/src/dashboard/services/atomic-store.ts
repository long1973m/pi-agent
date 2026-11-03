/**
 * Dashboard 原子存储入口（v0.21 兼容层）
 *
 * 实现已收敛到 `src/store/revisioned-store.ts`；本文件保留旧路径与旧类名，
 * 使 Dashboard 路由与既有测试无需改动。
 */

export {
  RevisionedStore as AtomicStore,
  RevisionedStore,
  RevisionConflictError,
  AtomicStoreError,
  CURRENT_SCHEMA_VERSION,
} from "../../store/revisioned-store.js";

export type {
  RevisionedData,
  AuditLogWriter,
  LegacyDecoder,
} from "../../store/revisioned-store.js";
