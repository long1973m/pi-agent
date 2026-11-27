/**
 * v0.25 P0-1 — 九段目录 / 硬约束清单 / token 估算
 *
 * 断言的是「注入对照表」的代码化结果：ID 顺序、来源、预算、跳转目标必须与
 * `pi-design/prompt-injection-map.md` 一致，否则检查器会展示错误的元数据。
 */

import { describe, it, expect } from "vitest";
import {
  PROMPT_SECTION_SPECS,
  buildHardConstraintCatalog,
  createSectionFromSpec,
  getSectionSpec,
} from "../prompt/catalog.js";
import { estimateTokens, formatTokens } from "../prompt/token-estimate.js";
import { NAV_CHAR_BUDGET, QUERY_MEMORY_CHAR_BUDGET, CALIBER_CHAR_BUDGET } from "../navigation/nav-context.js";

describe("v0.25 九段目录", () => {
  it("顺序与 ID 固定为 P-01 → P-10", () => {
    expect(PROMPT_SECTION_SPECS.map((s) => s.id)).toEqual([
      "P-01", "P-02", "P-03", "P-04", "P-05", "P-06", "P-07", "P-08", "P-09", "P-10",
    ]);
  });

  // v0.32 CT-1：P-10 是唯一由对话侧写入的段，来源自动、预算 300
  it("P-10 分析上下文：source=auto、budget=300、不进 alwaysOn", () => {
    const p10 = getSectionSpec("P-10");
    expect(p10).toBeDefined();
    expect(p10!.source).toBe("auto");
    expect(p10!.budget).toBe(300);
    expect(p10!.alwaysOn).toBe(false);
    expect(p10!.emptyReason).toBeTruthy();
  });

  it("来源 / 标题 / 预算与对照表一致", () => {
    const byId = new Map(PROMPT_SECTION_SPECS.map((s) => [s.id, s]));
    expect(byId.get("P-01")?.source).toBe("builtin");
    expect(byId.get("P-02")?.source).toBe("project");
    expect(byId.get("P-03")?.source).toBe("user");
    expect(byId.get("P-04")?.source).toBe("user");
    expect(byId.get("P-05")?.source).toBe("auto");
    expect(byId.get("P-06")?.source).toBe("user");
    expect(byId.get("P-07")?.source).toBe("user");
    expect(byId.get("P-08")?.source).toBe("builtin");
    expect(byId.get("P-09")?.source).toBe("builtin");

    expect(byId.get("P-02")?.title).toBe("数据导航");
    expect(byId.get("P-07")?.title).toBe("已验证口径");

    expect(byId.get("P-02")?.budget).toBe(NAV_CHAR_BUDGET);
    expect(byId.get("P-05")?.budget).toBe(QUERY_MEMORY_CHAR_BUDGET);
    expect(byId.get("P-06")?.budget).toBe(CALIBER_CHAR_BUDGET);
    expect(byId.get("P-07")?.budget).toBe(QUERY_MEMORY_CHAR_BUDGET);
    expect(byId.get("P-01")?.budget).toBeUndefined();
  });

  it("P-02/P-03/P-04 同属数据导航组，P-03/P-04 带条数上限", () => {
    expect(getSectionSpec("P-02")?.group).toBe("navigation");
    expect(getSectionSpec("P-03")?.group).toBe("navigation");
    expect(getSectionSpec("P-04")?.group).toBe("navigation");
    expect(getSectionSpec("P-03")?.limit).toBe(10);
    expect(getSectionSpec("P-04")?.limit).toBe(20);
    expect(getSectionSpec("P-05")?.group).toBeUndefined();
  });

  it("固定三段 alwaysOn；跳转目标只指向已有页面", () => {
    expect(PROMPT_SECTION_SPECS.filter((s) => s.alwaysOn).map((s) => s.id)).toEqual(["P-01", "P-08", "P-09"]);
    expect(getSectionSpec("P-02")?.editRoute).toBe("/data?sub=card");
    expect(getSectionSpec("P-03")?.editRoute).toBe("/sql-history");
    expect(getSectionSpec("P-04")?.editRoute).toBe("/knowledge?sub=metrics");
    expect(getSectionSpec("P-06")?.editRoute).toBe("/knowledge?sub=metrics");
    expect(getSectionSpec("P-07")?.editRoute).toBe("/knowledge?sub=verified");
    expect(getSectionSpec("P-01")?.editRoute).toBeUndefined();
  });

  it("未命中条件时都有空原因文案（固定段除外）", () => {
    for (const spec of PROMPT_SECTION_SPECS) {
      if (spec.alwaysOn) {
        expect(spec.emptyReason).toBeUndefined();
      } else {
        expect(spec.emptyReason && spec.emptyReason.length > 0).toBe(true);
      }
    }
  });

  it("由目录项构造的段：软约束、不可编辑、text 为空", () => {
    const section = createSectionFromSpec(PROMPT_SECTION_SPECS[1]);
    expect(section).toMatchObject({
      id: "P-02",
      title: "数据导航",
      source: "project",
      layer: "soft",
      alwaysOn: false,
      text: "",
      chars: 0,
      tokens: 0,
      budget: NAV_CHAR_BUDGET,
      truncated: false,
      editable: false,
      editRoute: "/data?sub=card",
    });
  });
});

describe("v0.25 硬约束清单", () => {
  it("固定 7 条，ID 与顺序稳定", () => {
    const rows = buildHardConstraintCatalog({});
    expect(rows.map((r) => r.id)).toEqual([
      "sql-readonly",
      "path-whitelist",
      "destructive-sql",
      "result-rows",
      "result-bytes",
      "duckdb-memory",
      "trust-pipeline",
    ]);
  });

  it("取值来自运行时配置：0 表示不限", () => {
    const rows = buildHardConstraintCatalog({
      allowedPaths: ["/a", "/b"],
      maxResultRows: 200_000,
      maxResultBytes: 256 * 1024 * 1024,
      duckdbMemoryLimit: "2GB",
      trustPipelineEnabled: true,
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.get("path-whitelist")?.value).toBe("2 个路径");
    expect(byId.get("result-rows")?.value).toBe("200,000 行");
    expect(byId.get("result-bytes")?.value).toBe("256 MB");
    expect(byId.get("duckdb-memory")?.value).toBe("2GB");
    expect(byId.get("trust-pipeline")?.value).toBe("开启");

    const unlimited = new Map(
      buildHardConstraintCatalog({ maxResultRows: 0, maxResultBytes: 0 }).map((r) => [r.id, r]),
    );
    expect(unlimited.get("result-rows")?.value).toContain("不限");
    expect(unlimited.get("result-rows")?.enabled).toBe(false);
    expect(unlimited.get("result-bytes")?.enabled).toBe(false);
    expect(unlimited.get("duckdb-memory")?.value).toBe("引擎默认");
  });

  it("信任管线关闭时标记为关闭", () => {
    const rows = buildHardConstraintCatalog({ trustPipelineEnabled: false });
    const trust = rows.find((r) => r.id === "trust-pipeline");
    expect(trust?.value).toBe("关闭");
    expect(trust?.enabled).toBe(false);
  });
});

describe("v0.25 token 估算", () => {
  it("空串为 0", () => {
    expect(estimateTokens("")).toBe(0);
  });

  it("纯英文按 3.5 字符/token 向上取整", () => {
    expect(estimateTokens("hello")).toBe(2);
    expect(estimateTokens("abcdefg")).toBe(2);
  });

  it("纯中文按 1 字/token", () => {
    expect(estimateTokens("你好世界")).toBe(4);
  });

  it("中英混合分别累计", () => {
    expect(estimateTokens("你好hello")).toBe(4); // 2 + ceil(5 / 3.5)
  });

  it("展示格式统一带 ≈", () => {
    expect(formatTokens(0)).toBe("0");
    expect(formatTokens(1234)).toBe("≈1,234");
  });
});
