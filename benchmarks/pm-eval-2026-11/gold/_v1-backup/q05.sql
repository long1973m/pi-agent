-- Q5 2017 年复购客户占比
-- 口径：去重粒度是 customer_unique_id（customer_id 每单一个，用它算复购会恒为 0）；
--       统计窗口内剔除 canceled / unavailable；「下单客户数」是窗口内有成功订单的客户数。
WITH c AS (
  SELECT cu.customer_unique_id, count(*) AS orders
  FROM orders o
  JOIN customers cu ON cu.customer_id = o.customer_id
  WHERE o.order_purchase_timestamp >= '2017-01-01'
    AND o.order_purchase_timestamp <  '2018-01-01'
    AND o.order_status NOT IN ('canceled', 'unavailable')
  GROUP BY 1
)
SELECT count(*) AS customers,
       count(*) FILTER (WHERE orders >= 2) AS repeat_customers,
       round(100.0 * count(*) FILTER (WHERE orders >= 2) / count(*), 2) AS repeat_rate_pct
FROM c;
