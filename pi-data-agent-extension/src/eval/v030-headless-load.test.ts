import { describe, it, expect } from "vitest";
import { SecurityChecker, isDestructiveSql, resolveConfirmGate } from "../security.js";
import type { SecurityConfig } from "../types.js";

/**
 * v0.30 回归测试：headless 下 load_data 建表被确认门静默取消
 *
 * 背景（评测实测 2026-11-24，pi -p 无 UI）：
 * - load_data 9 次全部返回 cancelled:true，session.duckdb 一张表都没建
 * - 原因一：`hasUi: Boolean(ctx.ui)` —— pi 在 headless 下 ctx.ui 是 no-op 对象，恒为 truthy
 * - 原因二：`CREATE OR REPLACE TABLE` 未被 classifySql 识别 → unknown → confirm
 * - 原因三：isDestructiveSql 把它算作破坏性 → autoConfirmWrite 也放不出去
 * - 原因四：audit-log 把 cancelled 记成 success，掩盖了真相
 */

const baseConfig: SecurityConfig = {
  cwd: "/test",
  allowedPaths: ["/test"],
  autoConfirmWrite: false,
  dangerousSqlPatterns: [],
  blockOutOfBoundsPath: true,
};

const buildSql = (file: string, table = "orders") =>
  `CREATE OR REPLACE TABLE ${table} AS SELECT * FROM read_csv_auto('${file}', header=true)`;

describe("checkTableBuild：建表不需要交互确认", () => {
  const checker = new SecurityChecker(baseConfig);

  it("白名单内的 CSV + 纯查询建表 → allow", () => {
    const r = checker.checkTableBuild({
      filePath: "/test/data/olist_orders_dataset.csv",
      sql: buildSql("/test/data/olist_orders_dataset.csv"),
    });
    expect(r.action).toBe("allow");
  });

  it("相对路径同样 allow（checkPath 按 cwd 解析）", () => {
    const r = checker.checkTableBuild({
      filePath: "/test/data/x.csv",
      sql: buildSql("/test/data/x.csv"),
    });
    expect(r.action).toBe("allow");
    expect(r.confirmMessage).toBeUndefined();
  });

  it("越界路径仍然被拦（blockOutOfBoundsPath=true）", () => {
    const r = checker.checkTableBuild({
      filePath: "/etc/passwd",
      sql: buildSql("/etc/passwd"),
    });
    expect(r.action).toBe("block");
    expect(r.reason).toContain("outside allowed directories");
  });

  it("SQL 内嵌路径越界也拦（filePath 参数放行但 SQL 里换路径）", () => {
    const r = checker.checkTableBuild({
      filePath: "/test/data/x.csv",
      sql: buildSql("/etc/shadow"),
    });
    expect(r.action).toBe("block");
  });

  it("建表体夹带 DROP → block", () => {
    const r = checker.checkTableBuild({
      filePath: "/test/data/x.csv",
      sql: "CREATE OR REPLACE TABLE t AS SELECT 1; DROP TABLE users",
    });
    expect(r.action).toBe("block");
  });

  it("单条语句里夹带写操作 → block", () => {
    const r = checker.checkTableBuild({
      filePath: "/test/data/x.csv",
      sql: "CREATE OR REPLACE TABLE t AS SELECT * FROM (DELETE FROM users RETURNING *)",
    });
    expect(r.action).toBe("block");
  });

  it("不是建表形态（如 ALTER）→ block", () => {
    const r = checker.checkTableBuild({
      filePath: "/test/data/x.csv",
      sql: "ALTER TABLE orders ADD COLUMN x INT",
    });
    expect(r.action).toBe("block");
    expect(r.reason).toContain("只能执行建表语句");
  });

  it("建表体可以含 PRAGMA 之外的复杂查询（join / 子查询 / CTE）", () => {
    const sql =
      "CREATE OR REPLACE TABLE joined AS " +
      "WITH c AS (SELECT customer_id FROM read_csv_auto('/test/data/cust.csv')) " +
      "SELECT o.order_id, c.customer_id FROM read_csv_auto('/test/data/ord.csv') o JOIN c USING (customer_id)";
    const r = checker.checkTableBuild({ filePath: "/test/data/ord.csv", sql });
    expect(r.action).toBe("allow");
  });
});

describe("classifySql：CREATE OR REPLACE 必须归类为 write", () => {
  const checker = new SecurityChecker(baseConfig);

  it("CREATE OR REPLACE TABLE → write（不再是 unknown）", () => {
    expect(checker.classifySql(buildSql("/test/data/x.csv"))).toBe("write");
  });

  it("CREATE TABLE / CREATE TEMP TABLE 仍归类为 write", () => {
    expect(checker.classifySql("CREATE TABLE t (id INT)")).toBe("write");
    expect(checker.classifySql("CREATE TEMP TABLE t AS SELECT 1")).toBe("write");
  });
});

describe("isDestructiveSql：CREATE OR REPLACE 不再算破坏性", () => {
  it("CREATE OR REPLACE TABLE 可被 autoConfirmWrite 放行", () => {
    expect(isDestructiveSql("CREATE OR REPLACE TABLE t AS SELECT 1")).toBe(false);
  });

  it("真正的破坏性操作仍然算", () => {
    expect(isDestructiveSql("DROP TABLE t")).toBe(true);
    expect(isDestructiveSql("TRUNCATE TABLE t")).toBe(true);
    expect(isDestructiveSql("ALTER TABLE t ADD COLUMN x INT")).toBe(true);
    expect(isDestructiveSql("DELETE FROM t")).toBe(true);
    expect(isDestructiveSql("UPDATE t SET x = 1")).toBe(true);
    expect(isDestructiveSql("DELETE FROM t WHERE id = 1")).toBe(false);
  });

  it("autoConfirmWrite=true 时 CREATE OR REPLACE 经 checkSql 直接 allow", () => {
    const auto = new SecurityChecker({ ...baseConfig, autoConfirmWrite: true });
    expect(auto.checkSql(buildSql("/test/data/x.csv")).action).toBe("allow");
  });

  it("autoConfirmWrite=true 也放不出去 DROP", () => {
    const auto = new SecurityChecker({ ...baseConfig, autoConfirmWrite: true });
    expect(auto.checkSql("DROP TABLE users").action).not.toBe("allow");
  });
});

describe("headless 判定：hasUi 必须来自 ctx.hasUI 而不是 ctx.ui 是否为空", () => {
  it("hasUi=false + 非 autoConfirmWrite → block（fail-closed 不变）", () => {
    const gate = resolveConfirmGate("写操作确认？", {
      autoConfirmWrite: false,
      hasUi: false,
    });
    expect(gate.action).toBe("block");
  });

  it("hasUi=true → confirm（TUI 行为不变）", () => {
    const gate = resolveConfirmGate("写操作确认？", {
      autoConfirmWrite: false,
      hasUi: true,
    });
    expect(gate.action).toBe("confirm");
  });
});
