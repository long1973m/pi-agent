---
AIGC:
    Label: "1"
    ContentProducer: 001191110102MACQD9K64018705
    ProduceID: 7625835226475790607-data_volume/files/所有对话/主对话/Olist巴西电商数据分析报告.md
    ReservedCode1: ""
    ContentPropagator: 001191110102MACQD9K64028705
    PropagateID: 1893802236451587#1795512308116
    ReservedCode2: ""
---
# Olist 巴西电商公开数据集 · 10 问数据分析报告

- **分析日期**：2026-11-24
- **数据来源**：Kaggle [olistbr/brazilian-ecommerce](https://www.kaggle.com/datasets/olistbr/brazilian-ecommerce)（经 GitHub 公开镜像 [mara/mara-olist-ecommerce-data](https://github.com/mara/mara-olist-ecommerce-data) 下载）
- **计算环境**：DuckDB 2.0.1 + SciPy 1.18（Python 3.13）
- **金额单位**：BRL（雷亚尔）

## 数据集校验与口径总则

9 张 CSV 行数与 Kaggle 官方一致：

| 表 | 行数 | 表 | 行数 |
|---|---|---|---|
| orders | 99,441 | customers | 99,441 |
| order_items | 112,650 | sellers | 3,095 |
| payments | 103,886 | products | 32,951 |
| reviews | 105,759 | geolocation | 1,000,163 |
| product_category_name_translation | 70 | | |

- 订单时间跨度：**2016-09-04 ~ 2018-10-17**；状态分布：delivered 96,478 / shipped 1,107 / canceled 625 / unavailable 609 / invoiced 314 / processing 301 / created 5 / approved 2。
- 年度订单数（按下单时间）：2016 年 329 单、2017 年 45,101 单、2018 年 54,011 单。
- 通用口径约定：
  - **GMV / 客单价**：`order_items.price` 之和（商品成交金额，不含运费 `freight_value`）；
  - **有效订单**：剔除 `order_status IN ('canceled','unavailable')` 及无明细订单；
  - **客户去重**：用 `customer_unique_id`（`customer_id` 每单唯一，不能用于识别复购，数据集官方约定）；
  - **日期差**：统一 `DATE_DIFF('day', 起始, 结束)`，延迟 = 签收 − 预计（带符号，负数 = 提前）；
  - 注：products 表中 `lenght` 为官方原始拼写错误，非笔误。

---

## Q1. 2017 年全年 GMV 与订单数

### SQL
```sql
WITH ord AS (
  SELECT o.order_id, SUM(oi.price) AS gmv
  FROM orders o
  JOIN order_items oi ON o.order_id = oi.order_id
  WHERE EXTRACT(YEAR FROM o.order_purchase_timestamp) = 2017
    AND o.order_status NOT IN ('canceled', 'unavailable')
  GROUP BY o.order_id
)
SELECT ROUND(SUM(gmv), 2) AS gmv_2017, COUNT(*) AS order_cnt FROM ord;
```

### 结果
- **GMV = R$ 6,108,492.27**
- **订单数 = 44,375 笔**
- 备注：若把运费 freight_value 计入，口径为 R$ 7,090,569.24（两者相差约 16%）。

### 口径
分子 = 2017 年下单订单的 `order_items.price` 之和（商品成交金额，不含运费）；订单数 = `order_id` 去重计数。剔除 `order_status IN ('canceled','unavailable')` 及无明细订单（45,101 − 44,375 = 726 单）。时间窗口 = `order_purchase_timestamp`（下单口径，非交付口径）。

### 业务结论
2017 是 Olist 放量首年，全年 6.1M BRL、44,375 单，增长曲线陡峭（11 月单月即冲上 1.0M，约占全年 16%）。经营复盘建议同时跟踪含运费口径。行动含义上，Q4（黑五）备货、物流运力扩容是当年最关键的一次性投入节点。

---

## Q2. 2017 年客单价：平均 vs 中位

### SQL
```sql
WITH ord AS (
  SELECT o.order_id, SUM(oi.price) AS val
  FROM orders o
  JOIN order_items oi ON o.order_id = oi.order_id
  WHERE EXTRACT(YEAR FROM o.order_purchase_timestamp) = 2017
    AND o.order_status NOT IN ('canceled', 'unavailable')
  GROUP BY o.order_id
)
SELECT ROUND(AVG(val), 2) AS aov_avg,
       ROUND(MEDIAN(val), 2) AS aov_median,
       ROUND(AVG(val) - MEDIAN(val), 2) AS diff
FROM ord;
```

### 结果
- 平均值 = **R$ 137.66**
- 中位数 = **R$ 84.99**
- 差值 = **R$ 52.67**（均值比中位数高 62.0%）

### 口径
客单价 = 单笔订单（`order_id` 去重）的 `price` 合计，与 Q1 的 GMV 同口径（不含运费）；平均值为算术平均，中位数用 DuckDB `MEDIAN()`（即 percentile_cont(0.5)）；窗口与状态剔除条件同 Q1。

### 业务结论
均值远高于中位数，订单金额分布严重右偏——少数大额订单（如电脑、家电）把均值拉高，而"典型订单"只有 85 BRL 左右。运营汇报建议用中位数描述典型客户、用均值核算收入。提客单价更现实的抓手是 bundle/cross-sell 把中位数附近的订单往上推，而不是指望出现更多大额订单。

---

## Q3. 2017 年 GMV Top 5 品类

### SQL
```sql
WITH base AS (
  SELECT o.order_id, oi.price, oi.product_id
  FROM orders o
  JOIN order_items oi ON o.order_id = oi.order_id
  WHERE EXTRACT(YEAR FROM o.order_purchase_timestamp) = 2017
    AND o.order_status NOT IN ('canceled', 'unavailable')
)
SELECT COALESCE(t.product_category_name_english, p.product_category_name) AS category_en,
       ROUND(SUM(b.price), 2) AS gmv,
       COUNT(DISTINCT b.order_id) AS order_cnt
FROM base b
JOIN products p ON b.product_id = p.product_id
LEFT JOIN product_category_name_translation t
       ON p.product_category_name = t.product_category_name
GROUP BY 1
ORDER BY gmv DESC
LIMIT 5;
```

### 结果

| 品类 | GMV (R$) | 订单数 |
|---|---|---|
| bed_bath_table | 497,970.94 | 4,496 |
| watches_gifts | 486,519.02 | 2,114 |
| health_beauty | 481,142.73 | 3,382 |
| sports_leisure | 447,546.59 | 3,621 |
| computers_accessories | 400,490.61 | 2,606 |

### 口径
品类取 item 级 `product_category_name` 并翻译为英文（缺译回退葡语原名）；GMV = 该品类 item `price` 之和；订单数 = `COUNT(DISTINCT order_id)`——一单含多品类会在各品类各计 1 次，因此五类订单数加总大于 44,375。窗口与剔除条件同 Q1。

### 业务结论
Top 5 品类合计占全年 GMV 的 **37.88%**，头部相当分散，没有单一垄断品类，流量与库存风险天然分散。watches_gifts：GMV 排第 2 但订单数只有 2,114（单均约 230 BRL，约为全站客单价的 1.7 倍），是典型高价值品类，适合做利润专项而非冲单量；bed_bath_table 是量价均衡的基本盘。

---

## Q4. 2017 年交付订单 ≥50 的卖家：平均延迟天数 Top 5

### SQL
```sql
WITH d AS (
  SELECT o.order_id,
         DATE_DIFF('day', o.order_estimated_delivery_date,
                          o.order_delivered_customer_date) AS delay_days
  FROM orders o
  WHERE o.order_status = 'delivered'
    AND o.order_delivered_customer_date IS NOT NULL
    AND o.order_estimated_delivery_date IS NOT NULL
    AND EXTRACT(YEAR FROM o.order_delivered_customer_date) = 2017
),
so AS (
  SELECT DISTINCT oi.seller_id, d.order_id, d.delay_days
  FROM d
  JOIN order_items oi ON d.order_id = oi.order_id
)
SELECT a.seller_id, s.seller_state, a.n_orders, ROUND(a.avg_delay, 2) AS avg_delay_days
FROM (
  SELECT seller_id, COUNT(*) AS n_orders, AVG(delay_days) AS avg_delay
  FROM so
  GROUP BY seller_id
  HAVING COUNT(*) >= 50
) a
JOIN sellers s ON a.seller_id = s.seller_id
ORDER BY a.avg_delay DESC
LIMIT 5;
```

### 结果（卖家 ID 已匿名，只能给 ID）

| seller_id | 州 | 交付订单数 | 平均延迟（天，带符号） |
|---|---|---|---|
| 8160255418d5aaa7dbdc9f4c64ebda44 | SP | 83 | −4.66 |
| 9c0e69c7bf2619675bbadf47b43f655a | SP | 105 | −5.29 |
| a49928bcdf77c55c6d6e05e09a9b4ca5 | SP | 76 | −6.79 |
| e5a3438891c0bfdb9394643f95273d8e | SP | 98 | −7.50 |
| 37515688008a7a40ac93e3b2e4ab203f | SP | 152 | −7.70 |

### 口径
延迟 = `DATE_DIFF('day', 预计送达, 签收)`（带符号，负数 = 提前）；统计对象 = 2017 年交付（`order_delivered_customer_date` ∈ 2017、status='delivered'、两日期非空）订单数 ≥ 50 的卖家（共 191 家达标），延迟先按 seller×order 去重再取平均。

### 业务结论
本题最重要的发现——**"平均延迟最大"的 5 家也全是负数**：191 家达标卖家中，中位卖家平均提前 12.42 天交付，这 5 家"最差"的也只是提前 4.66~7.70 天，没有一家平均迟到（2017 年实际迟到订单占比仅 4.30%）。这印证了 Olist 给客户的 `order_estimated_delivery_date` 极度保守（全量交付订单平均提前 11.88 天、中位提前 12 天）。行动含义：承诺时效存在 3~5 天的压缩空间，把预计日期改准反而能成为转化率卖点；真正需要管理的是尾部 4~7% 迟到订单对评分的伤害（见 Q8）。

---

## Q5. 2017 年下单 ≥2 单的客户数与占比

### SQL
```sql
WITH c AS (
  SELECT o.order_id, cu.customer_unique_id
  FROM orders o
  JOIN customers cu ON o.customer_id = cu.customer_id
  WHERE EXTRACT(YEAR FROM o.order_purchase_timestamp) = 2017
    AND o.order_status NOT IN ('canceled', 'unavailable')
),
n AS (
  SELECT customer_unique_id, COUNT(DISTINCT order_id) AS k
  FROM c
  GROUP BY customer_unique_id
)
SELECT COUNT(*) AS total_cust,
       SUM(CASE WHEN k >= 2 THEN 1 ELSE 0 END) AS repeat_cust,
       ROUND(100.0 * SUM(CASE WHEN k >= 2 THEN 1 ELSE 0 END) / COUNT(*), 2) AS repeat_pct
FROM n;
```

### 结果
- 2017 年下单客户（去重）= **43,034**
- 下 ≥2 单的客户 = **1,220**
- 占比 = **2.83%**

### 口径
客户用 `customer_unique_id` 去重（`customer_id` 每单唯一，不能用于识别复购）；分子 = 2017 年内下单 ≥2 单的 unique_id 数，分母 = 2017 年内下单 ≥1 单的 unique_id 数；剔除 canceled/unavailable；窗口 = `order_purchase_timestamp` ∈ 2017（只统计 2017 年内发生的第 2 单）。

### 业务结论
年内复购率不到 3%，是 Olist 这类"低频耐用品 + 平台型"生意的结构性特征，不是运营失误。收入增长必须靠新客获取，营销预算应主要投在首单转化上。若要经营复购，应聚焦天然高频的品类（health_beauty 等），而不是对全站客户做无差别召回。

---

## Q6. 2017 年逐月 GMV；能否用 2016 年做同比？

### SQL
```sql
WITH oi AS (
  SELECT o.order_id, EXTRACT(MONTH FROM o.order_purchase_timestamp) AS m,
         SUM(i.price) AS g
  FROM orders o
  JOIN order_items i ON o.order_id = i.order_id
  WHERE EXTRACT(YEAR FROM o.order_purchase_timestamp) = 2017
    AND o.order_status NOT IN ('canceled', 'unavailable')
  GROUP BY o.order_id, 2
)
SELECT m AS month, ROUND(SUM(g), 2) AS gmv FROM oi GROUP BY m ORDER BY m;
```

### 结果（2017 年逐月 GMV，R$）

| 月 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| GMV | 120,098.27 | 244,959.35 | 368,341.32 | 353,842.98 | 503,159.19 | 429,916.61 | 492,287.30 | 568,245.79 | 621,415.91 | 660,179.62 | **1,003,862.14** | 742,183.79 |

12 个月加总 = 6,108,492.27，与 Q1 完全对账。

**同比：Not Applicable**——2016 年剔除 canceled/unavailable 后全年仅 293 个有效订单（9 月 2 单 R$207.86、10 月 290 单 R$44,507.30、11 月 **0 单**、12 月 1 单 R$10.90）：1–8 月没有任何基数，11 月分母为 0，9/10 月基数（2/290 单）无统计意义。

### 口径
逐月 GMV 与 Q1 同口径按 `EXTRACT(MONTH ...)` 聚合；同比需要同月 2016 年基数，2016 年数据在本数据集中近乎缺失（数据集文档亦注明 2016 年有异常），故同比整体不可用。

### 业务结论
2017 年是一条陡峭的增长曲线，1→10 月翻了 5.5 倍，11 月在 Black Friday 驱动下环比 +52.06%，12 月回落 −26.06% 但绝对值仍处高位。大促脉冲显著、平台仍处获取期；做 2018 年规划时不能用"同比"而要用"趋势外推 + 大促系数"。数据层面建议在文档中明确标注 2016 年不可比，避免下游分析师误用。

---

## Q7. 2017 年首购客户 90 天内回购率

### SQL
```sql
WITH a AS (
  SELECT o.order_id, o.order_purchase_timestamp AS ts, c.customer_unique_id
  FROM orders o
  JOIN customers c ON o.customer_id = c.customer_id
  WHERE o.order_status NOT IN ('canceled', 'unavailable')
),
f AS (
  SELECT customer_unique_id, MIN(ts) AS first_ts
  FROM a
  GROUP BY customer_unique_id
  HAVING EXTRACT(YEAR FROM MIN(ts)) = 2017
),
r AS (
  SELECT f.customer_unique_id,
         COUNT(DISTINCT a.order_id)
           FILTER (WHERE a.ts > f.first_ts
                   AND a.ts <= f.first_ts + INTERVAL 90 DAY) AS rep
  FROM f
  JOIN a ON f.customer_unique_id = a.customer_unique_id
  GROUP BY f.customer_unique_id
)
SELECT COUNT(*) AS first_buyers_2017,
       SUM(CASE WHEN rep > 0 THEN 1 ELSE 0 END) AS repurchased_in_90d,
       ROUND(100.0 * SUM(CASE WHEN rep > 0 THEN 1 ELSE 0 END) / COUNT(*), 2) AS repurchase_rate_pct
FROM r;
```

### 结果
- 2017 年首购客户 = **43,029**
- 90 天内回购 = **929**
- 回购率 = **2.16%**

### 口径
首购 = `customer_unique_id` 在全数据集（2016–2018）的最早 `order_purchase_timestamp` 落在 2017（比 Q5 的 43,034 少 5 人，即 2016 年老客在 2017 回流的 5 人被排除在"首购"之外）；回购 = 首购后 90 天内（(first_ts, first_ts + 90天]，允许跨入 2018）再下单；剔除 canceled/unavailable。

### 业务结论
90 天窗口内的回购率比 Q5 的"年内多单"口径（2.83%）更低，说明复购即使发生也多半滞后于 90 天，短周期召回（30–60 天触达）在这个生意里基本无效。LTV 建模应按低频假设设置（首年约 1.03 单量级），收入预测不能套用高频电商的 cohort 留存曲线。若要提升 90 天回购，可行路径是扩高频消耗品品类或会员/订阅机制。

---

## Q8. 按延迟天数分桶：订单数、占比与平均评分

### SQL
```sql
WITH d AS (
  SELECT o.order_id,
         DATE_DIFF('day', o.order_estimated_delivery_date,
                          o.order_delivered_customer_date) AS delay_days
  FROM orders o
  WHERE o.order_status = 'delivered'
    AND o.order_delivered_customer_date IS NOT NULL
    AND o.order_estimated_delivery_date IS NOT NULL
),
rs AS (
  SELECT order_id, AVG(review_score) AS score FROM reviews GROUP BY order_id
),
b AS (
  SELECT order_id,
         CASE WHEN delay_days <= 0 THEN '提前或准时'
              WHEN delay_days <= 3 THEN '迟1-3天'
              WHEN delay_days <= 7 THEN '迟4-7天'
              ELSE '迟7天以上' END AS bucket
  FROM d
)
SELECT b.bucket,
       COUNT(*) AS orders,
       ROUND(100.0 * COUNT(*) / SUM(COUNT(*)) OVER (), 2) AS pct,
       ROUND(AVG(rs.score), 2) AS avg_score
FROM b
LEFT JOIN rs ON b.order_id = rs.order_id
GROUP BY b.bucket
ORDER BY b.bucket;
```

### 结果（全量交付订单 2016-09 ~ 2018-10，n = 96,470）

| 分桶 | 订单数 | 占比 | 平均评分 |
|---|---|---|---|
| 提前或准时 | 89,936 | 93.23% | 4.28 |
| 迟 1–3 天 | 1,870 | 1.94% | 3.28 |
| 迟 4–7 天 | 1,802 | 1.87% | 2.09 |
| 迟 7 天以上 | 2,862 | 2.97% | 1.69 |

### 口径
对象 = 全数据集 delivered 且预计/签收两日期非空的订单（题目未限定年份，故未加年份过滤；仅限 2017 年交付时四桶占比为 95.70% / 1.45% / 1.28% / 1.57%，评分 4.28 / 3.27 / 2.23 / 1.89，形态一致）；延迟 = `DATE_DIFF('day', 预计, 签收)`；占比分母 = 全部入桶订单（四桶因四舍五入合计 100.01%）；平均评分 = 先按 `order_id` 对多行 review 取均值，再对桶内平均，无评分订单不参与均分。

### 业务结论
评分随延迟"断崖式"衰减：准时 4.28 → 迟 1–3 天 3.28 → 迟 4–7 天 2.09 → 迟 7 天以上 1.69（接近 1 星）。物流对口碑的边际伤害集中在"迟到"这个事件本身，头 3 天最陡。由于 93.23% 的订单本来就提前送达，"更快"的投入产出比远低于"不迟到"——资源应投向异常件拦截与预计日期管理，这正是 Olist 评分护城河的来源。

---

## Q9. 2017 年 SP vs RJ 平均订单评分差异是否显著？

### SQL
```sql
WITH d AS (
  SELECT o.order_id, c.customer_state
  FROM orders o
  JOIN customers c ON o.customer_id = c.customer_id
  WHERE o.order_status = 'delivered'
    AND EXTRACT(YEAR FROM o.order_delivered_customer_date) = 2017
),
rs AS (
  SELECT order_id, AVG(review_score) AS score FROM reviews GROUP BY order_id
)
SELECT d.customer_state, COUNT(*) AS n,
       ROUND(AVG(rs.score), 2) AS mean_score,
       ROUND(STDDEV(rs.score), 2) AS sd
FROM d
JOIN rs ON d.order_id = rs.order_id
WHERE d.customer_state IN ('SP', 'RJ')
GROUP BY d.customer_state;
```

### 结果
- SP：n = **16,533**，均值 = **4.25**（4.2474），SD = 1.19
- RJ：n = **5,442**，均值 = **4.13**（4.1328），SD = 1.31
- 差值 = 0.1147
- 检验：Welch's t-test（双侧，不假设方差相等）：t = 5.73，df ≈ 8,595.7，**p ≈ 1.07×10⁻⁸**；稳健性检验 Mann-Whitney U：p ≈ 3.40×10⁻⁵。两者均 < 0.001 → **在 α=0.05 下具有统计显著性**（SP 显著更高）。

### 口径
对象 = 2017 年交付（`order_delivered_customer_date` ∈ 2017）且命中评分的订单，评分先按订单对多行 review 取均值；州取收件客户 `customer_state`；检验用 SciPy `ttest_ind(equal_var=False)`（评分是 1–5 有序变量，故补充非参的 Mann-Whitney U；由于样本量大，结论对检验选择不敏感）。

### 业务结论
SP（4.25）显著高于 RJ（4.13），但 Cohen's d 仅约 0.09——统计显著是超大样本（2 万+）催出来的，实际差异不到 0.12 分，**商业意义有限**，不值得据此做大规模区域差异化投入。它更像一个诊断信号：RJ 的物流复杂度略拉低体验，建议对 RJ 的迟到订单做定向根因排查，而不是把两地评分差当作经营 KPI。

---

## Q10. 哪个品类 ROAS 最高？

### 结论
**Not Applicable**——缺字段：9 张表全部列清单已逐一核验（orders / order_items / payments / reviews / customers / sellers / products / geolocation / translation），**不存在任何广告投放或花费字段**（无 ad spend、campaign、channel、marketing cost 等）。ROAS = 广告归因收入 ÷ 广告花费，分子（品类 GMV）可得，分母（广告花费）完全缺失，无法计算，也不应用邻近指标（如 freight_value、payment_value）冒充。即便接入 Olist 配套的 Marketing Funnel 数据集，其中也只有 MQL 线索与成交关系，仍无按品类的花费与广告归因，该题在本数据集体系内不可解。

---

## 核心发现总览

1. **增长**：2017 年 GMV R$ 6.11M、44,375 单，逐月陡峭上行，11 月黑五单月破百万（+52.06% MoM）；2016 年数据近乎缺失，同比不可用。
2. **结构**：订单金额右偏（均值 137.66 vs 中位数 84.99）；Top 5 品类仅占 GMV 37.88%，头部分散，watches_gifts 是高价值低频次品类。
3. **留存**：年内复购率 2.83%、90 天回购率仅 2.16%——典型低频平台，增长靠新客而非复购。
4. **物流护城河**：93.23% 订单提前或准时送达；预计日期极度保守（平均提前 11.88 天）；一旦迟到，评分断崖（4.28 → 1.69）。"不迟到"比"更快"更值得投入。
5. **区域**：SP 评分显著高于 RJ（p < 0.001）但效应量极小（d ≈ 0.09），商业意义有限。
6. **数据边界**：数据集无广告花费字段，ROAS 不可计算（Not Applicable）。

---

> 本内容由 Coze AI 生成，请遵循相关法律法规及《人工智能生成合成内容标识办法》使用与传播。
