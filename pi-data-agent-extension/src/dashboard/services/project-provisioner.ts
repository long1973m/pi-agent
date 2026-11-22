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
 * v0.28：SQLite 本地文件走 provisionSqliteProject，顺序与 MySQL 完全一致；
 * 区别是白名单换成本机路径（allowedPaths）、没有密码 / connection.secret，
 * config.json 里记源文件的精确路径供项目内 AI 工具复用。
 *
 * 红线（沿用 v0.18 / spec §6）：
 * - 密码只出现在 attachRemote 的 secret 语句与 connection.secret 里，
 *   永不进返回值、错误信息、审计、日志
 * - 远程连接固定 READ_ONLY
 * - 白名单 fail-closed：检查不过就是 403，不做「跳过检查」的降级
 */

import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";

import { DuckDBEngine, resolveExtensionDirectory } from "../../engine/duckdb.js";
import { REMOTE_DIALECTS, attachRemote } from "../../engine/remote-dialect.js";
import { attachSqliteFile } from "../../engine/sqlite-attach.js";
import {
  deriveAlias,
  enumerateAttachedTables,
  normalizeAlias,
  type AttachedTable,
} from "../../engine/attach-inspect.js";
import { loadConfig, toSecurityConfig } from "../../config.js";
import { SecurityChecker, redactCredentials } from "../../security.js";
import { AuditLogManager } from "../../audit-log.js";
import { createLogger } from "../../utils/logger.js";
import { ConnectionConfigStore, passwordStorageEnabled } from "./connection-config-store.js";
import { isPathAllowed } from "./path-allowlist.js";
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

/** SQLite 文件表单字段（v0.28） */
export interface ProvisionSqliteInput {
  name: string;
  /** 本地 SQLite 文件的绝对 / 相对路径 */
  filePath: string;
  /** DuckDB schema 别名；缺省用文件名 slug */
  alias?: string;
  /** 本版只接受 "sqlite"；缺省视为 sqlite */
  dialect?: string;
}

export type ProvisionErrorCode =
  | "INVALID_CONNECTION_INPUT"
  | "HOST_NOT_ALLOWED"
  | "CONNECT_FAILED"
  | "EXTENSION_UNAVAILABLE"
  | "PROVISION_FAILED"
  /** v0.28：SQLite 文件路径不在 allowedPaths 内 */
  | "PATH_NOT_ALLOWED"
  /** v0.28：SQLite 文件不存在 */
  | "SQLITE_FILE_NOT_FOUND";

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
  /**
   * 本地文件路径白名单（v0.28，SQLite 供给用）。
   *
   * 与 POST /api/projects/register 同源（server.ts 传 deps.allowedPaths ?? [cwd]）。
   * 缺省为空数组 = 拒绝一切本地文件，fail-closed。
   */
  allowedPaths?: string[];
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

    // 只有「之前没装过」才提示首次安装，避免每次连接都报同一句。
    // 与 SQLite 分支同口径：扩展装进共享缓存后，判断依据是缓存目录而非本次 engine。
    const extensionCached = hasCachedExtension(resolveExtensionDirectory(), "mysql");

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

    if (!extensionCached) {
      warnings.push("首次连接已自动安装 mysql 扩展，之后的新项目会复用这份缓存");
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
 * 建项目（SQLite 本地文件，v0.28）。
 *
 * 与 provisionMysqlProject **同一套顺序与回滚规则**（见文件头注释），
 * 只有「白名单」这一步换成了本机文件路径：
 *
 * 1. 输入校验：name / filePath 非空，dialect=sqlite
 * 2. 路径白名单（allowedPaths，fail-closed）→ 文件存在 → 是普通文件
 * 3. 同一文件已注册过 → 复用原项目目录，不产生第二条记录
 * 4. 建目录 → engine → 显式 INSTALL/LOAD sqlite → ATTACH READ_ONLY
 * 5. 枚举表 → connection.json（kind=sqlite，无凭据）→ 注册表 → 审计
 *
 * 除 filePath 外没有密钥：不写 connection.secret。
 */
export async function provisionSqliteProject(
  input: ProvisionSqliteInput,
  deps: ProvisionDeps,
): Promise<ProvisionResult> {
  const projectsRoot = deps.projectsRoot ?? defaultProjectsRoot();
  const warnings: string[] = [];

  // ---- 1. 输入校验 -------------------------------------------------------
  const name = (input.name ?? "").trim();
  const filePath = (input.filePath ?? "").trim();
  const dialect = (input.dialect ?? "sqlite").trim().toLowerCase();

  const missing: string[] = [];
  if (!name) missing.push("name");
  if (!filePath) missing.push("filePath");
  if (missing.length > 0) {
    throw new ProvisionError("INVALID_CONNECTION_INPUT", `缺少必填字段：${missing.join(", ")}`, { missing });
  }
  if (dialect !== "sqlite") {
    throw new ProvisionError(
      "INVALID_CONNECTION_INPUT",
      `本入口只支持 sqlite，收到 dialect="${dialect}"`,
      { dialect },
    );
  }

  const absoluteFilePath = resolve(filePath);

  // ---- 2. 路径白名单（先于存在性检查：不给「本机有哪些文件」做探针）------
  const allowedPaths = deps.allowedPaths ?? [];
  if (!isPathAllowed(absoluteFilePath, allowedPaths)) {
    throw new ProvisionError(
      "PATH_NOT_ALLOWED",
      `文件不在白名单内：${absoluteFilePath}`,
      { filePath: absoluteFilePath, allowedPaths },
    );
  }

  if (!existsSync(absoluteFilePath)) {
    throw new ProvisionError(
      "SQLITE_FILE_NOT_FOUND",
      `数据库文件不存在：${absoluteFilePath}`,
      { filePath: absoluteFilePath },
    );
  }
  let isFile = false;
  try {
    isFile = statSync(absoluteFilePath).isFile();
  } catch {
    isFile = false;
  }
  if (!isFile) {
    throw new ProvisionError(
      "INVALID_CONNECTION_INPUT",
      `不是一个文件：${absoluteFilePath}（请填写 .db / .sqlite / .sqlite3 文件路径）`,
      { filePath: absoluteFilePath },
    );
  }
  if (!looksLikeSqlite(absoluteFilePath)) {
    // DuckDB 的 ATTACH 是惰性的：随便一个文件也能挂上，直到第一次查询才报错。
    // 先把「不是 SQLite」挡在门口，别让用户建出一个永远打不开的项目。
    throw new ProvisionError(
      "INVALID_CONNECTION_INPUT",
      `该文件不是 SQLite 数据库（文件头不是 SQLite format 3）：${absoluteFilePath}`,
      { filePath: absoluteFilePath },
    );
  }

  const alias = sqliteAlias(input.alias, absoluteFilePath);

  // ---- 3. slug 与目录预留（同一文件复用原项目目录）-----------------------
  let projectCwd = findSqliteProjectCwd(deps.globalConfigDir, absoluteFilePath) ?? "";
  if (!projectCwd) {
    for (let i = 0; i < SLUG_ATTEMPTS; i++) {
      const candidate = join(projectsRoot, i === 0 ? slugify(name) : `${slugify(name)}-${i + 1}`);
      if (!existsSync(candidate)) {
        projectCwd = candidate;
        break;
      }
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

  // ---- 4. 建目录 ---------------------------------------------------------
  let createdDir = false;
  let engine: DuckDBEngine | null = null;

  try {
    mkdirSync(projectDir, { recursive: true });
    createdDir = true;

    // ---- 4. 项目级白名单（与 MySQL 的 allowHost 对称）--------------------
    // 记源文件的**精确路径**：SecurityChecker.checkPath 支持文件级条目，
    // 这样项目里的 AI 工具能重新打开这个文件，但读不到同目录的其它文件。
    //
    // 同时补上项目自己的工作目录：loadConfig 里项目配置是**覆盖**默认值
    // （默认是 [cwd]），只写文件路径会让 SQLite 项目丢掉「能读本项目目录」
    // 这一本地项目本来就有的能力（output/、导出的报告全读不到）。
    mergeAllowedPath(join(projectDir, "config.json"), projectCwd);
    mergeAllowedPath(join(projectDir, "config.json"), absoluteFilePath);

    // ---- 5. engine -------------------------------------------------------
    engine = deps.createEngine
      ? deps.createEngine(dbPath)
      : new DuckDBEngine({
          dbPath,
          previewLimit: 100,
          outputDir: join(projectDir, "output"),
        });
    await engine.init();

    // 扩展现在装到共享缓存里（v0.28 任务 3），所以「这台机器上装过没有」要看
    // 缓存目录，而不是这次 engine 的 duckdb_extensions()——后者在 SET
    // extension_directory 之后仍可能报未安装，导致每个新项目都误报「首次安装」。
    const extensionCached = hasCachedExtension(resolveExtensionDirectory(), "sqlite");

    // ---- 6. attach READ_ONLY（显式 INSTALL/LOAD sqlite）-------------------
    let attachResult;
    try {
      attachResult = await attachSqliteFile(engine, { filePath: absoluteFilePath, alias });
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      if (/Failed to install\/load DuckDB extension/i.test(raw)) {
        throw new ProvisionError("EXTENSION_UNAVAILABLE", redactCredentials(raw), {
          guidance: "首次挂载 SQLite 需要联网安装 sqlite 扩展；离线环境请按提示预置扩展文件后重试。",
        });
      }
      throw new ProvisionError(
        "CONNECT_FAILED",
        redactCredentials(`挂载 SQLite 文件失败：${raw}`),
        { filePath: absoluteFilePath, alias },
      );
    }

    // ---- 7. 枚举表 -------------------------------------------------------
    const tables = await enumerateAttachedTables(engine, alias);

    // ---- 8. 连接配置（本地文件，无凭据、不写 connection.secret）-----------
    new ConnectionConfigStore(projectDir).save({
      kind: "sqlite",
      source: { dialect: "sqlite", filePath: absoluteFilePath },
      alias: attachResult.alias,
    });

    // ---- 9. 注册表（按 projectDir 去重；同一文件复用目录 → 不重复注册）----
    const registry = new ProjectRegistry(deps.globalConfigDir);
    const project = registry.upsert({
      projectDir,
      cwd: projectCwd,
      name,
      kind: "sqlite",
      source: { dialect: "sqlite", filePath: absoluteFilePath },
    });

    // ---- 10. 审计（与工具连库同一套记录）---------------------------------
    recordSqliteProvisionAudit(projectDir, absoluteFilePath);

    if (!extensionCached) warnings.push("首次连接已自动安装 sqlite 扩展，之后的新项目会复用这份缓存");

    return {
      project,
      endpoint: absoluteFilePath,
      alias: attachResult.alias,
      tables,
      warnings,
    };
  } catch (err) {
    // 回滚规则与 MySQL 分支完全一致（见 rollback 注释）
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

/** SQLite 文件头（前 16 字节固定为 "SQLite format 3\0"） */
const SQLITE_MAGIC = "SQLite format 3\u0000";

/**
 * 是不是 SQLite 数据库文件。
 *
 * 用来在 ATTACH 之前挡住「随便一个文件」：DuckDB 的 ATTACH 惰性执行，
 * 非 SQLite 文件也能挂上，直到第一次查询才报错。
 */
function looksLikeSqlite(filePath: string): boolean {
  let fd: number | null = null;
  try {
    // 空文件：SQLite 视为合法的空库（首次写入时才落文件头），放行
    if (statSync(filePath).size === 0) return true;
    // 只读 16 字节；用 openSync 避免把整个文件读进内存
    fd = openSync(filePath, "r");
    const buf = Buffer.alloc(16);
    const read = readSync(fd, buf, 0, 16, 0);
    return read === 16 && buf.toString("latin1") === SQLITE_MAGIC;
  } catch {
    return false;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** SQLite 别名：显式 alias > 文件名（去扩展名）；首字符数字加 db_ 前缀 */
function sqliteAlias(explicit: string | undefined, filePath: string): string {
  const fromFile = basename(filePath).replace(/\.[^.]+$/, "");
  const wanted = normalizeAlias((explicit ?? "").trim());
  const base = wanted || normalizeAlias(fromFile) || "sqlite_db";
  const alias = /^[0-9]/.test(base) ? `db_${base}` : base;
  if (!alias || !/^[a-zA-Z_]/.test(alias)) {
    throw new ProvisionError("INVALID_CONNECTION_INPUT", `schema 别名不合法：${alias}`, { alias });
  }
  return alias;
}

/**
 * 同一 SQLite 文件已注册过 → 返回原项目目录，避免重复记录。
 *
 * 只认「目录还在」的记录：死记录交给 prune，不复用一块已经消失的路径。
 */
function findSqliteProjectCwd(globalConfigDir: string, absoluteFilePath: string): string | null {
  try {
    const registry = new ProjectRegistry(globalConfigDir);
    const target = resolve(absoluteFilePath);
    const hit = registry.list().find(
      (p) => p.kind === "sqlite" && p.source?.filePath && resolve(p.source.filePath) === target,
    );
    if (hit && existsSync(hit.projectDir)) return dirname(hit.projectDir);
    return null;
  } catch {
    return null;
  }
}

/** 审计：与 connect_database 工具使用同一套 start/end，参数里没有凭据 */
function recordSqliteProvisionAudit(projectDir: string, filePath: string): void {
  try {
    const audit = new AuditLogManager(projectDir);
    const id = randomUUID();
    audit.recordStart(id, "connect_database", {
      db_type: "sqlite",
      file_path: filePath,
    });
    audit.recordEnd({ toolCallId: id, result: "success", isError: false });
  } catch (err) {
    logger.warn(`写审计日志失败: ${errMessage(err)}`);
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

/** 从配置对象里宽松读出 `allowedPaths`（数组 / 单个字符串 / 缺失三种写法） */
export function readAllowedPaths(parsed: Record<string, unknown>): string[] {
  const raw = parsed.allowedPaths;
  if (Array.isArray(raw)) return raw.map((v) => String(v));
  if (typeof raw === "string") return [raw];
  return [];
}

/**
 * 从配置文件读出 `allowedPaths`（v0.28 任务 2）。
 *
 * 只读场景：文件不存在或内容损坏一律返回 []，由调用方按 fail-closed 处理；
 * 真正的写入走 mergeAllowedPath（损坏时会拒绝覆盖并报错）。
 */
export function readAllowedPathsFromConfig(configPath: string): string[] {
  if (!existsSync(configPath)) return [];
  try {
    const raw = JSON.parse(readFileSync(configPath, "utf-8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
    return readAllowedPaths(raw as Record<string, unknown>);
  } catch {
    return [];
  }
}

/**
 * 本地文件白名单合并写入（v0.28，SQLite 用）。
 *
 * 与 mergeAllowedHost 同一套约定：只动 `allowedPaths` 一个键，其它键（含
 * dbAllowedHosts）原样保留；已存在（尾部斜杠 / 相对路径归一后相同）不重复追加。
 *
 * 返回是否真的新追加了一条——v0.28 任务 2 的「允许读取此文件」接口要把这个
 * 结果回给前端（幂等调用不能谎报新增）。
 */
export function mergeAllowedPath(configPath: string, entry: string): { added: boolean; count: number } {
  let parsed: Record<string, unknown> = {};
  if (existsSync(configPath)) {
    try {
      const raw = JSON.parse(readFileSync(configPath, "utf-8")) as unknown;
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        parsed = raw as Record<string, unknown>;
      }
    } catch {
      throw new ProvisionError(
        "PROVISION_FAILED",
        `配置 ${configPath} 解析失败，已中止（未做任何写入）`,
        { configPath },
      );
    }
  }

  const existing = readAllowedPaths(parsed);
  const wanted = resolve(entry);
  const duplicate = existing.some((v) => resolve(v) === wanted);
  const merged = duplicate ? existing : [...existing, wanted];

  if (!duplicate) {
    parsed.allowedPaths = merged;
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf-8");
  }
  return { added: !duplicate, count: merged.length };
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

/**
 * 共享扩展缓存里是否已有该扩展（只看有没有落盘的文件）。
 *
 * 为什么不用 `duckdb_extensions()`：v0.28 任务 3 之后扩展装在共享目录，
 * 新建的 engine 还没 LOAD 过时，这张表仍会报「未安装」，于是每个新项目
 * 都会重复提示「首次安装」。缓存在不在，看文件最直接。
 *
 * 查不到目录 / 没有文件 → false（只影响一句提示文案，不影响功能）。
 */
function hasCachedExtension(extDir: string | null, name: string): boolean {
  if (!extDir) return false;
  try {
    // 目录结构：<extDir>/<duckdb 版本>/<平台>/<name>.duckdb_extension
    for (const version of readdirSync(extDir)) {
      const versionDir = join(extDir, version);
      let platforms: string[] = [];
      try {
        platforms = readdirSync(versionDir);
      } catch {
        continue;
      }
      for (const platform of platforms) {
        const platformDir = join(versionDir, platform);
        let files: string[] = [];
        try {
          files = readdirSync(platformDir);
        } catch {
          continue;
        }
        // 真实文件名带后缀：sqlite → sqlite_scanner.duckdb_extension
        // （mysql → mysql_scanner.duckdb_extension），所以按前后缀判断。
        if (files.some((f) => f.startsWith(name) && f.endsWith(".duckdb_extension"))) {
          return true;
        }
      }
    }
  } catch {
    return false;
  }
  return false;
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
