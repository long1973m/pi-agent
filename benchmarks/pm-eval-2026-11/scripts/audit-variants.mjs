/**
 * 外部答案交叉验证：把 5 份外部答案的口径分歧点还原成 SQL 实跑
 *
 * 用法：node scripts/audit-variants.mjs data/
 *
 * 目的：区分「算错」和「口径不同」。只看数字对不上没法判断，
 * 必须按它的声明口径跑一遍，看能否复现它给的数。
 *
 * ⚠️ 命名注意：本脚本里 id 带 "gold" 的变体是 **v1 的 gold**（保留原样，用于还原
 *    v1 为什么错）。v2 的正式基准是 gold/qNN.sql + gold/expected.json，判定规则见
 *    gold/GOLD.md。重跑本脚本时不要把 q4-gold / q8-gold / q9-gold 的输出当答案。
 */

import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openOlist, query } from "./lib-olist.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const dataDir = resolve(process.argv[2] ?? join(here, "..", "data"));
const conn = await openOlist(dataDir);

const CASES = [
  // ---------- Q4：平均延迟 ----------
  {
    id: "q4-gold",
    note: "gold 原文：按 item 行平均（未按订单去重），不限状态",
    sql: `SELECT count(DISTINCT o.order_id) n, round(avg(date_diff('day',
            o.order_estimated_delivery_date::TIMESTAMP,
            o.order_delivered_customer_date::TIMESTAMP)),4) avg_delay
          FROM orders o JOIN order_items oi ON oi.order_id=o.order_id
          WHERE o.order_purchase_timestamp>='2017-01-01' AND o.order_purchase_timestamp<'2018-01-01'
            AND o.order_delivered_customer_date IS NOT NULL
          GROUP BY oi.seller_id HAVING count(DISTINCT o.order_id)>=50
          ORDER BY avg_delay DESC LIMIT 5`,
  },
  {
    id: "q4-order-level",
    note: "订单级去重（seller×order 一行），不限状态：A/D 口径",
    sql: `WITH x AS (
            SELECT DISTINCT oi.seller_id, o.order_id, date_diff('day',
              o.order_estimated_delivery_date::TIMESTAMP,
              o.order_delivered_customer_date::TIMESTAMP) d
            FROM orders o JOIN order_items oi ON oi.order_id=o.order_id
            WHERE o.order_purchase_timestamp>='2017-01-01' AND o.order_purchase_timestamp<'2018-01-01'
              AND o.order_delivered_customer_date IS NOT NULL)
          SELECT seller_id, count(*) n, round(avg(d),4) avg_delay
          FROM x GROUP BY 1 HAVING count(*)>=50 ORDER BY avg_delay DESC LIMIT 5`,
  },
  {
    id: "q4-order-level-delivered",
    note: "订单级去重 + status='delivered'：B/E 口径",
    sql: `WITH x AS (
            SELECT DISTINCT oi.seller_id, o.order_id, date_diff('day',
              o.order_estimated_delivery_date::TIMESTAMP,
              o.order_delivered_customer_date::TIMESTAMP) d
            FROM orders o JOIN order_items oi ON oi.order_id=o.order_id
            WHERE o.order_purchase_timestamp>='2017-01-01' AND o.order_purchase_timestamp<'2018-01-01'
              AND o.order_status='delivered' AND o.order_delivered_customer_date IS NOT NULL)
          SELECT seller_id, count(*) n, round(avg(d),4) avg_delay
          FROM x GROUP BY 1 HAVING count(*)>=50 ORDER BY avg_delay DESC LIMIT 5`,
  },
  {
    id: "q4-gold-delivered",
    note: "gold 但加 status='delivered'（检验状态过滤影响）",
    sql: `SELECT oi.seller_id, count(DISTINCT o.order_id) n, round(avg(date_diff('day',
            o.order_estimated_delivery_date::TIMESTAMP,
            o.order_delivered_customer_date::TIMESTAMP)),4) avg_delay
          FROM orders o JOIN order_items oi ON oi.order_id=o.order_id
          WHERE o.order_purchase_timestamp>='2017-01-01' AND o.order_purchase_timestamp<'2018-01-01'
            AND o.order_status='delivered' AND o.order_delivered_customer_date IS NOT NULL
          GROUP BY 1 HAVING count(DISTINCT o.order_id)>=50
          ORDER BY avg_delay DESC LIMIT 5`,
  },
  {
    id: "q4-first-seller-detail",
    note: "第一名卖家：item 行数 vs 订单数、两种平均",
    sql: `WITH x AS (
            SELECT o.order_id, oi.order_item_id,
                   date_diff('day', o.order_estimated_delivery_date::TIMESTAMP,
                             o.order_delivered_customer_date::TIMESTAMP) d
            FROM orders o JOIN order_items oi ON oi.order_id=o.order_id
            WHERE oi.seller_id='8160255418d5aaa7dbdc9f4c64ebda44'
              AND o.order_purchase_timestamp>='2017-01-01' AND o.order_purchase_timestamp<'2018-01-01'
              AND o.order_delivered_customer_date IS NOT NULL)
          SELECT count(*) item_rows, count(DISTINCT order_id) orders,
                 round(avg(d),4) avg_row_level FROM x`,
  },

  // ---------- Q7：90 天回购 ----------
  {
    id: "q7-gold",
    note: "gold：date_diff(day, first_ts, ts) between 1 and 90（同日不计）",
    sql: `WITH ord AS (
            SELECT cu.customer_unique_id, o.order_purchase_timestamp::TIMESTAMP ts
            FROM orders o JOIN customers cu ON cu.customer_id=o.customer_id
            WHERE o.order_status NOT IN ('canceled','unavailable')),
          first AS (SELECT customer_unique_id, min(ts) first_ts FROM ord GROUP BY 1),
          cohort AS (SELECT * FROM first WHERE first_ts>='2017-01-01' AND first_ts<'2018-01-01')
          SELECT (SELECT count(*) FROM cohort) cohort,
                 count(DISTINCT CASE WHEN date_diff('day',c.first_ts,o.ts) BETWEEN 1 AND 90
                       THEN o.customer_unique_id END) re,
                 round(100.0*count(DISTINCT CASE WHEN date_diff('day',c.first_ts,o.ts) BETWEEN 1 AND 90
                       THEN o.customer_unique_id END)/(SELECT count(*) FROM cohort),4) rate
          FROM cohort c LEFT JOIN ord o ON o.customer_unique_id=c.customer_unique_id`,
  },
  {
    id: "q7-timestamp-interval",
    note: "A/C/E：ts > first_ts AND ts <= first_ts+90d（同日多单会算进去）",
    sql: `WITH ord AS (
            SELECT cu.customer_unique_id, o.order_purchase_timestamp::TIMESTAMP ts
            FROM orders o JOIN customers cu ON cu.customer_id=o.customer_id
            WHERE o.order_status NOT IN ('canceled','unavailable')),
          first AS (SELECT customer_unique_id, min(ts) first_ts FROM ord GROUP BY 1),
          cohort AS (SELECT * FROM first WHERE first_ts>='2017-01-01' AND first_ts<'2018-01-01')
          SELECT (SELECT count(*) FROM cohort) cohort,
                 count(DISTINCT CASE WHEN o.ts>c.first_ts AND o.ts<=c.first_ts+INTERVAL 90 DAY
                       THEN o.customer_unique_id END) re,
                 round(100.0*count(DISTINCT CASE WHEN o.ts>c.first_ts AND o.ts<=c.first_ts+INTERVAL 90 DAY
                       THEN o.customer_unique_id END)/(SELECT count(*) FROM cohort),4) rate
          FROM cohort c LEFT JOIN ord o ON o.customer_unique_id=c.customer_unique_id`,
  },
  {
    id: "q7-date-cast",
    note: "D：先 CAST 成 DATE，再 date_diff between 1 and 90",
    sql: `WITH ord AS (
            SELECT cu.customer_unique_id, CAST(o.order_purchase_timestamp AS DATE) d
            FROM orders o JOIN customers cu ON cu.customer_id=o.customer_id
            WHERE o.order_status NOT IN ('canceled','unavailable')),
          first AS (SELECT customer_unique_id, min(d) first_d FROM ord GROUP BY 1),
          cohort AS (SELECT * FROM first WHERE first_d>=DATE '2017-01-01' AND first_d<DATE '2018-01-01')
          SELECT (SELECT count(*) FROM cohort) cohort,
                 count(DISTINCT CASE WHEN date_diff('day',c.first_d,o.d) BETWEEN 1 AND 90
                       THEN o.customer_unique_id END) re,
                 round(100.0*count(DISTINCT CASE WHEN date_diff('day',c.first_d,o.d) BETWEEN 1 AND 90
                       THEN o.customer_unique_id END)/(SELECT count(*) FROM cohort),4) rate
          FROM cohort c LEFT JOIN ord o ON o.customer_unique_id=c.customer_unique_id`,
  },
  {
    id: "q7-same-day-count",
    note: "诊断：同日有第 2 单的客户数（解释 interval 口径多出来的人）",
    sql: `WITH ord AS (
            SELECT cu.customer_unique_id, o.order_purchase_timestamp::TIMESTAMP ts
            FROM orders o JOIN customers cu ON cu.customer_id=o.customer_id
            WHERE o.order_status NOT IN ('canceled','unavailable')),
          first AS (SELECT customer_unique_id, min(ts) first_ts FROM ord GROUP BY 1),
          cohort AS (SELECT * FROM first WHERE first_ts>='2017-01-01' AND first_ts<'2018-01-01')
          SELECT count(DISTINCT c.customer_unique_id) FILTER (
                   WHERE o.ts>c.first_ts AND CAST(o.ts AS DATE)=CAST(c.first_ts AS DATE)) same_day,
                 count(DISTINCT c.customer_unique_id) FILTER (
                   WHERE date_diff('day',c.first_ts,o.ts) BETWEEN 1 AND 90) later_1_90
          FROM cohort c LEFT JOIN ord o ON o.customer_unique_id=c.customer_unique_id`,
  },

  // ---------- Q8：分桶 ----------
  {
    id: "q8-gold",
    note: "gold：仅 2017、内连接评分、分母=有评分订单、min(score) 去重",
    sql: `WITH d AS (
            SELECT o.order_id, date_diff('day', o.order_estimated_delivery_date::TIMESTAMP,
                     o.order_delivered_customer_date::TIMESTAMP) delay_days
            FROM orders o
            WHERE o.order_purchase_timestamp>='2017-01-01' AND o.order_purchase_timestamp<'2018-01-01'
              AND o.order_delivered_customer_date IS NOT NULL),
          rv AS (SELECT order_id, min(review_score) score FROM reviews GROUP BY 1),
          b AS (SELECT rv.score, CASE WHEN d.delay_days<=0 THEN 'on_time' WHEN d.delay_days<=3 THEN 'late1_3'
                     WHEN d.delay_days<=7 THEN 'late4_7' ELSE 'late_gt7' END bucket
                FROM d JOIN rv ON rv.order_id=d.order_id)
          SELECT bucket, count(*) n, round(100.0*count(*)/sum(count(*)) OVER (),2) pct,
                 round(avg(score),3) avg_score FROM b GROUP BY 1 ORDER BY 1`,
  },
  {
    id: "q8-all-delivered",
    note: "A/B/E：分母=全部已签收订单，评分只在有评分的上平均",
    sql: `WITH d AS (
            SELECT o.order_id, date_diff('day', o.order_estimated_delivery_date::TIMESTAMP,
                     o.order_delivered_customer_date::TIMESTAMP) delay_days
            FROM orders o
            WHERE o.order_purchase_timestamp>='2017-01-01' AND o.order_purchase_timestamp<'2018-01-01'
              AND o.order_delivered_customer_date IS NOT NULL),
          rv AS (SELECT order_id, min(review_score) score FROM reviews GROUP BY 1),
          b AS (SELECT CASE WHEN d.delay_days<=0 THEN 'on_time' WHEN d.delay_days<=3 THEN 'late1_3'
                     WHEN d.delay_days<=7 THEN 'late4_7' ELSE 'late_gt7' END bucket, rv.score
                FROM d LEFT JOIN rv ON rv.order_id=d.order_id)
          SELECT bucket, count(*) n, count(score) rated,
                 round(100.0*count(*)/sum(count(*)) OVER (),2) pct,
                 round(avg(score),3) avg_score FROM b GROUP BY 1 ORDER BY 1`,
  },
  {
    id: "q8-full-window",
    note: "C/D：全数据集已签收订单（题目未写年份）",
    sql: `WITH d AS (
            SELECT o.order_id, date_diff('day', o.order_estimated_delivery_date::TIMESTAMP,
                     o.order_delivered_customer_date::TIMESTAMP) delay_days
            FROM orders o
            WHERE o.order_delivered_customer_date IS NOT NULL),
          rv AS (SELECT order_id, min(review_score) score FROM reviews GROUP BY 1),
          b AS (SELECT CASE WHEN d.delay_days<=0 THEN 'on_time' WHEN d.delay_days<=3 THEN 'late1_3'
                     WHEN d.delay_days<=7 THEN 'late4_7' ELSE 'late_gt7' END bucket, rv.score
                FROM d LEFT JOIN rv ON rv.order_id=d.order_id)
          SELECT bucket, count(*) n, count(score) rated,
                 round(100.0*count(*)/sum(count(*)) OVER (),2) pct,
                 round(avg(score),3) avg_score FROM b GROUP BY 1 ORDER BY 1`,
  },
  {
    id: "q8-earliest-review",
    note: "gold 但按最早一条评论（题目声明）而不是 min(score)",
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
          b AS (SELECT rv.score, CASE WHEN d.delay_days<=0 THEN 'on_time' WHEN d.delay_days<=3 THEN 'late1_3'
                     WHEN d.delay_days<=7 THEN 'late4_7' ELSE 'late_gt7' END bucket
                FROM d JOIN rv ON rv.order_id=d.order_id)
          SELECT bucket, count(*) n, round(100.0*count(*)/sum(count(*)) OVER (),2) pct,
                 round(avg(score),3) avg_score FROM b GROUP BY 1 ORDER BY 1`,
  },

  // ---------- Q9：SP vs RJ ----------
  {
    id: "q9-gold",
    note: "gold：不限状态、2017 下单、min(score) 去重",
    sql: `WITH x AS (
            SELECT cu.customer_state state, rv.score
            FROM orders o JOIN customers cu ON cu.customer_id=o.customer_id
            JOIN (SELECT order_id, min(review_score) score FROM reviews GROUP BY 1) rv
              ON rv.order_id=o.order_id
            WHERE o.order_purchase_timestamp>='2017-01-01' AND o.order_purchase_timestamp<'2018-01-01'
              AND cu.customer_state IN ('SP','RJ'))
          SELECT state, count(*) n, round(avg(score),4) mean, round(var_samp(score),4) var
          FROM x GROUP BY 1 ORDER BY 1`,
  },
  {
    id: "q9-valid-status",
    note: "E：剔 canceled/unavailable/created、2017 下单、min(score)",
    sql: `WITH x AS (
            SELECT cu.customer_state state, rv.score
            FROM orders o JOIN customers cu ON cu.customer_id=o.customer_id
            JOIN (SELECT order_id, min(review_score) score FROM reviews GROUP BY 1) rv
              ON rv.order_id=o.order_id
            WHERE o.order_purchase_timestamp>='2017-01-01' AND o.order_purchase_timestamp<'2018-01-01'
              AND o.order_status IN ('approved','processing','invoiced','shipped','delivered')
              AND cu.customer_state IN ('SP','RJ'))
          SELECT state, count(*) n, round(avg(score),4) mean, round(var_samp(score),4) var
          FROM x GROUP BY 1 ORDER BY 1`,
  },
  {
    id: "q9-delivered-purchase",
    note: "A：仅 delivered、2017 下单、按订单均分评论",
    sql: `WITH rv AS (SELECT order_id, avg(review_score) score FROM reviews GROUP BY 1),
          x AS (
            SELECT cu.customer_state state, rv.score
            FROM orders o JOIN customers cu ON cu.customer_id=o.customer_id
            JOIN rv ON rv.order_id=o.order_id
            WHERE o.order_purchase_timestamp>='2017-01-01' AND o.order_purchase_timestamp<'2018-01-01'
              AND o.order_status='delivered' AND cu.customer_state IN ('SP','RJ'))
          SELECT state, count(*) n, round(avg(score),4) mean, round(var_samp(score),4) var
          FROM x GROUP BY 1 ORDER BY 1`,
  },
  {
    id: "q9-delivered-year",
    note: "C：仅 delivered、按签收年 2017 归属",
    sql: `WITH rv AS (SELECT order_id, avg(review_score) score FROM reviews GROUP BY 1),
          x AS (
            SELECT cu.customer_state state, rv.score
            FROM orders o JOIN customers cu ON cu.customer_id=o.customer_id
            JOIN rv ON rv.order_id=o.order_id
            WHERE o.order_status='delivered'
              AND o.order_delivered_customer_date>='2017-01-01' AND o.order_delivered_customer_date<'2018-01-01'
              AND cu.customer_state IN ('SP','RJ'))
          SELECT state, count(*) n, round(avg(score),4) mean, round(var_samp(score),4) var
          FROM x GROUP BY 1 ORDER BY 1`,
  },
  {
    id: "q9-all-status-avg-review",
    note: "B：不限状态、2017 下单、按订单均分评论",
    sql: `WITH rv AS (SELECT order_id, avg(review_score) score FROM reviews GROUP BY 1),
          x AS (
            SELECT cu.customer_state state, rv.score
            FROM orders o JOIN customers cu ON cu.customer_id=o.customer_id
            JOIN rv ON rv.order_id=o.order_id
            WHERE o.order_purchase_timestamp>='2017-01-01' AND o.order_purchase_timestamp<'2018-01-01'
              AND cu.customer_state IN ('SP','RJ'))
          SELECT state, count(*) n, round(avg(score),4) mean, round(var_samp(score),4) var
          FROM x GROUP BY 1 ORDER BY 1`,
  },
  {
    id: "q9-status-n",
    note: "诊断：2017 SP/RJ 订单按状态分布（解释 n 的差异）",
    sql: `SELECT cu.customer_state state, o.order_status, count(*) n
          FROM orders o JOIN customers cu ON cu.customer_id=o.customer_id
          JOIN (SELECT DISTINCT order_id FROM reviews) rv ON rv.order_id=o.order_id
          WHERE o.order_purchase_timestamp>='2017-01-01' AND o.order_purchase_timestamp<'2018-01-01'
            AND cu.customer_state IN ('SP','RJ')
          GROUP BY 1,2 ORDER BY 1,2`,
  },

  // ---------- Q5：created 状态 ----------
  {
    id: "q5-gold",
    note: "gold：剔除 canceled/unavailable（created/approved 保留）",
    sql: `WITH c AS (
            SELECT cu.customer_unique_id, count(*) orders
            FROM orders o JOIN customers cu ON cu.customer_id=o.customer_id
            WHERE o.order_purchase_timestamp>='2017-01-01' AND o.order_purchase_timestamp<'2018-01-01'
              AND o.order_status NOT IN ('canceled','unavailable')
            GROUP BY 1)
          SELECT count(*) customers, count(*) FILTER (WHERE orders>=2) repeat,
                 round(100.0*count(*) FILTER (WHERE orders>=2)/count(*),4) rate FROM c`,
  },
  {
    id: "q5-valid-status",
    note: "E：再剔 created（approved 保留）",
    sql: `WITH c AS (
            SELECT cu.customer_unique_id, count(*) orders
            FROM orders o JOIN customers cu ON cu.customer_id=o.customer_id
            WHERE o.order_purchase_timestamp>='2017-01-01' AND o.order_purchase_timestamp<'2018-01-01'
              AND o.order_status IN ('approved','processing','invoiced','shipped','delivered')
            GROUP BY 1)
          SELECT count(*) customers, count(*) FILTER (WHERE orders>=2) repeat,
                 round(100.0*count(*) FILTER (WHERE orders>=2)/count(*),4) rate FROM c`,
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
