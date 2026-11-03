/**
 * v0.23 W-6 — 多 Sheet Excel + 编码探测
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import * as XLSX from "xlsx";

import { DuckDBEngine } from "../engine/duckdb.js";
import { loadConfig, toSecurityConfig } from "../config.js";
import { SecurityChecker } from "../security.js";
import { PersistenceManager } from "../persistence.js";
import { DataDictionaryManager } from "../hooks/data-dictionary.js";
import { createLoadDataTool } from "../tools/load-data.js";
import type { ToolContext } from "../tools/tool-context.js";

let dir: string;
let engine: DuckDBEngine;
let toolContext: ToolContext;

const mockCtx = { ui: null, sessionManager: { getBranch: () => [], appendEntry: () => {} } } as never;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "v023-ingest-"));
  const config = loadConfig({ cwd: dir, allowedPaths: [dir], autoConfirmWrite: true });
  const persistence = new PersistenceManager(config.globalConfigDir, config.projectConfigDir);
  engine = new DuckDBEngine({
    dbPath: config.dbPath,
    previewLimit: config.previewLimit,
    outputDir: config.outputDir,
  });
  await engine.init();
  toolContext = {
    engine,
    security: new SecurityChecker(toSecurityConfig(config)),
    persistence,
    cwd: dir,
    config,
    dataDictionary: new DataDictionaryManager(persistence),
    queryMemory: { getCurrentDatasetFingerprint: () => null } as never,
  };
});

afterAll(async () => {
  try {
    await engine.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeWorkbook(): string {
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    workbook,
    XLSX.utils.aoa_to_sheet([
      ["id", "amount"],
      [1, 10],
      [2, 20],
    ]),
    "Sheet1",
  );
  XLSX.utils.book_append_sheet(
    workbook,
    XLSX.utils.aoa_to_sheet([
      ["region", "sales"],
      ["北京", 100],
    ]),
    "销售 数据",
  );
  XLSX.utils.book_append_sheet(
    workbook,
    XLSX.utils.aoa_to_sheet([["total"], [110]]),
    "汇总",
  );
  const path = join(dir, "multi-sheet.xlsx");
  XLSX.writeFile(workbook, path);
  return path;
}

describe("W-6 多 Sheet Excel", () => {
  it("sheet_name=all 为每个 sheet 建 <table>__<sheet> 表", async () => {
    const file = makeWorkbook();
    const tool = createLoadDataTool({ getRuntime: () => toolContext });
    const r = await tool.execute(
      "ms1",
      { file_path: file, table_name: "multi", sheet_name: "all" },
      undefined,
      undefined,
      mockCtx,
    );
    const details = r.details as {
      error?: string;
      multiSheet?: boolean;
      tables?: Array<{ tableName: string; sheetName: string; rowCount: number }>;
    };
    expect(details.error).toBeUndefined();
    expect(details.multiSheet).toBe(true);
    expect(details.tables).toHaveLength(3);

    const names = details.tables!.map((t) => t.tableName).sort();
    expect(names).toEqual(["multi__Sheet1", "multi__汇总", "multi__销售_数据"].sort());

    const tables = await engine.getTables();
    expect(tables).toEqual(expect.arrayContaining(["multi__Sheet1", "multi__汇总", "multi__销售_数据"]));
    const rows = await engine.query('SELECT COUNT(*) FROM "multi__销售_数据"');
    expect(Number(rows.rows[0][0])).toBe(1);
  });

  it("sheet_name 数组只加载指定 sheet", async () => {
    const file = makeWorkbook();
    const tool = createLoadDataTool({ getRuntime: () => toolContext });
    const r = await tool.execute(
      "ms2",
      { file_path: file, table_name: "pick", sheet_name: ["Sheet1", "汇总"] },
      undefined,
      undefined,
      mockCtx,
    );
    const details = r.details as { tables?: Array<{ tableName: string }>; error?: string };
    expect(details.error).toBeUndefined();
    expect(details.tables?.map((t) => t.tableName).sort()).toEqual(
      ["pick__Sheet1", "pick__汇总"].sort(),
    );
  });

  it("单个 sheet_name 仍使用基础表名", async () => {
    const file = makeWorkbook();
    const tool = createLoadDataTool({ getRuntime: () => toolContext });
    const r = await tool.execute(
      "ms3",
      { file_path: file, table_name: "single", sheet_name: "汇总" },
      undefined,
      undefined,
      mockCtx,
    );
    const details = r.details as { tableName?: string; selectedSheet?: string; error?: string };
    expect(details.error).toBeUndefined();
    expect(details.tableName).toBe("single");
    expect(details.selectedSheet).toBe("汇总");
  });
});

describe("W-7 多文件 / glob / append", () => {
  function writeCsv(name: string, content: string): string {
    const path = join(dir, name);
    writeFileSync(path, content, "utf-8");
    return path;
  }

  it("多文件按同一结构加载到一张表", async () => {
    const a = writeCsv("mf-a.csv", "id,amount\n1,10\n2,20\n");
    const b = writeCsv("mf-b.csv", "id,amount\n3,30\n4,40\n");
    const tool = createLoadDataTool({ getRuntime: () => toolContext });
    const r = await tool.execute(
      "mf1",
      { file_path: [a, b], table_name: "mf_all", mode: "replace" },
      undefined,
      undefined,
      mockCtx,
    );
    const details = r.details as {
      error?: string;
      rowCount?: number;
      files?: Array<{ filePath: string }>;
    };
    expect(details.error).toBeUndefined();
    expect(details.rowCount).toBe(4);
    expect(details.files).toHaveLength(2);
    const count = await engine.query("SELECT COUNT(*) FROM mf_all");
    expect(Number(count.rows[0][0])).toBe(4);
  });

  it("glob 展开多个文件", async () => {
    const sub = join(dir, "parts");
    mkdirSync(sub, { recursive: true });
    for (let i = 1; i <= 3; i++) {
      writeFileSync(join(sub, `part-${i}.csv`), `id,amount\n${i},${i * 10}\n`, "utf-8");
    }
    const tool = createLoadDataTool({ getRuntime: () => toolContext });
    const r = await tool.execute(
      "mf2",
      { file_path: join(sub, "part-*.csv"), table_name: "mf_glob", mode: "replace" },
      undefined,
      undefined,
      mockCtx,
    );
    const details = r.details as { error?: string; rowCount?: number; files?: unknown[] };
    expect(details.error).toBeUndefined();
    expect(details.files).toHaveLength(3);
    expect(details.rowCount).toBe(3);
  });

  it("append 追加到已有表，rowCount 累加", async () => {
    const a = writeCsv("ap-a.csv", "id,amount\n1,10\n2,20\n");
    const b = writeCsv("ap-b.csv", "id,amount\n3,30\n");
    const tool = createLoadDataTool({ getRuntime: () => toolContext });
    await tool.execute("ap1", { file_path: a, table_name: "ap_table" }, undefined, undefined, mockCtx);
    const r = await tool.execute(
      "ap2",
      { file_path: b, table_name: "ap_table", mode: "append" },
      undefined,
      undefined,
      mockCtx,
    );
    const details = r.details as { error?: string; rowCount?: number; appendedRows?: number; mode?: string };
    expect(details.error).toBeUndefined();
    expect(details.mode).toBe("append");
    expect(details.appendedRows).toBe(1);
    expect(details.rowCount).toBe(3);
  });

  it("列漂移被拒绝，且不污染目标表", async () => {
    const a = writeCsv("drift-a.csv", "id,amount\n1,10\n");
    const bad = writeCsv("drift-b.csv", "id,amount,note\n2,20,x\n");
    const tool = createLoadDataTool({ getRuntime: () => toolContext });
    await tool.execute("dr1", { file_path: a, table_name: "drift_table" }, undefined, undefined, mockCtx);

    const r = await tool.execute(
      "dr2",
      { file_path: bad, table_name: "drift_table", mode: "append" },
      undefined,
      undefined,
      mockCtx,
    );
    const details = r.details as { error?: string; diff?: string[] };
    expect(details.error).toBeDefined();
    expect(String(details.error)).toContain("列漂移");
    expect(details.diff).toBeDefined();
    expect(details.diff!.join(" ")).toContain("note");

    const count = await engine.query("SELECT COUNT(*) FROM drift_table");
    expect(Number(count.rows[0][0])).toBe(1);
  });

  it("多文件之间类型漂移被拒绝", async () => {
    const a = writeCsv("type-a.csv", "id,amount\n1,10\n");
    const bad = writeCsv("type-b.csv", "id,amount\n2,abc\n");
    const tool = createLoadDataTool({ getRuntime: () => toolContext });
    const r = await tool.execute(
      "tr1",
      { file_path: [a, bad], table_name: "type_drift", mode: "replace" },
      undefined,
      undefined,
      mockCtx,
    );
    const details = r.details as { error?: string; diff?: string[] };
    expect(details.error).toBeDefined();
    expect(String(details.error)).toContain("列漂移");
    expect(details.diff!.join(" ")).toContain("类型");
    expect((await engine.getTables()).includes("type_drift")).toBe(false);
  });
});

describe("W-6 编码探测", () => {  // "地区,金额\n北京,10\n上海,20\n" 的 GBK 字节
  const GBK_HEX = "b5d8c7f82cbdf0b6ee0ab1b1bea92c31300ac9cfbaa32c32300a";

  it("GBK CSV 自动识别并转码，中文列名/值不乱码", async () => {
    const file = join(dir, "gbk.csv");
    writeFileSync(file, Buffer.from(GBK_HEX, "hex"));

    const tool = createLoadDataTool({ getRuntime: () => toolContext });
    const r = await tool.execute(
      "gbk",
      { file_path: file, table_name: "gbk_sales" },
      undefined,
      undefined,
      mockCtx,
    );
    const details = r.details as { error?: string; encodingUsed?: string; rowCount?: number; columns?: Array<{ name: string }> };
    expect(details.error).toBeUndefined();
    expect(details.encodingUsed).toBe("gb18030");
    expect(details.rowCount).toBe(2);
    expect(details.columns?.map((c) => c.name)).toEqual(["地区", "金额"]);

    const result = await engine.query('SELECT "地区", "金额" FROM gbk_sales ORDER BY "金额"');
    expect(result.rows.map((row) => [String(row[0]), Number(row[1])])).toEqual([
      ["北京", 10],
      ["上海", 20],
    ]);
  });

  it("UTF-8 BOM 被剥离，不污染首列名", async () => {
    const file = join(dir, "bom.csv");
    writeFileSync(file, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("city,amount\n北京,10\n", "utf-8")]));

    const tool = createLoadDataTool({ getRuntime: () => toolContext });
    const r = await tool.execute(
      "bom",
      { file_path: file, table_name: "bom_sales" },
      undefined,
      undefined,
      mockCtx,
    );
    const details = r.details as { error?: string; columns?: Array<{ name: string }> };
    expect(details.error).toBeUndefined();
    expect(details.columns?.[0].name).toBe("city");
  });
});

describe("W-8 压缩包（zip/gz）", () => {
  /** 生成最小 zip（stored，未压缩）：测试只需要中央目录能被正确读取 */
  function makeZip(entries: Array<{ name: string; content: string | Buffer }>): Buffer {
    const locals: Buffer[] = [];
    const central: Buffer[] = [];
    let offset = 0;
    for (const entry of entries) {
      const nameBuf = Buffer.from(entry.name, "utf-8");
      const data = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, "utf-8");
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(0x800, 6); // UTF-8 文件名
      local.writeUInt16LE(0, 8); // stored
      local.writeUInt32LE(0, 14); // crc（读取端不校验）
      local.writeUInt32LE(data.length, 18);
      local.writeUInt32LE(data.length, 22);
      local.writeUInt16LE(nameBuf.length, 26);
      local.writeUInt16LE(0, 28);
      locals.push(local, nameBuf, data);

      const cd = Buffer.alloc(46);
      cd.writeUInt32LE(0x02014b50, 0);
      cd.writeUInt16LE(20, 4);
      cd.writeUInt16LE(20, 6);
      cd.writeUInt16LE(0x800, 8);
      cd.writeUInt16LE(0, 10);
      cd.writeUInt32LE(0, 16);
      cd.writeUInt32LE(data.length, 20);
      cd.writeUInt32LE(data.length, 24);
      cd.writeUInt16LE(nameBuf.length, 28);
      cd.writeUInt32LE(offset, 42);
      central.push(cd, nameBuf);
      offset += local.length + nameBuf.length + data.length;
    }
    const centralBuf = Buffer.concat(central);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(centralBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, centralBuf, eocd]);
  }

  it("gz 直接解压并加载 CSV", async () => {
    const file = join(dir, "gz-sales.csv.gz");
    writeFileSync(file, gzipSync(Buffer.from("id,amount\n1,10\n2,20\n", "utf-8")));

    const tool = createLoadDataTool({ getRuntime: () => toolContext });
    const r = await tool.execute("gz1", { file_path: file, table_name: "gz_sales" }, undefined, undefined, mockCtx);
    const details = r.details as { error?: string; rowCount?: number; columns?: Array<{ name: string }> };
    expect(details.error).toBeUndefined();
    expect(details.rowCount).toBe(2);
    expect(details.columns?.map((c) => c.name)).toEqual(["id", "amount"]);
    const count = await engine.query("SELECT COUNT(*) FROM gz_sales");
    expect(Number(count.rows[0][0])).toBe(2);
  });

  it("zip 内多个 CSV 合并到同一张表", async () => {
    const file = join(dir, "pack-multi.zip");
    writeFileSync(file, makeZip([
      { name: "part-a.csv", content: "id,amount\n1,10\n" },
      { name: "nested/part-b.csv", content: "id,amount\n2,20\n3,30\n" },
    ]));

    const tool = createLoadDataTool({ getRuntime: () => toolContext });
    const r = await tool.execute("zip1", { file_path: file, table_name: "zip_multi" }, undefined, undefined, mockCtx);
    const details = r.details as { error?: string; rowCount?: number; files?: unknown[] };
    expect(details.error).toBeUndefined();
    expect(details.files).toHaveLength(2);
    expect(details.rowCount).toBe(3);
    const count = await engine.query("SELECT COUNT(*) FROM zip_multi");
    expect(Number(count.rows[0][0])).toBe(3);
  });

  it("zip 内 ../ 路径穿越被拒绝，且不建表", async () => {
    const file = join(dir, "pack-evil.zip");
    writeFileSync(file, makeZip([{ name: "../evil.csv", content: "id\n1\n" }]));

    const tool = createLoadDataTool({ getRuntime: () => toolContext });
    const r = await tool.execute("zip2", { file_path: file, table_name: "zip_evil" }, undefined, undefined, mockCtx);
    const details = r.details as { error?: string };
    expect(details.error).toBeDefined();
    expect(String(details.error)).toContain("路径穿越");
    expect((await engine.getTables()).includes("zip_evil")).toBe(false);
  });

  it("zip 内没有可加载格式时给出明确原因", async () => {
    const file = join(dir, "pack-txt.zip");
    writeFileSync(file, makeZip([{ name: "readme.txt", content: "hello" }]));

    const tool = createLoadDataTool({ getRuntime: () => toolContext });
    const r = await tool.execute("zip3", { file_path: file, table_name: "zip_txt" }, undefined, undefined, mockCtx);
    const details = r.details as { error?: string };
    expect(details.error).toBeDefined();
    expect(String(details.error)).toContain("没有可加载的数据文件");
  });
});

describe("W-8 JSON flatten", () => {
  it("嵌套对象压成 a.b 列，单层数组展开成多行", async () => {
    const file = join(dir, "orders.json");
    writeFileSync(
      file,
      JSON.stringify([
        { id: 1, user: { name: "甲", city: "北京" }, tags: ["vip", "new"] },
        { id: 2, user: { name: "乙", city: "上海" }, tags: [] },
      ]),
      "utf-8",
    );

    const tool = createLoadDataTool({ getRuntime: () => toolContext });
    const r = await tool.execute(
      "jf1",
      { file_path: file, table_name: "orders_flat", flatten: true },
      undefined,
      undefined,
      mockCtx,
    );
    const details = r.details as {
      error?: string;
      rowCount?: number;
      flatten?: {
        columns: string[];
        sourceRecords: number;
        outputRows: number;
        explodedColumn?: string;
        skippedEmptyArrays: number;
      };
    };
    expect(details.error).toBeUndefined();
    expect(details.rowCount).toBe(2);
    expect(details.flatten).toBeDefined();
    expect(details.flatten!.sourceRecords).toBe(2);
    expect(details.flatten!.outputRows).toBe(2);
    expect(details.flatten!.explodedColumn).toBe("tags");
    expect(details.flatten!.skippedEmptyArrays).toBe(1);
    expect(details.flatten!.columns).toEqual(expect.arrayContaining(["id", "user.name", "user.city", "tags"]));

    const rows = await engine.query('SELECT id, "user.name", tags FROM orders_flat ORDER BY id, tags');
    expect(rows.rows.map((row) => [Number(row[0]), String(row[1]), String(row[2])])).toEqual([
      [1, "甲", "new"],
      [1, "甲", "vip"],
    ]);
  });

  it("嵌套超过一层被拒绝", async () => {
    const file = join(dir, "deep.json");
    writeFileSync(file, JSON.stringify([{ id: 1, a: { b: { c: 2 } } }]), "utf-8");

    const tool = createLoadDataTool({ getRuntime: () => toolContext });
    const r = await tool.execute("jf2", { file_path: file, table_name: "deep_flat", flatten: true }, undefined, undefined, mockCtx);
    const details = r.details as { error?: string };
    expect(details.error).toBeDefined();
    expect(String(details.error)).toContain("嵌套过深");
    expect((await engine.getTables()).includes("deep_flat")).toBe(false);
  });

  it("数组元素是对象时被拒绝", async () => {
    const file = join(dir, "objarr.json");
    writeFileSync(file, JSON.stringify([{ id: 1, items: [{ sku: "a" }] }]), "utf-8");

    const tool = createLoadDataTool({ getRuntime: () => toolContext });
    const r = await tool.execute("jf3", { file_path: file, table_name: "objarr_flat", flatten: true }, undefined, undefined, mockCtx);
    const details = r.details as { error?: string };
    expect(details.error).toBeDefined();
    expect(String(details.error)).toContain("复杂嵌套");
  });

  it("同一条记录含多个数组字段时被拒绝（避免笛卡尔积）", async () => {
    const file = join(dir, "multiarr.json");
    writeFileSync(file, JSON.stringify([{ id: 1, a: [1, 2], b: ["x", "y"] }]), "utf-8");

    const tool = createLoadDataTool({ getRuntime: () => toolContext });
    const r = await tool.execute("jf4", { file_path: file, table_name: "multiarr_flat", flatten: true }, undefined, undefined, mockCtx);
    const details = r.details as { error?: string };
    expect(details.error).toBeDefined();
    expect(String(details.error)).toContain("多个数组字段");
  });

  it("flatten=false 时保持 DuckDB 原生嵌套结构", async () => {
    const file = join(dir, "native.json");
    writeFileSync(file, JSON.stringify([{ id: 1, user: { name: "甲" } }]), "utf-8");

    const tool = createLoadDataTool({ getRuntime: () => toolContext });
    const r = await tool.execute("jf5", { file_path: file, table_name: "native_json" }, undefined, undefined, mockCtx);
    const details = r.details as { error?: string; columns?: Array<{ name: string; type: string }> };
    expect(details.error).toBeUndefined();
    const userColumn = details.columns?.find((column) => column.name === "user");
    expect(userColumn?.type).toContain("STRUCT");
    const value = await engine.query('SELECT user.name AS name FROM native_json');
    expect(String(value.rows[0][0])).toBe("甲");
  });
});
