/**
 * v0.27 P2 — AI 上下文里的远程表
 *
 * 只验装配层（纯函数 + 假引擎），不连 MySQL：
 * - 远程表名进 P-02，带别名说明
 * - 最多 20 条，超出写「等 N 张」
 * - 不调 getTableOverview（不 COUNT）
 * - 截断发生在远程段末尾，不挤掉本地表
 * - 本地空 + 远程有 → 仍然注入（MySQL 项目的典型形态）
 */

import { describe, it, expect } from "vitest";
import {
  renderNavContextParts,
  renderRemoteTablesSection,
  NAV_CHAR_BUDGET,
  type NavRemoteTableInfo,
} from "../navigation/nav-context.js";

function makeRemote(n: number, catalog = "alias_db"): NavRemoteTableInfo[] {
  return Array.from({ length: n }, (_, i) => ({ catalog, qualified: `${catalog}.t${i}` }));
}

describe("renderRemoteTablesSection", () => {
  it("按 catalog 分组，说明别名作前缀", () => {
    const text = renderRemoteTablesSection([
      { catalog: "shop", qualified: "shop.orders" },
      { catalog: "shop", qualified: "shop.customers" },
    ]);
    expect(text).toContain("远程库 shop（只读，别名作表名前缀）");
    expect(text).toContain("shop.orders, shop.customers");
  });

  it("最多 20 条，超出写「等 N 张」", () => {
    const text = renderRemoteTablesSection(makeRemote(25));
    expect(text).toContain("等 25 张");
    const shown = text.match(/alias_db\.t\d+/g) ?? [];
    expect(shown.length).toBe(20);
    expect(text).not.toContain("alias_db.t24");
  });

  it("空数组返回空串", () => {
    expect(renderRemoteTablesSection([])).toBe("");
  });
});

describe("renderNavContextParts + 远程表", () => {
  it("本地表仍在，远程段追加在后面", () => {
    const parts = renderNavContextParts({
      tables: [{ name: "local_orders", rowCount: 100, columnCount: 5 }],
      cards: new Map(),
      remoteTables: [{ catalog: "shop", qualified: "shop.orders" }],
    });
    expect(parts.text).toContain("local_orders");
    expect(parts.text).toContain("shop.orders");
    expect(parts.text.indexOf("local_orders")).toBeLessThan(parts.text.indexOf("shop.orders"));
    expect(parts.remoteCount).toBe(1);
  });

  it("本地为空、远程有表时仍然注入（MySQL 项目 main 是空的）", () => {
    const parts = renderNavContextParts({
      tables: [],
      cards: new Map(),
      remoteTables: [{ catalog: "shop", qualified: "shop.orders" }],
    });
    expect(parts.text).toContain("Data Navigation");
    expect(parts.text).toContain("shop.orders");
    expect(parts.tableCount).toBe(0);
    expect(parts.remoteCount).toBe(1);
  });

  it("本地与远程都空 → 空段（与 v0.26 一致）", () => {
    const parts = renderNavContextParts({ tables: [], cards: new Map() });
    expect(parts.text).toBe("");
    expect(parts.remoteCount).toBe(0);
  });

  it("总长度不超 NAV_CHAR_BUDGET，且本地表未被挤掉", () => {
    const local = Array.from({ length: 40 }, (_, i) => ({
      name: `local_table_${i}`,
      rowCount: 10,
      columnCount: 3,
    }));
    const parts = renderNavContextParts({
      tables: local,
      cards: new Map(),
      remoteTables: makeRemote(20),
    });
    expect(parts.table.length).toBeLessThanOrEqual(NAV_CHAR_BUDGET);
    expect(parts.text).toContain("local_table_0");
  });
});
