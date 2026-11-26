-- Q8 延迟天数分桶 × 平均评分
-- 口径：延迟 = 签收 − 预计（≤0 记「提前或准时」）；评分按 order_id 去重取最早一条
--       （543 个订单有 2 条评论）；只统计 2017 年下单且有签收时间、有评分的订单。
WITH d AS (
  SELECT o.order_id,
         date_diff('day',
           o.order_estimated_delivery_date::TIMESTAMP,
           o.order_delivered_customer_date::TIMESTAMP) AS delay_days
  FROM orders o
  WHERE o.order_purchase_timestamp >= '2017-01-01'
    AND o.order_purchase_timestamp <  '2018-01-01'
    AND o.order_delivered_customer_date IS NOT NULL
),
rv AS (
  SELECT order_id, min(review_score) AS score FROM reviews GROUP BY 1
),
b AS (
  SELECT rv.score,
         CASE WHEN d.delay_days <= 0 THEN 'on_time_or_early'
              WHEN d.delay_days <= 3 THEN 'late_1_3'
              WHEN d.delay_days <= 7 THEN 'late_4_7'
              ELSE 'late_gt_7' END AS bucket
  FROM d JOIN rv ON rv.order_id = d.order_id
)
SELECT bucket,
       count(*) AS orders,
       round(100.0 * count(*) / sum(count(*)) OVER (), 2) AS share_pct,
       round(avg(score), 3) AS avg_review_score
FROM b
GROUP BY 1
ORDER BY avg_review_score DESC;
