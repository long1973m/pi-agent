/**
 * 外部审查回归用例（P0/P1 关键路径）
 *
 * 覆盖：
 * - export_result 子查询注入（闭合外层括号 + 第二条语句）
 * - SQL 内嵌文件路径白名单：table function 列表写法、符号链接逃逸
 * - transform_data 无 UI 时 fail-closed
 * - 定时任务：暂停任务跳过、SQL 路径检查
 * - config.json 字符串 "false" 不被当作真值
 * - 项目注册表缓存按 mtime 失效
 * - 已验证口径指纹忽略表名大小写
 */

import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SecurityChecker, validateWrappableSql, redactCredentials } from "../security.js";
import type { SecurityConfig } from "../types.js";
import { DuckDBEngine } from "../engine/duckdb.js";
import { loadConfig, toSecurityConfig } from "../config.js";
import { createExportResultTool } from "../tools/export-result.js";
import { createTransformDataTool } from "../tools/transform-data.js";
import { runScheduledTask } from "../scheduler/runner.js";
import type { ScheduledTask } from "../scheduler/task-store.js";
import { ProjectRegistry } from "../dashboard/services/project-registry.js";
import { computeVerifiedFingerprint } from "../hooks/verified-queries.js";
import { VerifiedQueriesManager } from "../hooks/verified-queries.js";
import type { PersistenceManager } from "../persistence.js";
import { runCardSql } from "../exploration/validate.js";
import { sanitizeErrorResponses } from "../dashboard/middleware/error-handler.js";
import type { ToolContext } from "../tools/tool-context.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
});

function makeChecker(
  allowedPaths: string[],
  extra: Partial<SecurityConfig> = {},
): SecurityChecker {
  const config: SecurityConfig = {
    cwd: allowedPaths[0] ?? "/tmp",
    allowedPaths,
    autoConfirmWrite: false,
    dangerousSqlPatterns: [],
    blockOutOfBoundsPath: true,
    ...extra,
  };
  return new SecurityChecker(config);
}

describe("SQL 路径白名单：列表参数与符号链接", () => {
  it("read_text 的列表写法同样逐项检查", () => {
    const checker = makeChecker(["/tmp/pi-audit-allow"]);
    expect(checker.checkSql("SELECT * FROM read_text(['/etc/hosts'])").action).toBe("block");
  });

  it("括号包裹 / concat / CAST / 未列出的 scan 函数都检查首参", () => {
    const checker = makeChecker(["/tmp/pi-audit-allow"]);
    expect(checker.checkSql("SELECT * FROM read_text(('/etc/hosts'))").action).toBe("block");
    expect(checker.checkSql("SELECT * FROM read_text(concat('/etc','/hosts'))").action).toBe("block");
    expect(checker.checkSql("SELECT * FROM read_text(CAST('/etc/hosts' AS VARCHAR))").action).toBe("block");
    expect(checker.checkSql("SELECT * FROM sqlite_scan('/tmp/evil.db', 't')").action).toBe("block");
    expect(checker.checkSql("SELECT * FROM read_avro('/x/a.avro')").action).toBe("block");
  });

  it("白名单目录内的括号字面量放行，表达式参数一律拒绝", () => {
    const dir = "/tmp/pi-audit-allow";
    const checker = makeChecker([dir]);
    expect(checker.checkSql(`SELECT * FROM read_text(('${dir}/a.txt'))`).action).toBe("allow");
    // 表达式参数（concat / chr / || / CAST）按硬规则拒绝，即使片段在白名单内
    expect(checker.checkSql(`SELECT * FROM read_text(concat('${dir}/','a.txt'))`).action).toBe("block");
    expect(checker.checkSql("SELECT * FROM read_text(chr(47) || 'etc/hosts')").action).toBe("block");
    expect(checker.checkSql("SELECT * FROM read_text(chr(47) || 'etc' || chr(47) || 'hosts')").action).toBe("block");
    expect(checker.checkSql("SELECT * FROM sqlite_scan(chr(47) || 'tmp/x.db', 't')").action).toBe("block");
  });

  it("FROM 逗号项与 JOIN 项的越界文件引用被拦截", () => {
    const checker = makeChecker(["/tmp/pi-audit-allow"]);
    expect(checker.checkSql("SELECT * FROM (SELECT 1 AS x) t, '/tmp/pida_outside.csv'").action).toBe("block");
    expect(checker.checkSql("SELECT * FROM (SELECT 1 AS x) t JOIN '/tmp/pida_outside.csv' ON true").action).toBe("block");
    // 白名单内的逗号项放行
    expect(checker.checkSql("SELECT * FROM (SELECT 1 AS x) t, '/tmp/pi-audit-allow/ok.csv'").action).toBe("allow");
  });

  it("COPY ... FROM 与 INSTALL/LOAD 被拦截", () => {
    const checker = makeChecker(["/tmp/pi-audit-allow"]);
    expect(checker.checkSql("COPY t FROM '/etc/passwd'").action).toBe("block");
    expect(checker.checkSql("INSTALL httpfs").action).toBe("block");
    expect(checker.checkSql("LOAD httpfs").action).toBe("block");
    // 名为 load 的列不应误伤
    expect(checker.checkSql("SELECT load FROM t").action).toBe("allow");
  });

  it("相对路径按进程 cwd 解析，../ 不能逃出白名单", () => {
    const checker = makeChecker(["/tmp/pi-audit-allow"]);
    // 校验与实际读取必须落在同一个位置（DuckDB/Node 都按进程 cwd）
    expect(checker.checkPath("../outside.png").action).toBe("block");
    expect(checker.checkSql("SELECT * FROM read_csv('../parent.csv')").action).toBe("block");
    expect(checker.checkSql("SELECT * FROM t, '../parent.csv'").action).toBe("block");
    expect(checker.checkSql("COPY (SELECT 1) TO '../evil.csv' (HEADER)").action).toBe("block");
  });

  it("未列出的文件函数（parquet_metadata/st_read）与远程 URL 也被检查", () => {
    const checker = makeChecker(["/tmp/pi-audit-allow"]);
    expect(checker.checkSql("SELECT * FROM parquet_metadata('/tmp/outside.parquet')").action).toBe("block");
    expect(checker.checkSql("SELECT * FROM parquet_schema('/tmp/outside.parquet')").action).toBe("block");
    expect(checker.checkSql("SELECT * FROM st_read('/tmp/outside.shp')").action).toBe("block");
    expect(checker.checkSql("SELECT * FROM read_csv('https://example.com/a.csv')").action).toBe("block");
    // 非文件表函数不误伤
    expect(checker.checkSql("SELECT * FROM range(10)").action).toBe("allow");
    expect(checker.checkSql(`SELECT * FROM json_each('{"a":1}')`).action).toBe("allow");
  });

  it("白名单目录内的符号链接不能指向外部文件", () => {
    const allowDir = makeTempDir("pi-audit-allow-");
    mkdirSync(allowDir, { recursive: true });
    const linkPath = join(allowDir, "hosts-link");
    symlinkSync("/etc/hosts", linkPath);

    const checker = makeChecker([allowDir]);
    // 软链本身在白名单目录内，但真实目标在外部 → block
    expect(checker.checkPath(linkPath).action).toBe("block");
  });
});

describe("SQL 词法变体：引号函数名 / E 字符串 / dollar-quoted（第五轮）", () => {
  const checker = makeChecker(["/tmp/pi-audit-allow"]);

  it("双引号 / 反引号函数名的参数同样被检查", () => {
    expect(checker.checkSql(`SELECT * FROM "read_csv"('../parent.csv')`).action).toBe("block");
    expect(checker.checkSql(`SELECT * FROM main."read_csv"('../parent.csv')`).action).toBe("block");
    expect(checker.checkSql(`SELECT * FROM "READ_CSV" ('../parent.csv')`).action).toBe("block");
    expect(checker.checkSql(`SELECT * FROM "parquet_metadata"('/outside.parquet')`).action).toBe("block");
    expect(checker.checkSql(`SELECT "read_text"('/etc/hosts')`).action).toBe("block");
    expect(checker.checkSql("SELECT * FROM `read_csv`('../parent.csv')").action).toBe("block");
    // 白名单内的带引号文件函数放行
    expect(checker.checkSql(`SELECT * FROM "read_csv"('/tmp/pi-audit-allow/a.csv')`).action).toBe("allow");
  });

  it("普通引号标识符不误伤", () => {
    expect(checker.checkSql(`SELECT "user name" FROM t`).action).toBe("allow");
    expect(checker.checkSql(`SELECT "count"(x) FROM t`).action).toBe("allow");
  });

  it("E'...' 与 dollar-quoted 表引用直接拒绝", () => {
    for (const sql of [
      "SELECT * FROM E'/tmp/outside.csv'",
      "SELECT * FROM e'/tmp/outside.csv'",
      "SELECT * FROM E'/tmp/outside.csv' AS t",
      "SELECT * FROM $$/tmp/outside.csv$$",
      "SELECT * FROM $tag$/tmp/outside.csv$tag$",
    ]) {
      expect(checker.checkSql(sql).action).toBe("block");
    }
    // 关键字尾部紧邻引号（LIKE'x'）不应被误判为 E 字符串
    expect(checker.checkSql("SELECT * FROM t WHERE name LIKE'x'").action).toBe("allow");
  });

  it("UNNEST / json_each 等非文件表函数不误报", () => {
    expect(checker.checkSql("SELECT * FROM UNNEST(['/etc/hosts'])").action).toBe("allow");
    expect(checker.checkSql("SELECT * FROM json_each('/etc/hosts')").action).toBe("allow");
  });

  it("SQL 中的 ~ 路径被拒绝（展开基准与白名单不一致）", () => {
    expect(checker.checkSql("SELECT * FROM read_csv('~/secret.csv')").action).toBe("block");
  });

  it("EXPORT / IMPORT DATABASE 的目录路径同样过白名单", () => {
    expect(checker.checkSql("EXPORT DATABASE '/etc/evil'").action).toBe("block");
    expect(checker.checkSql("IMPORT DATABASE '/etc/evil'").action).toBe("block");
    expect(checker.checkSql("EXPORT DATABASE '/tmp/pi-audit-allow/out'").action).not.toBe("block");
  });

  it("远程 _SCAN 连接串过 dbAllowedHosts", () => {
    const remote = makeChecker(["/tmp/pi-audit-allow"], { dbAllowedHosts: ["db.internal:5432"] });
    expect(remote.checkSql("SELECT * FROM postgres_scan('host=evil.example dbname=x', 't')").action).toBe("block");
    expect(remote.checkSql("SELECT * FROM mysql_scan('host=evil.example', 't')").action).toBe("block");
    // 白名单主机放行（checkSql 分类为 read）
    expect(remote.checkSql("SELECT * FROM postgres_scan('host=db.internal dbname=x', 't')").action).toBe("allow");
  });
});

describe("query_table replacement scan 与远程表函数（第六轮）", () => {
  const checker = makeChecker(["/tmp/pi-audit-allow"]);

  it("query_table 的路径参数过白名单，普通表名放行", () => {
    expect(checker.checkSql("SELECT * FROM query_table('/tmp/pida_qt.csv')").action).toBe("block");
    expect(checker.checkSql("SELECT * FROM query_table('../parent.csv')").action).toBe("block");
    // 括号包裹 / 标量位置同样识别
    expect(checker.checkSql("SELECT * FROM (query_table('/tmp/pida_qt.csv'))").action).toBe("block");
    expect(checker.checkSql(`SELECT * FROM "query_table"('/tmp/pida_qt.csv')`).action).toBe("block");
    // 普通表名（含 schema 限定）不误伤
    expect(checker.checkSql("SELECT * FROM query_table('main.orders')").action).toBe("allow");
    expect(checker.checkSql("SELECT * FROM query_table('orders')").action).toBe("allow");
  });

  it("远程 _ATTACH / _QUERY / _EXECUTE 与未知 _SCAN 都被拦截", () => {
    const remote = makeChecker(["/tmp/pi-audit-allow"], { dbAllowedHosts: ["db.internal:5432"] });
    expect(remote.checkSql("SELECT * FROM postgres_attach('host=evil.example', 'public.t')").action).toBe("block");
    expect(remote.checkSql("SELECT * FROM postgres_attach('host=db.internal dbname=x')").action).not.toBe("block");
    expect(remote.checkSql("SELECT postgres_query('alias', 'SELECT 1')").action).toBe("block");
    expect(remote.checkSql("SELECT postgres_execute('alias', 'DELETE FROM t')").action).toBe("block");
    expect(remote.checkSql("SELECT * FROM mongodb_scan('host=evil.example', 't')").action).toBe("block");
    expect(remote.checkSql("SELECT * FROM monkey_scan('host=evil.example', 't')").action).toBe("block");
  });

  it("连接串里的 hostaddr / service / 多 host / 多 port 都被拒绝", () => {
    const remote = makeChecker(["/tmp/pi-audit-allow"], { dbAllowedHosts: ["db.internal:5432"] });
    expect(remote.checkSql("SELECT * FROM postgres_scan('host=db.internal hostaddr=evil.example', 't')").action).toBe("block");
    expect(remote.checkSql("SELECT * FROM postgres_scan('host=db.internal service=evil', 't')").action).toBe("block");
    expect(remote.checkSql("SELECT * FROM postgres_scan('host=db.internal host=evil.example', 't')").action).toBe("block");
    expect(remote.checkSql("SELECT * FROM postgres_scan('host=db.internal port=5432 port=9999', 't')").action).toBe("block");
    expect(remote.checkSql("SELECT * FROM postgres_scan('host=db.internal port=5433', 't')").action).toBe("block");
  });

  it("CREATE SECRET 在模型侧 SQL 中被拒绝", () => {
    expect(checker.checkSql("CREATE SECRET s3 (TYPE S3, KEY_ID 'k', SECRET 'v')").action).toBe("block");
  });

  it("E / dollar 字符串按策略全局拒绝（含值字面量场景）", () => {
    // 明确的策略取舍：模型侧 SQL 只允许标准单引号字符串
    expect(checker.checkSql("SELECT $$hello$$ AS x").action).toBe("block");
    expect(checker.checkSql("SELECT * FROM t WHERE note = E'a\\nb'").action).toBe("block");
    expect(checker.checkSql("SELECT * FROM t WHERE note = 'a b'").action).toBe("allow");
  });
});

describe("设置类入口与表达式拼接（第七轮）", () => {
  const checker = makeChecker(["/tmp/pi-audit-allow"]);

  it("SET / PRAGMA 修改文件搜索基准被拒绝（含引号设置名）", () => {
    expect(checker.checkSql("SET file_search_path='/tmp/outside'").action).toBe("block");
    expect(checker.checkSql("PRAGMA file_search_path='/tmp/outside'").action).toBe("block");
    expect(checker.checkSql(`PRAGMA "file_search_path"='/tmp/outside'`).action).toBe("block");
    expect(checker.checkSql(`SET GLOBAL "home_directory"='/tmp/outside'`).action).toBe("block");
    expect(checker.checkSql("SET enable_external_access=true").action).toBe("block");
    // 非文件类 PRAGMA 不误伤
    expect(checker.checkSql("PRAGMA table_info(t)").action).toBe("allow");
    expect(checker.checkSql("PRAGMA database_list").action).toBe("allow");
  });

  it("query_table 不接受表达式拼接路径", () => {
    expect(checker.checkSql("SELECT * FROM query_table(chr(47) || 'tmp/x.csv')").action).toBe("block");
    expect(checker.checkSql("SELECT * FROM query_table(concat('/tmp/', 'x.csv'))").action).toBe("block");
    // 裸相对文件名也按路径检查（cwd 不在白名单时拦截）
    expect(checker.checkSql("SELECT * FROM query_table('x.csv')").action).toBe("block");
    // 白名单内的文件与普通表名放行
    expect(checker.checkSql("SELECT * FROM query_table('/tmp/pi-audit-allow/x.csv')").action).toBe("allow");
    expect(checker.checkSql("SELECT * FROM query_table('main.orders')").action).toBe("allow");
  });

  it("COPY TO / EXPORT DATABASE 的目标必须是单个字面量", () => {
    expect(checker.checkSql("COPY (SELECT 1) TO (chr(47) || 'tmp/x.csv')").action).toBe("block");
    expect(checker.checkSql("COPY (SELECT 1) TO ('/tmp/' || 'x.csv')").action).toBe("block");
    expect(checker.checkSql("EXPORT DATABASE ('/tmp/' || 'exp')").action).toBe("block");
    // 正常写法不受影响
    expect(checker.checkSql(`COPY (SELECT 1) TO '/tmp/pi-audit-allow/out.csv' (HEADER)`).action).not.toBe("block");
    expect(checker.checkSql("COPY t FROM '/tmp/pi-audit-allow/in.csv'").action).not.toBe("block");
  });

  it("远程连接串不接受表达式拼接", () => {
    const remote = makeChecker(["/tmp/pi-audit-allow"], { dbAllowedHosts: ["db.internal:5432"] });
    expect(
      remote.checkSql("SELECT * FROM postgres_scan(concat('host=db.internal', ' host=evil.example'), 't')").action
    ).toBe("block");
    expect(
      remote.checkSql("SELECT * FROM postgres_scan(concat('host=db.internal'), 't')").action
    ).toBe("block");
    expect(remote.checkSql("SELECT * FROM postgres_scan('host=db.internal', 't')").action).toBe("allow");
  });
});

describe("SQL 词法扫描：字符串里的注释符号不能隐藏后续语句", () => {
  const checker = makeChecker(["/tmp/pi-audit-allow"]);

  it("字符串 '--' 后的 ATTACH 仍被拦截", () => {
    const r = checker.checkSql("SELECT '--'; ATTACH DATABASE '/tmp/x.db' AS evil;");
    expect(r.action).toBe("block");
    expect(r.reason).toContain("ATTACH");
  });

  it("字符串 '/*' + '*/' 后的 ATTACH 仍被拦截", () => {
    expect(checker.checkSql("SELECT '/*'; ATTACH DATABASE '/x.db' AS evil; SELECT '*/';").action).toBe("block");
  });

  it("字符串 '--' 后的 read_text 仍被路径检查拦截", () => {
    expect(
      checker.checkSql("SELECT * FROM (SELECT '--' AS a) t, read_text('/etc/hosts')").action
    ).toBe("block");
  });

  it("字面量与注释里的 ATTACH 文本不误报", () => {
    expect(checker.checkSql("SELECT 'please attach this' AS note").action).toBe("allow");
    expect(checker.checkSql("-- ATTACH DATABASE '/x'\nSELECT 1").action).toBe("allow");
    expect(checker.checkSql("/* ATTACH */ SELECT 1").action).toBe("allow");
  });
});

describe("validateWrappableSql", () => {
  it("拒绝闭合外层括号并追加语句的注入", () => {
    expect(validateWrappableSql("SELECT 1) TO '/tmp/evil.csv' (FORMAT CSV); --")).not.toBeNull();
  });

  it("拒绝多语句与括号不配平", () => {
    expect(validateWrappableSql("SELECT 1; DROP TABLE t")).not.toBeNull();
    expect(validateWrappableSql("SELECT (1")).not.toBeNull();
  });

  it("普通查询与尾部加分号放行", () => {
    expect(validateWrappableSql("SELECT * FROM t WHERE id = 1;")).toBeNull();
    // 字符串字面量里的括号/分号不计入结构
    expect(validateWrappableSql("SELECT ')' AS x, ';' AS y")).toBeNull();
    // 字符串里的 -- 不能把后面的括号从结构检查中隐藏，也不能造成误报
    expect(validateWrappableSql("SELECT replace(name,'--','') AS x FROM t")).toBeNull();
  });

  it("落盘卡片的 SQL 执行前也会被结构校验拦截", async () => {
    let called = false;
    const res = await runCardSql(
      { sql: "SELECT 1) TO '/tmp/evil.csv' (FORMAT CSV); --", limit: 10 },
      async () => { called = true; return { columns: [], rows: [], totalRowCount: 0, returnedRowCount: 0, truncated: false }; }
    );
    expect(res.error).toBeTruthy();
    expect(called).toBe(false);
  });

  it("落盘卡片被手改后，执行前会重跑安全层检查", async () => {
    let called = false;
    const security = makeChecker(["/tmp/pi-audit-allow"]);
    const res = await runCardSql(
      { sql: "SELECT * FROM read_text('/etc/hosts')", limit: 10 },
      async () => { called = true; return { columns: [], rows: [], totalRowCount: 0, returnedRowCount: 0, truncated: false }; },
      security,
    );
    expect(res.error).toBeTruthy();
    expect(called).toBe(false);
  });
});

describe("凭据脱敏", () => {
  it("CREATE SECRET 的 PASSWORD '...' 被遮蔽", () => {
    const text = "CREATE SECRET (TYPE s3, KEY_ID 'id', PASSWORD 'hunter2')";
    const redacted = redactCredentials(text);
    expect(redacted).not.toContain("hunter2");
    expect(redacted).toContain("PASSWORD ***");
  });
});

describe("export_result 注入防护（P0-1）", () => {
  let engine: DuckDBEngine | null = null;
  let dir: string | null = null;

  async function setup(autoConfirmWrite: boolean) {
    dir = makeTempDir("pi-audit-export-");
    const config = loadConfig({
      cwd: dir,
      allowedPaths: [dir],
      autoConfirmWrite,
      dbPath: join(dir, ".pi-data-agent", "session.duckdb"),
      projectConfigDir: join(dir, ".pi-data-agent"),
      outputDir: join(dir, ".pi-data-agent", "output"),
      uploadsDir: join(dir, ".pi-data-agent", "uploads"),
    });
    engine = new DuckDBEngine({
      dbPath: config.dbPath,
      previewLimit: config.previewLimit,
      outputDir: config.outputDir,
    });
    await engine.init();
    const security = new SecurityChecker(toSecurityConfig(config));
    const context = {
      engine,
      security,
      persistence: {} as never,
      cwd: config.cwd,
      config,
      dataDictionary: {} as never,
      queryMemory: {} as never,
    } as ToolContext;
    const tool = createExportResultTool({ getRuntime: () => context });
    return { tool, config };
  }

  it("拒绝改写 COPY 子查询的注入 SQL，不落盘", async () => {
    const { tool, config } = await setup(true);
    const evilPath = join(config.cwd, "evil.csv");
    const result = await tool.execute(
      "evil",
      { sql: `SELECT 1) TO '${evilPath}' (FORMAT CSV); --`, format: "csv", output_path: join(config.cwd, "ok.csv") },
      undefined,
      undefined,
      { ui: null, cwd: config.cwd } as never
    );
    expect((result.details as { blocked?: boolean }).blocked).toBe(true);
    expect(existsSync(evilPath)).toBe(false);
  }, 30000);
});

describe("transform_data headless fail-closed（P0-3）", () => {
  let engine: DuckDBEngine | null = null;
  let dir: string | null = null;

  async function setup(autoConfirmWrite: boolean) {
    dir = makeTempDir("pi-audit-transform-");
    const config = loadConfig({
      cwd: dir,
      allowedPaths: [dir],
      autoConfirmWrite,
      dbPath: join(dir, ".pi-data-agent", "session.duckdb"),
      projectConfigDir: join(dir, ".pi-data-agent"),
      outputDir: join(dir, ".pi-data-agent", "output"),
      uploadsDir: join(dir, ".pi-data-agent", "uploads"),
    });
    engine = new DuckDBEngine({
      dbPath: config.dbPath,
      previewLimit: config.previewLimit,
      outputDir: config.outputDir,
    });
    await engine.init();
    const security = new SecurityChecker(toSecurityConfig(config));
    const context = {
      engine,
      security,
      persistence: {} as never,
      cwd: config.cwd,
      config,
      dataDictionary: {} as never,
      queryMemory: {} as never,
    } as ToolContext;
    const tool = createTransformDataTool({ getRuntime: () => context });
    return { tool, config };
  }

  it("无 UI 且未开启 autoConfirmWrite 时拒绝写操作", async () => {
    const { tool, config } = await setup(false);
    const result = await tool.execute(
      "headless",
      { sql: "CREATE TABLE t (id INTEGER)" },
      undefined,
      undefined,
      { ui: null, cwd: config.cwd } as never
    );
    expect((result.details as { blocked?: boolean }).blocked).toBe(true);
  }, 30000);

  it("显式开启 autoConfirmWrite 时执行", async () => {
    const { tool, config } = await setup(true);
    const result = await tool.execute(
      "auto",
      { sql: "CREATE TABLE t (id INTEGER)" },
      undefined,
      undefined,
      { ui: null, cwd: config.cwd } as never
    );
    expect((result.details as { error?: string }).error).toBeUndefined();
  }, 30000);
});

describe("定时任务安全（P0-5）", () => {
  function makeTask(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
    return {
      id: "audit_task",
      name: "审计任务",
      cron: "0 9 * * 1",
      queries: [{ title: "q", sql: "SELECT 1" }],
      enabled: true,
      maxConsecutiveFailures: 3,
      consecutiveFailures: 0,
      minIntervalMinutes: 10,
      createdAt: new Date().toISOString(),
      ...overrides,
    };
  }

  it("暂停的任务自动执行时直接跳过（force 才放行）", async () => {
    const dir = makeTempDir("pi-audit-sched-");
    const deps = {
      engine: { executeQueryWithLimit: async () => ({ columns: [], rows: [], totalRowCount: 0, returnedRowCount: 0, truncated: false }) },
      reportsDir: join(dir, "reports"),
      runsDir: join(dir, "runs"),
    };
    const res = await runScheduledTask(makeTask({ enabled: false }), deps);
    expect(res.skipped).toBe("disabled");
  });

  it("越界文件路径的定时 SQL 被安全层拦截", async () => {
    const dir = makeTempDir("pi-audit-sched-");
    const security = makeChecker([dir]);
    const deps = {
      engine: { executeQueryWithLimit: async () => ({ columns: [], rows: [], totalRowCount: 0, returnedRowCount: 0, truncated: false }) },
      reportsDir: join(dir, "reports"),
      runsDir: join(dir, "runs"),
      security,
    };
    const res = await runScheduledTask(
      makeTask({ queries: [{ title: "q", sql: "SELECT * FROM read_text('/etc/hosts')" }] }),
      deps
    );
    expect(res.ok).toBe(false);
    expect(res.error).toContain("安全拦截");
  });
});

describe("config.json 布尔字符串（P2）", () => {
  it('"autoConfirmWrite": "false" 解析为 false', () => {
    const dir = makeTempDir("pi-audit-config-");
    mkdirSync(join(dir, ".pi-data-agent"), { recursive: true });
    writeFileSync(
      join(dir, ".pi-data-agent", "config.json"),
      JSON.stringify({ autoConfirmWrite: "false" }),
      "utf-8"
    );
    const config = loadConfig({ cwd: dir });
    expect(config.autoConfirmWrite).toBe(false);
  });

  it("autoExplore / l2InjectionEnabled 字符串 false 与 dbAllowedHosts 单串都正确 coerce", () => {
    const dir = makeTempDir("pi-audit-config-");
    mkdirSync(join(dir, ".pi-data-agent"), { recursive: true });
    writeFileSync(
      join(dir, ".pi-data-agent", "config.json"),
      JSON.stringify({ autoExplore: "false", l2InjectionEnabled: "false", dbAllowedHosts: "db.internal:3306" }),
      "utf-8"
    );
    const config = loadConfig({ cwd: dir });
    expect(config.autoExplore).toBe(false);
    expect(config.l2InjectionEnabled).toBe(false);
    expect(config.dbAllowedHosts).toEqual(["db.internal:3306"]);
  });
});

describe("知识层持久化失败要返回失败（P1）", () => {
  it("落盘抛错时 confirm 不再返回 ok:true", () => {
    const persistence = {
      loadVerifiedQueries: () => [],
      saveVerifiedQueries: () => { throw new Error("disk full"); },
    } as unknown as PersistenceManager;
    const manager = new VerifiedQueriesManager(persistence);
    const result = manager.confirm({ question: "订单数", sql: "SELECT COUNT(*) FROM orders" });
    expect(result.ok).toBe(false);
  });
});

describe("项目注册表缓存（P1）", () => {
  it("另一个进程写入后，本进程能读到新项目", () => {
    const globalDir = makeTempDir("pi-audit-registry-");
    const a = new ProjectRegistry(globalDir);
    const b = new ProjectRegistry(globalDir);

    a.list(); // 建立缓存
    b.upsert({ projectDir: join(globalDir, "p1", ".pi-data-agent"), cwd: join(globalDir, "p1") });

    expect(a.list().some((p) => p.cwd === join(globalDir, "p1"))).toBe(true);
  });
});

describe("500 响应统一脱敏（P2）", () => {
  it("res.json 的 500 error.message 路径被替换；4xx 保持原样", () => {
    const makeRes = () => {
      const res = {
        statusCode: 500,
        body: undefined as unknown,
        json(body: unknown) { this.body = body; return this; },
      };
      sanitizeErrorResponses({} as never, res as never, () => undefined);
      return res;
    };

    const errRes = makeRes();
    errRes.json({ error: { message: "ENOENT: /Users/mare/pi-agent/x.csv" } });
    expect((errRes.body as { error: { message: string } }).error.message).not.toContain("/Users/");

    const clientRes = makeRes();
    clientRes.statusCode = 400;
    clientRes.json({ error: { message: "目录不在白名单内：/Users/mare/x" } });
    expect((clientRes.body as { error: { message: string } }).error.message).toContain("/Users/mare/x");
  });
});

describe("已验证口径指纹大小写（P1）", () => {
  it("表名大小写不同得到相同指纹", async () => {
    const schemaFn = async () =>
      [{ name: "id", type: "INTEGER", nullable: false }] as unknown as import("../types.js").ColumnInfo[];
    const a = await computeVerifiedFingerprint(schemaFn, ["Users"]);
    const b = await computeVerifiedFingerprint(schemaFn, ["users"]);
    expect(a).toBe(b);
  });
});
