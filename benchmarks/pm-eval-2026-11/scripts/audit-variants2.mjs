/**
 * 第二轮：剩余不可复现数字的诊断变体
 * 用法：node scripts/audit-variants2.mjs data/
 */

import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openOlist, query } from "./lib-olist.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const dataDir = resolve(process.argv[2] ?? join(here, "..", "data"));
const conn = await openOlist(dataDir);

const CASES = [
  {
    id: "q4-delivery-year-order-level",
    note: "C：按签收年 2017、订单级、仅 delivered",
    sql: `WITH x AS (
            SELECT DISTINCT oi.seller_id, o.order_id, date_diff('day',
              o.order_estimated_delivery_date::TIMESTAMP,
              o.order_delivered_customer_date::TIMESTAMP) d
            FROM orders o JOIN order_items oi ON oi.order_id=o.order_id
            WHERE o.order_status='delivered'
              AND o.order_delivered_customer_date>='2017-01-01'
              AND o.order_delivered_customer_date<'2018-01-01')
          SELECT seller_id, count(*) n, round(avg(d),4) avg_delay
          FROM x GROUP BY 1 HAVING count(*)>=50 ORDER BY avg_delay DESC LIMIT 6`,
  },
  {
    id: "q4-delivery-year-row-level",
    note: "C 若按 item 行平均（检验是否行级）",
    sql: `SELECT oi.seller_id, count(DISTINCT o.order_id) n, round(avg(date_diff('day',
              o.order_estimated_delivery_date::TIMESTAMP,
              o.order_delivered_customer_date::TIMESTAMP)),4) avg_delay
          FROM orders o JOIN order_items oi ON oi.order_id=o.order_id
          WHERE o.order_status='delivered'
            AND o.order_delivered_customer_date>='2017-01-01'
            AND o.order_delivered_customer_date<'2018-01-01'
          GROUP BY 1 HAVING count(DISTINCT o.order_id)>=50 ORDER BY avg_delay DESC LIMIT 6`,
  },
  {
    id: "q9-C-attempts",
    note: "C：签收年 2017 的几种组合",
    sql: `WITH rv AS (SELECT order_id, avg(review_score) score FROM reviews GROUP BY 1),
          base AS (
            SELECT cu.customer_state state, o.order_status st, rv.score
            FROM orders o JOIN customers cu ON cu.customer_id=o.customer_id
            JOIN rv ON rv.order_id=o.order_id
            WHERE o.order_delivered_customer_date>='2017-01-01'
              AND o.order_delivered_customer_date<'2018-01-01'
              AND cu.customer_state IN ('SP','RJ'))
          SELECT state,
                 count(*) FILTER (WHERE st='delivered') n_delivered,
                 round(avg(score) FILTER (WHERE st='delivered'),4) mean_delivered,
                 count(*) n_any,
                 round(avg(score),4) mean_any
          FROM base GROUP BY 1 ORDER BY 1`,
  },
  {
    id: "q9-B-attempts",
    note: "B：不限状态 + 评论创建年 2017 / 订单级 AVG",
    sql: `WITH rv AS (
            SELECT order_id, avg(review_score) score FROM reviews
            WHERE review_creation_date>='2017-01-01' AND review_creation_date<'2018-01-01'
            GROUP BY 1),
          base AS (
            SELECT cu.customer_state state, rv.score
            FROM orders o JOIN customers cu ON cu.customer_id=o.customer_id
            JOIN rv ON rv.order_id=o.order_id
            WHERE o.order_purchase_timestamp>='2017-01-01' AND o.order_purchase_timestamp<'2018-01-01'
              AND cu.customer_state IN ('SP','RJ'))
          SELECT state, count(*) n, round(avg(score),4) mean FROM base GROUP BY 1 ORDER BY 1`,
  },
  {
    id: "q9-B-status-created",
    note: "B：状态白名单含 created 与否（均为 AVG 评论）",
    sql: `WITH rv AS (SELECT order_id, avg(review_score) score FROM reviews GROUP BY 1),
          base AS (
            SELECT cu.customer_state state, o.order_status st, rv.score
            FROM orders o JOIN customers cu ON cu.customer_id=o.customer_id
            JOIN rv ON rv.order_id=o.order_id
            WHERE o.order_purchase_timestamp>='2017-01-01' AND o.order_purchase_timestamp<'2018-01-01'
              AND cu.customer_state IN ('SP','RJ'))
          SELECT state,
                 count(*) FILTER (WHERE st NOT IN ('canceled','unavailable','created')) n_valid,
                 round(avg(score) FILTER (WHERE st NOT IN ('canceled','unavailable','created')),4) mean_valid,
                 count(*) FILTER (WHERE st NOT IN ('canceled','unavailable','created','approved')) n_valid2,
                 round(avg(score) FILTER (WHERE st NOT IN ('canceled','unavailable','created','approved')),4) mean_valid2
          FROM base GROUP BY 1 ORDER BY 1`,
  },
  {
    id: "q8-C-status-delivered",
    note: "C：全窗口 + 仅 delivered（检验 89,936 是否因状态过滤）",
    sql: `WITH d AS (
            SELECT o.order_id, date_diff('day', o.order_estimated_delivery_date::TIMESTAMP,
                     o.order_delivered_customer_date::TIMESTAMP) delay_days
            FROM orders o
            WHERE o.order_status='delivered' AND o.order_delivered_customer_date IS NOT NULL),
          rv AS (SELECT order_id, min(review_score) score FROM reviews GROUP BY 1),
          b AS (SELECT CASE WHEN d.delay_days<=0 THEN 'on_time' WHEN d.delay_days<=3 THEN 'late1_3'
                     WHEN d.delay_days<=7 THEN 'late4_7' ELSE 'late_gt7' END bucket, rv.score
                FROM d LEFT JOIN rv ON rv.order_id=d.order_id)
          SELECT bucket, count(*) n, count(score) rated,
                 round(100.0*count(*)/sum(count(*)) OVER (),2) pct,
                 round(avg(score),3) avg_score FROM b GROUP BY 1 ORDER BY 1`,
  },
  {
    id: "q8-all-delivered-earliest",
    note: "Q8 推荐口径：全部已签收、评分取最早一条",
    sql: `WITH d AS (
            SELECT o.order_id, date_diff('day', o.order_estimated_delivery_date::TIMESTAMP,
                     o.order_delivered_customer_date::TIMESTAMP) delay_days
            FROM orders o
            WHERE o.order_purchase_timestamp>='2017-01-01' AND o.order_purchase_timestamp<'2018-01-01'
              AND o.order_delivered_customer_date IS NOT NULL),
          rv AS (SELECT order_id, review_score score FROM (
                   SELECT order_id, review_score, row_number() OVER
                     (PARTITION BY order_id ORDER BY review_creation_date, review_id) rn
                   FROM reviews) t WHERE rn=1),
          b AS (SELECT CASE WHEN d.delay_days<=0 THEN 'on_time' WHEN d.delay_days<=3 THEN 'late1_3'
                     WHEN d.delay_days<=7 THEN 'late4_7' ELSE 'late_gt7' END bucket, rv.score
                FROM d LEFT JOIN rv ON rv.order_id=d.order_id)
          SELECT bucket, count(*) n, count(score) rated,
                 round(100.0*count(*)/sum(count(*)) OVER (),2) pct,
                 round(avg(score),3) avg_score FROM b GROUP BY 1 ORDER BY 1`,
  },
  {
    id: "data-reviews",
    note: "数据体检：reviews 实际行数/订单数/一单多评",
    sql: `SELECT count(*) rows, count(DISTINCT review_id) ids, count(DISTINCT order_id) orders,
                 count(*) FILTER (WHERE review_score IS NULL) null_score
          FROM reviews`,
  },
  {
    id: "data-order-status-2017",
    note: "2017 各状态订单数与有签收日期数",
    sql: `SELECT order_status, count(*) n,
                 count(*) FILTER (WHERE order_delivered_customer_date IS NOT NULL) with_delivered
          FROM orders
          WHERE order_purchase_timestamp>='2017-01-01' AND order_purchase_timestamp<'2018-01-01'
          GROUP BY 1 ORDER BY n DESC`,
  },
];

for (const c of CASES) {
  try {
    const { columns, rows } = await query(conn, c.sql);
    console.log(`\n### ${c.id} — ${c.note}`);
    console.log(columns.join(" | "));
    for (const r of rows) {
      console.log(r.map((v) => (typeof v === "bigint" ? Number(v) : v)).join(" | "));
    }
  } catch (e) {
    console.log(`\n### ${c.id} — 失败: ${e.message}`);
  }
}
