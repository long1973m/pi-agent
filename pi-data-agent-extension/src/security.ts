/**
 * Pi Data Agent — P0 安全层
 *
 * 职责：
 * 1. 路径白名单 — 阻止访问允许路径之外的文件
 * 2. SQL 黑名单 — 拦截无条件的危险写操作（DROP/DELETE/TRUNCATE/UPDATE 无 WHERE）
 * 3. 读写确认门控 — 写操作（INSERT/CREATE/UPDATE/DELETE/DROP）需用户确认
 * 4. 远程目标白名单 — ATTACH 远程数据库仅限 dbAllowedHosts（v0.12 M-2，fail-closed）
 * 5. 模型侧 ATTACH/DETACH 拦截 — 远程连接只允许出现在工具实现层（v0.12 M-3）
 * 6. 凭据脱敏 — 错误文本/审计日志中的连接凭据统一遮蔽（v0.12 M-6）
 *
 * 验收标准：
 * - 越界路径 → requiresConfirm
 * - DROP TABLE 无 WHERE → 拦截
 * - 读操作（SELECT）放行
 * - 删改 → 强制确认
 */

import { resolve, normalize, dirname, basename, join } from "node:path";
import { realpathSync } from "node:fs";
import type { SecurityConfig, SecurityCheckResult, SecurityAction } from "./types.js";

/** SQL 操作分类 */
type SqlCategory = "read" | "write" | "dangerous" | "unknown";

/**
 * 确认门三态判定（v0.11 S-1 fail-closed）
 *
 * 过去各工具的确认分支写成 `if (check.action === "confirm" && ctx.ui)`，
 * headless 环境下 ctx.ui 不存在 → 整个分支被跳过 → 写操作静默执行（fail-open）。
 * 所有需要用户确认的操作必须经此函数判定：
 *
 * - autoConfirmWrite=true        → allow（显式配置放行，结果需标记 auto-confirmed）
 * - 有交互 UI                    → confirm（维持原有弹窗行为）
 * - 两者皆无                     → block（拒绝静默执行）
 */
export interface ConfirmGateOptions {
  /** 是否自动确认写操作（config.autoConfirmWrite / PI_DATA_AGENT_AUTO_CONFIRM_WRITE） */
  autoConfirmWrite: boolean;
  /** 当前环境是否存在可用的交互式 UI */
  hasUi: boolean;
}

export type ConfirmGateDecision =
  | { action: "allow"; autoConfirmed: true }
  | { action: "confirm"; confirmMessage: string }
  | { action: "block"; reason: string };

export function resolveConfirmGate(
  confirmMessage: string,
  options: ConfirmGateOptions
): ConfirmGateDecision {
  if (options.autoConfirmWrite) {
    return { action: "allow", autoConfirmed: true };
  }
  if (options.hasUi) {
    return { action: "confirm", confirmMessage };
  }
  return {
    action: "block",
    reason:
      "该操作需要用户确认，但当前环境没有可用的交互界面（headless），已按 fail-closed 原则拒绝。" +
      "如需自动化放行写操作，请显式设置环境变量 PI_DATA_AGENT_AUTO_CONFIRM_WRITE=true。",
  };
}

/**
 * 统计顶层语句数（入参须是 lexSql 产出的 code 骨架：注释/字符串已置空）。
 * 末尾分号不算第二条语句；空输入返回 0。
 */
export function countTopLevelStatements(code: string): number {
  let count = 0;
  let hasContent = false;
  for (const ch of code) {
    if (ch === ";") {
      if (hasContent) {
        count++;
        hasContent = false;
      }
      continue;
    }
    if (!/\s/.test(ch)) hasContent = true;
  }
  if (hasContent) count++;
  return count;
}

/**
 * 破坏性 SQL 判定（autoConfirmWrite 不豁免）。
 * 入参须是 code 骨架，避免字符串里的 'DROP' 误判。
 *
 * 注意：`CREATE OR REPLACE TABLE/VIEW` 刻意不在此列。它覆盖的是 session 里
 * 由工具自己建的表（load_data / transform_data 的产物），不是用户的源文件；
 * 把它算作「破坏性」会让 autoConfirmWrite 这条显式放行通道对建表永远失效
 * （v0.30 实测：load_data 在 autoConfirmWrite=true 下仍然拒绝建表）。
 * 覆盖已有表的风险由 confirm 门承担——它仍是 write 分类，不是静默放行。
 */
export function isDestructiveSql(code: string): boolean {
  const upper = code.toUpperCase();
  if (/\b(?:DROP|TRUNCATE)\b/.test(upper)) return true;
  if (/\bALTER\s+(?:TABLE|DATABASE|SCHEMA|USER|ROLE)\b/.test(upper)) return true;
  if (/\b(?:GRANT|REVOKE)\b/.test(upper)) return true;
  // DELETE/UPDATE 没有 WHERE = 全表影响
  if (/\bDELETE\b/.test(upper) && !/\bWHERE\b/.test(upper)) return true;
  if (/\bUPDATE\b/.test(upper) && !/\bWHERE\b/.test(upper)) return true;
  return false;
}

/**
 * 解析路径的真实位置（跟随符号链接）。
 *
 * - 目标存在 → realpath
 * - 目标不存在（如导出文件尚未创建）→ 逐级向上找到最近存在的父目录，realpath 后再拼回剩余段
 * - 连根目录都无法解析 → 返回 null（调用方按 fail-closed 处理）
 */
export function resolveRealPath(filePath: string): string | null {
  let current = normalize(resolve(filePath));
  const tail: string[] = [];
  while (true) {
    try {
      return normalize(join(realpathSync(current), ...tail));
    } catch {
      const parent = dirname(current);
      if (parent === current) return null;
      tail.unshift(basename(current));
      current = parent;
    }
  }
}

/**
 * SQL 词法扫描结果
 *
 * - code：与原 SQL 等长的「代码骨架」——注释与字符串/标识符内容全部替换为空格，
 *   用于关键词、读写分类、ATTACH 与括号结构判断
 * - literals：真实的字符串字面量（含位置），用于文件路径白名单检查
 */
interface SqlLiteral {
  /** 字面量内容（已还原 '' 转义） */
  value: string;
  /** 在原 SQL 中的起始偏移（含引号） */
  start: number;
  /** 在原 SQL 中的结束偏移（不含尾部引号之后的位置） */
  end: number;
}

/** 带引号的标识符（双引号 / 反引号），含还原后的内容与位置 */
interface SqlIdentifierToken {
  value: string;
  start: number;
  end: number;
}

interface SqlLexResult {
  code: string;
  literals: SqlLiteral[];
  /** 带引号的标识符：`"read_csv"(...)` 这类函数名不能从被 mask 的 code 里消失 */
  quotedIdentifiers: SqlIdentifierToken[];
  /** 无法安全归一化的语法形式（E'...'、dollar-quoted 字符串），命中即 block */
  forbidden: string[];
}

/**
 * 单遍扫描 SQL，同时产出「代码骨架」与字符串字面量。
 *
 * 为什么必须单遍：旧实现先删 `--`/`/* *\/` 注释、再处理字符串，字符串里出现的
 * `'--'` 会被误当作注释起点，把它后面的语句从安全扫描里整段隐藏掉
 * （`SELECT '--'; ATTACH DATABASE ...` 可绕过 ATTACH 拦截）。
 *
 * 骨架保留字符串的起止引号、清空其内容——这样既不会让字面量内容参与关键词判断，
 * 又能让「找函数第一个参数区间」时不会把整个字面量当成空白跳过。
 *
 * 支持的词法单元：
 * - 单引号字符串（'' 转义）
 * - 双引号 / 反引号标识符（内容不参与关键词判断，但作为一等 token 记录）
 * - 行注释 `--` 到行尾、块注释 `/* ... *\/`
 * - Dollar-quoted 字符串 `$tag$ ... $tag$`（记录并标记为 forbidden）
 * - E'...' 前缀转义字符串（记录并标记为 forbidden）
 */
function lexSql(sql: string): SqlLexResult {
  const codeChars = sql.split("");
  const literals: SqlLiteral[] = [];
  const quotedIdentifiers: SqlIdentifierToken[] = [];
  const forbidden: string[] = [];
  const n = sql.length;
  const mask = (from: number, to: number): void => {
    for (let k = Math.max(0, from); k < Math.min(n, to); k++) {
      if (codeChars[k] !== "\n" && codeChars[k] !== "\r") codeChars[k] = " ";
    }
  };
  let i = 0;
  while (i < n) {
    const ch = sql[i];

    // 行注释（此时字符串已在本循环中先被识别，所以字符串内的 -- 不会走到这里）
    if (ch === "-" && sql[i + 1] === "-") {
      const start = i;
      i += 2;
      while (i < n && sql[i] !== "\n" && sql[i] !== "\r") i++;
      mask(start, i);
      continue;
    }

    // 块注释
    if (ch === "/" && sql[i + 1] === "*") {
      const start = i;
      i += 2;
      while (i < n && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
      i = Math.min(n, i + 2);
      mask(start, i);
      continue;
    }

    // 单引号字符串
    if (ch === "'") {
      const start = i;
      i++;
      let value = "";
      let closed = false;
      while (i < n) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            value += "'";
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        value += sql[i];
        i++;
      }
      literals.push({ value, start, end: i });
      // 保留起止引号，只清空内容
      mask(start + 1, closed ? i - 1 : n);
      continue;
    }

    // 双引号 / 反引号标识符：内容同样置空，但保留 token 供函数名识别
    if (ch === '"' || ch === "`") {
      const quote = ch;
      const start = i;
      i++;
      let value = "";
      let closed = false;
      while (i < n) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            value += quote;
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        value += sql[i];
        i++;
      }
      quotedIdentifiers.push({ value, start, end: i });
      // 引号本身保留，内容置空；带引号的函数名由 quotedIdentifiers + 后续 `(` 判断
      mask(start + 1, closed ? i - 1 : n);
      continue;
    }

    // Dollar-quoted 字符串（$tag$ ... $tag$）
    if (ch === "$") {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (m) {
        const delim = m[0];
        const contentStart = i + delim.length;
        const close = sql.indexOf(delim, contentStart);
        if (close !== -1) {
          const end = close + delim.length;
          literals.push({ value: sql.slice(contentStart, close), start: i, end });
          // 整个 dollar-quoted 单元置空（分隔符里的 tag 也不应参与关键词判断）
          mask(i, end);
          i = end;
        } else {
          // 未闭合同样拒绝（fail-closed）
          mask(i, n);
          i = n;
        }
        forbidden.push(
          "SQL 中不允许使用 dollar-quoted 字符串（$$...$$ / $tag$...$tag$），" +
            "该形式可作为文件表引用且无法可靠归一化路径。请改用标准单引号字符串。"
        );
        continue;
      }
    }

    // E'...' 前缀转义字符串：DuckDB 支持，且可直接作为文件表引用；
    // 其 \xNN 等转义无法在词法层还原为真实路径，一律拒绝。
    // 必须确认 E 是独立 token（`LIKE'x'` 这类关键字尾部紧邻引号不应误伤）。
    if (ch === "E" || ch === "e") {
      const prevIsWord = i > 0 && /[A-Za-z0-9_]/.test(sql[i - 1]);
      if (!prevIsWord && sql[i + 1] === "'") {
        forbidden.push(
          "SQL 中不允许使用 E'...' 转义字符串，该形式可作为文件表引用且转义内容无法可靠校验。" +
            "请改用标准单引号字符串。"
        );
      }
    }

    i++;
  }

  return { code: codeChars.join(""), literals, quotedIdentifiers, forbidden };
}

/** 取函数调用的第一个顶层参数区间（不含逗号/右括号） */
function firstArgumentSpan(code: string, openParenIndex: number): { start: number; end: number } {
  let i = openParenIndex + 1;
  while (i < code.length && /\s/.test(code[i])) i++;
  const start = i;
  let depth = 0;
  for (; i < code.length; i++) {
    const c = code[i];
    if (c === "(" || c === "[") depth++;
    else if (c === ")" || c === "]") {
      if (depth === 0) return { start, end: i };
      depth--;
    } else if (c === "," && depth === 0) {
      return { start, end: i };
    }
  }
  return { start, end: code.length };
}

/** 去掉整体包裹的括号：`(('x'))` → `'x'`；`(a) || (b)` 不会被误剥 */
function stripOuterParens(text: string): string {
  let s = text.trim();
  while (s.startsWith("(") && s.endsWith(")")) {
    let depth = 0;
    let wraps = true;
    for (let i = 0; i < s.length; i++) {
      if (s[i] === "(") depth++;
      else if (s[i] === ")") {
        depth--;
        if (depth === 0 && i < s.length - 1) {
          wraps = false;
          break;
        }
      }
    }
    if (!wraps) break;
    s = s.slice(1, -1).trim();
  }
  return s;
}

/** 结束 FROM 子句的关键词 */
const FROM_END_KEYWORDS = new Set([
  "WHERE", "GROUP", "ORDER", "HAVING", "QUALIFY", "LIMIT", "OFFSET",
  "WINDOW", "SAMPLE", "UNION", "EXCEPT", "INTERSECT", "RETURNING",
]);

/** 表函数调用（由 FROM 位置扫描发现） */
interface TableFunctionCall {
  name: string;
  openParen: number;
}

interface TableItemScan {
  literals: SqlLiteral[];
  functions: TableFunctionCall[];
}

/** 已知的文件读取函数（首参必须是纯字面量/字面量列表） */
const FILE_FUNCTION_RE =
  /^(?:READ_[A-Z0-9_]+|(?:[A-Z0-9_]+)_SCAN|GLOB|SNIFF_CSV|PARQUET_[A-Z0-9_]+|ST_READ[A-Z0-9_]*)$/;

/**
 * 非文件类表函数放行名单。
 *
 * 通用表函数检查会对「像路径的参数」做白名单校验，但 UNNEST / json_each 等
 * 接收的是列表或 JSON 文本，`UNNEST(['/etc/hosts'])` 只是遍历字符串，不读文件。
 *
 * 注意：`QUERY_TABLE` 不能放行——DuckDB 对不存在的表名会触发 replacement scan，
 * `query_table('/tmpx.csv')` 等同读文件，必须走通用路径检查。
 */
const NON_FILE_TABLE_FUNCTIONS = new Set([
  "UNNEST", "JSON_EACH", "JSON_TREE", "RANGE", "GENERATE_SERIES",
  "STRING_SPLIT", "FLATTEN",
]);

/**
 * 会触发 DuckDB replacement scan 的表函数：参数既可能是表名，也可能是文件路径。
 * 不能放行，必须按路径参数做白名单检查（见 QUERY_TABLE 的说明）。
 */
const REPLACEMENT_SCAN_FUNCTIONS = new Set(["QUERY_TABLE"]);

/** 数据文件扩展名：query_table 的裸文件名参数命中后按路径检查 */
const DATA_FILE_EXT_RE =
  /\.(?:csv|tsv|txt|parquet|json|jsonl|ndjson|avro|xlsx?|db|duckdb|sqlite3?|gz|zst)$/i;

/**
 * 会改变文件系统解析基准的 DuckDB 设置。
 *
 * `PRAGMA file_search_path='...'` 实测可执行且当前被归为 read（allow），
 * 之后 `read_csv('secret.csv')` 会从白名单外目录解析。模型侧一律拒绝这些设置。
 */
const PROTECTED_SETTINGS = new Set([
  "home_directory",
  "extension_directory",
  "temp_directory",
  "file_search_path",
  "allowed_directories",
  "enable_external_access",
  "lock_configuration",
  "secret_directory",
  "autoinstall_known_extensions",
  "autoload_known_extensions",
  "allow_community_extensions",
  "allow_unsigned_extensions",
]);

/**
 * 本地的文件格式 _SCAN 函数（首参是文件路径）。
 * 其余未知的 `*_SCAN`（例如 mongodb_scan）按远程连接串处理（fail-closed）。
 */
const LOCAL_FILE_SCAN_FUNCTIONS = new Set([
  "PARQUET_SCAN", "CSV_SCAN", "JSON_SCAN", "SQLITE_SCAN",
  "DELTA_SCAN", "ICEBERG_SCAN", "DUCKLAKE_SCAN", "AVRO_SCAN",
]);

/**
 * 远程数据库表函数：`_SCAN` / `_ATTACH` 的首参是连接串，`_QUERY` / `_EXECUTE`
 * 是已 attach 数据库上的远程执行入口，全部只能出现在工具实现层。
 */
const REMOTE_TABLE_FUNCTION_RE =
  /^(POSTGRES|MYSQL|MARIADB|MONGODB|MSSQL|SQLSERVER|ORACLE|CLICKHOUSE|SNOWFLAKE|BIGQUERY|REDIS|MONGO|DB2|TRINO)_(SCAN|ATTACH|QUERY|EXECUTE)[A-Z0-9_]*$/;

/** 远程扫描函数未显式写 port 时的默认端口（仅用于白名单匹配） */
const REMOTE_SCAN_DEFAULT_PORTS: Record<string, number> = {
  POSTGRES: 5432,
  MYSQL: 3306,
  MARIADB: 3306,
  MSSQL: 1433,
  SQLSERVER: 1433,
  ORACLE: 1521,
  CLICKHOUSE: 8123,
  SNOWFLAKE: 443,
  BIGQUERY: 443,
  REDIS: 6379,
  MONGO: 27017,
  MONGODB: 27017,
  DB2: 50000,
  TRINO: 8080,
};

/**
 * 扫描 FROM / JOIN / 逗号表项位置：收集文件简写字面量，以及出现在表项位置的函数调用。
 *
 * DuckDB 允许 `FROM 'file.csv'`、`FROM t, 'file.csv'`、`x JOIN 'file.csv'` 这类
 * 文件简写，只看「紧跟 FROM 的第一个字面量」会漏掉后两种。
 *
 * 用逐层括号栈维护每个深度的 FROM 上下文：遇到 FROM/JOIN 置 expectItem，
 * 遇到表项（标识符/子查询/字面量）消费掉 expectItem，逗号重新置位，
 * WHERE/GROUP BY 等子句关键词结束该层 FROM 上下文。
 */
function scanTableItems(code: string, literals: SqlLiteral[]): TableItemScan {
  const result: TableItemScan = { literals: [], functions: [] };
  const stack: Array<{ inFrom: boolean; expectItem: boolean }> = [
    { inFrom: false, expectItem: false },
  ];
  const len = code.length;
  let i = 0;

  while (i < len) {
    const ch = code[i];
    const ctx = stack[stack.length - 1];

    if (ch === "(") {
      if (ctx.expectItem) ctx.expectItem = false; // 子查询/表函数已消费表项
      stack.push({ inFrom: false, expectItem: false });
      i++;
      continue;
    }
    if (ch === ")") {
      if (stack.length > 1) stack.pop();
      i++;
      continue;
    }
    if (ch === "'") {
      if (ctx.expectItem) {
        const literal = literals.find((item) => item.start === i);
        if (literal) result.literals.push(literal);
      }
      ctx.expectItem = false;
      i++;
      continue;
    }
    if (ch === '"') {
      // 双引号标识符：内容已被置空，跳过引号本身即可
      if (ctx.expectItem) ctx.expectItem = false;
      i++;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i;
      while (j < len && /[A-Za-z0-9_]/.test(code[j])) j++;
      const word = code.slice(i, j).toUpperCase();
      if (word === "FROM" || word === "JOIN") {
        ctx.inFrom = true;
        ctx.expectItem = true;
      } else if (FROM_END_KEYWORDS.has(word)) {
        ctx.inFrom = false;
        ctx.expectItem = false;
      } else if (ctx.expectItem) {
        ctx.expectItem = false; // 标识符表名已消费
        // 是否紧跟 `(`（允许 schema 限定：main.read_csv(...)）
        let k = j;
        while (true) {
          let t = k;
          while (t < len && /\s/.test(code[t])) t++;
          if (code[t] === ".") {
            t++;
            while (t < len && /\s/.test(code[t])) t++;
            let u = t;
            while (u < len && /[A-Za-z0-9_]/.test(code[u])) u++;
            if (u > t) {
              k = u;
              continue;
            }
          }
          k = t;
          break;
        }
        if (code[k] === "(") {
          const qualified = code.slice(i, k).trim();
          result.functions.push({
            name: qualified.split(".").pop()!.trim().toUpperCase(),
            openParen: k,
          });
        }
      }
      i = j;
      continue;
    }
    if (ch === ",") {
      if (ctx.inFrom) ctx.expectItem = true;
      i++;
      continue;
    }
    i++;
  }
  return result;
}

/** 是否像远程 URL（httpfs 等扩展会真的发起网络读取） */
function isRemoteUrl(value: string): boolean {
  return /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(value.trim());
}

/** 通用表函数的路径参数：只对绝对路径 / 含 .. / URL 做检查（避免误伤 json_each 等） */
function looksLikePathArg(value: string): boolean {
  const v = value.trim();
  if (!v) return false;
  return v.startsWith("/") || v.startsWith("~") || v.includes("..") || isRemoteUrl(v);
}

/**
 * 校验一段 SQL 能否安全地作为子查询被包裹（`SELECT * FROM (${sql}) ...`）。
 *
 * 返回 null 表示安全；否则返回拒绝原因。
 *
 * 背景：export_result / 看板卡片会把用户 SQL 拼进 `COPY (...)` 或 `SELECT * FROM (...)`。
 * 形如 `SELECT 1) TO '/tmp/x' (FORMAT CSV); --` 的输入能闭合外层括号并注入第二条语句，
 * 且因为它以 SELECT 开头，只读分类检查会放行。这里在拼接前统一做结构校验：
 * - 字符串字面量/注释之外不允许出现 `;`（多语句）
 * - 括号必须配平且不出现提前闭合
 */
export function validateWrappableSql(sql: string): string | null {
  const { code } = lexSql(sql);
  const skeleton = code.trim().replace(/;\s*$/, "");

  if (skeleton.includes(";")) {
    return "SQL 中包含多条语句（;），不能作为子查询使用";
  }

  let depth = 0;
  for (const ch of skeleton) {
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth < 0) return "SQL 括号提前闭合，疑似注入";
    }
  }
  if (depth !== 0) return "SQL 括号不匹配，疑似注入";
  return null;
}

/**
 * v0.32 CT-2：暴露「代码骨架」给需要做结构判断的调用方（下钻改写）。
 *
 * 返回的字符串里，字符串字面量与注释内容已被置空，但保留引号位置与长度。
 * 这是 `lexSql` 的只读投影：调用方只能拿来做关键词/括号判断，不能拿来执行。
 */
export function sqlCodeSkeleton(sql: string): string {
  return lexSql(sql).code;
}

// ==========================================================================
// 凭据脱敏（v0.12 M-6）
// ==========================================================================

/**
 * 遮蔽文本中的连接凭据（v0.12 M-6）
 *
 * 覆盖四类模式：
 * 1. password=... / password: ... / PASSWORD '...'（含连接串与 CREATE SECRET 片段）
 * 2. PWD ...（MySQL 环境变量风格）
 * 3. IDENTIFIED BY ...（MySQL 账号语句）
 * 4. pwd=...（DuckDB sqlite/mysql attach 连接串参数）
 *
 * 用于工具返回文本与审计日志落盘前兜底；凭据永远只应进 temporary secret，
 * 本函数是错误信息携带凭据时的最后一道防线。
 */
export function redactCredentials(text: string): string {
  if (!text) return text;
  return text
    // password=xxx / password: xxx / PASSWORD 'xxx'（值含引号串或裸 token）
    .replace(
      /(password\s*[=:]\s*)('(?:[^']|'')*'|"(?:[^"]|"")*"|[^\s,;)\]]+)/gi,
      "$1***"
    )
    // PASSWORD 'xxx'（CREATE SECRET 等无 =/: 的写法）
    .replace(/\b(PASSWORD\s*)('(?:[^']|'')*'|"(?:[^"]|"")*")/gi, "$1***")
    // PWD xxx（env 风格）
    .replace(/\b(PWD\s+)([^\s,;)\]]+)/gi, "$1***")
    // IDENTIFIED BY xxx
    .replace(
      /\b(identified\s+by\s+)('(?:[^']|'')*'|"(?:[^"]|"")*"|[^\s,;)\]]+)/gi,
      "$1***"
    );
}

/** 安全层检查器 */
export class SecurityChecker {
  private config: SecurityConfig;

  constructor(config: SecurityConfig) {
    this.config = config;
  }

  /** 更新配置（热更新） */
  updateConfig(config: SecurityConfig): void {
    this.config = config;
  }

  /** v0.12 M-1: 远程查询超时毫秒（connect_database 传给 attachRemote 用） */
  get dbQueryTimeoutMs(): number {
    return this.config.dbQueryTimeoutMs;
  }

  /** v0.14 RM-1: 单次远程表物化行数硬熔断（materialize_remote_table 熔断判定用） */
  get dbMaxMaterializeRows(): number {
    return this.config.dbMaxMaterializeRows;
  }

  // ==========================================================================
  // 路径检查
  // ==========================================================================

  /**
   * 检查文件路径是否在允许的白名单内
   *
   * 逻辑：
   * 1. 解析为绝对路径并规范化（消除 .. 和 .）
   * 2. 跟随符号链接取真实路径（白名单内的软链不能指向白名单外）
   * 3. 真实路径与白名单（含白名单目录自身的真实路径）比较
   * 4. blockOutOfBoundsPath=true 时直接拦截，否则要求确认
   *
   * 无法解析真实路径时按 fail-closed 处理（block），避免绕过。
   */
  checkPath(filePath: string): SecurityCheckResult {
    // 相对路径必须与 DuckDB / Node fs 的实际语义一致：按进程 cwd 解析。
    // 不能用 dbPath 所在目录（home_directory 只影响 ~ 与扩展目录，不影响相对文件路径），
    // 否则 `../x` 会出现「校验在内、实际在外」的错位。
    const absPath = normalize(resolve(filePath));
    const realPath = resolveRealPath(absPath);

    const allowedVariants = new Set<string>();
    for (const p of this.config.allowedPaths) {
      allowedVariants.add(normalize(resolve(p)));
      const real = resolveRealPath(p);
      if (real) allowedVariants.add(real);
    }
    const matches = (target: string) =>
      [...allowedVariants].some((allowed) => target === allowed || target.startsWith(allowed + "/"));

    const isAllowed = matches(absPath) && (realPath !== null && matches(realPath));

    if (isAllowed) {
      return { action: "allow" };
    }

    const shownPath = realPath ?? absPath;
    if (this.config.blockOutOfBoundsPath) {
      return {
        action: "block",
        reason: `Path "${shownPath}" is outside allowed directories: ${[...allowedVariants].join(", ")}`,
      };
    }

    return {
      action: "confirm",
      confirmMessage: `File "${shownPath}" is outside the project directory. Allow access?`,
    };
  }

  /** 快捷方法：判断路径是否安全 */
  isPathSafe(filePath: string): boolean {
    return this.checkPath(filePath).action === "allow";
  }

  // ==========================================================================
  // 远程目标白名单（v0.12 M-2）
  // ==========================================================================

  /**
   * 检查远程数据库连接目标是否在 dbAllowedHosts 白名单内
   *
   * 语义（fail-closed，无 confirm 态——远程连接没有"顺手确认"的合理性）：
   * - 白名单空 → 一律 block（默认配置拒绝一切远程连接，现有纯本地用户行为零变化）
   * - 条目含 :port → host 与 port 必须同时命中
   * - 条目仅 host → 任意端口命中
   * - host 大小写不敏感；localhost 与 127.0.0.1 不视为等价（写哪条算哪条，避免隐式扩权）
   *
   * 独立入口、不塞进 checkSql：与 SQL 读写分类是两个正交的关注点。
   */
  checkRemoteTarget(host: string, port: number): SecurityCheckResult {
    const whitelist = this.config.dbAllowedHosts ?? [];
    const normalizedHost = String(host ?? "").trim().toLowerCase();

    if (normalizedHost.length === 0) {
      return {
        action: "block",
        reason: "远程目标 host 为空，已拒绝连接。",
      };
    }

    for (const entry of whitelist) {
      const e = String(entry ?? "").trim().toLowerCase();
      if (e.length === 0) continue;
      const colonIdx = e.lastIndexOf(":");
      const hasPort = colonIdx > 0 && /^\d+$/.test(e.slice(colonIdx + 1));
      if (hasPort) {
        const entryHost = e.slice(0, colonIdx);
        const entryPort = parseInt(e.slice(colonIdx + 1), 10);
        if (entryHost === normalizedHost && entryPort === port) {
          return { action: "allow" };
        }
      } else if (e === normalizedHost) {
        return { action: "allow" };
      }
    }

    const shown =
      whitelist.length > 0
        ? whitelist.join(", ")
        : "（当前为空，即拒绝一切远程连接）";
    return {
      action: "block",
      reason:
        `Remote target "${host}:${port}" is not in the allowed database hosts whitelist. ` +
        `Current whitelist: ${shown}. ` +
        `To allow this target, set env PI_DATA_AGENT_DB_ALLOWED_HOSTS (semicolon-separated, ` +
        `e.g. "db.internal:3306;10.0.0.5") or add "dbAllowedHosts" in .pi-data-agent/config.json.`,
    };
  }

  // ==========================================================================
  // SQL 检查
  // ==========================================================================

  /**
   * 检查 SQL 语句的安全性
   *
   * 四层检查：
   * 1. 黑名单正则 — 无条件的危险操作直接拦截
   * 2. 文件路径白名单 — table function / COPY TO / FROM 'file' 中的路径必须在白名单内
   *    （v0.11 S-2：实测 @duckdb/node-api 1.5.x 的 SET allowed_directories 不生效，
   *     read_csv('/any/path') 可绕过工具参数层的路径检查，故在 SQL 层补齐）
   * 3. 操作分类 — 区分读/写/危险（字符串字面量已剥离，避免 'DROP TABLE x' 这类误报）
   * 4. 写操作确认 — 非只读操作需用户确认（经 resolveConfirmGate 判定）
   */
  checkSql(sql: string): SecurityCheckResult {
    const normalized = sql.trim();

    // 1. 黑名单正则检查
    for (const pattern of this.config.dangerousSqlPatterns) {
      if (pattern.test(normalized)) {
        return {
          action: "block",
          reason: `Dangerous SQL pattern matched: "${normalized.slice(0, 80)}..."`,
          matchedPattern: pattern.source,
        };
      }
    }

    // 1.5 ATTACH/DETACH 拦截（v0.12 M-3）
    //
    // READ_ONLY 只是客户端约束——模型可自行发起不带 READ_ONLY 的 ATTACH 绕过。
    // 设计定死：ATTACH 只允许出现在工具实现层（engine.exec 直达，不经 checkSql），
    // 模型侧任何 ATTACH/DETACH 一律 block。
    // 位置刻意先于 autoConfirmWrite 判定（下方 dangerous/write 分支）：
    // dangerous 级的 ATTACH 不受自动确认豁免。
    const attachReason = this.findAttachViolation(normalized);
    if (attachReason) {
      return {
        action: "block",
        reason: attachReason,
        matchedPattern: "\\bATTACH\\b|\\bDETACH\\b",
      };
    }

    // 1.6 多语句拒绝（v0.21 P0-6）
    //
    // 模型侧 SQL 只允许单条语句。多语句会让「第一条只读、第二条写」绕过
    // 分类与确认门，也让外层包装（COPY (${sql})）产生注入面。
    // 放在 ATTACH 之后：多语句夹带 ATTACH 时优先给出更具体的 ATTACH 原因。
    const { code: sqlCode } = lexSql(normalized);
    if (countTopLevelStatements(sqlCode) > 1) {
      return {
        action: "block",
        reason: "Multiple SQL statements are not allowed. Submit one statement per call.",
        matchedPattern: "multiple_statements",
      };
    }

    // 2. SQL 内嵌文件路径白名单检查
    const pathViolation = this.findSqlPathViolation(normalized);
    if (pathViolation) {
      return {
        action: "block",
        reason: pathViolation,
      };
    }

    // 3. 操作分类
    const category = this.classifySql(normalized);

    // 4. 读操作直接放行
    if (category === "read") {
      return { action: "allow" };
    }

    // 危险/写操作需确认
    if (category === "dangerous" || category === "write") {
      if (this.config.autoConfirmWrite) {
        // v0.21 P0-6：autoConfirmWrite 只放行非破坏性 DML；
        // DROP/TRUNCATE/ALTER/DELETE·UPDATE without WHERE 即使自动确认也拒绝。
        if (isDestructiveSql(sqlCode)) {
          return {
            action: "block",
            reason:
              "Destructive SQL is blocked even with autoConfirmWrite " +
              "(DROP / TRUNCATE / ALTER / DELETE or UPDATE without WHERE). " +
              "Use transform_data with an explicit predicate.",
            matchedPattern: "destructive_sql_no_auto_confirm",
          };
        }
        return { action: "allow" };
      }
      return {
        action: "confirm",
        confirmMessage: `This SQL will modify data: "${normalized.slice(0, 80)}${normalized.length > 80 ? "..." : ""}". Proceed?`,
      };
    }

    // 未知操作，保守处理：要求确认
    return {
      action: "confirm",
      confirmMessage: `Unable to classify SQL safety: "${normalized.slice(0, 80)}${normalized.length > 80 ? "..." : ""}". Proceed?`,
    };
  }

  /** 判断 SQL 是否为只读查询 */
  isReadOnly(sql: string): boolean {
    return this.classifySql(sql.trim()) === "read";
  }

  /**
   * 提取 SQL 中内嵌的文件路径并逐个过白名单（v0.11 S-2）
   *
   * 覆盖三类向量：
   * - table function：read_csv / read_csv_auto / read_parquet / read_json* / read_text / glob / sniff_csv / parquet_scan 等
   * - COPY ... TO 'path'（写文件）
   * - FROM 'path'（DuckDB 的文件读取简写）
   *
   * 返回第一条违规的原因描述；全部合规返回 null。
   */
  private findSqlPathViolation(sql: string): string | null {
    const { code, literals, quotedIdentifiers, forbidden } = lexSql(sql);

    // 0) 无法可靠归一化的语法形式（E'...'、dollar-quoted）直接拒绝（fail-closed）
    if (forbidden.length > 0) return forbidden[0];

    const check = (value: string): string | null => {
      const trimmed = value.trim();
      if (trimmed.length === 0) return null;
      if (isRemoteUrl(trimmed)) {
        return `SQL 中不允许使用远程 URL 读取文件：${trimmed}`;
      }
      // DuckDB 按 home_directory 展开 ~，与 checkPath 的进程 cwd 基准不一致，直接拒绝
      if (trimmed.startsWith("~")) {
        return `SQL 中不允许使用 ~ 路径（DuckDB 会按 home_directory 展开，与白名单基准不一致）：${trimmed}`;
      }
      const result = this.checkPath(trimmed);
      return result.action === "block"
        ? `SQL 中的文件路径越界：${trimmed}。${result.reason ?? ""}`
        : null;
    };

    const checkFunctionArgs = (name: string, openParen: number, strict: boolean): string | null => {
      const span = firstArgumentSpan(code, openParen);
      const inArg = literals.filter((lit) => lit.start >= span.start && lit.start < span.end);

      if (strict) {
        const normalized = stripOuterParens(code.slice(span.start, span.end).trim());
        const isSingleLiteral = /^'\s*'$/.test(normalized);
        const isLiteralList = /^\[\s*(?:'\s*'(?:\s*,\s*'\s*')*\s*)?\]$/.test(normalized);
        if (!isSingleLiteral && !isLiteralList) {
          return (
            `文件函数 ${name} 的参数必须是单个字符串字面量或字符串字面量列表（检测到表达式）：` +
            `${normalized.slice(0, 100) || "（空参数）"}`
          );
        }
        for (const lit of inArg) {
          const violation = check(lit.value);
          if (violation) return violation;
        }
        return null;
      }

      // 通用表函数：只检查像路径的参数，避免误伤 json_each/generate_series 等
      for (const lit of inArg) {
        if (!looksLikePathArg(lit.value)) continue;
        const violation = check(lit.value);
        if (violation) return violation;
      }
      return null;
    };

    /** 是否是按其特殊性需要单独处理的函数名（远程 / 文件 / attach） */
    const isSensitiveFunction = (name: string): boolean =>
      FILE_FUNCTION_RE.test(name) ||
      REMOTE_TABLE_FUNCTION_RE.test(name) ||
      REPLACEMENT_SCAN_FUNCTIONS.has(name) ||
      name.endsWith("_ATTACH") ||
      name.endsWith("_SCAN");

    /**
     * 远程 `_SCAN` / `_ATTACH`：首参连接串必须通过 dbAllowedHosts（fail-closed）。
     * `_QUERY` / `_EXECUTE` 是已 attach 数据库上的远程执行入口，模型侧直接拒绝。
     */
    const checkRemoteFunction = (name: string, openParen: number): string | null => {
      const kindMatch = /^(?:.*?)_(SCAN|ATTACH|QUERY|EXECUTE)([A-Z0-9_]*)$/.exec(name);
      if (!kindMatch) return null;
      const kind = kindMatch[1];

      if (kind === "QUERY" || kind === "EXECUTE") {
        return (
          `远程执行函数 ${name} 不允许出现在模型侧 SQL 中。` +
          "远程查询/写入必须通过 connect_database 与 server-side SQL，而不是表函数。"
        );
      }

      const span = firstArgumentSpan(code, openParen);
      const first = literals.find((lit) => lit.start >= span.start && lit.start < span.end);
      if (!first) {
        return `远程表函数 ${name} 必须在首参提供连接串（host/port），无法确定目标时已拒绝。`;
      }

      // 连接串必须是单个字面量：`concat('host=db.internal',' host=evil')`
      // 这类表达式拼接会绕过后面的 host 解析
      const firstArgCode = stripOuterParens(code.slice(span.start, span.end).trim());
      if (!/^'\s*'$/.test(firstArgCode)) {
        return (
          `远程表函数 ${name} 的连接串必须是单个字符串字面量（检测到表达式）：` +
          `${firstArgCode.slice(0, 100) || "（空参数）"}`
        );
      }

      const value = first.value;
      // 目标相关参数无法可靠归一化：直接拒绝
      if (/(?:^|[;\s])(?:hostaddr|service|servicefile)\s*=/i.test(value)) {
        return (
          `远程表函数 ${name} 的连接串包含 hostaddr/service 等无法校验目标参数，已拒绝：${value}`
        );
      }

      const hosts = [...value.matchAll(/(?:^|[;\s])(?:host|hostname|server)\s*=\s*['"]?([^'";\s]+)/gi)]
        .map((m) => m[1]);
      if (hosts.length === 0) {
        return `远程表函数 ${name} 的首参不是带 host 的连接串，无法验证目标，已拒绝：${value}`;
      }
      const uniqueHosts = new Set(hosts.map((h) => h.toLowerCase()));
      if (uniqueHosts.size > 1) {
        return `远程表函数 ${name} 的连接串包含多个不同的 host，无法验证目标，已拒绝：${value}`;
      }

      const ports = [...value.matchAll(/(?:^|[;\s])port\s*=\s*['"]?(\d+)/gi)].map((m) => Number(m[1]));
      if (ports.length > 1 && new Set(ports).size > 1) {
        return `远程表函数 ${name} 的连接串包含多个不同的 port，无法验证目标，已拒绝：${value}`;
      }
      const prefix = name.split("_")[0] ?? "";
      const port = ports[0] ?? (REMOTE_SCAN_DEFAULT_PORTS[prefix] ?? 0);

      const host = hosts[0];
      const result = this.checkRemoteTarget(host, port);
      return result.action === "block"
        ? `远程表函数 ${name} 的连接目标未授权：${host}:${port}。${result.reason ?? ""}`
        : null;
    };

    /**
     * replacement scan 函数（query_table）：参数必须是单个字面量。
     * 表达式可用 chr()/concat() 拼出路径而逃过「像路径」的启发式判断。
     * 参数是普通表名时放行；像路径或数据文件扩展名时按白名单检查。
     */
    const checkReplacementScan = (name: string, openParen: number): string | null => {
      const span = firstArgumentSpan(code, openParen);
      const argCode = stripOuterParens(code.slice(span.start, span.end).trim());
      if (!/^'\s*'$/.test(argCode)) {
        return (
          `replacement scan 函数 ${name} 的参数必须是单个字符串字面量（检测到表达式）：` +
          `${argCode.slice(0, 100) || "（空参数）"}`
        );
      }
      const lit = literals.find((item) => item.start >= span.start && item.start < span.end);
      if (!lit) return null;
      const value = lit.value.trim();
      if (!looksLikePathArg(value) && !DATA_FILE_EXT_RE.test(value)) return null;
      return check(value);
    };

    /** 对一组函数调用按名称分流：远程连接串 / 本地文件函数严格参数 / 其他通用路径检查 */
    const checkFunction = (name: string, openParen: number): string | null => {
      const isRemote =
        REMOTE_TABLE_FUNCTION_RE.test(name) ||
        (name.endsWith("_SCAN") && !LOCAL_FILE_SCAN_FUNCTIONS.has(name));
      if (isRemote) return checkRemoteFunction(name, openParen);
      // 任何 *_ATTACH 表函数都是连接层能力（含 sqlite_attach 等），模型侧一律拒绝
      if (name.endsWith("_ATTACH")) {
        return `ATTACH 类表函数 ${name} 不允许出现在模型侧 SQL 中，请使用 connect_database 工具。`;
      }
      // replacement scan 函数：参数既可能是表名也可能是文件路径
      if (REPLACEMENT_SCAN_FUNCTIONS.has(name)) return checkReplacementScan(name, openParen);
      if (FILE_FUNCTION_RE.test(name)) return checkFunctionArgs(name, openParen, true);
      if (NON_FILE_TABLE_FUNCTIONS.has(name)) return null;
      return checkFunctionArgs(name, openParen, false);
    };

    // 1) 敏感函数：按名字扫描整条语句（覆盖 FROM (read_text(...)) 这类括号包裹形态）
    const funcPattern = /\b([A-Za-z_][A-Za-z0-9_.]*)\s*\(/gi;
    let fm: RegExpExecArray | null;
    while ((fm = funcPattern.exec(code)) !== null) {
      const name = fm[1].split(".").pop()!.toUpperCase();
      if (!isSensitiveFunction(name)) continue;
      const openParen = fm.index + fm[0].lastIndexOf("(");
      const violation = checkFunction(name, openParen);
      if (violation) return violation;
    }

    // 1.5) 带引号函数名：`"read_csv"('../x')` 的内容被 mask，正则看不到，
    //      从 quotedIdentifiers token 流里识别「后面紧跟 (」的标识符并同样检查
    for (const ident of quotedIdentifiers) {
      let p = ident.end;
      while (p < code.length && /\s/.test(code[p])) p++;
      if (code[p] !== "(") continue;
      const name = (ident.value.split(".").pop() ?? "").trim().toUpperCase();
      if (!name) continue;
      const violation = checkFunction(name, p);
      if (violation) return violation;
    }

    // 2) FROM / JOIN / 逗号表项位置：文件简写字面量 + 任意未列出文件函数的路径参数
    const scan = scanTableItems(code, literals);
    for (const fn of scan.functions) {
      if (isSensitiveFunction(fn.name)) continue; // 已在第 1 步检查
      if (NON_FILE_TABLE_FUNCTIONS.has(fn.name)) continue;
      const violation = checkFunctionArgs(fn.name, fn.openParen, false);
      if (violation) return violation;
    }
    for (const lit of scan.literals) {
      const violation = check(lit.value);
      if (violation) return violation;
    }

    /**
     * 校验「关键字 + 目标」形式（COPY TO / EXPORT DATABASE / IMPORT DATABASE）。
     * 目标必须是单个字符串字面量：实测 DuckDB 接受 `TO ('/a' || 'b.csv')` 与
     * `TO (chr(47) || 'tmp/x.csv')`，表达式拼接可绕过路径白名单。
     */
    const checkLiteralTarget = (label: string, after: number): string | null => {
      const lit = literals.find((item) => item.start >= after);
      if (!lit) return `${label} 的目标必须是字符串字面量。`;
      const between = code.slice(after, lit.start);
      if (!/^[\s(]*$/.test(between)) {
        return `${label} 的目标必须是单个字符串字面量（检测到表达式）。`;
      }
      let q = lit.end;
      while (q < code.length && /\s/.test(code[q])) q++;
      const next = code[q];
      if (q < code.length && next !== "(" && next !== ")" && next !== ";") {
        return `${label} 的目标必须是单个字符串字面量（检测到表达式）。`;
      }
      return check(lit.value);
    };

    // 3) COPY ... TO 'path'：TO 只在顶层括号深度匹配，避免把子查询里的列名当 TO
    const copyPattern = /\bCOPY\b/gi;
    let cm: RegExpExecArray | null;
    while ((cm = copyPattern.exec(code)) !== null) {
      let depth = 0;
      let k = cm.index + cm[0].length;
      let toEnd = -1;
      while (k < code.length) {
        const c = code[k];
        if (c === "(") depth++;
        else if (c === ")") {
          if (depth === 0) break;
          depth--;
        } else if (depth === 0 && c === ";") {
          break;
        } else if (depth === 0 && /[A-Za-z_]/.test(c)) {
          let j = k;
          while (j < code.length && /[A-Za-z0-9_]/.test(code[j])) j++;
          if (code.slice(k, j).toUpperCase() === "TO") {
            toEnd = j;
            break;
          }
          k = j;
          continue;
        }
        k++;
      }
      if (toEnd < 0) continue;
      const violation = checkLiteralTarget("COPY TO", toEnd);
      if (violation) return violation;
    }

    // 4) EXPORT / IMPORT DATABASE 'path'（不是 COPY，必须单独检查目录路径）
    const exportImportPattern = /\b(?:EXPORT|IMPORT)\s+DATABASE\b/gi;
    let em: RegExpExecArray | null;
    while ((em = exportImportPattern.exec(code)) !== null) {
      const after = em.index + em[0].length;
      const violation = checkLiteralTarget("EXPORT/IMPORT DATABASE", after);
      if (violation) return violation;
    }

    return null;
  }

  /**
   * 检测语句中的 ATTACH/DETACH（v0.12 M-3）
   *
   * 与 classifySql 相同的清洗策略：先剥离注释（注释里出现的 ATTACH 不会执行，不误报），
   * 再剥离字符串字面量与双引号标识符（避免 'please attach this' 类字面量误报），
   * 然后在剩余骨架上匹配 ATTACH/DETACH 关键词——多行语句同样命中。
   */
  private findAttachViolation(sql: string): string | null {
    // code 已由单遍扫描产出：注释被替换为空格，字符串/标识符内容置空，
    // 因此字符串里的 '--' 不会把后面的 ATTACH 隐藏掉，注释里的 ATTACH 也不会误报。
    const { code, quotedIdentifiers } = lexSql(sql);
    if (/\bATTACH\b/i.test(code) || /\bDETACH\b/i.test(code)) {
      return (
        "ATTACH/DETACH is not allowed in model-issued SQL. " +
        "Remote/local database connections must go through the connect_database tool " +
        "(ATTACH at the tool implementation layer only, enforced READ_ONLY there)."
      );
    }
    // INSTALL/LOAD 会从网络拉取/加载扩展，属于工具实现层能力，模型侧一律 block。
    // 只看语句开头，避免把名为 load 的列/表误伤。
    if (code.split(";").some((statement) => /^\s*(?:INSTALL|LOAD)\b/i.test(statement))) {
      return "INSTALL/LOAD is not allowed in model-issued SQL.";
    }
    // CREATE SECRET 会写入远程凭据（S3/HTTP/数据库），属于工具实现层能力；
    // 模型侧创建后可被其它远程函数复用，一律 block。
    if (/\bCREATE\s+SECRET\b/i.test(code)) {
      return "CREATE SECRET is not allowed in model-issued SQL.";
    }

    // SET / PRAGMA 会修改文件系统解析基准（如 file_search_path / home_directory），
    // 之后相对路径会从白名单外解析。带引号的设置名（"file_search_path"）同样要识别，
    // 不能只依赖被 mask 的 code 骨架。
    const settingToken = (pos: number): string => {
      if (code[pos] === '"' || code[pos] === "`") {
        const token = quotedIdentifiers.find((item) => item.start === pos);
        return (token?.value ?? "").trim().toLowerCase();
      }
      let j = pos;
      while (j < code.length && /[A-Za-z0-9_]/.test(code[j])) j++;
      return code.slice(pos, j).trim().toLowerCase();
    };
    const settingPattern = /\b(?:SET|PRAGMA)\b/gi;
    let sm: RegExpExecArray | null;
    while ((sm = settingPattern.exec(code)) !== null) {
      let p = sm.index + sm[0].length;
      while (p < code.length && /\s/.test(code[p])) p++;
      const scope = /^(?:GLOBAL|LOCAL|SESSION)\b/i.exec(code.slice(p));
      if (scope) {
        p += scope[0].length;
        while (p < code.length && /\s/.test(code[p])) p++;
      }
      const name = settingToken(p);
      if (PROTECTED_SETTINGS.has(name)) {
        return (
          `SET/PRAGMA ${name} is not allowed in model-issued SQL. ` +
          "它会让后续相对路径按白名单外的目录解析，文件访问必须使用绝对路径且经安全层校验。"
        );
      }
    }
    return null;
  }

  /** 分类 SQL 操作类型，支持多行和带注释的SQL */
  private classifySql(sql: string): SqlCategory {
    // code：注释与字符串/标识符内容已置空，关键词不会藏在字符串或注释里
    const upper = lexSql(sql).code.toUpperCase().trim();

    // 危险操作（无条件删改，优先检测）
    const dangerousPatterns = [
      /\bDROP\s+/i,
      /\bTRUNCATE\s+/i,
      /\bGRANT\s+/i,
      /\bREVOKE\s+/i,
      /\bEXEC(UTE)?\s+/i,
      /\bALTER\s+USER\s+/i,
    ];
    for (const pattern of dangerousPatterns) {
      if (pattern.test(upper)) {
        return "dangerous";
      }
    }

    // 写操作（需要用户确认）
    const writePatterns = [
      /\bINSERT\s+/i,
      /\bUPDATE\s+/i,
      /\bDELETE\s+/i,
      /\bDROP\s+/i,
      /\bTRUNCATE\s+/i,
      /\bALTER\s+(TABLE|DATABASE|SCHEMA)\s+/i,
      // v0.30：`CREATE OR REPLACE ...` 此前匹配不上 CREATE+表类型，落到 unknown，
      // 于是「覆盖已有表」被当成无法归类、每次都要确认，且 autoConfirmWrite 也放不出去。
      /\bCREATE\s+(?:OR\s+REPLACE\s+|TEMP(?:ORARY)?\s+)?(TABLE|VIEW|INDEX|SCHEMA|DATABASE|TABLE\s+IF\s+NOT\s+EXISTS)\s+/i,
      /\bCOPY\s+/i,
      /\bEXPORT\s+DATABASE\b/i,
      /\bIMPORT\s+DATABASE\b/i,
    ];
    for (const pattern of writePatterns) {
      if (pattern.test(upper)) {
        return "write";
      }
    }

    // 读操作
    const readPatterns = [
      /^\s*SELECT\s+/,
      /^\s*DESCRIBE\s+/,
      /^\s*SHOW\s+/,
      /^\s*EXPLAIN\s+/,
      /^\s*PRAGMA\s+/,
      /^\s*WITH\s+.*\s+SELECT\s+/s,
    ];
    if (readPatterns.some((p) => p.test(upper))) {
      return "read";
    }

    return "unknown";
  }

  // ==========================================================================
  // 批量检查（用于工具执行前）
  // ==========================================================================

  /**
   * 综合检查：路径 + SQL
   *
   * 用于 load_data / query_data / transform_data 等工具执行前。
   * 先检查路径，再检查 SQL，取最严格的 action。
   */
  checkOperation(params: {
    filePath?: string;
    sql?: string;
  }): SecurityCheckResult {
    const results: SecurityCheckResult[] = [];

    if (params.filePath) {
      results.push(this.checkPath(params.filePath));
    }
    if (params.sql) {
      results.push(this.checkSql(params.sql));
    }

    // 取最严格的 action: block > confirm > allow
    const priority: Record<SecurityAction, number> = { block: 3, confirm: 2, allow: 1 };
    results.sort((a, b) => priority[b.action] - priority[a.action]);

    const strictest = results[0];
    if (!strictest || strictest.action === "allow") {
      return { action: "allow" };
    }

    // 合并原因信息
    const reasons = results
      .filter((r) => r.reason)
      .map((r) => r.reason)
      .join("; ");
    const messages = results
      .filter((r) => r.confirmMessage)
      .map((r) => r.confirmMessage)
      .join("\n");

    return {
      action: strictest.action,
      reason: reasons || strictest.reason,
      confirmMessage: messages || strictest.confirmMessage,
      matchedPattern: strictest.matchedPattern,
    };
  }

  /**
   * 建表检查（load_data 等「工具自建表」专用，v0.30）
   *
   * 为什么需要单独的入口：`CREATE OR REPLACE TABLE <t> AS SELECT ... FROM read_csv(...)`
   * 是工具把用户白名单内的文件读进扩展自己的 session.duckdb，既不写源文件，
   * 也不碰用户数据库。它走通用的「写操作 → 用户确认」链条时，在 headless
   * （`pi -p` / `opensd` 等）下必然卡住：pi 的 ctx.ui 是个 no-op 对象，
   * `confirm()` 恒返回 false，于是每次加载都被取消（v0.30 评测实测 9/9 取消）。
   *
   * 这里保留两道真边界，去掉的只是「交互确认」：
   * 1. 源文件必须在路径白名单内（越界按配置 block / confirm）
   * 2. 建表体必须是纯查询：DROP / TRUNCATE / ALTER / INSERT / UPDATE / DELETE /
   *    COPY / ATTACH / CREATE 一律拒绝
   * 另外仍执行 SQL 内嵌路径白名单检查（read_csv('...') 里的路径）。
   */
  checkTableBuild(params: { filePath?: string; sql: string }): SecurityCheckResult {
    // 1) 源文件路径
    if (params.filePath) {
      const pathCheck = this.checkPath(params.filePath);
      if (pathCheck.action !== "allow") return pathCheck;
    }

    const normalized = params.sql.trim();
    const { code, forbidden } = lexSql(normalized);
    if (forbidden.length > 0) {
      return { action: "block", reason: forbidden[0] };
    }
    if (countTopLevelStatements(code) > 1) {
      return {
        action: "block",
        reason: "Multiple SQL statements are not allowed. Submit one statement per call.",
        matchedPattern: "multiple_statements",
      };
    }

    // 2) 只接受 `<前缀> CREATE [OR REPLACE] TABLE <标识符> AS <查询>` 这一形态。
    //    code 骨架里标识符内容已置空（保留引号），所以 `"[^"]*"` 能匹配带引号的表名。
    const prefix = /^\s*CREATE\s+(?:OR\s+REPLACE\s+)?TABLE\s+(?:"[^"]*"|[A-Za-z_][\w$]*)\s+AS\s+/i.exec(code);
    if (!prefix) {
      return {
        action: "block",
        reason:
          "load_data 只能执行建表语句（CREATE [OR REPLACE] TABLE <表名> AS SELECT ...）。" +
          "如需改表请使用 transform_data。",
        matchedPattern: "table_build_shape",
      };
    }

    // 3) 建表体必须是纯查询
    const body = code.slice(prefix[0].length);
    const forbiddenInBody = /\b(?:DROP|TRUNCATE|ALTER|INSERT|UPDATE|DELETE|COPY|ATTACH|DETACH|GRANT|REVOKE|CREATE|PRAGMA|CALL|EXPORT|IMPORT)\b/i.exec(body);
    if (forbiddenInBody) {
      return {
        action: "block",
        reason: `建表语句的数据来源必须是一条只读查询，检测到 ${forbiddenInBody[0].toUpperCase()}。`,
        matchedPattern: "table_build_body",
      };
    }

    // 4) 内嵌文件路径（read_csv('...') 等）仍在白名单内
    const pathViolation = this.findSqlPathViolation(normalized);
    if (pathViolation) {
      return { action: "block", reason: pathViolation };
    }

    return { action: "allow" };
  }
}

