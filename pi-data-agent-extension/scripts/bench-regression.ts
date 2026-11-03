/**
 * v0.21 P0-7 — benchmark 确定性回归门
 *
 * 用途：把 testset-01/02 的关键金标题固化成可重复的 SQL 断言，防止
 * 引擎/加载管线/数据/Gold 变更导致基准漂移。不调用 LLM，CI 可跑。
 *
 * 用法：
 *   npm run bench:regression            # 跑两套测试集
 *   npm run bench:regression -- --set 01
 *   BENCH_REQUIRED=1 npm run bench:regression   # 数据缺失时失败而不是 skip
 *
 * 退出码：0 = 全部通过或显式 skip；1 = 有断言失败；2 = BENCH_REQUIRED 下缺少数据。
 */

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { DuckDBEngine } from "../src/engine/duckdb.js";
import { loadFileIntoTable } from "../src/tools/load-data.js";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(SCRIPT_DIR, "..", "..");
const BENCH_DIR = join(REPO_ROOT, "benchmarks");

type Expected = number | string;

interface BenchCase {
  id: string;
  title: string;
  sql: string;
  expected: Expected;
  /** 数值容差（默认 0.01 for float, 0 for int） */
  tolerance?: number;
  /** 取结果第几行第几列（默认 [0][0]） */
  cell?: [number, number];
}

interface BenchSet {
  id: string;
  name: string;
  dataDir: string;
  requiredFiles: string[];
  tables: Array<{ file: string; table: string }>;
  cases: BenchCase[];
}

const SETS: BenchSet[] = [
  {
    id: "01",
    name: "testset-01 UCI Online Retail",
    dataDir: join(BENCH_DIR, "testset-01-online-retail", "data"),
    requiredFiles: ["Online Retail.xlsx"],
    tables: [{ file: "Online Retail.xlsx", table: "online_retail" }],
    cases: [
      {
        id: "T01-Q1-rows",
        title: "总行数 541,909",
        sql: `SELECT COUNT(*) FROM online_retail`,
        expected: 541909,
      },
      {
        id: "T01-Q1-invoices",
        title: "订单数（InvoiceNo 去重）25,900",
        sql: `SELECT COUNT(DISTINCT "InvoiceNo") FROM online_retail`,
        expected: 25900,
      },
      {
        id: "T01-Q2-revenue-net",
        title: "口径 N 总销售额 10,644,560.42",
        sql: `SELECT ROUND(SUM("Quantity" * "UnitPrice"), 2) FROM online_retail WHERE "InvoiceNo" NOT LIKE 'C%'`,
        expected: 10644560.42,
        tolerance: 0.05,
      },
      {
        id: "T01-Q5-aov",
        title: "口径 N 客单价 482.44",
        sql: `SELECT ROUND(SUM("Quantity" * "UnitPrice") / COUNT(DISTINCT "InvoiceNo"), 2)
              FROM online_retail WHERE "InvoiceNo" NOT LIKE 'C%'`,
        expected: 482.44,
        tolerance: 0.05,
      },
      {
        id: "T01-Q4-top-country",
        title: "Top1 国家 United Kingdom / 9,003,097.96",
        sql: `SELECT "Country", ROUND(SUM("Quantity" * "UnitPrice"), 2) AS rev
              FROM online_retail WHERE "InvoiceNo" NOT LIKE 'C%'
              GROUP BY "Country" ORDER BY rev DESC LIMIT 1`,
        expected: "United Kingdom",
        cell: [0, 0],
      },
      {
        id: "T01-Q4-top-country-rev",
        title: "Top1 国家销售额 9,003,097.96",
        sql: `SELECT ROUND(SUM("Quantity" * "UnitPrice"), 2) AS rev
              FROM online_retail WHERE "InvoiceNo" NOT LIKE 'C%'
              GROUP BY "Country" ORDER BY rev DESC LIMIT 1`,
        expected: 9003097.96,
        tolerance: 0.05,
      },
      {
        id: "T01-Q6-cancelled",
        title: "取消单 3,836",
        sql: `SELECT COUNT(DISTINCT "InvoiceNo") FROM online_retail WHERE "InvoiceNo" LIKE 'C%'`,
        expected: 3836,
      },
      {
        id: "T01-Q3-partial-month",
        title: "2011-12 不完整月销售额 638,792.68",
        sql: `SELECT ROUND(SUM("Quantity" * "UnitPrice"), 2)
              FROM online_retail
              WHERE "InvoiceNo" NOT LIKE 'C%'
                AND substr(CAST("InvoiceDate" AS VARCHAR), 1, 7) = '2011-12'`,
        expected: 638792.68,
        tolerance: 0.05,
      },
    ],
  },
  {
    id: "02",
    name: "testset-02 MovieLens ml-latest-small",
    dataDir: join(BENCH_DIR, "testset-02-movielens", "data"),
    requiredFiles: ["ratings.csv", "movies.csv", "tags.csv", "links.csv"],
    tables: [
      { file: "ratings.csv", table: "ratings" },
      { file: "movies.csv", table: "movies" },
      { file: "tags.csv", table: "tags" },
      { file: "links.csv", table: "links" },
    ],
    cases: [
      {
        id: "T02-Q1-ratings",
        title: "评分行数 100,836",
        sql: `SELECT COUNT(*) FROM ratings`,
        expected: 100836,
      },
      {
        id: "T02-Q1-users",
        title: "用户数 610",
        sql: `SELECT COUNT(DISTINCT userId) FROM ratings`,
        expected: 610,
      },
      {
        id: "T02-Q2-avg-rating",
        title: "平均评分 3.5",
        sql: `SELECT ROUND(AVG(rating), 2) FROM ratings`,
        expected: 3.5,
        tolerance: 0.01,
      },
      {
        id: "T02-Q9-never-rated",
        title: "从未被评分的电影 18",
        sql: `SELECT COUNT(*) FROM movies m LEFT JOIN ratings r USING (movieId) WHERE r.movieId IS NULL`,
        expected: 18,
      },
      {
        id: "T02-Q3-documentary",
        title: "Documentary explode 后平均分 3.80",
        sql: `SELECT ROUND(AVG(r.rating), 2)
              FROM ratings r
              JOIN (SELECT movieId, UNNEST(string_split(genres, '|')) AS genre FROM movies) m USING (movieId)
              WHERE m.genre = 'Documentary'`,
        expected: 3.8,
        tolerance: 0.01,
      },
      {
        id: "T02-Q3-documentary-count",
        title: "Documentary explode 后评分次数 1,219",
        sql: `SELECT COUNT(*)
              FROM ratings r
              JOIN (SELECT movieId, UNNEST(string_split(genres, '|')) AS genre FROM movies) m USING (movieId)
              WHERE m.genre = 'Documentary'`,
        expected: 1219,
      },
      {
        id: "T02-Q4-top-movie",
        title: "评分次数最多 movieId=356（329 次）",
        sql: `SELECT movieId FROM ratings GROUP BY movieId ORDER BY COUNT(*) DESC LIMIT 1`,
        expected: 356,
      },
      {
        id: "T02-Q4-top-movie-count",
        title: "Top1 电影评分次数 329",
        sql: `SELECT COUNT(*) FROM ratings GROUP BY movieId ORDER BY COUNT(*) DESC LIMIT 1`,
        expected: 329,
      },
    ],
  },
];

function text(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return String(value ?? "");
}

function matches(actual: unknown, expected: Expected, tolerance = 0): boolean {
  if (typeof expected === "string") return text(actual) === expected;
  const n = Number(actual);
  if (!Number.isFinite(n)) return false;
  return Math.abs(n - expected) <= tolerance;
}

async function runSet(set: BenchSet): Promise<{ passed: number; failed: number; skipped: boolean }> {
  const missing = set.requiredFiles.filter((file) => !existsSync(join(set.dataDir, file)));
  if (missing.length > 0) {
    console.log(`[SKIP] ${set.name}: 缺少数据文件 ${missing.join(", ")}`);
    console.log(`       下载说明见 benchmarks/README.md（data/ 不入库）`);
    return { passed: 0, failed: 0, skipped: true };
  }

  const workDir = mkdtempSync(join(tmpdir(), `pda-bench-${set.id}-`));
  const engine = new DuckDBEngine({
    dbPath: join(workDir, "bench.duckdb"),
    previewLimit: 100,
    outputDir: join(workDir, "out"),
  });
  await engine.init();

  let passed = 0;
  let failed = 0;
  try {
    console.log(`\n== ${set.name} ==`);
    for (const table of set.tables) {
      const load = await loadFileIntoTable(
        engine,
        {
          filePath: join(set.dataDir, table.file),
          tableName: table.table,
          // UCI Online Retail 的 Excel→CSV 是美式日期（12/13/10 9:02），混合格式需显式指定
          ...(table.table === "online_retail"
            ? { readOptions: { timestampformat: "%m/%d/%y %H:%M", dateformat: "%m/%d/%y" } }
            : {}),
        },
        {},
      );
      if (!load.ok) {
        console.log(`[FAIL] 加载 ${table.file}: ${load.reason}`);
        return { passed, failed: failed + 1, skipped: false };
      }
      console.log(`[LOAD] ${table.file} → ${load.tableName}（${load.overview.rowCount} 行）`);
    }

    for (const item of set.cases) {
      try {
        const result = await engine.query(item.sql, 120_000, { maxRows: 10 });
        const [row, col] = item.cell ?? [0, 0];
        const actual = result.rows[row]?.[col];
        const ok = matches(actual, item.expected, item.tolerance ?? 0);
        if (ok) {
          passed++;
          console.log(`[PASS] ${item.id} — ${item.title}`);
        } else {
          failed++;
          console.log(`[FAIL] ${item.id} — ${item.title}`);
          console.log(`       期望 ${JSON.stringify(item.expected)}，实际 ${JSON.stringify(text(actual))}`);
        }
      } catch (err) {
        failed++;
        console.log(`[FAIL] ${item.id} — 查询失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } finally {
    await engine.close().catch(() => undefined);
    rmSync(workDir, { recursive: true, force: true });
  }

  return { passed, failed, skipped: false };
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const setIdx = args.indexOf("--set");
  const only = setIdx >= 0 ? args[setIdx + 1] : null;
  const required = process.env.BENCH_REQUIRED === "1";

  const selected = only ? SETS.filter((s) => s.id === only) : SETS;
  if (selected.length === 0) {
    console.error(`Unknown --set ${only}. Available: ${SETS.map((s) => s.id).join(", ")}`);
    return 2;
  }

  console.log("bench:regression — deterministic gold checks (no LLM)");
  let passed = 0;
  let failed = 0;
  let skippedSets = 0;

  for (const set of selected) {
    const result = await runSet(set);
    passed += result.passed;
    failed += result.failed;
    if (result.skipped) skippedSets++;
  }

  console.log(`\n=== bench:regression summary ===`);
  console.log(`passed ${passed}, failed ${failed}, skipped sets ${skippedSets}`);

  if (failed > 0) {
    console.log("❌ benchmark regression failed");
    return 1;
  }
  if (skippedSets > 0) {
    if (required) {
      console.log("❌ BENCH_REQUIRED=1 and benchmark data is missing — failing instead of skipping");
      return 2;
    }
    console.log("⚠️  benchmark skipped (data missing). This is an explicit skip, not a pass.");
    return 0;
  }
  console.log("✅ benchmark regression passed");
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error("bench:regression crashed:", err);
    process.exit(1);
  });
