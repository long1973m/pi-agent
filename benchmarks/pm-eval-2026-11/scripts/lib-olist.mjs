/**
 * Olist 评测数据集的公共加载层
 *
 * 所有评测脚本（摸底 / 跑 gold）都通过它建同一套视图，保证口径一致：
 * 一旦视图定义改了，摸底数字和 gold 答案会一起变，不会出现「脚本 A 和脚本 B 看到的表不一样」。
 *
 * 一个必须记住的坑：DuckDB 的 read_csv 里 `columns` 参数是**完整表结构**，
 * 只列一列会把其它列直接丢掉。邮编前缀必须声明成 VARCHAR，否则 01310 会被读成 1310。
 */

import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

// 复用扩展自带的 DuckDB 绑定，避免为评测再装一份依赖
const EXT_PKG = "/Users/mare/Projects_Claudecode/tools/pi-agent/pi-data-agent-extension/package.json";
const require = createRequire(EXT_PKG);
const { DuckDBInstance } = require("@duckdb/node-api");

const FILES = {
  orders: "olist_orders_dataset.csv",
  order_items: "olist_order_items_dataset.csv",
  payments: "olist_order_payments_dataset.csv",
  reviews: "olist_order_reviews_dataset.csv",
  customers: "olist_customers_dataset.csv",
  sellers: "olist_sellers_dataset.csv",
  products: "olist_products_dataset.csv",
  geolocation: "olist_geolocation_dataset.csv",
  categories: "product_category_name_translation.csv",
};

/** 需要显式表结构的表（邮编前缀要保住前导零） */
const SCHEMAS = {
  customers:
    "{'customer_id':'VARCHAR','customer_unique_id':'VARCHAR','customer_zip_code_prefix':'VARCHAR','customer_city':'VARCHAR','customer_state':'VARCHAR'}",
  sellers:
    "{'seller_id':'VARCHAR','seller_zip_code_prefix':'VARCHAR','seller_city':'VARCHAR','seller_state':'VARCHAR'}",
  geolocation:
    "{'geolocation_zip_code_prefix':'VARCHAR','geolocation_lat':'DOUBLE','geolocation_lng':'DOUBLE','geolocation_city':'VARCHAR','geolocation_state':'VARCHAR'}",
};

/**
 * 打开数据目录，返回一个已建好视图的连接。
 * @param {string} dir 解压后的 CSV 所在目录
 */
export async function openOlist(dir) {
  const dataDir = resolve(dir);
  if (!existsSync(join(dataDir, FILES.orders))) {
    throw new Error(`在 ${dataDir} 里找不到 ${FILES.orders}，请先解压数据`);
  }

  const instance = await DuckDBInstance.create(":memory:");
  const conn = await instance.connect();

  for (const [name, file] of Object.entries(FILES)) {
    const columns = SCHEMAS[name] ? `, columns=${SCHEMAS[name]}` : "";
    await conn.run(
      `CREATE VIEW ${name} AS SELECT * FROM read_csv('${join(dataDir, file)}', header=true${columns})`,
    );
  }

  return conn;
}

/** 跑一条查询并返回 { columns, rows } */
export async function query(conn, sql) {
  const reader = await conn.run(sql);
  return { columns: reader.columnNames(), rows: await reader.getRows() };
}
