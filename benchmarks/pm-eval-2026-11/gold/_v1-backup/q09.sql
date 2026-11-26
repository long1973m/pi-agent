-- Q9 SP 州 vs RJ 州 2017 年平均评分差异是否显著
-- 口径：评分按 order_id 去重取最早一条；只算 2017 年下单、有评分的订单。
--       显著性用两独立样本均值差检验（Welch：不假设方差相等），双侧 p 值。
WITH x AS (
  SELECT cu.customer_state AS state, rv.score
  FROM orders o
  JOIN customers cu ON cu.customer_id = o.customer_id
  JOIN (SELECT order_id, min(review_score) AS score FROM reviews GROUP BY 1) rv
    ON rv.order_id = o.order_id
  WHERE o.order_purchase_timestamp >= '2017-01-01'
    AND o.order_purchase_timestamp <  '2018-01-01'
    AND cu.customer_state IN ('SP', 'RJ')
)
SELECT state,
       count(*) AS n,
       round(avg(score), 4) AS mean_score,
       round(var_samp(score), 4) AS var_score
FROM x
GROUP BY 1
ORDER BY 1;
