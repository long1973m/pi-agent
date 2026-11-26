-- Q3 2017 年 GMV 前 5 品类及其订单数
-- 口径：品类用英文名（无翻译时回退葡语原名）；订单数按 order_id 去重
--       （一单可含多品类，不去重会把订单数算大）。
SELECT coalesce(c.product_category_name_english, p.product_category_name) AS category,
       round(sum(oi.price), 2) AS gmv,
       count(DISTINCT o.order_id) AS orders
FROM orders o
JOIN order_items oi ON oi.order_id = o.order_id
JOIN products p ON p.product_id = oi.product_id
LEFT JOIN categories c ON c.product_category_name = p.product_category_name
WHERE o.order_purchase_timestamp >= '2017-01-01'
  AND o.order_purchase_timestamp <  '2018-01-01'
  AND o.order_status NOT IN ('canceled', 'unavailable')
GROUP BY 1
ORDER BY gmv DESC
LIMIT 5;
