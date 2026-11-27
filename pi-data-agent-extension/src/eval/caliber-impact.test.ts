/**
 * v0.33 KC-2 — 口径影响面与回放
 *
 * 钉五件事（spec §6.3）：
 * 1. 影响面只匹配真正用过该口径的 provenance（id 为准）
 * 2. 回放五态：same / changed / no_baseline / blocked / error
 * 3. 回放不写任何文件（历史、口径、provenance 全部原样）
 * 4. 上限：一次 ≤20 条；未使用该口径的记录拒绝回放
 * 5. 安全链与行数/超时上限生效
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import express from "express";
import { request } from "node:http";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  listCaliberImpact,
  replayCaliberImpact,
  usesCaliber,
  REPLAY_MAX_ITEMS,
  REPLAY_MAX_ROWS,
} from "../dashboard/services/caliber-impact.js";
import { createCalibersRouter } from "../dashboard/routes/calibers.js";
import { summarizeResult } from "../trust/answer-card.js";
import type { Provenance } from "../trust/types.js";

const CALIBER = "metric_1";

function prov(over: Partial<Provenance> & { id: string }): Provenance {
  return {
    createdAt: "2026-11-20T00:00:00Z",
    executedBy: "query_data",
    intent: "问销售额",
    sql: "SELECT 1 AS v",
    sqlHash: "sha256:x",
    tables: ["orders"],
    calibers: [{ kind: "default", id: CALIBER, name: "销售额", definition: "SUM(amount)" }],
    checks: [],
    rowCount: 1,
    ...over,
  };
}

function seedProvenance(projectDir: string, records: Provenance[]): void {
  mkdirSync(join(projectDir, "provenance"), { recursive: true });
  writeFileSync(
    join(projectDir, "provenance", "index.json"),
    JSON.stringify({ data: records, revision: 1, updatedAt: "", schemaVersion: 2 }),
    "utf-8",
  );
}

function digestOf(rows: unknown[][], rowCount = rows.length) {
  return summarizeResult({ columns: [{ name: "v" }], rows, totalRowCount: rowCount, truncated: false });
}

/** 默认放行的安全层（单独测 blocked 时再覆盖） */
function permissiveSecurity() {
  return {
    checkSql: () => ({ action: "allow" as const }),
    isReadOnly: () => true,
  };
}

function engineOf(rows: unknown[][], rowCount = rows.length) {
  const calls: Array<{ sql: string; timeoutMs?: number; limits?: unknown }> = [];
  return {
    calls,
    async query(sql: string, timeoutMs?: number, limits?: { maxRows?: number; maxBytes?: number }) {
      calls.push({ sql, timeoutMs, limits });
      return {
        columns: [{ name: "v", type: "INTEGER" }],
        rows,
        totalRowCount: rowCount,
        returnedRowCount: rows.length,
        truncated: false,
      };
    },
  };
}

describe("KC-2 影响面", () => {
  let projectDir: string;

  beforeEach(() => {
    projectDir = mkdtempSync(join(tmpdir(), "pi-impact-"));
  });

  afterEach(() => {
    rmSync(projectDir, { recursive: true, force: true });
  });

  it("只挑出用过该口径的记录，返回字段齐备", () => {
    seedProvenance(projectDir, [
      prov({ id: "p1", resultSummary: { rowCount: 3, digest: "sha256:a", sampledRows: 3 } }),
      prov({ id: "p2", calibers: [{ kind: "model", name: "模型口径", definition: "无" }] }),
      prov({
        id: "p3",
        createdAt: "2026-11-21T00:00:00Z",
        executedBy: "sql_runner",
        intent: "又问一次",
      }),
    ]);

    const items = listCaliberImpact(projectDir, CALIBER);
    expect(items.map((i) => i.provenanceId)).toEqual(["p3", "p1"]); // 新 → 旧
    expect(items[1]).toMatchObject({
      provenanceId: "p1",
      outlet: "query_data",
      question: "问销售额",
      rowCount: 1,
      sql: "SELECT 1 AS v",
      hasDigest: true,
    });
    expect(items[0].hasDigest).toBe(false);
  });

  it("已验证口径按 entry id 也能匹配", () => {
    seedProvenance(projectDir, [
      prov({ id: "p1", calibers: [{ kind: "verified", id: "vq_9", name: "销售额", definition: "SELECT 1" }] }),
    ]);
    expect(listCaliberImpact(projectDir, "vq_9")).toHaveLength(1);
    expect(listCaliberImpact(projectDir, CALIBER)).toHaveLength(0);
  });

  it("limit 生效且有上限", () => {
    seedProvenance(projectDir, Array.from({ length: 30 }, (_, i) => prov({ id: `p${i}` })));
    expect(listCaliberImpact(projectDir, CALIBER, 5)).toHaveLength(5);
    expect(listCaliberImpact(projectDir, CALIBER, 999)).toHaveLength(30);
  });

  it("没有 provenance 时返回空数组而不是报错", () => {
    expect(listCaliberImpact(projectDir, CALIBER)).toEqual([]);
  });

  it("usesCaliber 对空 calibers 安全", () => {
    expect(usesCaliber(prov({ id: "p", calibers: [] }), CALIBER)).toBe(false);
  });
});

describe("KC-2 回放", () => {
  let projectDir: string;

  beforeEach(() => {
    projectDir = mkdtempSync(join(tmpdir(), "pi-replay-"));
  });

  afterEach(() => {
    rmSync(projectDir, { recursive: true, force: true });
  });

  it("结果一致 → same", async () => {
    const rows = [[1], [2]];
    seedProvenance(projectDir, [prov({ id: "p1", sql: "SELECT v FROM t", resultSummary: digestOf(rows) })]);
    const engine = engineOf(rows);

    const [outcome] = await replayCaliberImpact({
      projectDir, caliberId: CALIBER, provenanceIds: ["p1"], engine, security: permissiveSecurity(),
    });

    expect(outcome).toMatchObject({ provenanceId: "p1", ok: true, status: "same", newRowCount: 2 });
    expect(outcome.newDigest).toBe(digestOf(rows).digest);
    // 走的是原 SQL，且套了 10s 超时与 5000 行上限
    expect(engine.calls[0].sql).toBe("SELECT v FROM t");
    expect(engine.calls[0].timeoutMs).toBe(10_000);
    expect(engine.calls[0].limits).toMatchObject({ maxRows: REPLAY_MAX_ROWS });
  });

  it("行数或内容变了 → changed，并说明差异", async () => {
    seedProvenance(projectDir, [prov({ id: "p1", resultSummary: digestOf([[1], [2]]) })]);
    const engine = engineOf([[1], [2], [3]]);

    const [outcome] = await replayCaliberImpact({
      projectDir, caliberId: CALIBER, provenanceIds: ["p1"], engine, security: permissiveSecurity(),
    });
    expect(outcome.status).toBe("changed");
    expect(outcome.ok).toBe(true);
    expect(outcome.newRowCount).toBe(3);
    expect(outcome.message).toContain("2 → 3");
  });

  it("旧记录没有结果摘要 → no_baseline（跑成功但不比对）", async () => {
    seedProvenance(projectDir, [prov({ id: "p1" })]);
    const [outcome] = await replayCaliberImpact({
      projectDir, caliberId: CALIBER, provenanceIds: ["p1"], engine: engineOf([[7]]), security: permissiveSecurity(),
    });
    expect(outcome.status).toBe("no_baseline");
    expect(outcome.ok).toBe(true);
    expect(outcome.newRowCount).toBe(1);
  });

  it("安全层拒绝 → blocked，且根本不执行", async () => {
    seedProvenance(projectDir, [prov({ id: "p1" })]);
    const engine = engineOf([[1]]);
    const security = { checkSql: () => ({ action: "block", reason: "命中危险模式" }), isReadOnly: () => true };

    const [outcome] = await replayCaliberImpact({
      projectDir, caliberId: CALIBER, provenanceIds: ["p1"], engine, security,
    });
    expect(outcome).toMatchObject({ ok: false, status: "blocked", message: "命中危险模式" });
    expect(engine.calls).toHaveLength(0);
  });

  it("非只读 SQL → blocked", async () => {
    seedProvenance(projectDir, [prov({ id: "p1", sql: "DELETE FROM t" })]);
    const engine = engineOf([[1]]);
    const security = { checkSql: () => ({ action: "allow" }), isReadOnly: () => false };

    const [outcome] = await replayCaliberImpact({
      projectDir, caliberId: CALIBER, provenanceIds: ["p1"], engine, security,
    });
    expect(outcome).toMatchObject({ ok: false, status: "blocked" });
    expect(engine.calls).toHaveLength(0);
  });

  it("执行抛错（超时 / SQL 失效）→ error；记录不存在也是 error", async () => {
    seedProvenance(projectDir, [prov({ id: "p1" })]);
    const failing = { async query() { throw new Error("查询超时（10000ms）"); } };

    const [failed] = await replayCaliberImpact({
      projectDir, caliberId: CALIBER, provenanceIds: ["p1"], engine: failing as any, security: permissiveSecurity(),
    });
    expect(failed).toMatchObject({ ok: false, status: "error" });
    expect(failed.message).toContain("超时");

    const [missing] = await replayCaliberImpact({
      projectDir, caliberId: CALIBER, provenanceIds: ["prov-不存在"], engine: engineOf([[1]]), security: permissiveSecurity(),
    });
    expect(missing).toMatchObject({ ok: false, status: "error" });
    expect(missing.message).toContain("不存在");
  });

  it("未使用该口径的记录拒绝回放（fail-closed，不变成任意 SQL 通道）", async () => {
    seedProvenance(projectDir, [
      prov({ id: "other", calibers: [{ kind: "model", name: "模型", definition: "无" }] }),
    ]);
    const engine = engineOf([[1]]);
    const [outcome] = await replayCaliberImpact({
      projectDir, caliberId: CALIBER, provenanceIds: ["other"], engine, security: permissiveSecurity(),
    });
    expect(outcome).toMatchObject({ ok: false, status: "error" });
    expect(outcome.message).toContain("未使用这条口径");
    expect(engine.calls).toHaveLength(0);
  });

  it("一次最多 20 条，超出部分不执行", async () => {
    const records = Array.from({ length: 30 }, (_, i) => prov({ id: `p${i}` }));
    seedProvenance(projectDir, records);
    const engine = engineOf([[1]]);

    const outcomes = await replayCaliberImpact({
      projectDir, caliberId: CALIBER, provenanceIds: records.map((r) => r.id), engine, security: permissiveSecurity(),
    });
    expect(outcomes).toHaveLength(REPLAY_MAX_ITEMS);
    expect(engine.calls).toHaveLength(REPLAY_MAX_ITEMS);
  });

  it("重复 id 去重，只跑一次", async () => {
    seedProvenance(projectDir, [prov({ id: "p1" })]);
    const engine = engineOf([[1]]);
    const outcomes = await replayCaliberImpact({
      projectDir, caliberId: CALIBER, provenanceIds: ["p1", "p1", "p1"], engine, security: permissiveSecurity(),
    });
    expect(outcomes).toHaveLength(1);
    expect(engine.calls).toHaveLength(1);
  });

  it("一条失败不拖累其余条目", async () => {
    seedProvenance(projectDir, [prov({ id: "p1" }), prov({ id: "p2" })]);
    let n = 0;
    const flaky = {
      async query() {
        n += 1;
        if (n === 1) throw new Error("boom");
        return { columns: [], rows: [[1]], totalRowCount: 1, returnedRowCount: 1, truncated: false };
      },
    };
    const outcomes = await replayCaliberImpact({
      projectDir, caliberId: CALIBER, provenanceIds: ["p1", "p2"], engine: flaky as any, security: permissiveSecurity(),
    });
    expect(outcomes.map((o) => o.status)).toEqual(["error", "no_baseline"]);
  });

  it("回放不写任何文件：provenance / 口径定义原样", async () => {
    const records = [prov({ id: "p1", resultSummary: digestOf([[1]]) })];
    seedProvenance(projectDir, records);
    const metricsPath = join(projectDir, "metrics.json");
    writeFileSync(metricsPath, JSON.stringify({ data: [], revision: 1, updatedAt: "", schemaVersion: 2 }), "utf-8");

    const before = readFileSync(join(projectDir, "provenance", "index.json"), "utf-8");
    const beforeMetrics = readFileSync(metricsPath, "utf-8");

    await replayCaliberImpact({
      projectDir, caliberId: CALIBER, provenanceIds: ["p1"], engine: engineOf([[1]]), security: permissiveSecurity(),
    });

    expect(readFileSync(join(projectDir, "provenance", "index.json"), "utf-8")).toBe(before);
    expect(readFileSync(metricsPath, "utf-8")).toBe(beforeMetrics);
  });
});

// ===========================================================================
// 路由层
// ===========================================================================

async function callApp(
  app: express.Application,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      const payload = body === undefined ? "" : JSON.stringify(body);
      const req = request(
        {
          hostname: "127.0.0.1",
          port: addr.port,
          path,
          method,
          headers: payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {},
        },
        (res) => {
          let data = "";
          res.setEncoding("utf-8");
          res.on("data", (chunk: string) => { data += chunk; });
          res.on("end", () => { server.close(); resolve({ status: res.statusCode ?? 0, body: data }); });
        },
      );
      req.on("error", (err) => { server.close(); reject(err); });
      if (payload) req.write(payload);
      req.end();
    });
  });
}

function mountRouter(projectDir: string, engine: any) {
  const app = express();
  app.use(express.json());
  app.use(createCalibersRouter({ projectDir, cwd: projectDir, engine } as any));
  return app;
}

describe("KC-2 路由", () => {
  let projectDir: string;
  let engine: ReturnType<typeof engineOf>;

  beforeEach(() => {
    projectDir = mkdtempSync(join(tmpdir(), "pi-impact-route-"));
    mkdirSync(join(projectDir, "uploads"), { recursive: true });
    seedProvenance(projectDir, [
      prov({ id: "p1", resultSummary: digestOf([[1]]) }),
      prov({ id: "p2", calibers: [{ kind: "model", name: "模型", definition: "无" }] }),
    ]);
    engine = engineOf([[1]]);
  });

  afterEach(() => {
    rmSync(projectDir, { recursive: true, force: true });
  });

  it("GET 影响面返回匹配项", async () => {
    const res = await callApp(mountRouter(projectDir, engine), "GET", `/api/calibers/${CALIBER}/impact?limit=10`);
    expect(res.status).toBe(200);
    const data = JSON.parse(res.body).data;
    expect(data.caliberId).toBe(CALIBER);
    expect(data.items.map((i: { provenanceId: string }) => i.provenanceId)).toEqual(["p1"]);
  });

  it("GET 非法 id → 400", async () => {
    const res = await callApp(mountRouter(projectDir, engine), "GET", "/api/calibers/%20%20/impact");
    expect(res.status).toBe(400);
  });

  it("POST 回放返回五态之一", async () => {
    const res = await callApp(
      mountRouter(projectDir, engine),
      "POST",
      `/api/calibers/${CALIBER}/impact/replay`,
      { provenanceIds: ["p1"] },
    );
    expect(res.status).toBe(200);
    const data = JSON.parse(res.body).data;
    expect(data.results).toHaveLength(1);
    expect(data.results[0].status).toBe("same");
  });

  it("POST 空数组 / 超过 20 条 / engine 缺失分别 400 / 400 / 503", async () => {
    const app = mountRouter(projectDir, engine);
    expect((await callApp(app, "POST", `/api/calibers/${CALIBER}/impact/replay`, { provenanceIds: [] })).status).toBe(400);

    const tooMany = Array.from({ length: 21 }, (_, i) => `p${i}`);
    const over = await callApp(app, "POST", `/api/calibers/${CALIBER}/impact/replay`, { provenanceIds: tooMany });
    expect(over.status).toBe(400);
    expect(JSON.parse(over.body).error.code).toBe("REPLAY_TOO_MANY");

    const noEngine = await callApp(
      mountRouter(projectDir, null),
      "POST",
      `/api/calibers/${CALIBER}/impact/replay`,
      { provenanceIds: ["p1"] },
    );
    expect(noEngine.status).toBe(503);
  });
});
