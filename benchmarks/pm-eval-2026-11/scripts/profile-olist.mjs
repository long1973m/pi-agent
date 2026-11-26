/**
 * Olist 数据集摸底脚本（评测用，不是产品代码）
 *
 * 目的：在出题之前，把「数据长什么样、哪些地方会坑人」用确定性数字摸清楚：
 *   1. 每张表的行数 / 列数 / 时间范围
 *   2. 主键与重复情况（决定什么时候必须 DISTINCT、什么时候必须先去重再 join）
 *   3. 一对多关系（决定哪两个表 join 会行爆炸）
 *   4. 缺失值与空时间戳（决定「分母该取哪个子集」）
 *   5. 月度分布的两端（哪些月份不完整，做同比会失真）
 *
 * 用法：
 *   node profile-olist.mjs <数据目录>
 *
 * 说明：走 pi-data-agent-extension 自带的 @duckdb/node-api，避免再装一份依赖。
 */

import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

const EXT_PKG = "/Users/mare/Projects_Claudecode/tools/pi-agent/pi-data-agent-extension/package.json";
const require = createRequire(EXT_PKG);
const { DuckDBInstance } = require("@duckdb/node-api");

const dataDir = resolve(process.argv[2] ?? ".");
if (!existsSync(join(dataDir, "olist_orders_dataset.csv"))) {
  console.error(`在 ${dataDir} 里找不到 olist_orders_dataset.csv，请先解压数据`);
  process.exit(1);
}

const instance = await DuckDBInstance.create(":memory:");
const conn = await instance.connect();

/** 建视图：邮编前缀显式 VARCHAR，否则 01310 这种前导零会被读成数字 */
const VIEWS = {
  orders: `olist_orders_dataset.csv`,
  order_items: `olist_order_items_dataset.csv`,
  payments: `olist_order_payments_dataset.csv`,
  reviews: `olist_order_reviews_dataset.csv`,
  customers: `olist_customers_dataset.csv`,
  sellers: `olist_sellers_dataset.csv`,
  products: `olist_products_dataset.csv`,
  geolocation: `olist_geolocation_dataset.csv`,
  categories: `product_category_name_translation.csv`,
};

/**
 * 邮编前缀必须显式声明为 VARCHAR：DuckDB 的 read_csv 的 `columns` 参数是
 * **完整表结构**，只列一列会导致其它列全被丢掉，所以这里把受影响的表写全。
 */
const FULL_SCHEMA = {
  customers: `{'customer_id':'VARCHAR','customer_unique_id':'VARCHAR','customer_zip_code_prefix':'VARCHAR','customer_city':'VARCHAR','customer_state':'VARCHAR'}`,
  sellers: `{'seller_id':'VARCHAR','seller_zip_code_prefix':'VARCHAR','seller_city':'VARCHAR','seller_state':'VARCHAR'}`,
  geolocation: `{'geolocation_zip_code_prefix':'VARCHAR','geolocation_lat':'DOUBLE','geolocation_lng':'DOUBLE','geolocation_city':'VARCHAR','geolocation_state':'VARCHAR'}`,
};

for (const [name, file] of Object.entries(VIEWS)) {
  const schema = FULL_SCHEMA[name];
  const columns = schema ? `, columns=${schema}` : "";
  await conn.run(
    `CREATE VIEW ${name} AS SELECT * FROM read_csv('${join(dataDir, file)}', header=true${columns})`,
  );
}

async function one(sql) {
  const r = await conn.run(sql);
  const rows = await r.getRows();
  return rows[0]?.[0];
}

async function table(sql) {
  const r = await conn.run(sql);
  return { columns: r.columnNames(), rows: await r.getRows() };
}

function fmt(v) {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "bigint") return v.toString();
  if (typeof v === "number") return Number.isInteger(v) ? String(v) : v.toFixed(4);
  return String(v);
}

async function dump(title, sql) {
  const t = await table(sql);
  console.log(`\n### ${title}\n`);
  console.log(`| ${t.columns.join(" | ")} |`);
  console.log(`|${t.columns.map(() => "---").join("|")}|`);
  for (const row of t.rows) console.log(`| ${row.map(fmt).join(" | ")} |`);
}

console.log("# Olist 数据集摸底\n");

// ---------- 1. 规模 ----------
const sizes = [];
for (const name of Object.keys(VIEWS)) {
  const n = await one(`SELECT count(*) FROM ${name}`);
  const cols = await table(`SELECT * FROM ${name} LIMIT 0`);
  sizes.push([name, fmt(n), String(cols.columns.length)]);
}
console.log("## 1. 规模\n");
console.log("| 表 | 行数 | 列数 |");
console.log("|---|---|---|");
for (const r of sizes) console.log(`| ${r.join(" | ")} |`);

// ---------- 2. 时间范围 ----------
await dump(
  "2. 时间范围（首末订单）",
  `SELECT
     min(order_purchase_timestamp)::VARCHAR AS 首单,
     max(order_purchase_timestamp)::VARCHAR AS 末单,
     count(DISTINCT strftime(order_purchase_timestamp::TIMESTAMP, '%Y-%m')) AS 跨越月份数
   FROM orders`,
);

// ---------- 3. 订单状态与时间戳缺失 ----------
await dump(
  "3. 订单状态分布",
  `SELECT order_status, count(*) AS 订单数,
          round(100.0 * count(*) / sum(count(*)) OVER (), 2) AS 占比百分比
   FROM orders GROUP BY 1 ORDER BY 2 DESC`,
);

await dump(
  "4. 关键时间戳缺失（决定分母口径）",
  `SELECT
     count(*) AS 全部订单,
     count(*) FILTER (WHERE order_approved_at IS NULL) AS 审批时间为空,
     count(*) FILTER (WHERE order_delivered_customer_date IS NULL) AS 签收时间为空,
     count(*) FILTER (WHERE order_delivered_carrier_date IS NULL) AS 交运时间为空,
     count(*) FILTER (WHERE order_estimated_delivery_date IS NULL) AS 预计送达为空
   FROM orders`,
);

await dump(
  "5. 状态 × 是否有签收时间（交付指标只能在这个子集上算）",
  `SELECT order_status,
          count(*) AS 订单数,
          count(order_delivered_customer_date) AS 有签收时间
   FROM orders GROUP BY 1 ORDER BY 2 DESC`,
);

// ---------- 4. 主键与重复（去重陷阱） ----------
await dump(
  "6. customers：customer_id 与 customer_unique_id 的关系（复购必须用后者）",
  `SELECT
     count(*) AS 行数,
     count(DISTINCT customer_id) AS 不同customer_id,
     count(DISTINCT customer_unique_id) AS 不同customer_unique_id
   FROM customers`,
);

await dump(
  "7. 一个 customer_unique_id 对应几个 customer_id（>1 说明有复购）",
  `SELECT n_per_unique AS 该客户下单次数, count(*) AS 客户数
   FROM (
     SELECT customer_unique_id, count(*) AS n_per_unique
     FROM customers GROUP BY 1
   ) t GROUP BY 1 ORDER BY 1`,
);

await dump(
  "8. reviews：重复 review_id 与「一单多评」",
  `SELECT
     count(*) AS 行数,
     count(DISTINCT review_id) AS 不同review_id,
     count(DISTINCT order_id) AS 不同order_id
   FROM reviews`,
);

await dump(
  "9. 一单多评的订单数",
  `SELECT n AS 评论条数, count(*) AS 订单数
   FROM (SELECT order_id, count(*) AS n FROM reviews GROUP BY 1) t
   GROUP BY 1 ORDER BY 1`,
);

await dump(
  "10. payments：一单多笔支付",
  `SELECT n AS 支付笔数, count(*) AS 订单数
   FROM (SELECT order_id, count(*) AS n FROM payments GROUP BY 1) t
   GROUP BY 1 ORDER BY 1`,
);

await dump(
  "11. order_items：一单多行（join 后按订单计数会翻倍）",
  `SELECT
     count(*) AS 订单行数,
     count(DISTINCT order_id) AS 不同订单数,
     round(1.0 * count(*) / count(DISTINCT order_id), 3) AS 平均每单行数
   FROM order_items`,
);

// ---------- 5. 一对多（join 行爆炸） ----------
await dump(
  "12. geolocation：邮编前缀去重前后（直接 join 会行爆炸）",
  `SELECT
     count(*) AS 原始行数,
     count(DISTINCT geolocation_zip_code_prefix) AS 不同邮编前缀,
     round(1.0 * count(*) / count(DISTINCT geolocation_zip_code_prefix), 2) AS 每条前缀平均行数
   FROM geolocation`,
);

await dump(
  "13. 邮编前缀能匹配上多少客户/卖家（覆盖率）",
  `SELECT
     (SELECT count(DISTINCT customer_zip_code_prefix) FROM customers) AS 客户邮编前缀数,
     (SELECT count(DISTINCT seller_zip_code_prefix) FROM sellers) AS 卖家邮编前缀数,
     (SELECT count(DISTINCT geolocation_zip_code_prefix) FROM geolocation) AS 地理表前缀数`,
);

// ---------- 6. 商品与类目 ----------
await dump(
  "14. 类目缺失与翻译覆盖率",
  `SELECT
     count(*) AS 商品数,
     count(product_category_name) FILTER (WHERE product_category_name IS NULL) AS 类目为空,
     (SELECT count(DISTINCT product_category_name) FROM products
        WHERE product_category_name IS NOT NULL) AS 不同葡语类目
   FROM products`,
);

await dump(
  "15. 类目翻译表覆盖情况（有葡语名但没英文名的类目数）",
  `SELECT count(*) AS 未翻译类目数
   FROM (
     SELECT DISTINCT product_category_name
     FROM products WHERE product_category_name IS NOT NULL
   ) p
   LEFT JOIN categories c USING (product_category_name)
   WHERE c.product_category_name_english IS NULL`,
);

// ---------- 7. 月度分布（两端不完整） ----------
await dump(
  "16. 每月订单数（看两端是否残缺，同比会失真）",
  `SELECT strftime(order_purchase_timestamp::TIMESTAMP, '%Y-%m') AS 月份,
          count(*) AS 订单数
   FROM orders GROUP BY 1 ORDER BY 1`,
);

// ---------- 8. 数值范围（异常值） ----------
await dump(
  "17. 金额与时长分布（异常值、负值、极端值）",
  `SELECT
     min(oi.price) AS 最低单价,
     max(oi.price) AS 最高单价,
     round(avg(oi.price), 2) AS 平均单价,
     round(median(oi.price), 2) AS 中位单价,
     count(*) FILTER (WHERE oi.freight_value = 0) AS 运费为0的行数
   FROM order_items oi`,
);

await dump(
  "18. 实际签收 vs 预计送达（延迟天数的分布，含提前送达的负值）",
  `SELECT
     count(*) AS 样本数,
     round(avg(date_diff('day', order_estimated_delivery_date::TIMESTAMP, order_delivered_customer_date::TIMESTAMP)), 2) AS 平均延迟天数,
     min(date_diff('day', order_estimated_delivery_date::TIMESTAMP, order_delivered_customer_date::TIMESTAMP)) AS 最早提前天数,
     max(date_diff('day', order_estimated_delivery_date::TIMESTAMP, order_delivered_customer_date::TIMESTAMP)) AS 最晚延迟天数,
     count(*) FILTER (WHERE order_delivered_customer_date::TIMESTAMP < order_estimated_delivery_date::TIMESTAMP) AS 提前送达订单数
   FROM orders
   WHERE order_delivered_customer_date IS NOT NULL AND order_estimated_delivery_date IS NOT NULL`,
);

console.log("\n（摸底完成）");
