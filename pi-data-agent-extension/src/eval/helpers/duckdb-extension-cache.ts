/**
 * 测试用：让临时沙箱复用真实 DuckDB 扩展缓存（sqlite / mysql）。
 *
 * 为什么需要：
 * - `DuckDBEngine` 会把 `home_directory` 指到 dbPath 所在目录，扩展在该目录下的
 *   `.duckdb/extensions/` 里找。测试用 mkdtemp 造全新目录 → 缓存必空 → 每次
 *   `INSTALL` 都走网络，实测 6~10s/次。一个用例建两个 engine 就是 20s，全量跑时
 *   还会互相抢网络，顶到 60s 的 testTimeout（2026-11-22 实测 v028 供给器用例超时）。
 * - `setup-isolation.ts` 已经把 `~/.duckdb` 链接进测试沙箱（见该文件 :41-47），
 *   这里沿用同一份缓存，只是换两种挂法：
 *   1. `linkExtensionCache(dir)` —— 目录由测试自己建时，直接把 `.duckdb` 链进去；
 *   2. `CacheLinkedEngine` —— 目录由被测代码创建时（如供给器），链不进去，
 *      改为在 init 后 `SET extension_directory`。
 *
 * 两条路都失败只影响速度，不影响正确性：会退回「INSTALL 时下载」。
 */

import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";

import { DuckDBEngine, type DuckDBEngineConfig } from "../../engine/duckdb.js";

/** 测试可见的扩展缓存目录；不可用时返回 null。 */
export function extensionCacheDir(): string | null {
  // setup-isolation 把真实 ~/.duckdb 挂到了沙箱 HOME 下，所以这里读的是沙箱 HOME。
  const dir = process.env.HOME ? join(process.env.HOME, ".duckdb", "extensions") : "";
  return dir && existsSync(dir) ? dir : null;
}

/**
 * 让 `homeDir`（会成为引擎的 home_directory）下的 `.duckdb` 指向真实缓存。
 *
 * 仅用于**测试自己创建**的目录。不要用它预建被测代码将要创建的目录——
 * 目录一旦存在，供给器的 slug 冲突逻辑会改选 `xxx-2`，从而改变被测行为。
 */
export function linkExtensionCache(homeDir: string): void {
  const cacheDir = process.env.HOME ? join(process.env.HOME, ".duckdb") : "";
  if (!cacheDir || !existsSync(cacheDir)) return;

  const target = join(homeDir, ".duckdb");
  if (existsSync(target)) return; // 幂等

  try {
    mkdirSync(homeDir, { recursive: true });
    symlinkSync(cacheDir, target);
  } catch {
    // 链接失败只影响速度
  }
}

/**
 * 供给器用的 engine 工厂：目录由供给器建，链接不进去，
 * 所以在 init 之后显式把 extension_directory 指到共享缓存。
 */
export function cachedEngineFactory(
  cacheDir: string,
  makeConfig: (dbPath: string) => DuckDBEngineConfig,
): (dbPath: string) => DuckDBEngine {
  return (dbPath) => new CacheLinkedEngine(makeConfig(dbPath), cacheDir);
}

class CacheLinkedEngine extends DuckDBEngine {
  constructor(config: DuckDBEngineConfig, private readonly cacheDir: string) {
    super(config);
  }

  override async init(): Promise<void> {
    await super.init();
    // init 幂等；首次进入时补一条 SET，后续调用会直接返回。
    await this.exec(`SET extension_directory = '${this.cacheDir.replace(/'/g, "''")}'`);
  }
}
