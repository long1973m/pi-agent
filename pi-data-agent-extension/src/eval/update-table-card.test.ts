/**
 * v0.35 — update_table_card 工具验收测试（vitest）
 *
 * 覆盖：
 * - 新建卡片：无卡片时写入 summary + 数组字段 → 落盘 ai-drafted / fingerprint 非空 / stale=false
 * - 部分更新：只传 boundaries → 原有 summary 等字段保留
 * - 已确认卡片保护：user-confirmed + 不传 overwrite_confirmed → 拒绝且不写盘
 * - 显式覆盖：overwrite_confirmed=true → 可覆盖，状态仍降级为 ai-drafted
 * - 表不存在 → 错误且不写盘
 * - 无任何内容字段 → 错误且不写盘
 *
 * 隔离模式：mkdtempSync 临时目录，不写共享 session.duckdb。
 */

import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { TableCardStore } from "../table-cards/store.js";
import { DuckDBEngine } from "../engine/duckdb.js";
import { createUpdateTableCardTool } from "../tools/update-table-card.js";

let tmpDir: string | null = null;
let engine: DuckDBEngine | null = null;

function makeTmpDir(): string {
  tmpDir = mkdtempSync(join(tmpdir(), "pi-update-table-card-test-"));
  return tmpDir;
}

async function setupEngine(withTable: boolean): Promise<DuckDBEngine> {
  const dir = makeTmpDir();
  engine = new DuckDBEngine({
    dbPath: join(dir, "session.duckdb"),
    previewLimit: 100,
    outputDir: join(dir, "output"),
  });
  await engine.init();
  if (withTable) {
    await engine.exec("CREATE OR REPLACE TABLE orders (order_id INTEGER, amount DOUBLE)");
  }
  return engine;
}

/** 构造工具并直调 execute（runtime 只带工具需要的字段，缺省部分用 any 收敛） */
function makeTool(store: TableCardStore, eng: DuckDBEngine) {
  return createUpdateTableCardTool({
    getRuntime: () => ({ engine: eng, tableCards: store } as any),
  });
}

async function callTool(
  store: TableCardStore,
  eng: DuckDBEngine,
  args: Record<string, unknown>,
): Promise<{ text: string; details: any }> {
  const tool = makeTool(store, eng);
  const result = await (tool.execute as any)("call-1", args, undefined, undefined, undefined);
  return {
    text: result.content[0].text as string,
    details: result.details,
  };
}

afterEach(async () => {
  if (engine) {
    await engine.close();
    engine = null;
  }
  if (tmpDir && existsSync(tmpDir)) {
    rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = null;
  }
});

describe("v0.35 update_table_card", () => {
  it("新建卡片：写入 summary + 数组字段 → ai-drafted / fingerprint 非空 / stale=false", async () => {
    const dir = makeTmpDir();
    const eng = await setupEngine(true);
    const store = new TableCardStore(dir);

    const r = await callTool(store, eng, {
      table_name: "orders",
      summary: "支付订单明细表",
      suitableFor: ["GMV 分析", "复购分析"],
      boundaries: ["不含已取消订单"],
      whenToUse: ["销售额类问题"],
      tags: ["订单", "交易"],
    });

    expect(r.text).toContain("已写入表卡片「orders」");
    expect(r.details.status).toBe("ai-drafted");
    expect(r.details.fieldsWritten).toEqual(["summary", "suitableFor", "boundaries", "whenToUse", "tags"]);

    const card = store.get("orders")!;
    expect(card.status).toBe("ai-drafted");
    expect(card.summary).toBe("支付订单明细表");
    expect(card.suitableFor).toEqual(["GMV 分析", "复购分析"]);
    expect(card.boundaries).toEqual(["不含已取消订单"]);
    expect(card.fingerprint.length).toBeGreaterThan(0);
    expect(card.stale).toBe(false);
  });

  it("部分更新：只传 boundaries → 原有 summary/其它字段保留", async () => {
    const dir = makeTmpDir();
    const eng = await setupEngine(true);
    const store = new TableCardStore(dir);

    await callTool(store, eng, {
      table_name: "orders",
      summary: "支付订单明细表",
      suitableFor: ["GMV 分析"],
      tags: ["订单"],
    });

    const r = await callTool(store, eng, {
      table_name: "orders",
      boundaries: ["只含 2025 年以后数据", "不含已取消订单"],
    });
    expect(r.details.fieldsWritten).toEqual(["boundaries"]);

    const card = store.get("orders")!;
    expect(card.summary).toBe("支付订单明细表");
    expect(card.suitableFor).toEqual(["GMV 分析"]);
    expect(card.tags).toEqual(["订单"]);
    expect(card.boundaries).toEqual(["只含 2025 年以后数据", "不含已取消订单"]);
  });

  it("已确认卡片保护：user-confirmed + 未传 overwrite_confirmed → 拒绝且文件未被改写", async () => {
    const dir = makeTmpDir();
    const eng = await setupEngine(true);
    const store = new TableCardStore(dir);

    const created = store.put("orders", { summary: "用户确认过的卡", status: "user-confirmed" }, -1);
    const before = store.get("orders")!;

    const r = await callTool(store, eng, {
      table_name: "orders",
      summary: "Agent 想改成的卡",
    });

    expect(r.details.error).toBe("card_confirmed");
    expect(r.text).toContain("已由用户确认");

    const after = store.get("orders")!;
    expect(after.summary).toBe("用户确认过的卡");
    expect(after.status).toBe("user-confirmed");
    expect(store.list().revision).toBe(created.revision); // revision 不变 = 未写盘
    expect(after.updatedAt).toBe(before.updatedAt);
  });

  it("显式覆盖：overwrite_confirmed=true → 可覆盖，结果状态仍是 ai-drafted", async () => {
    const dir = makeTmpDir();
    const eng = await setupEngine(true);
    const store = new TableCardStore(dir);

    store.put("orders", { summary: "用户确认过的卡", status: "user-confirmed" }, -1);

    const r = await callTool(store, eng, {
      table_name: "orders",
      summary: "Agent 重写的卡",
      overwrite_confirmed: true,
    });
    expect(r.details.status).toBe("ai-drafted");

    const card = store.get("orders")!;
    expect(card.summary).toBe("Agent 重写的卡");
    // 降级确认是预期行为：Agent 覆盖后需用户重新确认
    expect(card.status).toBe("ai-drafted");
    expect(card.stale).toBe(false);
  });

  it("表不存在 → 错误且不写盘", async () => {
    const dir = makeTmpDir();
    const eng = await setupEngine(true);
    const store = new TableCardStore(dir);

    const r = await callTool(store, eng, {
      table_name: "no_such_table",
      summary: "不存在的表",
    });
    expect(r.details.error).toBe("table_not_found");
    expect(r.text).toContain('Table "no_such_table" not found');

    expect(store.list().cards).toHaveLength(0);
    expect(store.list().revision).toBe(0);
  });

  it("没有任何内容字段 → 错误且不写盘", async () => {
    const dir = makeTmpDir();
    const eng = await setupEngine(true);
    const store = new TableCardStore(dir);

    const r = await callTool(store, eng, { table_name: "orders" });
    expect(r.details.error).toBe("no_content");
    expect(r.text).toContain("nothing to write");

    expect(store.list().cards).toHaveLength(0);
    expect(store.list().revision).toBe(0);
  });
});
