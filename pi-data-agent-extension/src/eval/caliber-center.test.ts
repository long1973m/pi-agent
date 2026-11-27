/**
 * v0.33 KC-1 — 口径中心聚合 + 命中统计
 *
 * 钉五件事（spec §6.1 / §6.2）：
 * 1. 四类定义聚合（metric / default / verified / dictionary）
 * 2. 同名不合并——id 是唯一键
 * 3. 命中计数递增（MetricStore.recordHit 走 revision）
 * 4. hitCount=0 单独可辨（unusedCount）
 * 5. 旧数据无 hitCount 字段可读，且切项目只见本项目
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import express from "express";
import { request } from "node:http";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { listCalibers, recordCaliberHits, CALIBER_KIND_LABELS } from "../dashboard/services/caliber-center.js";
import { MetricStore } from "../dashboard/services/metric-store.js";
import { createCalibersRouter } from "../dashboard/routes/calibers.js";

function metricsFile(metrics: unknown[], revision = 1) {
  return JSON.stringify({ data: metrics, revision, updatedAt: "2026-11-27T00:00:00Z", schemaVersion: 2 });
}

const BASE_METRIC = {
  name: "销售额",
  definition: "SUM(amount)，不含退货",
  datasets: ["orders"],
  status: "user-confirmed",
  source: "user",
  revision: 0,
  updatedAt: "2026-11-20T00:00:00Z",
  archived: false,
};

describe("KC-1 口径中心聚合", () => {
  let projectDir: string;

  beforeEach(() => {
    projectDir = mkdtempSync(join(tmpdir(), "pi-calibers-"));
  });

  afterEach(() => {
    rmSync(projectDir, { recursive: true, force: true });
  });

  it("四类定义各自归位，按 kind 分组排序", () => {
    writeFileSync(join(projectDir, "metrics.json"), metricsFile([
      { ...BASE_METRIC, id: "m1" },
      { ...BASE_METRIC, id: "d1", name: "客单价", kind: "default-caliber", granularity: "per-order", denominator: "有效订单数", includeReturns: false },
    ]), "utf-8");
    writeFileSync(join(projectDir, "verified-queries.json"), JSON.stringify({
      data: [{
        id: "vq1", question: "各月销售额趋势", questionVariants: [], sql: "SELECT 1",
        datasets: ["orders"], schemaFingerprint: null, metricIds: [], verifiedBy: "用户",
        verifiedAt: "2026-11-21T00:00:00Z", enabled: true, hitCount: 3,
      }],
      revision: 1, updatedAt: "", schemaVersion: 2,
    }), "utf-8");
    writeFileSync(join(projectDir, "data-dictionary.json"), JSON.stringify({
      data: [{
        tableName: "orders",
        columns: [
          { name: "amount", type: "DOUBLE", inferredMeaning: "金额", userMeaning: "订单实付金额（含运费）", status: "user-confirmed", confirmedAt: "2026-11-19T00:00:00Z" },
          { name: "id", type: "VARCHAR", inferredMeaning: "ID", status: "ai-guessed" },
        ],
        generatedAt: "", status: "validated",
      }],
      revision: 1, updatedAt: "", schemaVersion: 2,
    }), "utf-8");

    const view = listCalibers(projectDir);
    expect(view.items.map((i) => i.kind)).toEqual(["metric", "default", "verified", "dictionary"]);
    expect(view.counts).toEqual({ metric: 1, default: 1, verified: 1, dictionary: 1 });

    const dictItem = view.items.find((i) => i.kind === "dictionary")!;
    expect(dictItem.id).toBe("dict:orders.amount");
    expect(dictItem.definition).toContain("实付金额");
    // ai-guessed 的列不进口径中心
    expect(view.items.some((i) => i.id === "dict:orders.id")).toBe(false);

    const defaultItem = view.items.find((i) => i.kind === "default")!;
    expect(defaultItem.granularity).toBe("每单");
    expect(defaultItem.denominator).toBe("有效订单数");
    expect(defaultItem.includeReturns).toBe(false);
  });

  it("同名不合并：指标与已验证口径同叫「销售额」就是两行", () => {
    writeFileSync(join(projectDir, "metrics.json"), metricsFile([{ ...BASE_METRIC, id: "m1", name: "销售额" }]), "utf-8");
    writeFileSync(join(projectDir, "verified-queries.json"), JSON.stringify({
      data: [{
        id: "vq1", question: "销售额", questionVariants: [], sql: "SELECT 1", datasets: ["orders"],
        schemaFingerprint: null, metricIds: [], verifiedBy: "用户", verifiedAt: "2026-11-21T00:00:00Z",
        enabled: true, hitCount: 0,
      }],
      revision: 1, updatedAt: "", schemaVersion: 2,
    }), "utf-8");

    const view = listCalibers(projectDir);
    const sameName = view.items.filter((i) => i.name === "销售额");
    expect(sameName).toHaveLength(2);
    expect(new Set(sameName.map((i) => i.kind))).toEqual(new Set(["metric", "verified"]));
  });

  it("组内按 hitCount 倒序", () => {
    writeFileSync(join(projectDir, "metrics.json"), metricsFile([
      { ...BASE_METRIC, id: "m1", name: "少用", hitCount: 1 },
      { ...BASE_METRIC, id: "m2", name: "多用", hitCount: 9 },
      { ...BASE_METRIC, id: "m3", name: "没用" },
    ]), "utf-8");

    const names = listCalibers(projectDir).items.map((i) => i.name);
    expect(names).toEqual(["多用", "少用", "没用"]);
  });

  it("hitCount=0 单独可辨：unusedCount 只数可计数定义，不含字典", () => {
    writeFileSync(join(projectDir, "metrics.json"), metricsFile([
      { ...BASE_METRIC, id: "m1", name: "用过", hitCount: 2 },
      { ...BASE_METRIC, id: "m2", name: "没用过" },
    ]), "utf-8");
    writeFileSync(join(projectDir, "data-dictionary.json"), JSON.stringify({
      data: [{ tableName: "t", columns: [{ name: "c", type: "VARCHAR", inferredMeaning: "x", userMeaning: "用户定义", status: "user-confirmed" }], generatedAt: "", status: "validated" }],
      revision: 1, updatedAt: "", schemaVersion: 2,
    }), "utf-8");

    const view = listCalibers(projectDir);
    expect(view.items.find((i) => i.id === "m2")!.hitCount).toBe(0);
    expect(view.items.find((i) => i.kind === "dictionary")!.hitCount).toBeUndefined();
    expect(view.unusedCount).toBe(1);
  });

  it("旧数据没有 hitCount / granularity 也能读，缺省视为 0", () => {
    writeFileSync(join(projectDir, "metrics.json"), metricsFile([{ ...BASE_METRIC, id: "m1" }]), "utf-8");
    const item = listCalibers(projectDir).items[0];
    expect(item.hitCount).toBe(0);
    expect(item.granularity).toBeUndefined();
    expect(item.active).toBe(true);
  });

  it("裸数组格式（迁移前）也能读", () => {
    writeFileSync(join(projectDir, "metrics.json"), JSON.stringify([{ ...BASE_METRIC, id: "m1" }]), "utf-8");
    expect(listCalibers(projectDir).items).toHaveLength(1);
  });

  it("归档条目与 legacy 历史口径不出现在口径中心", () => {
    writeFileSync(join(projectDir, "metrics.json"), metricsFile([
      { ...BASE_METRIC, id: "m1" },
      { ...BASE_METRIC, id: "m2", name: "已归档", archived: true },
      { ...BASE_METRIC, id: "m3", name: "历史口径", legacyCaliber: true },
    ]), "utf-8");
    const ids = listCalibers(projectDir).items.map((i) => i.id);
    expect(ids).toEqual(["m1"]);
  });

  it("停用的默认口径 active=false，但仍然在列表中（能看见、能重新启用）", () => {
    writeFileSync(join(projectDir, "metrics.json"), metricsFile([
      { ...BASE_METRIC, id: "d1", kind: "default-caliber", active: false },
    ]), "utf-8");
    const item = listCalibers(projectDir).items[0];
    expect(item.kind).toBe("default");
    expect(item.active).toBe(false);
  });

  it("来源文件损坏 / 缺失不拖垮整页", () => {
    writeFileSync(join(projectDir, "verified-queries.json"), "{ 这不是 JSON", "utf-8");
    writeFileSync(join(projectDir, "metrics.json"), metricsFile([{ ...BASE_METRIC, id: "m1" }]), "utf-8");
    const view = listCalibers(projectDir);
    expect(view.items).toHaveLength(1);
    expect(view.items[0].id).toBe("m1");
  });

  it("两个项目互不可见", () => {
    const other = mkdtempSync(join(tmpdir(), "pi-calibers-other-"));
    try {
      writeFileSync(join(projectDir, "metrics.json"), metricsFile([{ ...BASE_METRIC, id: "a", name: "A 项目指标" }]), "utf-8");
      writeFileSync(join(other, "metrics.json"), metricsFile([{ ...BASE_METRIC, id: "b", name: "B 项目指标" }]), "utf-8");

      expect(listCalibers(projectDir).items.map((i) => i.id)).toEqual(["a"]);
      expect(listCalibers(other).items.map((i) => i.id)).toEqual(["b"]);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it("kind 文案齐备，前端不必自己拼", () => {
    expect(Object.keys(CALIBER_KIND_LABELS)).toEqual(["metric", "default", "verified", "dictionary"]);
  });
});

describe("KC-1 命中统计", () => {
  let projectDir: string;

  beforeEach(() => {
    projectDir = mkdtempSync(join(tmpdir(), "pi-caliber-hits-"));
  });

  afterEach(() => {
    rmSync(projectDir, { recursive: true, force: true });
  });

  it("recordHit 递增 hitCount 并写 lastUsedAt，同时推进 revision", () => {
    writeFileSync(join(projectDir, "metrics.json"), metricsFile([
      { ...BASE_METRIC, id: "d1", kind: "default-caliber" },
    ], 1), "utf-8");

    const store = new MetricStore(projectDir);
    expect(store.recordHit("d1", new Date("2026-11-27T08:00:00Z"))).toBe(true);
    expect(store.recordHit("d1", new Date("2026-11-27T09:00:00Z"))).toBe(true);

    const item = listCalibers(projectDir).items.find((i) => i.id === "d1")!;
    expect(item.hitCount).toBe(2);
    expect(item.lastUsedAt).toBe("2026-11-27T09:00:00.000Z");
  });

  it("recordCaliberHits 一次记多个，去重后各加一次", () => {
    writeFileSync(join(projectDir, "metrics.json"), metricsFile([
      { ...BASE_METRIC, id: "d1", kind: "default-caliber", name: "客单价" },
      { ...BASE_METRIC, id: "d2", kind: "default-caliber", name: "复购率" },
    ], 1), "utf-8");

    expect(recordCaliberHits(projectDir, ["d1", "d1", "d2"])).toBe(2);
    const items = listCalibers(projectDir).items;
    expect(items.find((i) => i.id === "d1")!.hitCount).toBe(1);
    expect(items.find((i) => i.id === "d2")!.hitCount).toBe(1);
    expect(recordCaliberHits(projectDir, [])).toBe(0);
  });

  it("计数失败静默返回，绝不抛错（口径不存在 / 文件损坏 / legacy）", () => {
    writeFileSync(join(projectDir, "metrics.json"), metricsFile([
      { ...BASE_METRIC, id: "legacy1", legacyCaliber: true },
    ], 1), "utf-8");

    expect(() => recordCaliberHits(projectDir, ["不存在"])).not.toThrow();
    expect(recordCaliberHits(projectDir, ["不存在"])).toBe(0);
    expect(recordCaliberHits(projectDir, ["legacy1"])).toBe(0);

    const broken = mkdtempSync(join(tmpdir(), "pi-caliber-broken-"));
    try {
      writeFileSync(join(broken, "metrics.json"), "坏掉的 JSON", "utf-8");
      expect(() => recordCaliberHits(broken, ["x"])).not.toThrow();
    } finally {
      rmSync(broken, { recursive: true, force: true });
    }
  });

  it("计数不改定义本身（name/definition/datasets 原样）", () => {
    writeFileSync(join(projectDir, "metrics.json"), metricsFile([
      { ...BASE_METRIC, id: "d1", kind: "default-caliber", notes: "别动我" },
    ], 1), "utf-8");

    recordCaliberHits(projectDir, ["d1"]);
    const item = listCalibers(projectDir).items[0];
    expect(item.name).toBe("销售额");
    expect(item.definition).toBe("SUM(amount)，不含退货");
    expect(item.datasets).toEqual(["orders"]);
  });
});

// ===========================================================================
// 路由层
// ===========================================================================

function callGet(app: express.Application, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      const req = request({ hostname: "127.0.0.1", port: addr.port, path, method: "GET" }, (res) => {
        let data = "";
        res.setEncoding("utf-8");
        res.on("data", (chunk: string) => { data += chunk; });
        res.on("end", () => { server.close(); resolve({ status: res.statusCode ?? 0, body: data }); });
      });
      req.on("error", (err) => { server.close(); reject(err); });
      req.end();
    });
  });
}

describe("KC-1 口径路由", () => {
  let projectDir: string;
  let app: express.Application;

  beforeEach(() => {
    projectDir = mkdtempSync(join(tmpdir(), "pi-caliber-route-"));
    mkdirSync(join(projectDir, "uploads"), { recursive: true });
    writeFileSync(join(projectDir, "metrics.json"), metricsFile([
      { ...BASE_METRIC, id: "m1" },
      { ...BASE_METRIC, id: "d1", name: "客单价", kind: "default-caliber", hitCount: 4 },
    ]), "utf-8");

    app = express();
    app.use(express.json());
    app.use(createCalibersRouter({ projectDir, cwd: projectDir } as any));
  });

  afterEach(() => {
    rmSync(projectDir, { recursive: true, force: true });
  });

  it("GET /api/calibers 返回列表 + counts + labels", async () => {
    const res = await callGet(app, "/api/calibers");
    expect(res.status).toBe(200);
    const data = JSON.parse(res.body).data;
    expect(data.items).toHaveLength(2);
    expect(data.counts.metric).toBe(1);
    expect(data.counts.default).toBe(1);
    expect(data.labels.default).toBe("默认口径");
    // 分组优先（metric 在 default 前），组内按 hitCount 倒序
    expect(data.items.map((i: { kind: string }) => i.kind)).toEqual(["metric", "default"]);
    expect(data.items[1].id).toBe("d1");
    expect(data.items[1].hitCount).toBe(4);
  });
});
