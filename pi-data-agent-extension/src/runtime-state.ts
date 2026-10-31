/**
 * 宿主桥：把当前 Pi 会话的 Dashboard 依赖暴露给进程内其它入口。
 *
 * 背景：`bin/pida` 在同一进程内创建会话并加载本扩展。扩展在 session_start 中
 * 打开 DuckDB 并构建知识层管理器；Dashboard 必须复用这些实例——同进程再开一个
 * DuckDBEngine 会撞文件锁。
 *
 * 扩展（dist/index.js）与 bin（dist/bin/pida.js）引用的是同一份模块文件，
 * 因此用模块级单例共享，不需要 RPC 子进程。
 */

import type { DashboardDependencies } from "./dashboard/server.js";

let current: DashboardDependencies | null = null;

/** session_start 完成构建后注册；session_shutdown 时清空 */
export function setDashboardDependencies(deps: DashboardDependencies | null): void {
  current = deps;
}

/** 读取当前会话的 Dashboard 依赖；扩展尚未初始化时返回 null */
export function getDashboardDependencies(): DashboardDependencies | null {
  return current;
}
