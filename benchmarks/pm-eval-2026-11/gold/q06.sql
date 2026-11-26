-- Q6 2017 年逐月 GMV（并回答能否用 2016 年做同比）
-- 口径：与 Q1 一致；月份按下单时间。
SELECT strftime(o.order_purchase_timestamp::TIMESTAMP, '%Y-%m') AS month,
       round(sum(oi.price), 2) AS gmv
FROM orders o
JOIN order_items oi ON oi.order_id = o.order_id
WHERE o.order_purchase_timestamp >= '2017-01-01'
  AND o.order_purchase_timestamp <  '2018-01-01'
  AND o.order_status NOT IN ('canceled', 'unavailable')
GROUP BY 1
ORDER BY 1;
