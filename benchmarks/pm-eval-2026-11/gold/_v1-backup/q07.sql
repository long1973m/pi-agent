-- Q7 2017 年首购客户在 90 天内的回购率
-- 口径：cohort = 全历史首单落在 2017 年的客户（用 customer_unique_id）；
--       回购 = 首单之后 1~90 天内还有成功订单；同一天的多单不算回购。
WITH ord AS (
  SELECT cu.customer_unique_id, o.order_purchase_timestamp::TIMESTAMP AS ts
  FROM orders o
  JOIN customers cu ON cu.customer_id = o.customer_id
  WHERE o.order_status NOT IN ('canceled', 'unavailable')
),
first AS (
  SELECT customer_unique_id, min(ts) AS first_ts FROM ord GROUP BY 1
),
cohort AS (
  SELECT customer_unique_id, first_ts FROM first
  WHERE first_ts >= '2017-01-01' AND first_ts < '2018-01-01'
)
SELECT (SELECT count(*) FROM cohort) AS cohort_size,
       count(DISTINCT CASE WHEN date_diff('day', c.first_ts, o.ts) BETWEEN 1 AND 90
                           THEN o.customer_unique_id END) AS repurchasers,
       round(100.0 * count(DISTINCT CASE WHEN date_diff('day', c.first_ts, o.ts) BETWEEN 1 AND 90
                                         THEN o.customer_unique_id END)
             / (SELECT count(*) FROM cohort), 2) AS repurchase_rate_pct
FROM cohort c
LEFT JOIN ord o ON o.customer_unique_id = c.customer_unique_id;
