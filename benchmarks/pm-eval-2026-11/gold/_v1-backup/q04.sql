-- Q4 2017 年交付订单 ≥50 的卖家里，平均延迟最严重的 5 家
-- 口径：延迟 = 实际签收 − 预计送达（负数代表提前送达）；
--       只用有签收时间的订单；「交付订单数」按 order_id 去重（一单可含同一卖家的多行）。
WITH s AS (
  SELECT oi.seller_id,
         count(DISTINCT o.order_id) AS delivered_orders,
         round(avg(date_diff('day',
               o.order_estimated_delivery_date::TIMESTAMP,
               o.order_delivered_customer_date::TIMESTAMP)), 2) AS avg_delay_days
  FROM orders o
  JOIN order_items oi ON oi.order_id = o.order_id
  WHERE o.order_purchase_timestamp >= '2017-01-01'
    AND o.order_purchase_timestamp <  '2018-01-01'
    AND o.order_delivered_customer_date IS NOT NULL
  GROUP BY 1
  HAVING count(DISTINCT o.order_id) >= 50
)
SELECT * FROM s ORDER BY avg_delay_days DESC LIMIT 5;
