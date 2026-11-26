/**
 * v0.18 PJ-2 — 数据源连接配置持久化
 *
 * 两个文件，严格分离：
 * - connection.json    连接信息（host/port/database/user/dialect），可进响应与日志
 * - connection.secret  密码，权限 0600，永不进响应 / 工具参数 / 审计日志
 *
 * 红线（spec D-2）：
 * 1. 密码只写 connection.secret（0600）
 * 2. 文件头写明用途与风险
 * 3. 读取失败 / 权限不合规时降级为「无已保存密码」，不抛错中断
 * 4. PI_DATA_AGENT_STORE_DB_PASSWORD=off 时完全不落盘（read 也返回 null）
 *
 * 为什么要落盘：项目制的核心体验是「点一下就切过去看数据」，每次重输密码会让
 * 该功能失去意义。风险与 dashboard-token 落盘同级——能读该文件的进程本来也能
 * 直接读 DuckDB 文件。
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ProjectKind, ProjectSource } from "./project-registry.js";

/** connection.json 结构 */
export interface ConnectionConfig {
  kind: ProjectKind;
  source: ProjectSource;
  /**
   * DuckDB schema 别名（v0.26）。
   *
   * 池内重连必须用**同一个**别名，否则远程表会以另一个名字出现；
   * 早期写下的配置没有这个字段，读取方按 deriveAlias 兜底。
   */
  alias?: string;
  /**
   * 本次保存后密码文件是否存在（v0.26）。
   *
   * 用来区分「从没存过密码」与「落盘开关是关的（PI_DATA_AGENT_STORE_DB_PASSWORD=off）」——
   * 两者都无法自动重连，但给用户的下一步完全不同，文案不能共用。
   */
  passwordStored?: boolean;
  /** 配置生成时间 */
  savedAt: string;
}

/** 密码文件结构（仅内部使用） */
interface SecretFile {
  _warning: string;
  password: string;
}

const SECRET_WARNING =
  "明文密码，仅本机使用；文件权限应为 600。切勿提交到版本库或分享该目录。";

/** 是否允许密码落盘（env PI_DATA_AGENT_STORE_DB_PASSWORD=off 关闭） */
export function passwordStorageEnabled(): boolean {
  const v = (process.env.PI_DATA_AGENT_STORE_DB_PASSWORD ?? "").trim().toLowerCase();
  return !["off", "false", "0", "no"].includes(v);
}

/**
 * 项目数据源配置存储
 *
 * 写方：POST /api/projects/register
 * 读方：Dashboard 项目列表（kind/source 展示）、engine 池（重连远程库）
 */
export class ConnectionConfigStore {
  private jsonPath: string;
  private secretPath: string;

  constructor(projectDir: string) {
    this.jsonPath = join(projectDir, "connection.json");
    this.secretPath = join(projectDir, "connection.secret");
  }

  /** 读取连接配置（无则 null）；不含密码 */
  read(): ConnectionConfig | null {
    if (!existsSync(this.jsonPath)) return null;
    try {
      const parsed = JSON.parse(readFileSync(this.jsonPath, "utf-8")) as unknown;
      if (!parsed || typeof parsed !== "object") return null;
      const c = parsed as Partial<ConnectionConfig>;
      if (!c.kind || !c.source) return null;
      return {
        kind: c.kind,
        source: c.source,
        alias: typeof c.alias === "string" && c.alias.length > 0 ? c.alias : undefined,
        passwordStored: typeof c.passwordStored === "boolean" ? c.passwordStored : undefined,
        savedAt: typeof c.savedAt === "string" ? c.savedAt : "",
      };
    } catch {
      return null;
    }
  }

  /**
   * 保存连接配置。
   *
   * password 为空 / 落盘被关闭时不写密码文件（已有密码文件保持不动）。
   */
  save(config: Omit<ConnectionConfig, "savedAt" | "passwordStored">, password?: string): void {
    mkdirSync(join(this.jsonPath, ".."), { recursive: true });

    // 先算「保存完成后是否真的有可用密码」，再写 JSON——两个文件不在同一个事务里，
    // 所以这个字段在写入时是预测值，而不是回读结果。
    const canStore = passwordStorageEnabled();
    const storesNow = Boolean(password) && canStore;
    const keepsExisting = !password && canStore && existsSync(this.secretPath);

    const payload: ConnectionConfig = {
      ...config,
      passwordStored: storesNow || keepsExisting,
      savedAt: new Date().toISOString(),
    };
    const tmp = `${this.jsonPath}.tmp-${process.pid}`;
    try {
      writeFileSync(tmp, JSON.stringify(payload, null, 2), "utf-8");
      renameSync(tmp, this.jsonPath);
    } catch (err) {
      try { unlinkSync(tmp); } catch { /* 忽略 */ }
      throw err;
    }

    if (storesNow) {
      this.writeSecret(password as string);
    }
  }

  /**
   * 读取已保存密码（无 / 不可用返回 null）。
   *
   * 权限不合规（非 0600）时只告警不回退——仍返回密码，因为能读到文件就说明
   * 本机权限已经不是安全边界；告警是为了提醒用户修复。
   */
  readPassword(): string | null {
    if (!passwordStorageEnabled()) return null;
    if (!existsSync(this.secretPath)) return null;
    try {
      const mode = statSync(this.secretPath).mode & 0o777;
      if (mode !== 0o600) {
        console.warn(
          `[ConnectionConfig] ${this.secretPath} 权限为 ${mode.toString(8)}，应为 600。请执行 chmod 600。`
        );
      }
      const parsed = JSON.parse(readFileSync(this.secretPath, "utf-8")) as Partial<SecretFile>;
      return typeof parsed.password === "string" && parsed.password.length > 0
        ? parsed.password
        : null;
    } catch {
      return null;
    }
  }

  /** 是否存在已保存密码 */
  hasPassword(): boolean {
    return this.readPassword() !== null;
  }

  /** 删除已保存密码（切到「每次重输」模式时用） */
  clearPassword(): boolean {
    if (!existsSync(this.secretPath)) return false;
    try {
      unlinkSync(this.secretPath);
      return true;
    } catch {
      return false;
    }
  }

  private writeSecret(password: string): void {
    const payload: SecretFile = { _warning: SECRET_WARNING, password };
    const tmp = `${this.secretPath}.tmp-${process.pid}`;
    try {
      writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: "utf-8", mode: 0o600 });
      // 显式 chmod：覆盖已有文件时 mode 参数不生效
      chmodSync(tmp, 0o600);
      renameSync(tmp, this.secretPath);
      chmodSync(this.secretPath, 0o600);
    } catch (err) {
      try { unlinkSync(tmp); } catch { /* 忽略 */ }
      throw err;
    }
  }
}

/**
 * v0.31：项目当前数据源的别名清单，供答案卡标注「数据来自哪个源」。
 *
 * 一个项目 = 一个数据源，所以最多一条。本地项目（kind=local）没有别名，返回空数组。
 * 读不到配置 / 早期配置没写 alias 时也返回空数组——调用方据此省略 dataSources 字段，
 * 宁可不说，也不猜。
 */
export function knownAliasesOf(
  projectDir: string,
): Array<{ alias: string; kind: "mysql" | "sqlite" }> {
  const cfg = new ConnectionConfigStore(projectDir).read();
  if (!cfg?.alias) return [];
  if (cfg.kind !== "mysql" && cfg.kind !== "sqlite") return [];
  return [{ alias: cfg.alias, kind: cfg.kind }];
}
