/**
 * v0.26 P1-2 — 「连接即建项目」供给器
 *
 * 表单提交一次，要在磁盘上按固定顺序把一整套东西建起来：
 *
 *   ~/.pi-data-agent/projects/<slug>/
 *     .pi-data-agent/config.json         dbAllowedHosts（勾选「允许该主机」时）
 *     .pi-data-agent/session.duckdb      项目自己的 DuckDB 文件
 *     .pi-data-agent/connection.json     连接身份（不含密码）
 *     .pi-data-agent/connection.secret   密码（0600，受开关控制）
 *     .pi-data-agent/audit.log           与工具连库一致的审计记录
 *
 * 顺序不能改：先有目录和白名单，才允许 attach；先确认连得上，才写配置与注册表。
 * 任何一步失败都要把本次创建的东西回滚掉，不能留下「注册表里有一条、但打不开」的项目。
 *
 * 红线（沿用 v0.18 / spec §6）：
 * - 密码只出现在 attachRemote 的 secret 语句与 connection.secret 里，
 *   永不进返回值、错误信息、审计、日志
 * - 远程连接固定 READ_ONLY
 * - 白名单 fail-closed：检查不过就是 403，不做「跳过检查」的降级
 */

import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

import { DuckDBEngine } from "../../engine/duckdb.js";
import { REMOTE_DIALECTS, attachRemote } from "../../engine/remote-dialect.js";
import {
  deriveAlias,
  enumerateAttachedTables,
  type AttachedTable,
} from "../../engine/attach-inspect.js";
import { loadConfig, toSecurityConfig } from "../../config.js";
import { SecurityChecker, redactCredentials } from "../../security.js";
import { AuditLogManager } from "../../audit-log.js";
import { createLogger } from "../../utils/logger.js";
import { ConnectionConfigStore, passwordStorageEnabled } from "./connection-config-store.js";
import { ProjectRegistry, type ProjectRecord } from "./project-registry.js";

const logger = createLogger("project-provisioner");

/** 表单字段（别名 etc. 均为用户可见信息，不含任何凭据派生物） */
export interface ProvisionMysqlInput {
  name: string;
  host: string;
  /** 未传 / 留空 → 用 MySQL 默认端口；传了就必须是合法端口，不静默回落 */
  port?: number;
  user: string;
  database: string;
  /** 密码：只在本函数内流转，绝不进返回值 / 日志 / 审计 */
  password: string;
  allowHost: boolean;
  alias?: string;
  /** 本版只接受 "mysql"；缺省视为 mysql */
  dialect?: string;
}

/** 供给成功的结果（无凭据） */
export interface ProvisionResult {
  project: ProjectRecord;
  endpoint: string;
  alias: string;
  tables: AttachedTable[];
  warnings: string[];
}

export type ProvisionErrorCode =
  | "INVALID_CONNECTION_INPUT"
  | "HOST_NOT_ALLOWED"
  | "CONNECT_FAILED"
  | "EXTENSION_UNAVAILABLE"
  | "PROVISION_FAILED";

/** 供给失败：路由按 code 映射状态码 */
export class ProvisionError extends Error {
  constructor(
    readonly code: ProvisionErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "ProvisionError";
  }
}

export interface ProvisionDeps {
  globalConfigDir: string;
  /** 测试注入点；默认 attachRemote */
  attach?: typeof attachRemote;
  /** 测试注入点；默认 new DuckDBEngine(...) */
  createEngine?: (dbPath: string) => DuckDBEngine;
  /**
   * 项目根目录；默认 ~/.pi-data-agent/projects（spec D-1）。
   *
   * 不从 globalConfigDir 推导：配置目录是 ~/.config/pi-data-agent，
   * 它的兄弟目录并不是项目目录。测试靠这个注入点指向临时目录。
   */
  projectsRoot?: string;
}

/** 默认项目根目录 */
export function defaultProjectsRoot(): string {
  return join(homedir(), ".pi-data-agent", "projects");
}

/** slug 最大长度（留出 -2 / -3 后缀的位置） */
const SLUG_MAX = 40;
/** slug 冲突时的最大重试次数 */
const SLUG_ATTEMPTS = 20;

/**
 * 显示名 → 目录名。
 *
 * 中文名 slug 化后会是空串（非字母数字全被替掉），回落到 `project`；
 * 第二个中文名项目就会叫 `project-2`——可读性一般但绝不丢信息，
 * 用户改名字不影响已建目录。
 */
export function slugify(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, SLUG_MAX)
    .replace(/-+$/, "");
  return slug || "project";
}

/**
 * 建项目（MySQL）。
 *
 * 执行顺序见文件头注释；**不要重排**——回滚规则依赖「先建目录后 attach」。
 */
export async function provisionMysqlProject(
  input: ProvisionMysqlInput,
  deps: ProvisionDeps,
): Promise<ProvisionResult> {
  const attach = deps.attach ?? attachRemote;
  const projectsRoot = deps.projectsRoot ?? defaultProjectsRoot();
  const warnings: string[] = [];

  // ---- 1. 输入校验 -------------------------------------------------------
  const name = (input.name ?? "").trim();
  const host = (input.host ?? "").trim();
  const user = (input.user ?? "").trim();
  const database = (input.database ?? "").trim();
  const dialect = (input.dialect ?? "mysql").trim().toLowerCase();
  // 只有「根本没传」才用默认端口；传了非数字（NaN）必须报错，不能悄悄连 3306
  const port =
    input.port === undefined
      ? REMOTE_DIALECTS.mysql.defaultPort
      : Math.round(Number(input.port));

  const missing: string[] = [];
  if (!name) missing.push("name");
  if (!host) missing.push("host");
  if (!user) missing.push("user");
  if (!database) missing.push("database");
  if (!input.password) missing.push("password");
  if (missing.length > 0) {
    throw new ProvisionError("INVALID_CONNECTION_INPUT", `缺少必填字段：${missing.join(", ")}`, { missing });
  }
  if (dialect !== "mysql") {
    throw new ProvisionError(
      "INVALID_CONNECTION_INPUT",
      `本版只支持 mysql，收到 dialect="${dialect}"`,
      { dialect },
    );
  }
  // Number.isInteger 同时挡住 NaN（Math.round(NaN) 仍是 NaN）
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ProvisionError("INVALID_CONNECTION_INPUT", `端口不合法：${port}`, { port });
  }

  const alias = deriveAlias(input.alias, database, host);
  if (!alias || !/^[a-zA-Z_]/.test(alias)) {
    throw new ProvisionError("INVALID_CONNECTION_INPUT", `schema 别名不合法：${alias}`, { alias });
  }

  // ---- 2. slug 与目录预留 ------------------------------------------------
  let projectCwd = "";
  for (let i = 0; i < SLUG_ATTEMPTS; i++) {
    const candidate = join(projectsRoot, i === 0 ? slugify(name) : `${slugify(name)}-${i + 1}`);
    if (!existsSync(candidate)) {
      projectCwd = candidate;
      break;
    }
  }
  if (!projectCwd) {
    throw new ProvisionError(
      "PROVISION_FAILED",
      `同名项目过多（已尝试 ${SLUG_ATTEMPTS} 个目录名），请换一个名字`,
      { projectsRoot },
    );
  }
  const projectDir = join(projectCwd, ".pi-data-agent");
  const dbPath = join(projectDir, "session.duckdb");

  // ---- 3. 建目录 ---------------------------------------------------------
  let createdDir = false;
  let engine: DuckDBEngine | null = null;

  try {
    mkdirSync(projectDir, { recursive: true });
    createdDir = true;

    // ---- 4. 白名单（本项目级，合并写入，不覆盖其它键）--------------------
    if (input.allowHost) {
      mergeAllowedHost(join(projectDir, "config.json"), `${host}:${port}`);
    }

    // ---- 5. 白名单校验（必须用新项目自己的 config）------------------------
    // 请求进来时的 security 是按活跃项目 cwd 构建的，读不到刚写进去的白名单。
    const projectConfig = loadConfig({ cwd: projectCwd });
    const remoteCheck = new SecurityChecker(toSecurityConfig(projectConfig)).checkRemoteTarget(host, port);
    if (remoteCheck.action !== "allow") {
      throw new ProvisionError("HOST_NOT_ALLOWED", remoteCheck.reason ?? "该主机不在白名单内", {
        allowedHosts: projectConfig.dbAllowedHosts,
      });
    }

    // ---- 6. engine ---------------------------------------------------------
    engine = deps.createEngine
      ? deps.createEngine(dbPath)
      : new DuckDBEngine({
          dbPath,
          previewLimit: 100,
          outputDir: join(projectDir, "output"),
        });
    await engine.init();

    // 只有「之前没装过」才提示首次安装，避免每次连接都报同一句
    const installedBefore = await isExtensionInstalled(engine, "mysql");

    // ---- 7. attach READ_ONLY ----------------------------------------------
    let attachResult;
    try {
      attachResult = await attach(engine, {
        dialect: REMOTE_DIALECTS.mysql,
        alias,
        host,
        port,
        database,
        user,
        password: input.password,
        timeoutMs: projectConfig.dbQueryTimeoutMs,
      });
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      // 扩展装不上是「离线」这一类环境问题，与「连不上库」要给不同的下一步
      if (/Failed to install\/load DuckDB extension/i.test(raw)) {
        throw new ProvisionError("EXTENSION_UNAVAILABLE", redactCredentials(raw), {
          guidance: "首次连接需要联网安装 mysql 扩展；离线环境请按提示预置扩展文件后重试。",
        });
      }
      throw new ProvisionError(
        "CONNECT_FAILED",
        redactCredentials(`连接 ${host}:${port}/${database} 失败：${raw}`),
        { endpoint: `${host}:${port}/${database}`, alias },
      );
    }

    // ---- 8. 枚举表 --------------------------------------------------------
    // 枚举超时不算连接失败：拿到了多少就先给多少
    const tables = await enumerateAttachedTables(engine, alias);

    // ---- 9. 连接配置（密码受开关控制落盘）--------------------------------
    new ConnectionConfigStore(projectDir).save(
      {
        kind: "mysql",
        source: { dialect: "mysql", host, port, database, user },
        alias: attachResult.alias,
      },
      input.password,
    );

    // ---- 10. 注册表 -------------------------------------------------------
    const registry = new ProjectRegistry(deps.globalConfigDir);
    const project = registry.upsert({
      projectDir,
      cwd: projectCwd,
      name,
      kind: "mysql",
      source: { dialect: "mysql", host, port, database, user },
    });

    // ---- 11. 审计（与工具连库同一套记录，不含密码）------------------------
    recordProvisionAudit(projectDir, { host, port, database, user });

    if (!installedBefore) {
      warnings.push("首次连接已自动安装 mysql 扩展");
    }
    if (!passwordStorageEnabled()) {
      warnings.push(
        "密码未落盘（PI_DATA_AGENT_STORE_DB_PASSWORD=off）：切到其它项目再切回来时需要重新输入密码",
      );
    }

    return { project, endpoint: attachResult.endpoint, alias: attachResult.alias, tables, warnings };
  } catch (err) {
    // ---- 回滚 -------------------------------------------------------------
    // engine 必须先关：不关的话 session.duckdb 的锁会挡住删除，
    // 回滚失败就变成了「目录里留着一个打不开的库」。
    if (engine) {
      await engine.close().catch((closeErr) => {
        logger.warn(`回滚时关闭 engine 失败: ${closeErr instanceof Error ? closeErr.message : String(closeErr)}`);
      });
      engine = null;
    }
    const residual = rollback({ projectCwd, projectDir, createdDir });
    if (residual) {
      throw new ProvisionError(
        "PROVISION_FAILED",
        `建项目失败，且回滚未完成，请手动删除：${residual}`,
        { residualPath: residual, cause: errMessage(err) },
      );
    }
    throw err;
  } finally {
    if (engine) await engine.close().catch(() => undefined);
  }
}

/**
 * 白名单合并写入。
 *
 * 只动 `dbAllowedHosts` 一个键：config.json 里还可能有人手写的 allowedPaths
 * 等配置，整份重写会把这些静默抹掉（spec D-2：不覆盖其它键）。
 */
export function mergeAllowedHost(configPath: string, entry: string): void {
  let parsed: Record<string, unknown> = {};
  if (existsSync(configPath)) {
    try {
      const raw = JSON.parse(readFileSync(configPath, "utf-8")) as unknown;
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        parsed = raw as Record<string, unknown>;
      }
    } catch {
      // 配置损坏：不静默覆盖，交给上层报错（写一个坏文件比报错更难排查）
      throw new ProvisionError(
        "PROVISION_FAILED",
        `项目配置 ${configPath} 解析失败，已中止（未做任何写入）`,
        { configPath },
      );
    }
  }

  const existing = Array.isArray(parsed.dbAllowedHosts)
    ? (parsed.dbAllowedHosts as unknown[]).map((v) => String(v))
    : typeof parsed.dbAllowedHosts === "string"
      ? [String(parsed.dbAllowedHosts)]
      : [];
  const wanted = entry.trim().toLowerCase();
  const merged = existing.some((v) => v.trim().toLowerCase() === wanted)
    ? existing
    : [...existing, entry];

  parsed.dbAllowedHosts = merged;
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf-8");
}

/** 审计：与 connect_database 工具使用同一套 start/end，参数里没有密码 */
function recordProvisionAudit(
  projectDir: string,
  info: { host: string; port: number; database: string; user: string },
): void {
  try {
    const audit = new AuditLogManager(projectDir);
    const id = randomUUID();
    audit.recordStart(id, "connect_database", {
      db_type: "mysql",
      host: info.host,
      port: info.port,
      database: info.database,
      user: info.user,
    });
    audit.recordEnd({ toolCallId: id, result: "success", isError: false });
  } catch (err) {
    // 审计写不进去不该让用户丢掉刚建好的项目
    logger.warn(`写审计日志失败: ${errMessage(err)}`);
  }
}

/**
 * 回滚本次创建的东西。
 *
 * - 本次新建的目录：整目录删（里面只有我们刚写的东西）
 * - 复用目录（防御分支）：只删本次可能写过的三个文件，绝不删目录
 *
 * @returns 残留路径（回滚失败时非空）
 */
function rollback(input: { projectCwd: string; projectDir: string; createdDir: boolean }): string | null {
  const { projectCwd, projectDir, createdDir } = input;
  try {
    if (createdDir) {
      rmSync(projectCwd, { recursive: true, force: true });
      return null;
    }
    for (const f of ["connection.json", "connection.secret", "session.duckdb"]) {
      const p = join(projectDir, f);
      if (existsSync(p)) unlinkSync(p);
    }
    return null;
  } catch (err) {
    logger.warn(`回滚失败，残留 ${projectCwd}: ${errMessage(err)}`);
    return projectCwd;
  }
}

/** 扩展是否已安装（查询失败按「未安装」处理，只影响一句提示文案） */
async function isExtensionInstalled(engine: DuckDBEngine, name: string): Promise<boolean> {
  try {
    const r = await engine.query(
      `SELECT installed FROM duckdb_extensions() WHERE extension_name = '${name.replace(/'/g, "''")}'`,
      5_000,
    );
    return r.rows.length > 0 && Boolean(r.rows[0][0]);
  } catch {
    return false;
  }
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
