/**
 * 跑 gold SQL，输出可核对的期望结果
 *
 * 用法：node run-gold.mjs <数据目录>
 *
 * 它做两件事，缺一不可：
 *   1. 把每道题的 gold SQL 跑一遍，把结果写进 gold/expected.json
 *      —— 这是评分器比对的基准，所以必须由「受信任的代码」生成，不能由模型给。
 *   2. 顺带打印每道题的耗时，异常慢的题（>3s）会在评测时拖时间，先暴露出来。
 */

import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openOlist, query } from "./lib-olist.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const dataDir = resolve(process.argv[2] ?? join(root, "data"));
const goldDir = join(root, "gold");

const conn = await openOlist(dataDir);

const files = readdirSync(goldDir)
  .filter((f) => /^q\d+\.sql$/.test(f))
  .sort();

const out = {};
console.log(`# 跑 ${files.length} 份 gold SQL\n`);

for (const file of files) {
  const id = file.replace(/\.sql$/, "");
  const sql = readFileSync(join(goldDir, file), "utf-8");

  const started = performance.now();
  const { columns, rows } = await query(conn, sql);
  const ms = Math.round(performance.now() - started);

  // DuckDB 返回 BigInt / 特殊类型，统一转成 JSON 安全的形式
  const normalized = rows.map((row) =>
    row.map((v) => {
      if (typeof v === "bigint") return Number(v);
      if (v === null || v === undefined) return null;
      if (typeof v === "object" && typeof v.toString === "function") return v.toString();
      return v;
    }),
  );

  out[id] = { columns, rows: normalized };
  const warn = ms > 3000 ? "  ⚠ 慢" : "";
  console.log(`✓ ${id}  ${rows.length} 行  ${ms}ms${warn}`);
  if (rows.length <= 12) {
    for (const row of normalized) console.log(`    ${row.join(" | ")}`);
  }
}

writeFileSync(join(goldDir, "expected.json"), JSON.stringify(out, null, 2) + "\n");
console.log(`\n已写入 gold/expected.json`);
