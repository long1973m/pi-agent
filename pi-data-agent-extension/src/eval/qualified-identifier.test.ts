/**
 * v0.27 P0 — quoteQualifiedIdentifier
 *
 * 为什么需要这个函数：quoteSqlIdentifier 把整串当成**一个**标识符，
 * `"alias.customers"` 会被 DuckDB 解析成一张名字带点的表 → Catalog Error。
 * 远程表必须逐段 quote 成 `"alias"."customers"`。
 */

import { describe, it, expect } from "vitest";
import { quoteQualifiedIdentifier, quoteSqlIdentifier } from "../utils/sql.js";

describe("quoteQualifiedIdentifier", () => {
  it("两段名逐段加引号", () => {
    expect(quoteQualifiedIdentifier("a.b")).toBe('"a"."b"');
    expect(quoteQualifiedIdentifier("pi_acceptance_127_0_0_1.customers")).toBe(
      '"pi_acceptance_127_0_0_1"."customers"',
    );
  });

  it("单段名与 quoteSqlIdentifier 完全一致（本地表行为零变化）", () => {
    for (const name of ["orders", "订单", 'weird"name', "with space"]) {
      expect(quoteQualifiedIdentifier(name)).toBe(quoteSqlIdentifier(name));
    }
  });

  it("三段名（catalog.schema.table）", () => {
    expect(quoteQualifiedIdentifier("a.b.c")).toBe('"a"."b"."c"');
  });

  it("段内的双引号翻倍转义", () => {
    expect(quoteQualifiedIdentifier('a."b.c')).toBe('"a"."""b"."c"');
    expect(quoteQualifiedIdentifier('x"y.z"w')).toBe('"x""y"."z""w"');
  });

  it("中文名按段保留", () => {
    expect(quoteQualifiedIdentifier("别名.订单")).toBe('"别名"."订单"');
  });

  it("空串 / 空段 / 四段以上一律抛错", () => {
    for (const bad of ["", "a.", ".b", "a..b", "a.b.c.d", "."]) {
      expect(() => quoteQualifiedIdentifier(bad)).toThrow(/Invalid qualified identifier/);
    }
  });

  it("控制字符抛错（继承 quoteSqlIdentifier 的防护）", () => {
    for (const bad of ["a.\0b", "a.\rb", "a.\nb", "\0"]) {
      expect(() => quoteQualifiedIdentifier(bad)).toThrow();
    }
  });
});
