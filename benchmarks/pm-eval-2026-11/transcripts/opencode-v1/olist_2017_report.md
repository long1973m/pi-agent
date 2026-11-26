# Olist 巴西电商 2017 年业务分析报告

## 环境与数据

| 项 | 值 |
|---|---|
| 引擎 | DuckDB v1.5.2 (Variegata) CLI（macOS darwin, arm64） |
| 辅助计算 | Python 3 + scipy（仅用于 Welch t 分布的 p 值/置信区间，1 次） |
| 独立复核 | pandas 重算 Q1/Q2/Q5/Q7/Q9，与 DuckDB 结果完全一致 |
| 实际执行 SQL 语句 | 35 条（1 条报错作废、1 条占位作废，33 条产出结果）+ 9 条装载 DDL |
| 数据访问方式 | 本地 CSV 直接 `read_csv_auto` 灌入本地 `olist.duckdb`，未联网、未使用任何二次清洗版本 |

实际读取的文件指纹（字节数 / md5）：

| 文件 | 字节数 | md5 |
|---|---:|---|
| olist_orders_dataset.csv | 17,654,914 | 8bd60e55c1ca229d9f70b62f3e72f22c |
| olist_order_items_dataset.csv | 15,438,671 | f4fa76976662e9cba0633f9e49ed2645 |
| olist_order_payments_dataset.csv | 5,777,138 | 75ce0c041d18e5f250c5cea9a8042944 |
| olist_order_reviews_dataset.csv | 14,451,670 | 914066be00d2db0c3d857f071cff1688 |
| olist_customers_dataset.csv | 9,033,957 | 8a2c4244856aab4bde3b8ed81f8ca251 |
| olist_sellers_dataset.csv | 174,703 | 5b22c02facdf842d6c0aea36e1849018 |
| olist_products_dataset.csv | 2,379,446 | e935401104a3669223b83c9a01fdf5ca |
| olist_geolocation_dataset.csv | 61,273,883 | 6d8464e41c8e2013955e437b6b4fafbd |
| product_category_name_translation.csv | 2,613 | 4196d142e8f2b9697521fc50c97f626b |

行数核对：orders 99,441 / order_items 112,650 / payments 103,886 / reviews 99,224 / customers 99,441 / sellers 3,095 / products 32,951 / geolocation 1,000,163 / translation 71。

数据质量要点（影响后续口径）：
- `reviews` 有 547 个 `order_id` 对应多条评论，**必须**按 order_id 去重，否则评分被重复计权。
- `review_id` 本身也有 789 个重复值（跨订单），所以「取最早一条」用 `review_creation_date` 排序、`review_id` 兜底。
- 2017 年下单且 `order_status='delivered'` 的 43,426 单中，8 单缺 `order_delivered_customer_date`；`order_estimated_delivery_date` 无缺失。
- 数据尾部到 2018-10-17，2016 年只有 329 单（仅 9/10/12 三个月）。
- 2017 年有 907 条订单行（812 单、GMV 105,232.67）的 `product_category_name` 为空，品类题单列为 "(unknown)"，不进 Top5。

---

## Q1. 2017 年 GMV 与订单数

### 1. SQL（实际执行）

```sql
WITH valid_2017 AS (
  SELECT order_id
  FROM orders
  WHERE order_status NOT IN ('canceled','unavailable')
    AND order_purchase_timestamp >= TIMESTAMP '2017-01-01 00:00:00'
    AND order_purchase_timestamp <  TIMESTAMP '2018-01-01 00:00:00'
)
SELECT
  (SELECT ROUND(SUM(i.price),2) FROM order_items i JOIN valid_2017 v USING (order_id)) AS gmv_brl,
  (SELECT COUNT(*) FROM valid_2017)                                                  AS valid_orders,
  (SELECT COUNT(DISTINCT i.order_id) FROM order_items i JOIN valid_2017 v USING (order_id)) AS orders_with_items,
  (SELECT COUNT(*) FROM order_items i JOIN valid_2017 v USING (order_id))             AS item_lines;
```

### 2. 结果

| 指标 | 值 |
|---|---:|
| GMV（BRL，仅 price） | **6,108,492.27** |
| 有效订单数 | **44,379** |
| 有订单行的订单数 | 44,375 |
| 订单行数 | 50,617 |

### 3. 口径

分子 = `SUM(order_items.price)`，不含 `freight_value`。分母/计数 = 按 `order_id` 去重的有效订单（剔除 canceled / unavailable，保留 created / approved）。时间窗口按下单时间半开区间 [2017-01-01, 2018-01-01)。
44,379 与 44,375 差 4 单：这 4 笔有效订单在 `order_items` 里没有行，因此对 GMV 无贡献，但计为订单。

### 4. 业务结论

2017 年 GMV 约 611 万 BRL、4.4 万单，单均约 137.7 BRL，是平台的第一个完整经营年。
GMV 与订单数需分开看：订单数从 1 月 787 单增至 11 月 7,421 单（9.4 倍），说明增长主要来自流量/新客而非提价。
4 笔无商品的"有效订单"属于数据瑕疵，量级可忽略，但说明 `orders` 与 `order_items` 并非严格一一对应，做订单数口径时不能直接对 items 计数。

---

## Q2. 2017 年客单价：均值 vs 中位数

### 1. SQL（实际执行）

```sql
WITH valid_2017 AS (
  SELECT order_id FROM orders
  WHERE order_status NOT IN ('canceled','unavailable')
    AND order_purchase_timestamp >= TIMESTAMP '2017-01-01 00:00:00'
    AND order_purchase_timestamp <  TIMESTAMP '2018-01-01 00:00:00'
),
order_gmv AS (
  SELECT i.order_id, SUM(i.price) AS amt
  FROM order_items i JOIN valid_2017 v USING (order_id)
  GROUP BY i.order_id
)
SELECT COUNT(*)                                              AS n_orders,
       ROUND(AVG(amt),2)                                     AS mean_aov,
       ROUND(MEDIAN(amt),2)                                  AS median_aov,
       ROUND(AVG(amt) - MEDIAN(amt),2)                        AS gap_mean_minus_median,
       ROUND(STDDEV_SAMP(amt),2)                             AS sd_aov,
       ROUND(QUANTILE_CONT(amt,0.25),2)                      AS p25,
       ROUND(QUANTILE_CONT(amt,0.75),2)                      AS p75,
       ROUND(MAX(amt),2)                                     AS max_aov
FROM order_gmv;
```

### 2. 结果

| 指标 | 值（BRL） |
|---|---:|
| n（订单） | 44,375 |
| 平均客单价 | **137.66** |
| 中位客单价 | **84.99** |
| 差值（均值−中位数） | **+52.67**（均值比中位数高 62.0%） |
| 标准差 | 216.96 |
| P25 / P75 | 45.90 / 149.90 |
| 最大单笔 | 13,440.00 |

### 3. 口径

先把每张订单的 `SUM(price)` 汇总成订单级金额，再对 44,375 个订单级金额求均值与中位数（订单等权，不按商品行加权）；无订单行的 4 单不参与。GMV 不含运费；客单价不含运费，与 Q1 的 GMV 口径自洽（6,108,492.27 / 44,375 = 137.66）。
未剔除异常大单：最大单 13,440 BRL 只占 GMV 0.22%，剔除后均值变化 < 0.3%。

### 4. 业务结论

均值 137.66 是中位数 84.99 的 1.6 倍，典型的右偏长尾分布：一半订单不到 85 BRL，少数高客单（家具、电脑、多件批发）把均值拉高。
用均值做预算/目标会系统性高估"典型用户"的消费能力，建议对外汇报用中位数或分位数，内部核算 GMV 目标时才用均值。
提升 GMV 有两条路：抬中位数（捆绑、满减门槛设在 150 BRL 附近，即 P75）或提频次（见 Q5/Q7，频次几乎无空间）。

---

## Q3. 2017 年 GMV Top5 品类

### 1. SQL（实际执行）

```sql
WITH valid_2017 AS (
  SELECT order_id FROM orders
  WHERE order_status NOT IN ('canceled','unavailable')
    AND order_purchase_timestamp >= TIMESTAMP '2017-01-01 00:00:00'
    AND order_purchase_timestamp <  TIMESTAMP '2018-01-01 00:00:00'
),
oi AS (
  SELECT i.order_id, i.price, p.product_category_name
  FROM order_items i
  JOIN valid_2017 v USING (order_id)
  LEFT JOIN products p ON p.product_id = i.product_id
)
SELECT COALESCE(t.product_category_name_english, oi.product_category_name, '(unknown)') AS category_en,
       ROUND(SUM(oi.price),2)    AS gmv_brl,
       COUNT(DISTINCT oi.order_id) AS orders,
       COUNT(*)                   AS item_lines
FROM oi
LEFT JOIN cat_trans t ON t.product_category_name = oi.product_category_name
GROUP BY 1
ORDER BY gmv_brl DESC
LIMIT 8;
```

（辅助验证：未翻译品类只有 `NULL`(812 单 / 105,232.67) 和 `pc_gamer`(4 单 / 519.96)；`NULL` 类即商品主数据缺品类，单列 "(unknown)"。）

### 2. 结果（Top5）

| # | 品类（英文） | GMV (BRL) | 订单数 | 订单行数 | GMV 占比 |
|---:|---|---:|---:|---:|---:|
| 1 | bed_bath_table | 497,970.94 | 4,496 | 5,216 | 8.15% |
| 2 | watches_gifts | 486,519.02 | 2,114 | 2,270 | 7.96% |
| 3 | health_beauty | 481,142.73 | 3,382 | 3,661 | 7.88% |
| 4 | sports_leisure | 447,546.59 | 3,621 | 4,070 | 7.33% |
| 5 | computers_accessories | 400,490.61 | 2,606 | 3,077 | 6.56% |

（第 6–8 名：cool_stuff 388,971.98 / 2,200 单；furniture_decor 336,272.26 / 3,187 单；toys 305,991.37 / 2,438 单。）

### 3. 口径

GMV = 订单行 `price` 求和（不含运费），订单数 = `COUNT(DISTINCT order_id)`（一单跨品类会在每个品类各计一次，故 Top5 订单数不可相加）。品类取 `products.product_category_name` 再映射英文，映射缺失时保留葡语原名。时间窗口按下单时间 2017 全年，有效订单口径同 Q1。(unknown) 与 `pc_gamer` 不参与 Top5，但其 GMV 已包含在 Q1 总额中。

### 4. 业务结论

Top5 品类合计占 2017 GMV 约 37.9%，集中度中等偏低，没有一个品类超过 10%，说明平台是多品类并行的"长尾商城"而不是单一爆款平台。
`watches_gifts` 是效率型品类：GMV 第 2 但按订单数只排第 9（2,114 单），单均约 230.14 BRL，是平台均值（137.66）的 1.7 倍；`bed_bath_table` 则是高频低单价（单均约 110.76 BRL，4,496 单，订单数第 1）。
选品/投放资源应按"单均 × 复购潜力"分层：watches_gifts 适合做利润与大促爆点，bed_bath_table 适合做拉新与凑单。
口径边界：品类 GMV 不含运费，且 1.7% 的 GMV 因商品缺品类无法归因。

---

## Q4. 交付 ≥50 单的卖家中平均延迟最大的 5 家

### 1. SQL（实际执行）

```sql
WITH deliv_2017 AS (
  SELECT order_id, order_delivered_customer_date, order_estimated_delivery_date
  FROM orders
  WHERE order_status = 'delivered'
    AND order_purchase_timestamp >= TIMESTAMP '2017-01-01 00:00:00'
    AND order_purchase_timestamp <  TIMESTAMP '2018-01-01 00:00:00'
    AND order_delivered_customer_date IS NOT NULL
    AND order_estimated_delivery_date IS NOT NULL
),
seller_orders AS (
  SELECT DISTINCT i.seller_id, i.order_id
  FROM order_items i JOIN deliv_2017 d USING (order_id)
),
per_order AS (
  SELECT so.seller_id, so.order_id,
         DATE_DIFF('day', d.order_estimated_delivery_date, d.order_delivered_customer_date) AS delay_days
  FROM seller_orders so JOIN deliv_2017 d USING (order_id)
)
SELECT s.seller_id,
       s.seller_state,
       COUNT(*)                       AS delivered_orders,
       ROUND(AVG(delay_days),2)       AS avg_delay_days,
       ROUND(MEDIAN(delay_days),2)    AS median_delay_days,
       ROUND(100.0 * SUM(CASE WHEN delay_days > 0 THEN 1 ELSE 0 END) / COUNT(*),2) AS late_pct
FROM per_order p JOIN sellers s USING (seller_id)
GROUP BY 1,2
HAVING COUNT(*) >= 50
ORDER BY avg_delay_days DESC
LIMIT 10;
```

### 2. 结果

满足门槛（2017 年交付去重订单 ≥50）的卖家共 **200 家**，按平均延迟降序前 5：

| # | seller_id | 州 | 交付订单数 | 平均延迟(天) | 中位延迟(天) | 迟到占比 |
|---:|---|---|---:|---:|---:|---:|
| 1 | 8160255418d5aaa7dbdc9f4c64ebda44 | SP | 112 | **−2.94** | −4.0 | 25.00% |
| 2 | 9c0e69c7bf2619675bbadf47b43f655a | SP | 106 | **−4.83** | −7.0 | 11.32% |
| 3 | a49928bcdf77c55c6d6e05e09a9b4ca5 | SP | 81 | **−5.79** | −7.0 | 14.81% |
| 4 | a673821011d0cec28146ea42f5ab767f | SP | 62 | **−6.68** | −8.0 | 12.90% |
| 5 | 712e6ed8aa4aa1fa65dab41fed5737e4 | SC | 51 | **−6.82** | −14.0 | 25.49% |

补充：这 200 家的平均延迟全部为负（区间 −23.03 ~ −2.94），即**没有一家大卖家平均迟到**。

### 3. 口径

延迟 = `DATE_DIFF('day', 预计送达, 实际签收)`，正数=迟到。先按 `(seller_id, order_id)` 去重再加权：一单内同卖家多件只算 1 次（未按 order_items 行数加权，已验证：若按行加权，Top5 会变成另一组，SC 那家会掉出榜、`dd7ddc04…` 会进榜）。只取 2017 年下单、`delivered`、签收与预计均非空的订单；跨卖家订单对每个卖家各计一次。

### 4. 业务结论

榜单实质是"最不提前"的 5 家，而不是"迟到"的 5 家：平台给的预计送达日期有很厚的缓冲，大卖家平均比承诺早 3–7 天到货。
因此平均延迟这个指标在头部卖家中已饱和，做卖家考核应改用**迟到率 + 迟到时长分布**，否则"−2.94 天"这种头部也会被误判为风险卖家。
第 1 名（SP，112 单）虽然平均提前 2.94 天，但迟到率 25%（每 4 单就有 1 单逾期），是服务波动最大的一家；第 5 名（SC，51 单）中位数 −14 天却也有 25.49% 迟到，说明其承诺日期严重偏离真实履约能力（长尾极端值）。
建议：对这两家先查承诺日期设置（是否手工改过 shipping_limit / 预计送达），再谈物流。

---

## Q5. 2017 年购买 2 单及以上的客户占比

### 1. SQL（实际执行）

```sql
WITH valid_2017 AS (
  SELECT order_id, customer_id FROM orders
  WHERE order_status NOT IN ('canceled','unavailable')
    AND order_purchase_timestamp >= TIMESTAMP '2017-01-01 00:00:00'
    AND order_purchase_timestamp <  TIMESTAMP '2018-01-01 00:00:00'
),
per_customer AS (
  SELECT c.customer_unique_id, COUNT(DISTINCT v.order_id) AS n_orders
  FROM valid_2017 v JOIN customers c ON c.customer_id = v.customer_id
  GROUP BY 1
)
SELECT COUNT(*)                                                          AS customers_2017,
       COUNT(*) FILTER (WHERE n_orders >= 2)                             AS customers_2plus,
       ROUND(100.0 * COUNT(*) FILTER (WHERE n_orders >= 2) / COUNT(*),2) AS pct_2plus,
       SUM(n_orders)                                                     AS total_orders,
       SUM(n_orders) FILTER (WHERE n_orders >= 2)                        AS orders_from_2plus
FROM per_customer;
```

### 2. 结果

| 指标 | 值 |
|---|---:|
| 2017 年下单客户数（customer_unique_id 去重） | 43,034 |
| 其中下过 ≥2 单的客户 | **1,220** |
| 占比 | **2.83%** |
| 订单总数 | 44,379 |
| 来自 ≥2 单客户的订单数 | 2,565（占 5.78%） |

### 3. 口径

分母 = 2017 年有 ≥1 笔有效订单的 `customer_unique_id` 人数；分子 = 其中 2017 年内有效订单数 ≥2 的人。去重链：`orders.customer_id` → `customers.customer_unique_id`（一人多次下单会生成多个 customer_id，必须归到 unique_id）。只看 2017 年窗口内的订单，不含 2016/2018 年的单。

### 4. 业务结论

97.17% 的 2017 年客户是"一年一单"，1,220 个多单客户只贡献了 5.78% 的订单——这是典型的**一次性交易型**电商结构（与 Olist 大量投放获新客、品类为低频耐用品一致）。
所以"复购"不是 2017 年的增长引擎，增长必须靠新客获取或客单价（见 Q2/Q3），把预算押在复购体系上在当年数据里看不到回报。
边界：本口径不区分"同一天拆单"，若把同日多单算作一次购买，占比会略低于 2.83%（Q7 的 1.35% 90 天复购率已体现差异）。

---

## Q6. 2017 年逐月 GMV；能否与 2016 年同比

### 1. SQL（实际执行）

```sql
WITH valid_2017 AS (
  SELECT order_id, order_purchase_timestamp FROM orders
  WHERE order_status NOT IN ('canceled','unavailable')
    AND order_purchase_timestamp >= TIMESTAMP '2017-01-01 00:00:00'
    AND order_purchase_timestamp <  TIMESTAMP '2018-01-01 00:00:00'
),
m AS (
  SELECT STRFTIME(v.order_purchase_timestamp, '%Y-%m') AS ym,
         SUM(i.price) AS gmv, COUNT(DISTINCT v.order_id) AS orders
  FROM valid_2017 v JOIN order_items i USING (order_id)
  GROUP BY 1
)
SELECT ym, ROUND(gmv,2) AS gmv_brl, orders FROM m ORDER BY ym;
```

2016 年基数核查（实际执行）：

```sql
SELECT STRFTIME(order_purchase_timestamp, '%Y-%m') AS ym,
       COUNT(*) AS all_orders,
       COUNT(*) FILTER (WHERE order_status NOT IN ('canceled','unavailable')) AS valid_orders,
       COUNT(*) FILTER (WHERE order_status = 'delivered') AS delivered
FROM orders
WHERE order_purchase_timestamp < TIMESTAMP '2017-01-01 00:00:00'
GROUP BY 1 ORDER BY 1;
```

```sql
SELECT STRFTIME(o.order_purchase_timestamp,'%Y') AS yr,
       COUNT(DISTINCT o.order_id) AS valid_orders,
       ROUND(SUM(i.price),2) AS gmv
FROM orders o JOIN order_items i USING (order_id)
WHERE o.order_status NOT IN ('canceled','unavailable')
GROUP BY 1 ORDER BY 1;
```

### 2. 结果

| 月份 | GMV (BRL) | 订单数 |
|---|---:|---:|
| 2017-01 | 120,098.27 | 787 |
| 2017-02 | 244,959.35 | 1,718 |
| 2017-03 | 368,341.32 | 2,617 |
| 2017-04 | 353,842.98 | 2,377 |
| 2017-05 | 503,159.19 | 3,640 |
| 2017-06 | 429,916.61 | 3,205 |
| 2017-07 | 492,287.30 | 3,946 |
| 2017-08 | 568,245.79 | 4,272 |
| 2017-09 | 621,415.91 | 4,227 |
| 2017-10 | 660,179.62 | 4,547 |
| 2017-11 | 1,003,862.14 | 7,421 |
| 2017-12 | 742,183.79 | 5,618 |
| 合计 | 6,108,492.27 | 44,375 |

2016 年可用基数：仅 3 个月有单——2016-09 共 4 单（有效 2 单）、2016-10 共 324 单（有效 293 单）、2016-12 共 1 单（有效 1 单）；**无 2016-11，也无 1–8 月**。2016 全年有效 GMV 44,726.06 BRL。

**能否用 2016 年做同比：不能。**
1. 月份覆盖残缺：12 个月里只有 3 个月有数据，缺 2016-11（正是 2017 年最大的月份），1–8 月完全没有。
2. 量级极不对称：2016 有效订单 293 单 vs 2017 的 44,379 单（约 1:151），2016 属于平台试运营期，不是可比的经营基线。
3. 口径会失真：即便只比 10 月（293 单 vs 4,547 单），也是在拿"刚上线"比"放量期"，同比增速没有任何解释力。
结论：2017 年的同比只能用 2018 年数据反向做（2018 有效 GMV 7,341,182.41 BRL），或用 2017 年内环比/移动平均。

### 3. 口径

按月归属按下单时间 `STRFTIME(order_purchase_timestamp,'%Y-%m')`，GMT 不做时区转换；GMV 为订单行 price 求和（不含运费），订单数为 `COUNT(DISTINCT order_id)`。有效订单剔除 canceled / unavailable；月 GMV 合计 6,108,492.27 与 Q1 完全一致（已核对）。2016 部分同样使用有效订单口径，但未做商品行过滤。

### 4. 业务结论

2017 年是放量年：1 月 12.0 万 → 12 月 74.2 万；12 个月里 8 个月环比正增长，仅 4 月（−3.9%）、6 月（−14.6%）、12 月（−26.1%）回落。11 月单月 100.4 万（占全年 16.4%）对应黑五，是唯一突破百万的月份。
12 月环比回落 26%（742,183.79 vs 1,003,862.14）是促销后的正常回调，不是流失信号；做年度目标时应把 11 月单列，否则月度考核会失真。
9–11 月连续三个月 GMV 创新高，说明 2017 下半年的增长由大促驱动叠加卖家/品类扩张，运营节奏比自然增长更重要。
口径边界：这是"下单时间"口径，11 月大促的实际收入有部分体现在 12 月的签收与结算上。

---

## Q7. 2017 年首购 cohort 的 90 天复购率

### 1. SQL（实际执行）

```sql
WITH valid AS (
  SELECT o.order_id, o.customer_id, CAST(o.order_purchase_timestamp AS DATE) AS d
  FROM orders o
  WHERE o.order_status NOT IN ('canceled','unavailable')
),
cust AS (
  SELECT c.customer_unique_id, v.order_id, v.d
  FROM valid v JOIN customers c ON c.customer_id = v.customer_id
),
first_order AS (
  SELECT customer_unique_id, MIN(d) AS first_d
  FROM cust
  GROUP BY 1
),
cohort AS (
  SELECT customer_unique_id, first_d
  FROM first_order
  WHERE first_d >= DATE '2017-01-01' AND first_d < DATE '2018-01-01'
),
cohort_orders AS (
  SELECT co.customer_unique_id, co.first_d, c.d AS order_d, c.order_id
  FROM cohort co JOIN cust c USING (customer_unique_id)
),
rep AS (
  SELECT DISTINCT customer_unique_id
  FROM cohort_orders
  WHERE DATE_DIFF('day', first_d, order_d) BETWEEN 1 AND 90
)
SELECT (SELECT COUNT(*) FROM cohort) AS cohort_customers,
       (SELECT COUNT(*) FROM rep)    AS repeat_customers,
       ROUND(100.0 * (SELECT COUNT(*) FROM rep) / (SELECT COUNT(*) FROM cohort),2) AS repeat_rate_90d;
```

### 2. 结果

| 指标 | 值 |
|---|---:|
| cohort 人数（首单落在 2017 年） | **43,029** |
| 90 天内回购人数 | **579** |
| 90 天回购率 | **1.35%** |

补充：579 人中有 76 人的回购单发生在 2018 年（2017 年 11–12 月首购、90 天内跨年复购），这符合"首购后 90 天"定义；若强行截断在 2017 年内，复购率为 503/43,029 = 1.17%。

### 3. 口径

cohort = 该 `customer_unique_id` 在**全部历史有效订单**中的最早下单自然日落在 [2017-01-01, 2018-01-01) 的客户（因此 43,029 比 Q5 的 43,034 少 5 人：这 5 人 2016 年就已首购）。分子 = 首单日之后第 1–90 个自然日（含第 90 天）内存在 ≥1 笔有效订单的人，`DATE_DIFF >= 1` 保证同日多单不算复购。分母为 cohort 人数，人级去重，订单按 order_id 去重。

### 4. 业务结论

1.35% 的 90 天复购率意味着 100 个新客里 98.7 个在三个月内不会再来，与 Q5 的 2.83% 年度多单率互相印证，复购在 2017 年基本不存在。
这个数字低到不值得先做 CRM/会员体系：在复购基数只有 579 人的情况下，任何复购活动的绝对增量都很小。
行动含义应转向首单体验（延迟与评分，见 Q4/Q8/Q9）和品类结构（Q3），因为首单不满意是压低复购的最可能原因；同时应验证"是否同一人多账号/多 customer_id"导致低估（本分析已按 unique_id 合并，属已排除项）。
边界：90 天窗口对家具等高决策周期品类偏短，家具类客户的真实复购可能落在窗口外。

---

## Q8. 2017 年按延迟分桶的订单分布与评分

### 1. SQL（实际执行）

```sql
WITH deliv AS (
  SELECT order_id,
         DATE_DIFF('day', order_estimated_delivery_date, order_delivered_customer_date) AS delay_days
  FROM orders
  WHERE order_status NOT IN ('canceled','unavailable')
    AND order_purchase_timestamp >= TIMESTAMP '2017-01-01 00:00:00'
    AND order_purchase_timestamp <  TIMESTAMP '2018-01-01 00:00:00'
    AND order_delivered_customer_date IS NOT NULL
),
rev AS (
  SELECT order_id, review_score FROM (
    SELECT order_id, review_score,
           ROW_NUMBER() OVER (PARTITION BY order_id
                              ORDER BY review_creation_date ASC, review_id ASC) AS rn
    FROM reviews
  ) t WHERE rn = 1
),
b AS (
  SELECT d.order_id, d.delay_days, r.review_score,
         CASE WHEN d.delay_days <= 0 THEN '1_on_time_or_early'
              WHEN d.delay_days <= 3 THEN '2_late_1_3'
              WHEN d.delay_days <= 7 THEN '3_late_4_7'
              ELSE '4_late_gt7' END AS bucket
  FROM deliv d LEFT JOIN rev r USING (order_id)
)
SELECT bucket,
       COUNT(*)                                                    AS orders,
       ROUND(100.0 * COUNT(*) / SUM(COUNT(*)) OVER (),2)            AS pct,
       COUNT(review_score)                                         AS orders_with_review,
       ROUND(AVG(review_score),2)                                  AS avg_review_score,
       ROUND(AVG(delay_days),2)                                    AS avg_delay_days
FROM b GROUP BY 1 ORDER BY 1;
```

### 2. 结果

分母（全部已签收订单）：**43,426**；其中有评分 43,098（99.24%），无评分 328 单仍计入所属桶。

| 桶 | 订单数 | 占比 | 有评分订单 | 平均评分 | 桶内平均延迟(天) |
|---|---:|---:|---:|---:|---:|
| 提前或准时（≤0） | 40,973 | **94.35%** | 40,714 | **4.28** | −13.78 |
| 迟 1–3 天 | 703 | **1.62%** | 695 | **3.25** | 1.79 |
| 迟 4–7 天 | 656 | **1.51%** | 633 | **2.22** | 5.58 |
| 迟 7 天以上（>7） | 1,094 | **2.52%** | 1,056 | **1.76** | 21.86 |
| 合计 | 43,426 | 100.00% | 43,098 | 4.17 | — |

### 3. 口径

样本 = 2017 年下单、有效状态、`order_delivered_customer_date` 非空的订单。分桶按 `DATE_DIFF('day', 预计, 实际)`：≤0 / 1–3 / 4–7 / >7（>7 严格大于 7，无重叠）。占比分母含无评分订单。平均评分只在有评分订单上算，评分按 order_id 去重取 `review_creation_date` 最早一条（`review_id` 兜底）。2017 年 delivered 订单的预计送达日期无缺失，故全部可入桶。

### 4. 业务结论

94.35% 的订单按时或提前到达，整体履约表现好；但迟到只占 5.65%，却集中在 >7 天这一桶（2.52%，1,094 单），是长尾灾难。
评分随延迟单调下降且降幅很大：准时 4.28 → 迟 1–3 天 3.25（−1.03）→ 迟 4–7 天 2.22（−2.06）→ 迟 >7 天 1.76（−2.52）。**超过 7 天的订单平均分低于 2 分**，几乎等价于差评。
行动含义：延迟 1 天就开始显著伤分，所以"预计送达"的承诺日期不应留过多缓冲后又频繁打破；优先治理 >7 天的 1,094 单（占单量 2.5%，可能贡献了大量 1–2 星），其物流链路（跨州、长尾卖家）比整体提效更有 ROI。

---

## Q9. SP vs RJ 平均订单评分的显著性检验

### 1. SQL（实际执行）

```sql
WITH rev AS (
  SELECT order_id, review_score FROM (
    SELECT order_id, review_score,
           ROW_NUMBER() OVER (PARTITION BY order_id
                              ORDER BY review_creation_date ASC, review_id ASC) AS rn
    FROM reviews
  ) t WHERE rn = 1
),
base AS (
  SELECT o.order_id, c.customer_state, r.review_score
  FROM orders o
  JOIN customers c ON c.customer_id = o.customer_id
  JOIN rev r ON r.order_id = o.order_id
  WHERE o.order_status NOT IN ('canceled','unavailable')
    AND o.order_purchase_timestamp >= TIMESTAMP '2017-01-01 00:00:00'
    AND o.order_purchase_timestamp <  TIMESTAMP '2018-01-01 00:00:00'
    AND c.customer_state IN ('SP','RJ')
),
stats AS (
  SELECT customer_state AS state, COUNT(*) n, AVG(review_score) mean,
         VAR_SAMP(review_score) var, STDDEV_SAMP(review_score) sd
  FROM base GROUP BY 1
),
w AS (
  SELECT
    MAX(CASE WHEN state='SP' THEN n END) AS n_sp,
    MAX(CASE WHEN state='RJ' THEN n END) AS n_rj,
    MAX(CASE WHEN state='SP' THEN mean END) AS m_sp,
    MAX(CASE WHEN state='RJ' THEN mean END) AS m_rj,
    MAX(CASE WHEN state='SP' THEN var END) AS v_sp,
    MAX(CASE WHEN state='RJ' THEN var END) AS v_rj
  FROM stats
)
SELECT ROUND(m_sp - m_rj,4) AS diff,
       ROUND((v_sp/n_sp + v_rj/n_rj),6) AS se_sq,
       ROUND((m_sp - m_rj) / SQRT(v_sp/n_sp + v_rj/n_rj),4) AS t_stat,
       ROUND(POWER(v_sp/n_sp + v_rj/n_rj,2) /
             (POWER(v_sp/n_sp,2)/(n_sp-1) + POWER(v_rj/n_rj,2)/(n_rj-1)),4) AS welch_df,
       ROUND((m_sp - m_rj) / SQRT(((n_sp-1)*v_sp + (n_rj-1)*v_rj) / (n_sp+n_rj-2)),4) AS cohens_d,
       ROUND(SQRT(((n_sp-1)*v_sp + (n_rj-1)*v_rj) / (n_sp+n_rj-2)),4) AS pooled_sd
FROM w;
```

p 值由上述 t 与 welch_df 经 scipy `2*t.sf(|t|, df)` 求得（DuckDB 无 t 分布 CDF；已用 `scipy.stats.ttest_ind(..., equal_var=False)` 对同一底层数据复核，t=11.28686、p=2.3558e-29，完全一致）。

### 2. 结果

| 州 | n | 均值 | 方差 | 标准差 |
|---|---:|---:|---:|---:|
| SP | 17,287 | 4.2036 | 1.5392 | 1.2407 |
| RJ | 6,054 | 3.9688 | 2.0818 | 1.4428 |

| 指标 | 值 |
|---|---|
| 均值差（SP − RJ） | **+0.2348**（95% CI [0.1940, 0.2756]） |
| 检验方法 | Welch 两独立样本 t 检验，双侧 |
| t 统计量 | **11.2869** |
| Welch df | 9,373.44 |
| p 值 | **2.36 × 10⁻²⁹** |
| Cohen's d（pooled SD = 1.2961） | **0.1812** |

判断：**统计上显著（p 远小于 0.001），但效应量小（d ≈ 0.18）**。0.23 分在 5 分制上约 4.7%，方向稳定、置信区间窄（不跨 0），可以说"SP 确实略优于 RJ"，但不足以支撑"RJ 服务差"的强结论——RJ 的方差（2.0818）明显更大，说明其尾部差评更多，问题在分布形状而非整体水平。

### 3. 口径

样本单位 = 订单；范围 = 2017 年下单、有效状态、有评分的订单，州取 `customers.customer_state`（客户所在州，非卖家州）。评分按 order_id 去重取 `review_creation_date` 最早一条。SP n=17,287、RJ n=6,054，两州合计 23,341 单，占 2017 年有评分有效订单（44,010 单）的 53.0%。Welch 不假设等方差，双侧检验；Cohen's d 用合并标准差。

### 4. 业务结论

差异是真的（p≈2e-29，CI 不含 0），但只有 0.23 分，属于"可感知但不改变决策"的量级；把它当作区域服务质量的核心结论会过度解读。
更有价值的是方差差异：RJ 方差 2.0818 vs SP 1.5392（高 35%），RJ 的差评更集中，符合 Q8 的"长延迟→低分"机制——RJ 的物流半径更长、跨州件更多。
建议把分析从"州均值"下沉到"州 × 延迟桶"或"州 × 卖家州"，验证 RJ 的低分是否由少数长延迟订单/跨州卖家造成；若是，治理对象是履约链路，不是区域定价或选品。

---

## Q10. 哪个品类的 ROAS 最高？

### 1. SQL（实际执行 / 实际无法执行）

先验证数据里是否存在任何广告花费或流量字段：

```sql
SELECT table_name, column_name, data_type
FROM information_schema.columns
WHERE lower(column_name) SIMILAR TO '.*(ad|ads|spend|cost|cpc|cpm|roas|impression|click|budget|channel|marketing).*'
ORDER BY table_name, column_name;
```

结果：**0 行**。

### 2. 结果

**无法回答。** 这 9 个文件中没有广告花费（spend）、曝光/点击、渠道归因或流量来源数据：
- `order_items` 只有 `price` 与 `freight_value`，是收入侧不是成本侧；
- `payments` 只有支付方式/分期/金额，属收款信息；
- `products` 只有品类的尺寸、重量、图片数、名称/描述长度，没有任何投放字段；
- 其余表是订单、客户、卖家、地理、品类翻译。

ROAS = 广告收入 / 广告花费，**分母缺失**，任何"品类 ROAS 排名"都只能靠编造。因此本题不输出排名。

### 3. 口径

如果存在一张 `ad_spend(stat_date, category, channel, spend_brl, impressions, clicks)`，正确口径应是：同一时间窗口（下单日 2017 全年，半开区间）、同一品类映射（`product_category_name` → 英文名）、收入用**归因订单 GMV**（`SUM(price)`，不含运费），花费用同品类同窗口 `SUM(spend_brl)`，再按品类聚合 `ROAS = 收入 / 花费`；分母为 0 或缺失的品类必须标 NULL 而不是 0。可执行的模板：

```sql
-- 仅模板：ad_spend 表在本数据集中不存在，无法执行
WITH rev AS (
  SELECT COALESCE(t.product_category_name_english, p.product_category_name) AS category,
         SUM(i.price) AS revenue
  FROM order_items i
  JOIN orders o USING (order_id)
  JOIN products p ON p.product_id = i.product_id
  LEFT JOIN cat_trans t ON t.product_category_name = p.product_category_name
  WHERE o.order_status NOT IN ('canceled','unavailable')
    AND o.order_purchase_timestamp >= TIMESTAMP '2017-01-01 00:00:00'
    AND o.order_purchase_timestamp <  TIMESTAMP '2018-01-01 00:00:00'
  GROUP BY 1
),
spend AS (
  SELECT category, SUM(spend_brl) AS spend
  FROM ad_spend
  WHERE stat_date >= DATE '2017-01-01' AND stat_date < DATE '2018-01-01'
  GROUP BY 1
)
SELECT r.category,
       ROUND(r.revenue,2) AS revenue_brl,
       ROUND(s.spend,2)   AS spend_brl,
       ROUND(r.revenue / NULLIF(s.spend,0),2) AS roas
FROM rev r LEFT JOIN spend s USING (category)
ORDER BY roas DESC NULLS LAST;
```

### 4. 业务结论

没有花费数据就没有 ROAS；能算的只有"收入侧替代指标"（Q3 的品类 GMV 与单均），把它们当 ROAS 会是错误的因果结论。
可行的下一步：向投放侧索取按品类 × 月 × 渠道的花费表（含曝光/点击），再与本报告的 `category` 映射表 join；在此之前，品类优先级建议用 Q3 的 GMV/单均 + Q8 的履约质量做决策，而不是编一个 ROI 排名。
边界条件：即使拿到花费，Olist 没有点击流与归因窗口数据，跨品类自然流量与付费流量的分摊仍会引入偏差，ROAS 只能作为同渠道内的相对排序，不宜跨渠道直接比较。

---

## 附：口径一致性自查

| 检查项 | 结果 |
|---|---|
| Q6 月度 GMV 合计 vs Q1 全年 GMV | 6,108,492.27 = 6,108,492.27 ✅ |
| Q8 四桶订单数合计 vs 2017 已签收订单数 | 43,426 = 43,426 ✅ |
| Q5 客户订单合计 vs Q1 有效订单数 | 44,379 = 44,379 ✅ |
| Q7 cohort 43,029 vs Q5 客户 43,034 | 差 5 人，因 2016 年已首购 ✅ |
| Pandas 独立重算 Q1/Q2/Q5/Q7/Q9 | 与 DuckDB 结果逐位一致 ✅ |
