-- Q4 2017 年交付订单 ≥50 的卖家里，平均延迟最严重的 5 家
-- 口径：延迟 = 实际签收 − 预计送达（负数代表提前送达）；
--       平均延误按【订单】等权：先在 (seller_id, order_id) 粒度去重，
--       否则一单多件会被重复加权（v1 的 bug，见 gold/arbitration.md）；
--       门槛「交付订单数」同样按 order_id 去重。
WITH x AS (
  SELECT DISTINCT
         oi.seller_id,
         o.order_id,
         date_diff('day',
           o.order_estimated_delivery_date::DATE,
           o.order_delivered_customer_date::DATE) AS delay_days
  FROM orders o
  JOIN order_items oi ON oi.order_id = o.order_id
  WHERE o.order_purchase_timestamp >= '2017-01-01'
    AND o.order_purchase_timestamp <  '2018-01-01'
    AND o.order_status = 'delivered'
    AND o.order_delivered_customer_date IS NOT NULL
    AND o.order_estimated_delivery_date IS NOT NULL
)
SELECT seller_id,
       count(*) AS delivered_orders,
       round(avg(delay_days), 2) AS avg_delay_days
FROM x
GROUP BY 1
HAVING count(*) >= 50
ORDER BY avg_delay_days DESC
LIMIT 5;
