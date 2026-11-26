-- Q1 2017 年 GMV
-- 口径：GMV = order_items.price 之和（不含 freight_value）；剔除 canceled / unavailable；
--       按下单时间（order_purchase_timestamp）归属年份，不是签收时间。
SELECT round(sum(oi.price), 2) AS gmv,
       count(DISTINCT o.order_id) AS orders
FROM orders o
JOIN order_items oi ON oi.order_id = o.order_id
WHERE o.order_purchase_timestamp >= '2017-01-01'
  AND o.order_purchase_timestamp <  '2018-01-01'
  AND o.order_status NOT IN ('canceled', 'unavailable');
