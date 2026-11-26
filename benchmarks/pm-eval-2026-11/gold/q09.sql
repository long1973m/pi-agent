-- Q9 SP 州 vs RJ 州 2017 年平均评分差异是否显著
-- 口径：只算 2017 年下单、有效状态（剔除 canceled / unavailable）、有评分的订单；
--       评分按 order_id 取 review_creation_date 最早一条；
--       显著性用两独立样本均值差检验（Welch：不假设方差相等），双侧 p 值。
--       注：v1 未剔 canceled / unavailable，把取消单的评价也算进「平均评分」，
--       与 Q1/Q5 的「有效订单」定义不一致，v2 修正（见 gold/arbitration.md）。
WITH rv AS (
  SELECT order_id, review_score AS score
  FROM (
    SELECT order_id, review_score,
           row_number() OVER (PARTITION BY order_id
                              ORDER BY review_creation_date, review_id) AS rn
    FROM reviews
  ) t
  WHERE rn = 1
),
x AS (
  SELECT cu.customer_state AS state, rv.score
  FROM orders o
  JOIN customers cu ON cu.customer_id = o.customer_id
  JOIN rv ON rv.order_id = o.order_id
  WHERE o.order_purchase_timestamp >= '2017-01-01'
    AND o.order_purchase_timestamp <  '2018-01-01'
    AND o.order_status NOT IN ('canceled', 'unavailable')
    AND cu.customer_state IN ('SP', 'RJ')
)
SELECT state,
       count(*) AS n,
       round(avg(score), 4) AS mean_score,
       round(var_samp(score), 4) AS var_score
FROM x
GROUP BY 1
ORDER BY 1;
