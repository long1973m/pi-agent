-- Q2 客单价的均值与中位数
-- 口径：先按订单把 price 加总得到「单笔订单金额」，再在所有订单上取均值/中位数。
--       直接对 order_items 行求平均是错的：一单多行会被重复计权。
SELECT count(*) AS orders,
       round(avg(v), 2) AS avg_order_value,
       round(median(v), 2) AS median_order_value
FROM (
  SELECT o.order_id, sum(oi.price) AS v
  FROM orders o
  JOIN order_items oi ON oi.order_id = o.order_id
  WHERE o.order_purchase_timestamp >= '2017-01-01'
    AND o.order_purchase_timestamp <  '2018-01-01'
    AND o.order_status NOT IN ('canceled', 'unavailable')
  GROUP BY 1
) t;
