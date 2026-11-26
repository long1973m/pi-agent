-- Q8 延迟天数分桶 × 平均评分
-- 口径：延迟 = 签收 − 预计（≤0 记「提前或准时」）；
--       「订单数 / 占比」的分母 = 2017 年下单且已签收的全部订单（无评分也计入桶）；
--       「平均评分」只在有评分的订单上算，评分按 order_id 取 review_creation_date 最早一条
--       （543 个订单有 2 条评论、4 个订单有 3 条）。
--       注：v1 用内连接把无评分订单排除在分母外，会让「订单占比」失真；
--       v1 用 min(review_score) 也与题卡写的「最早一条」不符，v2 一并修正。
WITH d AS (
  SELECT o.order_id,
         date_diff('day',
           o.order_estimated_delivery_date::DATE,
           o.order_delivered_customer_date::DATE) AS delay_days
  FROM orders o
  WHERE o.order_purchase_timestamp >= '2017-01-01'
    AND o.order_purchase_timestamp <  '2018-01-01'
    AND o.order_status NOT IN ('canceled', 'unavailable')
    AND o.order_delivered_customer_date IS NOT NULL
    AND o.order_estimated_delivery_date IS NOT NULL
),
rv AS (
  SELECT order_id, review_score AS score
  FROM (
    SELECT order_id, review_score,
           row_number() OVER (PARTITION BY order_id
                              ORDER BY review_creation_date, review_id) AS rn
    FROM reviews
  ) t
  WHERE rn = 1
),
b AS (
  SELECT rv.score,
         CASE WHEN d.delay_days <= 0 THEN 'on_time_or_early'
              WHEN d.delay_days <= 3 THEN 'late_1_3'
              WHEN d.delay_days <= 7 THEN 'late_4_7'
              ELSE 'late_gt_7' END AS bucket
  FROM d
  LEFT JOIN rv ON rv.order_id = d.order_id
)
SELECT bucket,
       count(*) AS orders,
       count(score) AS rated_orders,
       round(100.0 * count(*) / sum(count(*)) OVER (), 2) AS share_pct,
       round(avg(score), 3) AS avg_review_score
FROM b
GROUP BY 1
ORDER BY CASE bucket
  WHEN 'on_time_or_early' THEN 1
  WHEN 'late_1_3' THEN 2
  WHEN 'late_4_7' THEN 3
  ELSE 4 END;
