/**
 * v0.32 CT-2 — 下钻
 *
 * 重点不是「生成的 SQL 好不好看」，而是**不该生成的时候一间也不生成**：
 * 结构护栏、参数校验、自检三层，任何一层不过都必须 ok:false。
 */

import { describe, it, expect } from "vitest";

import {
  buildDrillSql,
  canDrill,
  checkWrappableBaseSql,
  DRILL_ACTIONS,
  type DrillAction,
} from "../analysis/drill.js";
import { SecurityChecker } from "../security.js";
import { validateWrappableSql } from "../security.js";

const BASE = "SELECT region, SUM(amount) AS gmv, dt FROM orders GROUP BY region, dt";

/** 只读检查器：下钻生成的 SQL 必须全部被判定为 read */
function readOnlyChecker(): SecurityChecker {
  return new SecurityChecker({
    allowedPaths: ["/tmp"],
    dangerousSqlPatterns: [
      /\bdrop\s+(table|database|view|schema|index)\b/i,
      /\bdelete\s+from\b(?!\s+.*\bwhere\b)/i,
      /\btruncate\s+table\b/i,
    ],
    blockOutOfBoundsPath: true,
    autoConfirmWrite: false,
    dbQueryTimeoutMs: 30_000,
    dbMaxMaterializeRows: 1_000_000,
    trustPipelineEnabled: true,
  } as unknown as ConstructorParameters<typeof SecurityChecker>[0]);
}

describe("v0.32 CT-2 结构护栏", () => {
  it("普通 SELECT 可下钻", () => {
    expect(checkWrappableBaseSql(BASE)).toBeNull();
    expect(canDrill(BASE).ok).toBe(true);
  });

  it("CTE / UNION / 窗口 / FROM 子查询 / JOIN 一律拒绝", () => {
    expect(checkWrappableBaseSql("WITH t AS (SELECT 1 AS a) SELECT a FROM t")).toContain("CTE");
    expect(checkWrappableBaseSql("SELECT a FROM t1 UNION SELECT a FROM t2")).toContain("集合运算");
    expect(checkWrappableBaseSql("SELECT a, row_number() OVER (ORDER BY a) FROM t")).toContain("窗口函数");
    expect(checkWrappableBaseSql("SELECT * FROM (SELECT a FROM t) x")).toContain("子查询");
    expect(checkWrappableBaseSql("SELECT a.x FROM t1 a JOIN t2 b ON a.id = b.id")).toContain("JOIN");
  });

  it("字符串字面量与注释里的关键词不误伤", () => {
    const sql = "SELECT 'join union with' AS note FROM t /* group by junk */";
    expect(checkWrappableBaseSql(sql)).toBeNull();
  });

  it("多语句 / 括号不平衡被拒（复用 validateWrappableSql）", () => {
    expect(checkWrappableBaseSql("SELECT 1; DROP TABLE x")).toContain("多条语句");
    expect(checkWrappableBaseSql("SELECT (1 FROM t")).toContain("括号");
  });

  it("逗号连接多表被拒", () => {
    expect(checkWrappableBaseSql("SELECT a.x FROM t1 a, t2 b")).toContain("逗号");
  });

  it("GEOMETRY 之类带点的普通表达式不误判为远程别名", () => {
    // 只有一个限定前缀，不构成「多个远程库别名」
    expect(checkWrappableBaseSql("SELECT o.region FROM orders o")).toBeNull();
  });

  it("≥2 个远程别名被拒", () => {
    expect(checkWrappableBaseSql("SELECT a.x FROM erp.orders a, crm.users b")).not.toBeNull();
  });
});

describe("v0.32 CT-2 六个动作", () => {
  it("split_by：按维度分组计数", () => {
    const r = buildDrillSql({ baseSql: BASE, action: "split_by", params: { column: "region" } });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.sqls).toHaveLength(1);
    expect(r.sqls[0]).toContain(`"region"`);
    expect(r.sqls[0]).toContain("GROUP BY 1");
    expect(r.description).toContain("region");
  });

  it("top_n：默认 20 行 desc，n 可调，越界被拒", () => {
    const def = buildDrillSql({ baseSql: BASE, action: "top_n", params: { column: "gmv" } });
    expect(def.ok).toBe(true);
    if (def.ok) expect(def.sqls[0]).toContain("LIMIT 20");

    const five = buildDrillSql({ baseSql: BASE, action: "top_n", params: { column: "gmv", n: 5, order: "asc" } });
    expect(five.ok).toBe(true);
    if (five.ok) expect(five.sqls[0]).toContain("LIMIT 5");

    const bad = buildDrillSql({ baseSql: BASE, action: "top_n", params: { column: "gmv", n: 5000 } });
    expect(bad.ok).toBe(false);
  });

  it("change_granularity：按单位分桶", () => {
    const r = buildDrillSql({ baseSql: BASE, action: "change_granularity", params: { column: "dt", unit: "week" } });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.sqls[0]).toContain("date_trunc('week'");

    const bad = buildDrillSql({ baseSql: BASE, action: "change_granularity", params: { column: "dt", unit: "fortnight" } });
    expect(bad.ok).toBe(false);
  });

  it("compare_previous：出两条等长窗口 SQL，日期倒序被拒", () => {
    const r = buildDrillSql({
      baseSql: BASE,
      action: "compare_previous",
      params: { column: "dt", metric: "gmv", current_start: "2026-03-01", current_end: "2026-03-31" },
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.sqls).toHaveLength(2);
    expect(r.sqls[0]).toContain("2026-03-01");
    // 上一等长窗口：3 月 31 天 → 1/29~2/28
    expect(r.sqls[1]).toContain("2026-01-29");
    expect(r.sqls[1]).toContain("2026-02-28");

    const bad = buildDrillSql({
      baseSql: BASE,
      action: "compare_previous",
      params: { column: "dt", metric: "gmv", current_start: "2026-03-31", current_end: "2026-03-01" },
    });
    expect(bad.ok).toBe(false);
  });

  it("distribution：类别占比 / 数值分桶两种形态", () => {
    const cat = buildDrillSql({ baseSql: BASE, action: "distribution", params: { column: "region" } });
    expect(cat.ok).toBe(true);
    if (cat.ok) expect(cat.sqls[0]).toContain("OVER ()");

    const num = buildDrillSql({ baseSql: BASE, action: "distribution", params: { column: "gmv", bins: 8 } });
    expect(num.ok).toBe(true);
    if (num.ok) expect(num.sqls[0]).toContain("width_bucket");

    const bad = buildDrillSql({ baseSql: BASE, action: "distribution", params: { column: "gmv", bins: 1 } });
    expect(bad.ok).toBe(false);
  });

  it("attribute：维度贡献", () => {
    const r = buildDrillSql({ baseSql: BASE, action: "attribute", params: { dimension: "region", metric: "gmv" } });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.sqls[0]).toContain("AS factor");
  });

  it("未知动作被拒", () => {
    const r = buildDrillSql({ baseSql: BASE, action: "pivot" as DrillAction });
    expect(r.ok).toBe(false);
  });

  it("非法列名（注入尝试）被拒", () => {
    const r = buildDrillSql({ baseSql: BASE, action: "split_by", params: { column: "region; DROP TABLE x" } });
    expect(r.ok).toBe(false);

    const q = buildDrillSql({ baseSql: BASE, action: "split_by", params: { column: '"region"' } });
    expect(q.ok).toBe(false);
  });
});

describe("v0.32 CT-2 生成物必须能过执行前的安全链", () => {
  const actions: DrillAction[] = [...DRILL_ACTIONS];
  const paramSets: Record<DrillAction, Record<string, unknown>> = {
    split_by: { column: "region" },
    top_n: { column: "gmv", n: 10 },
    change_granularity: { column: "dt", unit: "month" },
    compare_previous: { column: "dt", metric: "gmv", current_start: "2026-03-01", current_end: "2026-03-31" },
    distribution: { column: "gmv", bins: 10 },
    attribute: { dimension: "region", metric: "gmv" },
  };

  for (const action of actions) {
    it(`${action}：只读 + 可包裹`, () => {
      const checker = readOnlyChecker();
      const r = buildDrillSql({ baseSql: BASE, action, params: paramSets[action] });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      for (const sql of r.sqls) {
        expect(checker.checkSql(sql).action).toBe("allow");
        expect(checker.isReadOnly(sql)).toBe(true);
        expect(validateWrappableSql(sql)).toBeNull();
      }
    });
  }
});

describe("v0.32 CT-2 出口：/api/chat/drill", () => {
  it("构建失败 → 400 DRILL_UNSUPPORTED；成功 → sqls", async () => {
    const { createChatRouter } = await import("../dashboard/routes/chat.js");
    const { ChatService } = await import("../dashboard/chat/service.js");
    const session = {
      subscribe: () => () => {},
      get isStreaming() { return false; },
      model: { provider: "t", id: "t", name: "T" },
      getSteeringMessages: () => [],
      getFollowUpMessages: () => [],
      getContextUsage: () => ({ tokens: 0, contextWindow: 100, percent: 0 }),
      resourceLoader: { getSkills: () => ({ skills: [] }) },
      sessionManager: { getCwd: () => "/tmp/drill-project", getEntries: () => [] },
      prompt: async () => {},
      abort: async () => {},
    };
    const chat = new ChatService(session as never);
    const router = createChatRouter(chat);
    const stack = (router as unknown as {
      stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: unknown }> } }>;
    }).stack;
    const handler = (() => {
      for (const layer of stack) {
        if (layer.route?.path === "/api/chat/drill" && layer.route.methods.post) {
          return layer.route.stack[0].handle as (req: unknown, res: unknown) => void;
        }
      }
      throw new Error("route missing");
    })();

    const mkRes = () => {
      const res = {
        statusCode: 200,
        body: undefined as unknown,
        status(code: number) { res.statusCode = code; return res; },
        json(payload: unknown) { res.body = payload; return res; },
      };
      return res;
    };

    const ok = mkRes();
    handler({ body: { baseSql: BASE, action: "split_by", params: { column: "region" } } }, ok);
    expect(ok.statusCode).toBe(200);
    expect((ok.body as { data: { sqls: string[] } }).data.sqls).toHaveLength(1);

    const bad = mkRes();
    handler({ body: { baseSql: "WITH t AS (SELECT 1) SELECT * FROM t", action: "split_by", params: { column: "a" } } }, bad);
    expect(bad.statusCode).toBe(400);
    expect((bad.body as { error: { code: string } }).error.code).toBe("DRILL_UNSUPPORTED");

    chat.dispose();
  });
});
