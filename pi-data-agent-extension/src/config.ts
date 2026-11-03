/**
 * Pi Data Agent — 配置管理
 *
 * 来源优先级：调用方覆盖 > 环境变量 > 项目级配置文件 > 默认值
 */

import { homedir, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import type { SecurityConfig } from "./types.js";

/** 应用配置 */
export interface AppConfig {
  /** 当前工作目录 */
  cwd: string;
  /** 允许访问的路径白名单 */
  allowedPaths: string[];
  /** 是否自动确认写操作（危险！仅用于自动化测试） */
  autoConfirmWrite: boolean;
  /** 查询记忆最大保留条数 */
  maxQueryMemoryEntries: number;
  /** 大结果预览行数限制 */
  previewLimit: number;
  /** 数据字典样本行数 */
  dictionarySampleRows: number;
  /** DuckDB 数据库文件路径 */
  dbPath: string;
  /** 全局配置目录 */
  globalConfigDir: string;
  /** 项目配置目录 */
  projectConfigDir: string;
  /** 查询结果落盘目录 */
  outputDir: string;
  /** 文件上传缓存目录 */
  uploadsDir: string;
  /** 可视化最大行数（超过则自动采样） */
  visualizeMaxRows: number;
  /** 采样策略：random（随机采样）| limit（截断） */
  samplingStrategy: "random" | "limit";
  /** 调试日志开关（env PI_DATA_AGENT_DEBUG 或 config.json，默认 false） */
  debug: boolean;
  /** v0.12 M-1: 允许 ATTACH 的远程数据库目标白名单；支持 host 与 host:port 两种格式；空 = 拒绝一切远程连接（fail-closed） */
  dbAllowedHosts: string[];
  /** v0.12 M-1: 远程查询超时（毫秒），传给 mysql_query_timeout_max_ms；夹紧 5_000 ~ 600_000 */
  dbQueryTimeoutMs: number;
  /** 本地 DuckDB 查询/写操作超时（毫秒），与远程超时解耦；夹紧 1_000 ~ 600_000 */
  localQueryTimeoutMs: number;
  /** v0.14 RM-1: 单次远程表物化的行数硬熔断；非正整数回落默认值 */
  dbMaxMaterializeRows: number;
  /** v0.13 L2-1: query_data 语义附注开关（默认开）；噪音逃生阀，见 hooks/l2-injection.ts */
  l2InjectionEnabled: boolean;
  /** v0.15 VQ-1: 已验证查询容量上限（知识层不驱逐，超限拒绝新入库并提示 revoke） */
  maxVerifiedQueries: number;
  /** v0.20: 连接/加载数据后是否自动探索（关系图 + 判断看板），默认 true */
  autoExplore: boolean;
  /** v0.21 P0-4: 单次查询结果最大返回行数（0 = 不限） */
  maxResultRows: number;
  /** v0.21 P0-4: 单次查询结果最大字节估算（0 = 不限） */
  maxResultBytes: number;
  /** v0.21 P0-4: DuckDB memory_limit（如 "2GB"）；空字符串 = 使用引擎默认 */
  duckdbMemoryLimit: string;
  /** v0.21 P0-4: DuckDB temp_directory；空字符串 = <projectDir>/tmp */
  duckdbTempDirectory: string;
  /** v0.21 P0-4: DuckDB 线程数 */
  duckdbThreads: number;
  /** v0.21 P0-4: xlsx 导出最大行数 */
  exportMaxRows: number;
  /** v0.21 P0-4: xlsx 导出最大文件字节 */
  exportMaxBytes: number;
  /** v0.21 P0-5: schema/元数据读取超时（毫秒） */
  metadataTimeoutMs: number;
}

/** DuckDB 内存上限默认值：min(2GB, 物理内存 × 0.6)，保留一位小数 */
function defaultMemoryLimit(): string {
  const totalGB = totalmem() / 1024 ** 3;
  const limit = Math.max(0.5, Math.min(2, Math.round(totalGB * 0.6 * 10) / 10));
  return `${limit}GB`;
}

/** 每次加载都按最终 cwd 创建默认配置，避免路径和数组跨实例共享。 */
function createDefaults(cwd: string): AppConfig {
  return {
    cwd,
    allowedPaths: [cwd],
    autoConfirmWrite: false,
    maxQueryMemoryEntries: 5,
    previewLimit: 100,
    dictionarySampleRows: 5,
    dbPath: join(cwd, ".pi-data-agent", "session.duckdb"),
    globalConfigDir: join(homedir(), ".config", "pi-data-agent"),
    projectConfigDir: join(cwd, ".pi-data-agent"),
    outputDir: join(cwd, ".pi-data-agent", "output"),
    uploadsDir: join(cwd, ".pi-data-agent", "uploads"),
    visualizeMaxRows: 5000,
    samplingStrategy: "random",
    debug: false,
    dbAllowedHosts: [],
    dbQueryTimeoutMs: 300000,
    localQueryTimeoutMs: 300_000,
    dbMaxMaterializeRows: 500_000,
    l2InjectionEnabled: true,
    maxVerifiedQueries: 200,
    autoExplore: true,
    maxResultRows: 200_000,
    maxResultBytes: 256 * 1024 * 1024,
    duckdbMemoryLimit: defaultMemoryLimit(),
    duckdbTempDirectory: join(cwd, ".pi-data-agent", "tmp"),
    duckdbThreads: 4,
    exportMaxRows: 200_000,
    exportMaxBytes: 100 * 1024 * 1024,
    metadataTimeoutMs: 30_000,
  };
}

/** 环境变量映射 */
const ENV_MAP: Record<string, keyof AppConfig> = {
  PI_DATA_AGENT_CWD: "cwd",
  PI_DATA_AGENT_ALLOWED_PATHS: "allowedPaths",
  PI_DATA_AGENT_AUTO_CONFIRM_WRITE: "autoConfirmWrite",
  PI_DATA_AGENT_MAX_QUERY_MEMORY: "maxQueryMemoryEntries",
  PI_DATA_AGENT_PREVIEW_LIMIT: "previewLimit",
  PI_DATA_AGENT_DB_PATH: "dbPath",
  PI_DATA_AGENT_VISUALIZE_MAX_ROWS: "visualizeMaxRows",
  PI_DATA_AGENT_SAMPLING_STRATEGY: "samplingStrategy",
  PI_DATA_AGENT_DEBUG: "debug",
  PI_DATA_AGENT_DB_ALLOWED_HOSTS: "dbAllowedHosts",
  PI_DATA_AGENT_DB_QUERY_TIMEOUT_MS: "dbQueryTimeoutMs",
  PI_DATA_AGENT_QUERY_TIMEOUT_MS: "localQueryTimeoutMs",
  PI_DATA_AGENT_DB_MAX_MATERIALIZE_ROWS: "dbMaxMaterializeRows",
  PI_DATA_AGENT_L2_INJECTION: "l2InjectionEnabled",
  PI_DATA_AGENT_MAX_VERIFIED_QUERIES: "maxVerifiedQueries",
  PI_DATA_AGENT_AUTO_EXPLORE: "autoExplore",
  PI_DATA_AGENT_MAX_RESULT_ROWS: "maxResultRows",
  PI_DATA_AGENT_MAX_RESULT_BYTES: "maxResultBytes",
  PI_DATA_AGENT_DUCKDB_MEMORY_LIMIT: "duckdbMemoryLimit",
  PI_DATA_AGENT_DUCKDB_TEMP_DIRECTORY: "duckdbTempDirectory",
  PI_DATA_AGENT_DUCKDB_THREADS: "duckdbThreads",
  PI_DATA_AGENT_EXPORT_MAX_ROWS: "exportMaxRows",
  PI_DATA_AGENT_EXPORT_MAX_BYTES: "exportMaxBytes",
  PI_DATA_AGENT_METADATA_TIMEOUT_MS: "metadataTimeoutMs",
};

/** 从环境变量读取配置 */
function readFromEnv(): Partial<AppConfig> {
  const result: Partial<AppConfig> = {};

  for (const [envKey, configKey] of Object.entries(ENV_MAP)) {
    const value = process.env[envKey];
    if (value === undefined) continue;

    switch (configKey) {
      case "allowedPaths":
        result.allowedPaths = value.split(";").map((p) => resolve(p.trim()));
        break;
      case "autoConfirmWrite":
        result.autoConfirmWrite = value.toLowerCase() === "true";
        break;
      case "debug":
        // 支持 PI_DATA_AGENT_DEBUG=1 或 true
        result.debug = value === "1" || value.toLowerCase() === "true";
        break;
      case "autoExplore":
        // 支持 off / 0 / false 关闭；其余视为开启
        result.autoExplore = !["off", "0", "false"].includes(value.toLowerCase());
        break;
      case "maxQueryMemoryEntries":
      case "previewLimit":
      case "visualizeMaxRows":
      case "maxVerifiedQueries":
      case "maxResultRows":
      case "maxResultBytes":
      case "duckdbThreads":
      case "exportMaxRows":
      case "exportMaxBytes":
      case "metadataTimeoutMs":
        result[configKey] = parseInt(value, 10);
        break;
      case "samplingStrategy":
        result[configKey] = value === "limit" ? "limit" : "random";
        break;
      case "dbAllowedHosts":
        // 分号分隔，与 PI_DATA_AGENT_ALLOWED_PATHS 风格一致；空字符串/纯空白 → 空数组（拒绝一切远程）
        result.dbAllowedHosts = value
          .split(";")
          .map((h) => h.trim())
          .filter((h) => h.length > 0);
        break;
      case "dbQueryTimeoutMs":
        result.dbQueryTimeoutMs = parseInt(value, 10);
        break;
      case "localQueryTimeoutMs":
        result.localQueryTimeoutMs = parseInt(value, 10);
        break;
      case "dbMaxMaterializeRows":
        result.dbMaxMaterializeRows = parseInt(value, 10);
        break;
      case "l2InjectionEnabled":
        // 支持 off/false/0 关闭，其余值（on/true/1）开启
        result.l2InjectionEnabled = !["off", "false", "0"].includes(value.trim().toLowerCase());
        break;
      default:
        // @ts-expect-error — string fields
        result[configKey] = value;
        break;
    }
  }

  return result;
}

/** 从项目级配置文件读取 */
function readFromProjectConfig(cwd: string): Partial<AppConfig> {
  const configPath = join(cwd, ".pi-data-agent", "config.json");
  if (!existsSync(configPath)) return {};

  try {
    const raw = readFileSync(configPath, "utf-8");
    const parsed = JSON.parse(raw) as Partial<AppConfig>;
    // 解析路径为绝对路径
    if (parsed.allowedPaths) {
      parsed.allowedPaths = parsed.allowedPaths.map((p) =>
        typeof p === "string" ? resolve(cwd, p) : p
      );
    }
    if (parsed.dbPath) parsed.dbPath = resolve(cwd, parsed.dbPath);
    if (parsed.outputDir) parsed.outputDir = resolve(cwd, parsed.outputDir);
    return parsed;
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    console.warn(`[Config] Failed to load project config from ${configPath}: ${errMsg}`);
    console.warn(`[Config] Please fix the config.json format and restart the app. Using default configuration.`);
    // 可选：给用户直接展示错误，方便排查
    if (process.env.NODE_ENV !== "production") {
      console.error(`Config Error Detail: ${errMsg}`);
    }
    return {};
  }
}

/** 宽松布尔解析：兼容 config.json 里的 "true"/"false" 字符串写法 */
function coerceBoolean(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    const s = value.trim().toLowerCase();
    if (["true", "1", "yes", "on"].includes(s)) return true;
    if (["false", "0", "no", "off"].includes(s)) return false;
  }
  return fallback;
}

/** 宽松字符串数组解析：兼容 config.json 里写成单个 `"host:3306"` 的情况 */
function coerceStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter(Boolean);
  }
  if (typeof value === "string") {
    return value
      .split(/[;,\n]/)
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

/** 整数夹紧：非有限数回落默认值，再夹到 [min, max] */
function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

/** 加载配置（优先级：调用方覆盖 > 环境变量 > 项目配置 > 默认值） */
export function loadConfig(overrides?: Partial<AppConfig>): AppConfig {
  const envConfig = readFromEnv();

  // 只加载初始 cwd 的项目配置，再按最终优先级计算默认路径，不递归加载。
  const initialCwd = resolve(overrides?.cwd ?? envConfig.cwd ?? process.cwd());
  const projectConfig = readFromProjectConfig(initialCwd);
  const effectiveCwd = resolve(
    overrides?.cwd ?? envConfig.cwd ?? projectConfig.cwd ?? initialCwd
  );

  const merged: AppConfig = {
    ...createDefaults(effectiveCwd),
    ...projectConfig,
    ...envConfig,
    ...overrides,
  };

  // allowedPaths 下方的 map 已创建副本；主机白名单也不能与调用方共享引用。
  merged.dbAllowedHosts = coerceStringArray(merged.dbAllowedHosts);

  // 确保路径是绝对路径
  merged.cwd = resolve(merged.cwd);
  merged.allowedPaths = merged.allowedPaths.map((p) => resolve(p));
  merged.dbPath = resolve(merged.cwd, merged.dbPath);
  merged.globalConfigDir = resolve(homedir(), merged.globalConfigDir);
  merged.projectConfigDir = resolve(merged.cwd, merged.projectConfigDir);
  merged.outputDir = resolve(merged.cwd, merged.outputDir);
  merged.uploadsDir = resolve(merged.cwd, merged.uploadsDir);
  if (!merged.duckdbTempDirectory) {
    merged.duckdbTempDirectory = join(merged.projectConfigDir, "tmp");
  }
  merged.duckdbTempDirectory = resolve(merged.cwd, merged.duckdbTempDirectory);
  merged.duckdbMemoryLimit =
    typeof merged.duckdbMemoryLimit === "string" ? merged.duckdbMemoryLimit.trim() : "";

  // config.json 里写成字符串 "false" 时 JSON.parse 得到真值字符串，会被误判为开启自动确认。
  // 这里显式按字符串语义解析，避免静默放行写操作。
  merged.autoConfirmWrite = coerceBoolean(merged.autoConfirmWrite, false);
  merged.autoExplore = coerceBoolean(merged.autoExplore, true);
  merged.l2InjectionEnabled = coerceBoolean(merged.l2InjectionEnabled, true);

  // v0.12 M-1: 远程查询超时夹紧（5 秒 ~ 10 分钟）
  if (!Number.isFinite(merged.dbQueryTimeoutMs)) merged.dbQueryTimeoutMs = 300000;
  merged.dbQueryTimeoutMs = Math.min(600_000, Math.max(5_000, Math.round(merged.dbQueryTimeoutMs)));

  // 本地查询超时与远程解耦（默认 300 秒，1 秒 ~ 10 分钟）
  if (!Number.isFinite(merged.localQueryTimeoutMs)) merged.localQueryTimeoutMs = 300_000;
  merged.localQueryTimeoutMs = Math.min(600_000, Math.max(1_000, Math.round(merged.localQueryTimeoutMs)));

  // v0.14 RM-1: 物化行数熔断（非正整数/非有限数回落默认 500_000）
  if (!Number.isFinite(merged.dbMaxMaterializeRows) || merged.dbMaxMaterializeRows <= 0) {
    merged.dbMaxMaterializeRows = 500_000;
  }
  merged.dbMaxMaterializeRows = Math.floor(merged.dbMaxMaterializeRows);

  // v0.15 VQ-1: 已验证查询容量上限（非正整数/非有限数回落默认 200）
  if (!Number.isFinite(merged.maxVerifiedQueries) || merged.maxVerifiedQueries <= 0) {
    merged.maxVerifiedQueries = 200;
  }
  merged.maxVerifiedQueries = Math.floor(merged.maxVerifiedQueries);

  // v0.21 P0-4: 资源上限（0 = 不限；负数/非有限数回落默认）
  merged.maxResultRows = clampInt(merged.maxResultRows, 200_000, 0, Number.MAX_SAFE_INTEGER);
  merged.maxResultBytes = clampInt(merged.maxResultBytes, 256 * 1024 * 1024, 0, Number.MAX_SAFE_INTEGER);
  merged.duckdbThreads = clampInt(merged.duckdbThreads, 4, 1, 64);
  merged.exportMaxRows = clampInt(merged.exportMaxRows, 200_000, 1, Number.MAX_SAFE_INTEGER);
  merged.exportMaxBytes = clampInt(merged.exportMaxBytes, 100 * 1024 * 1024, 1, Number.MAX_SAFE_INTEGER);
  merged.metadataTimeoutMs = clampInt(merged.metadataTimeoutMs, 30_000, 1_000, 600_000);

  // 确保 uploads 目录始终在白名单中（上传功能的必要条件）
  if (!merged.allowedPaths.some((p) => p === merged.uploadsDir)) {
    merged.allowedPaths.push(merged.uploadsDir);
  }

  return merged;
}

/** 确保上传目录存在，不存在则创建 */
export function ensureUploadsDir(config: AppConfig): void {
  if (!existsSync(config.uploadsDir)) {
    mkdirSync(config.uploadsDir, { recursive: true });
  }
}

/** 写令牌请求头名称（R-1 收敛：单一出处，dashboard 侧经 dashboard/config.ts 转出） */
export const WRITE_TOKEN_HEADER = "X-Write-Token";

/** 从 AppConfig 生成 SecurityConfig */
export function toSecurityConfig(config: AppConfig): SecurityConfig {
  return {
    cwd: config.cwd,
    allowedPaths: config.allowedPaths,
    autoConfirmWrite: config.autoConfirmWrite,
    dangerousSqlPatterns: [
      // DROP TABLE 无 WHERE（DuckDB 不支持 WHERE 在 DROP，但保留模式用于其他 DB）
      /^\s*DROP\s+TABLE\s+\w+\s*;?\s*$/i,
      // DELETE 无 WHERE
      /^\s*DELETE\s+FROM\s+\w+\s*;?\s*$/i,
      // UPDATE 无 WHERE
      /^\s*UPDATE\s+\w+\s+SET\s+.+\s*;?\s*$/i,
      // TRUNCATE
      /^\s*TRUNCATE\s+TABLE\s+\w+\s*;?\s*$/i,
    ],
    blockOutOfBoundsPath: true,
    dbAllowedHosts: config.dbAllowedHosts,
    dbQueryTimeoutMs: config.dbQueryTimeoutMs,
    dbMaxMaterializeRows: config.dbMaxMaterializeRows,
  };
}
