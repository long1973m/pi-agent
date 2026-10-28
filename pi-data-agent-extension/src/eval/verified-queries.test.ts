/**
 * v0.15 VQ-1 — VerifiedQueriesManager 测试
 *
 * 覆盖：入库校验（SELECT-only / 容量拒绝）、幂等 confirm、revoke、
 * 命中检索（问法改写 / 纯表不命中 / 停用不命中 / 漂移检测）、命中统计。
 */

import { describe, it, expect } from "vitest";
import {
  VerifiedQueriesManager,
  isSelectOnlySql,
  tokenize,
  diceScore,
  MATCH_THRESHOLD,
} from "../hooks/verified-queries.js";
import type { PersistenceManager } from "../persistence.js";
import type { VerifiedQueryEntry } from "../types.js";

function makeMockPersistence() {
  let store: VerifiedQueryEntry[] = [];
  return {
    persistence: {
      loadVerifiedQueries: () => [...store],
      saveVerifiedQueries: (entries: VerifiedQueryEntry[]) => {
        store = [...entries];
      },
    } as unknown as PersistenceManager,
    read: () => [...store],
  };
}

describe("isSelectOnlySql", () => {
  it("接受 SELECT / WITH / SHOW / DESCRIBE", () => {
    expect(isSelectOnlySql("SELECT * FROM t")).toBe(true);
    expect(isSelectOnlySql("  with x as (select 1) select * from x")).toBe(true);
    expect(isSelectOnlySql("SHOW TABLES")).toBe(true);
    expect(isSelectOnlySql("DESCRIBE t")).toBe(true);
  });

  it("拒绝写与 DDL 语句", () => {
    expect(isSelectOnlySql("INSERT INTO t VALUES (1)")).toBe(false);
    expect(isSelectOnlySql("UPDATE t SET a=1")).toBe(false);
    expect(isSelectOnlySql("DELETE FROM t")).toBe(false);
    expect(isSelectOnlySql("DROP TABLE t")).toBe(false);
    expect(isSelectOnlySql("CREATE TABLE x AS SELECT 1")).toBe(false);
    expect(isSelectOnlySql("ATTACH 'f.db' AS f")).toBe(false);
    expect(isSelectOnlySql("COPY t TO 'out.csv'")).toBe(false);
  });

  it("字符串字面量与注释里的关键字不误判", () => {
    expect(isSelectOnlySql("SELECT 'drop table x' AS note FROM t")).toBe(true);
    expect(isSelectOnlySql("SELECT a FROM t -- delete from t")).toBe(true);
    expect(isSelectOnlySql("/* insert */ SELECT a FROM t")).toBe(true);
  });

  it("空语句拒绝", () => {
    expect(isSelectOnlySql("")).toBe(false);
    expect(isSelectOnlySql("   -- only comment")).toBe(false);
  });
});

describe("词法相似度", () => {
  it("中文按二元组分词，改写问法有高相似度", () => {
    const a = tokenize("上个月各渠道付费用户数");
    const b = tokenize("各渠道的付费用户数是多少");
    expect(diceScore(a, b)).toBeGreaterThan(0.45);
  });

  it("不同主题相似度低", () => {
    const a = tokenize("上个月各渠道付费用户数");
    const b = tokenize("仓库库存周转天数趋势");
    expect(diceScore(a, b)).toBeLessThan(0.2);
  });
});

describe("VerifiedQueriesManager — 入库与容量", () => {
  it("非 SELECT SQL 拒绝入库", () => {
    const { persistence } = makeMockPersistence();
    const mgr = new VerifiedQueriesManager(persistence);
    const res = mgr.confirm({ question: "q", sql: "DELETE FROM t" });
    expect(res.ok).toBe(false);
    expect(mgr.list().length).toBe(0);
  });

  it("question 为空拒绝入库", () => {
    const { persistence } = makeMockPersistence();
    const mgr = new VerifiedQueriesManager(persistence);
    expect(mgr.confirm({ question: "  ", sql: "SELECT 1" }).ok).toBe(false);
  });

  it("同 SQL + 同表集幂等 confirm 更新原条目", () => {
    const { persistence } = makeMockPersistence();
    const mgr = new VerifiedQueriesManager(persistence);
    const first = mgr.confirm({ question: "付费用户数", sql: "SELECT count(*) FROM users", datasets: ["users"] });
    const second = mgr.confirm({
      question: "各渠道付费用户数",
      sql: "SELECT  count(*)  FROM users",
      datasets: ["users"],
      questionVariants: ["付费用户多少"],
    });
    expect(first.ok && first.updated).toBe(false);
    expect(second.ok && second.updated).toBe(true);
    const list = mgr.list();
    expect(list.length).toBe(1);
    expect(list[0].question).toBe("各渠道付费用户数");
    expect(list[0].questionVariants).toContain("付费用户多少");
  });

  it("超容量拒绝新入库并提示 revoke（不驱逐）", () => {
    const { persistence } = makeMockPersistence();
    const mgr = new VerifiedQueriesManager(persistence, 2);
    mgr.confirm({ question: "q1", sql: "SELECT 1 AS a" });
    mgr.confirm({ question: "q2", sql: "SELECT 2 AS a" });
    const res = mgr.confirm({ question: "q3", sql: "SELECT 3 AS a" });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("revoke");
    expect(mgr.list().length).toBe(2);
  });

  it("revoke 撤销条目", () => {
    const { persistence } = makeMockPersistence();
    const mgr = new VerifiedQueriesManager(persistence);
    const res = mgr.confirm({ question: "q", sql: "SELECT 1 AS a" });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(mgr.revoke(res.id)).toBe(true);
      expect(mgr.list().length).toBe(0);
      expect(mgr.revoke(res.id)).toBe(false);
    }
  });

  it("update 改 SQL 时仍做 SELECT-only 校验", () => {
    const { persistence } = makeMockPersistence();
    const mgr = new VerifiedQueriesManager(persistence);
    const res = mgr.confirm({ question: "q", sql: "SELECT 1 AS a" });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(mgr.update(res.id, { sql: "DROP TABLE t" }).ok).toBe(false);
      expect(mgr.update(res.id, { sql: "SELECT 2 AS b" }).ok).toBe(true);
    }
  });
});

describe("VerifiedQueriesManager — 命中检索", () => {
  function seeded() {
    const mock = makeMockPersistence();
    const mgr = new VerifiedQueriesManager(mock.persistence);
    mgr.confirm({
      question: "上个月各渠道付费用户数",
      questionVariants: ["各渠道的付费用户数是多少"],
      sql: "SELECT channel, count(*) FROM users WHERE paid GROUP BY channel",
      datasets: ["users"],
      schemaFingerprint: "fp-v1",
    });
    mgr.confirm({
      question: "仓库库存周转天数",
      sql: "SELECT avg(turnover_days) FROM inventory",
      datasets: ["inventory"],
      schemaFingerprint: "fp-i1",
    });
    return mgr;
  }

  it("同义改写问法命中", () => {
    const mgr = seeded();
    const hit = mgr.findMatch({
      question: "各渠道的付费用户数是多少",
      datasets: ["users"],
      schemaFingerprint: "fp-v1",
    });
    expect(hit).not.toBeNull();
    expect(hit!.entry.question).toBe("上个月各渠道付费用户数");
    expect(hit!.score).toBeGreaterThanOrEqual(MATCH_THRESHOLD);
    expect(hit!.fingerprintOk).toBe(true);
  });

  it("不同主题不命中", () => {
    const mgr = seeded();
    const hit = mgr.findMatch({
      question: "最近一周的退款金额趋势",
      datasets: ["orders"],
    });
    expect(hit).toBeNull();
  });

  it("表匹配但问法无关时不命中（纯表不误命中）", () => {
    const mgr = seeded();
    const hit = mgr.findMatch({
      question: "昨天谁注册的",
      datasets: ["users"],
      schemaFingerprint: "fp-v1",
    });
    expect(hit).toBeNull();
  });

  it("停用条目不参与命中", () => {
    const mgr = seeded();
    const entry = mgr.list()[0];
    mgr.update(entry.id, { enabled: false });
    const hit = mgr.findMatch({ question: "各渠道的付费用户数是多少", datasets: ["users"] });
    expect(hit).toBeNull();
  });

  it("指纹漂移时 fingerprintOk 为 false", () => {
    const mgr = seeded();
    const hit = mgr.findMatch({
      question: "各渠道的付费用户数是多少",
      datasets: ["users"],
      schemaFingerprint: "fp-v2-CHANGED",
    });
    expect(hit).not.toBeNull();
    expect(hit!.fingerprintOk).toBe(false);
  });

  it("recordHit 更新命中统计", () => {
    const mgr = seeded();
    const hit = mgr.findMatch({ question: "各渠道的付费用户数是多少", datasets: ["users"] });
    expect(hit).not.toBeNull();
    mgr.recordHit(hit!.entry.id);
    mgr.recordHit(hit!.entry.id);
    const entry = mgr.list().find((e) => e.id === hit!.entry.id)!;
    expect(entry.hitCount).toBe(2);
    expect(entry.lastUsedAt).toBeTruthy();
  });

  it("hasSql 供晋升推荐去重", () => {
    const mgr = seeded();
    expect(mgr.hasSql("SELECT channel, count(*) FROM users WHERE paid GROUP BY channel")).toBe(true);
    expect(mgr.hasSql("SELECT 999")).toBe(false);
  });
});
