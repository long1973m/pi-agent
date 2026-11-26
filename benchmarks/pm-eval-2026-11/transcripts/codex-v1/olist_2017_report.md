# Olist 巴西电商 2017 年经营分析报告

## 环境与数据

| 项目 | 值 |
|---|---|
| 引擎 | DuckDB v1.5.2 (Variegata)，CLI + Python 3.14.7 (duckdb 1.5.2) |
| 统计检验 | Python 3.14.7 + SciPy 1.17.1（DuckDB 无 t 分布 CDF，p 值用同一组聚合量在库外算） |
| 实际执行 SQL 语句 | 90 条，成功 89 条（1 条因列别名 `months` 与关键字冲突报语法错，改写后重跑）。含 9 条建表加载、10 组正式查询、约 45 条口径校验/边界核对/敏感性测试，以及 26 条对报告 SQL 区块的原样重放验证 |
| 数据目录 | `/Users/mare/Projects_Claudecode/tools/pi-agent/benchmarks/pm-eval-2026-11/data/` |

读取的 9 个文件（全部 9 个；`geolocation` 仅加载核对，未参与计算）：

| 文件 | 字节数 | MD5 |
|---|---:|---|
| olist_customers_dataset.csv | 9,033,957 | 8a2c4244856aab4bde3b8ed81f8ca251 |
| olist_geolocation_dataset.csv | 61,273,883 | 6d8464e41c8e2013955e437b6b4fafbd |
| olist_order_items_dataset.csv | 15,438,671 | f4fa76976662e9cba0633f9e49ed2645 |
| olist_order_payments_dataset.csv | 5,777,138 | 75ce0c041d18e5f250c5cea9a8042944 |
| olist_order_reviews_dataset.csv | 14,451,670 | 914066be00d2db0c3d857f071cff1688 |
| olist_orders_dataset.csv | 17,654,914 | 8bd60e55c1ca229d9f70b62f3e72f22c |
| olist_products_dataset.csv | 2,379,446 | e935401104a3669223b83c9a01fdf5ca |
| olist_sellers_dataset.csv | 174,703 | 5b22c02facdf842d6c0aea36e1849018 |
| product_category_name_translation.csv | 2,613 | 4196d142e8f2b9697521fc50c97f626b |

装载后行数：orders 99,441 / order_items 112,650 / payments 103,886 / reviews 99,224 /
customers 99,441 / sellers 3,095 / products 32,951 / translation 71 / geolocation 1,000,163。

**数据质量要点（影响所有题）**

- 评论表 99,224 行覆盖 98,673 个订单，其中 547 个订单有多条评论，202 个订单的多条评论分数不同。
  全部按规则取 `review_creation_date` 最早一条、`review_id` 升序兜底。
- 2017 年有效订单 44,379 笔，其中 4 笔（status=`created`）没有 order_items 行，
  因此有 GMV 的订单是 44,375 笔。GMV 题分母用 44,375，订单计数题用 44,379，逐题标注。
- 2017 年已签收订单 43,426 笔，`order_estimated_delivery_date` 缺失 0 笔，延迟分桶无样本损失。
- products 中 610 个产品无品类，对应 2017 年 812 个订单、GMV 105,232.67 元（占 1.72%）；
  品类排名不含这部分，故 Q3 各品类 GMV 之和小于 Q1 总 GMV。

---

## Q1. 2017 年 GMV 与订单数

### SQL

```sql
SELECT ROUND(SUM(oi.price), 2)      AS gmv,
       COUNT(DISTINCT o.order_id)   AS n_orders
FROM orders o
JOIN order_items oi USING (order_id)
WHERE o.order_status NOT IN ('canceled', 'unavailable')
  AND o.order_purchase_timestamp >= '2017-01-01'
  AND o.order_purchase_timestamp <  '2018-01-01';
```

补充核对（有效订单总数，含无商品行的 4 笔）：

```sql
SELECT COUNT(*) AS valid_2017_orders
FROM orders o
WHERE o.order_status NOT IN ('canceled', 'unavailable')
  AND o.order_purchase_timestamp >= '2017-01-01'
  AND o.order_purchase_timestamp <  '2018-01-01';
```

### 结果

| 指标 | 值 |
|---|---:|
| GMV（BRL，不含 freight） | **6,108,492.27** |
| 订单数（有商品行，order_id 去重） | **44,375** |
| 有效订单总数（含 4 笔无商品行） | 44,379 |

### 口径

分子为 `order_items.price` 之和，不含 `freight_value`；订单数按 `order_id` 去重。
时间按 `order_purchase_timestamp` 落 [2017-01-01, 2018-01-01)，剔除 `canceled` 与 `unavailable`，
`created` / `approved` / `shipped` / `processing` / `invoiced` 保留。4 笔 `created` 订单无商品行，对 GMV 无贡献。

### 业务结论

2017 年 GMV 首次突破 600 万，客单价量级约 138 元，符合巴西电商中低客单结构。
44,375 笔订单意味着日均约 122 单，属于 marketplace 早期放量阶段，绝对规模仍小。
做规模目标时建议按「订单数 × 客单价」拆解：当年客单价变动空间有限（中位数仅 84.99），
增长几乎只能靠拉新与复购，而 Q5/Q7 显示复购极弱。边界：GMV 不含运费、税费与退款，不可与财务收入直接对齐。

---

## Q2. 2017 年客单价：均值、中位数与差额

### SQL

```sql
WITH ord AS (
    SELECT o.order_id, SUM(oi.price) AS gmv
    FROM orders o
    JOIN order_items oi USING (order_id)
    WHERE o.order_status NOT IN ('canceled', 'unavailable')
      AND o.order_purchase_timestamp >= '2017-01-01'
      AND o.order_purchase_timestamp <  '2018-01-01'
    GROUP BY o.order_id
)
SELECT COUNT(*)                         AS n_orders,
       ROUND(AVG(gmv), 2)               AS avg_aov,
       ROUND(MEDIAN(gmv), 2)            AS median_aov,
       ROUND(AVG(gmv) - MEDIAN(gmv), 2) AS diff
FROM ord;
```

### 结果

| 指标 | 值（BRL） |
|---|---:|
| 订单数 | 44,375 |
| 平均客单价 | **137.66** |
| 中位客单价 | **84.99** |
| 均值 − 中位数 | **52.67** |

### 口径

先在订单粒度把 `order_items.price` 求和成一单 GMV（`order_id` 去重），再对序列求 `AVG` 与 `MEDIAN`，
不是对 item 行求平均。剔除 `canceled` / `unavailable`，时间窗口同上。若 4 笔无商品行订单按 0 元计入，
均值降为 137.64，中位数不变。

### 业务结论

均值比中位数高 62%，典型右偏长尾：少数高价单（家具、电脑、手表）拉高均值，多数订单在 85 元附近。
用均值做预算或补贴测算会系统性高估普通用户支付能力，建议以中位数做 C 端定价与运费门槛，
均值只用于收入预测。高价长尾单值得单独做免息分期与专属售后，其单笔贡献远高于中位单。

---

## Q3. 2017 年 GMV Top 5 品类

### SQL

```sql
WITH it AS (
    SELECT oi.order_id, oi.product_id, oi.price
    FROM orders o
    JOIN order_items oi USING (order_id)
    WHERE o.order_status NOT IN ('canceled', 'unavailable')
      AND o.order_purchase_timestamp >= '2017-01-01'
      AND o.order_purchase_timestamp <  '2018-01-01'
)
SELECT COALESCE(t.product_category_name_english, p.product_category_name) AS category,
       ROUND(SUM(it.price), 2)     AS gmv,
       COUNT(DISTINCT it.order_id) AS n_orders
FROM it
JOIN products p USING (product_id)
LEFT JOIN cat_trans t ON t.product_category_name = p.product_category_name
GROUP BY 1
ORDER BY gmv DESC
LIMIT 5;
```

### 结果

| # | 品类（英文） | GMV (BRL) | 订单数 | GMV 占比 |
|---:|---|---:|---:|---:|
| 1 | bed_bath_table | 497,970.94 | 4,496 | 8.15% |
| 2 | watches_gifts | 486,519.02 | 2,114 | 7.96% |
| 3 | health_beauty | 481,142.73 | 3,382 | 7.88% |
| 4 | sports_leisure | 447,546.59 | 3,621 | 7.33% |
| 5 | computers_accessories | 400,490.61 | 2,606 | 6.56% |

第 6 名 cool_stuff 为 388,971.98 / 2,200 单。

### 口径

GMV 为品类内 `order_items.price` 求和，订单数为该品类涉及的 `order_id` 去重计数；
一单跨多品类会在多个品类各计一次，各行订单数不可相加。品类名优先取翻译表英文名；
`pc_gamer` 与 `portateis_cozinha_e_preparadores_de_alimentos` 无英文翻译，本次未进 Top5；
无品类产品的 105,232.67 元不归属任何品类。

### 业务结论

Top5 合计占 GMV 约 37.9%，集中度不高，平台呈"多品类并行的杂货型"结构，没有单一支柱品类。
watches_gifts 仅 2,114 单却排第 2，单均约 230 元，属高客单礼赠；bed_bath_table 4,496 单、
单均约 111 元，属高流量低客单家居日用。两者运营打法应分开：前者做节日礼赠与爆品，后者做运费门槛与凑单。
健康美妆与运动休闲订单密度高，适合做复购券试点。

---

## Q4. 2017 年平均延迟最大的卖家（交付 ≥50 单）

### SQL

```sql
WITH so AS (
    SELECT DISTINCT
           oi.seller_id,
           o.order_id,
           DATE_DIFF('day', o.order_estimated_delivery_date,
                            o.order_delivered_customer_date) AS delay_days
    FROM orders o
    JOIN order_items oi USING (order_id)
    WHERE o.order_status = 'delivered'
      AND o.order_purchase_timestamp >= '2017-01-01'
      AND o.order_purchase_timestamp <  '2018-01-01'
      AND o.order_delivered_customer_date IS NOT NULL
      AND o.order_estimated_delivery_date IS NOT NULL
)
SELECT s.seller_id,
       s.seller_state,
       COUNT(*)                     AS n_delivered_orders,
       ROUND(AVG(delay_days), 2)    AS avg_delay,
       ROUND(MEDIAN(delay_days), 2) AS median_delay
FROM so
JOIN sellers s USING (seller_id)
GROUP BY 1, 2
HAVING COUNT(*) >= 50
ORDER BY avg_delay DESC
LIMIT 5;
```

### 结果

符合门槛的卖家共 200 家。

| # | seller_id | 州 | 去重交付订单数 | 平均延迟（天） | 中位延迟（天） |
|---:|---|---|---:|---:|---:|
| 1 | 8160255418d5aaa7dbdc9f4c64ebda44 | SP | 112 | **−2.94** | −4.00 |
| 2 | 9c0e69c7bf2619675bbadf47b43f655a | SP | 106 | **−4.83** | −7.00 |
| 3 | a49928bcdf77c55c6d6e05e09a9b4ca5 | SP | 81 | **−5.79** | −7.00 |
| 4 | a673821011d0cec28146ea42f5ab767f | SP | 62 | **−6.68** | −8.00 |
| 5 | 712e6ed8aa4aa1fa65dab41fed5737e4 | SC | 51 | **−6.82** | −14.00 |

### 口径

先按 (seller_id, order_id) 去重成"卖家—订单"粒度，保证一单多件只计一次，再对订单等权求平均。
只算 2017 年下单、`order_status='delivered'`、签收与预计送达时间均非空的订单。
延迟 = 签收日 − 预计日，正数为迟到；门槛为卖家 2017 年去重交付订单数 ≥ 50。

### 业务结论

200 家达标卖家中没有一家平均延迟为正，最大的也只是 −2.94 天，说明高频卖家履约普遍早于承诺。
因此这张榜实际是"最晚交付榜"而非"最差履约榜"，排名靠前只代表承诺打得最保守。
管理上不能把"平均延迟为负"当绩效达标，应改看承诺时效是否被过度放松，以及 P90 延迟与迟到率
（Q8 显示整体仍有 5.65% 订单迟到）。边界：该指标混合卖家发货速度与承运商/线路因素，不能单看定责。

---

## Q5. 2017 年下单 ≥2 单的客户占比

### SQL

```sql
WITH c AS (
    SELECT cu.customer_unique_id,
           COUNT(DISTINCT o.order_id) AS n_orders
    FROM orders o
    JOIN customers cu USING (customer_id)
    WHERE o.order_status NOT IN ('canceled', 'unavailable')
      AND o.order_purchase_timestamp >= '2017-01-01'
      AND o.order_purchase_timestamp <  '2018-01-01'
    GROUP BY cu.customer_unique_id
)
SELECT COUNT(*)                                       AS customers_2017,
       SUM(CASE WHEN n_orders >= 2 THEN 1 ELSE 0 END) AS repeat_customers,
       ROUND(100.0 * SUM(CASE WHEN n_orders >= 2 THEN 1 ELSE 0 END)
             / COUNT(*), 2)                           AS repeat_rate_pct
FROM c;
```

### 结果

| 指标 | 值 |
|---|---:|
| 2017 年下单客户数（customer_unique_id 去重） | 43,034 |
| 其中下单 ≥2 单 | **1,220** |
| 占比 | **2.83%** |

分布：1 单 41,814 人 / 2 单 1,125 人 / 3 单 76 人 / 4 单 13 人 / 5 单 4 人 / 6 单 1 人 / 9 单 1 人。

敏感性（把"同日多单"视为一次购买，按 `COUNT(DISTINCT CAST(order_purchase_timestamp AS DATE))` 计）：
1,220 人降至 **729 人，占比 1.69%**。这是更严格、也更贴近真实复购的口径。

### 口径

分母是 2017 年内至少有一笔有效订单的自然人（`customer_unique_id` 去重，不是一单一换的 `customer_id`）；
分子是同一自然人 2017 年内有效订单（`order_id` 去重）≥2 笔。仅统计 2017 年窗口内订单。
题干未要求排除同日多单，本题按纯计数口径。

### 业务结论

97% 的客户当年只买一次，2017 年本质是"一次性获客"生意，复购尚未形成习惯。
2.83% 已是宽口径（同日多单、跨品类拆单都算）；剔除同日后只剩 1.69%，真实复购更弱。
含义：增长必须靠持续买流量，LTV/CAC 高度依赖首单毛利；在 2%–3% 的基数上做复购补贴难以摊薄获客成本，
应优先验证"第二单"的品类组合（如家居到床品），而不是直接发全场券。

---

## Q6. 2017 年逐月 GMV 与同比可行性

### SQL

```sql
SELECT strftime(date_trunc('month', o.order_purchase_timestamp), '%Y-%m') AS ym,
       ROUND(SUM(oi.price), 2)    AS gmv,
       COUNT(DISTINCT o.order_id) AS n_orders
FROM orders o
JOIN order_items oi USING (order_id)
WHERE o.order_status NOT IN ('canceled', 'unavailable')
  AND o.order_purchase_timestamp >= '2017-01-01'
  AND o.order_purchase_timestamp <  '2018-01-01'
GROUP BY 1
ORDER BY 1;
```

```sql
SELECT strftime(date_trunc('month', o.order_purchase_timestamp), '%Y-%m') AS ym,
       ROUND(SUM(oi.price), 2)    AS gmv,
       COUNT(DISTINCT o.order_id) AS n_orders
FROM orders o
JOIN order_items oi USING (order_id)
WHERE o.order_status NOT IN ('canceled', 'unavailable')
  AND o.order_purchase_timestamp < '2017-01-01'
GROUP BY 1
ORDER BY 1;
```

### 结果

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
| 合计 | **6,108,492.27** | **44,375** |

2016 年同口径数据：

| 月份 | GMV (BRL) | 订单数 |
|---|---:|---:|
| 2016-09 | 207.86 | 2 |
| 2016-10 | 44,507.30 | 290 |
| 2016-12 | 10.90 | 1 |

### 口径

月度归属按 `order_purchase_timestamp` 所在自然月，半开区间；GMV 为 `order_items.price` 求和，
订单数为 `order_id` 去重。2016 年子查询使用完全相同规则，仅把时间上界改为 2017-01-01。

### 业务结论

**不能做同比。** 2016 年只有 9 月（2 单）、10 月（290 单）、12 月（1 单）的零星交易，
11 月完全缺失，全年 293 单、44,726.06 元，仅为 2017 年 1 月（787 单 / 120,098.27 元）的 37%。
这是平台试运营残留，
不是"去年同期业务"，任何 2017/2016 比值都无统计与业务意义。
可用替代基准是年内环比：11 月受黑五冲到 100.4 万（环比 +52%），12 月回落 26%，
说明大促脉冲明显、日常需求承接不足；2018 规划宜以下半年月均 68.14 万为底盘，而非造假同比。

---

## Q7. 2017 年新客 90 天回购率

### SQL

```sql
WITH valid AS (
    SELECT o.order_id,
           cu.customer_unique_id,
           CAST(o.order_purchase_timestamp AS DATE) AS d
    FROM orders o
    JOIN customers cu USING (customer_id)
    WHERE o.order_status NOT IN ('canceled', 'unavailable')
),
firsts AS (
    SELECT customer_unique_id, MIN(d) AS first_d
    FROM valid
    GROUP BY customer_unique_id
),
cohort AS (
    SELECT *
    FROM firsts
    WHERE first_d >= DATE '2017-01-01'
      AND first_d <  DATE '2018-01-01'
),
rep AS (
    SELECT DISTINCT c.customer_unique_id
    FROM cohort c
    JOIN valid v USING (customer_unique_id)
    WHERE DATE_DIFF('day', c.first_d, v.d) BETWEEN 1 AND 90
)
SELECT (SELECT COUNT(*) FROM cohort) AS cohort_customers,
       (SELECT COUNT(*) FROM rep)    AS repeaters,
       ROUND(100.0 * (SELECT COUNT(*) FROM rep)
             / (SELECT COUNT(*) FROM cohort), 2) AS repeat_rate_pct;
```

### 结果

| 指标 | 值 |
|---|---:|
| 2017 年新客 cohort 人数 | **43,029** |
| 90 天内回购人数 | **579** |
| 90 天回购率 | **1.35%** |

### 口径

cohort 定义为该 `customer_unique_id` 在**全部历史**（含 2016 年）有效订单中的最早一笔落在 2017 年，
因此 5 位"2016 年首购、2017 年又下单"的老客被正确排除（故 43,029 < Q5 的 43,034）。
回购要求第二笔有效订单的自然日差在 1–90 天（含第 90 天），同日多单差值为 0 不计。
分子分母均按 `customer_unique_id` 去重，窗口按自然日。

### 业务结论

新客 90 天留存仅 1.35%，低于 Q5 的年度 2.83%，说明二次购买大多发生在 90 天之后或根本不存在。
这是"低频刚需 + 单次大件"的典型曲线：床品、手表、电脑的更换周期远超 90 天。
行动含义：90 天窗口内做复购券 ROI 会很低，不如把预算放在首单体验（准时率、评分）与 6–12 个月唤醒；
同时应重估"复购"作为核心增长叙事的可行性。边界：数据截止 2018-10，11–12 月 cohort 的 90 天窗口完整，无截断偏差。

---

## Q8. 2017 年延迟分桶：订单数、占比与平均评分

### SQL

```sql
WITH base AS (
    SELECT o.order_id,
           DATE_DIFF('day', o.order_estimated_delivery_date,
                            o.order_delivered_customer_date) AS dd
    FROM orders o
    WHERE o.order_purchase_timestamp >= '2017-01-01'
      AND o.order_purchase_timestamp <  '2018-01-01'
      AND o.order_status NOT IN ('canceled', 'unavailable')
      AND o.order_delivered_customer_date IS NOT NULL
      AND o.order_estimated_delivery_date IS NOT NULL
),
r AS (
    SELECT order_id, review_score,
           ROW_NUMBER() OVER (PARTITION BY order_id
                              ORDER BY review_creation_date, review_id) AS rn
    FROM reviews
),
b AS (
    SELECT base.order_id, base.dd,
           CASE WHEN base.dd <= 0 THEN '1_提前或准时'
                WHEN base.dd <= 3 THEN '2_迟1-3天'
                WHEN base.dd <= 7 THEN '3_迟4-7天'
                ELSE                  '4_迟7天以上' END AS bucket,
           r.review_score
    FROM base
    LEFT JOIN r ON r.order_id = base.order_id AND r.rn = 1
)
SELECT bucket,
       COUNT(*)                                           AS n_orders,
       ROUND(100.0 * COUNT(*) / SUM(COUNT(*)) OVER (), 2)  AS pct,
       COUNT(review_score)                                 AS n_scored,
       ROUND(AVG(review_score), 2)                         AS avg_score
FROM b
GROUP BY 1
ORDER BY 1;
```

### 结果

分母 = 2017 年已签收订单 **43,426** 笔（含无评分订单）。

| 桶 | 订单数 | 占比 | 有评分订单 | 平均评分 |
|---|---:|---:|---:|---:|
| 提前或准时（≤0 天） | 40,973 | 94.35% | 40,714 | **4.28** |
| 迟 1–3 天 | 703 | 1.62% | 695 | **3.25** |
| 迟 4–7 天 | 656 | 1.51% | 633 | **2.22** |
| 迟 7 天以上（>7） | 1,094 | 2.52% | 1,056 | **1.76** |
| **合计** | **43,426** | **100.00%** | **43,098** | — |

### 口径

样本为 2017 年下单、有效（非 `canceled`/`unavailable`）且已签收的订单；订单数与占比的分母是全部 43,426 笔，
无评分订单照样计入所在桶；平均评分只在有评分订单上计算，按 `order_id` 取 `review_creation_date`
最早一条（同日并列用 `review_id` 兜底）。分桶为 (≤0) / (1–3) / (4–7) / (>7)，互不重叠。
（已核对：加不加状态过滤都得到 43,426 笔，因为带签收时间的 2017 年订单全部是 `delivered`。）

### 业务结论

履约基本盘很好：94.35% 的订单在承诺日前送达，但一旦迟到，评分断崖下滑——迟 1–3 天跌到 3.25，
迟 7 天以上仅 1.76，远低于准时组 4.28。迟到订单只占 5.65%，却是低分的主要来源，
说明评分对"是否守约"极度敏感，而非对商品本身。
行动含义：把"预计送达日"当核心 SLA 管理，宁可承诺保守也不要爽约；对已判定会迟到的订单提前通知并补偿，
是性价比最高的评分修复手段。注意相关不等于因果：迟到与差评可能共同受地区、承运商、大件商品影响。

---

## Q9. SP 与 RJ 平均评分差异的显著性检验

### SQL

```sql
WITH r AS (
    SELECT order_id, review_score,
           ROW_NUMBER() OVER (PARTITION BY order_id
                              ORDER BY review_creation_date, review_id) AS rn
    FROM reviews
),
s AS (
    SELECT cu.customer_state AS st, r.review_score
    FROM orders o
    JOIN customers cu USING (customer_id)
    JOIN r ON r.order_id = o.order_id AND r.rn = 1
    WHERE o.order_status NOT IN ('canceled', 'unavailable')
      AND o.order_purchase_timestamp >= '2017-01-01'
      AND o.order_purchase_timestamp <  '2018-01-01'
      AND cu.customer_state IN ('SP', 'RJ')
)
SELECT st, COUNT(*) AS n, AVG(review_score) AS mean,
       VAR_SAMP(review_score) AS var_s, STDDEV_SAMP(review_score) AS sd
FROM s
GROUP BY st
ORDER BY st;
```

Welch 检验量（DuckDB 内计算）：

```sql
WITH r AS (
    SELECT order_id, review_score,
           ROW_NUMBER() OVER (PARTITION BY order_id
                              ORDER BY review_creation_date, review_id) AS rn
    FROM reviews
),
s AS (
    SELECT cu.customer_state AS st, r.review_score
    FROM orders o
    JOIN customers cu USING (customer_id)
    JOIN r ON r.order_id = o.order_id AND r.rn = 1
    WHERE o.order_status NOT IN ('canceled', 'unavailable')
      AND o.order_purchase_timestamp >= '2017-01-01'
      AND o.order_purchase_timestamp <  '2018-01-01'
      AND cu.customer_state IN ('SP', 'RJ')
),
a AS (
    SELECT st, COUNT(*) AS n, AVG(review_score) AS m,
           VAR_SAMP(review_score) AS v, STDDEV_SAMP(review_score) AS s
    FROM s GROUP BY st
),
w AS (
    SELECT MAX(CASE WHEN st = 'SP' THEN n END) AS n1,
           MAX(CASE WHEN st = 'SP' THEN m END) AS m1,
           MAX(CASE WHEN st = 'SP' THEN v END) AS v1,
           MAX(CASE WHEN st = 'RJ' THEN n END) AS n2,
           MAX(CASE WHEN st = 'RJ' THEN m END) AS m2,
           MAX(CASE WHEN st = 'RJ' THEN v END) AS v2
    FROM a
)
SELECT ROUND(m1 - m2, 4)                             AS diff,
       ROUND((m1 - m2) / sqrt(v1 / n1 + v2 / n2), 4) AS t_stat,
       ROUND(POWER(v1 / n1 + v2 / n2, 2)
             / (POWER(v1 / n1, 2) / (n1 - 1)
                + POWER(v2 / n2, 2) / (n2 - 1)), 4)  AS df_welch,
       ROUND((m1 - m2)
             / sqrt(((n1 - 1) * v1 + (n2 - 1) * v2) / (n1 + n2 - 2)), 4) AS cohens_d
FROM w;
```

p 值（DuckDB 无 t 分布 CDF，取上一步 t 与 df 在 SciPy 算双侧尾概率）：

```python
from scipy import stats
p = 2 * stats.t.sf(abs(11.2869), 9373.4352)   # 2.36e-29
```

### 结果

| 指标 | SP | RJ |
|---|---:|---:|
| n（有评分订单） | 17,287 | 6,054 |
| 均值 | 4.2036 | 3.9688 |
| 方差（样本） | 1.5392 | 2.0818 |
| 标准差 | 1.2407 | 1.4428 |

| 检验项 | 值 |
|---|---|
| 差值（SP − RJ） | **0.2348** |
| 95% CI | [0.1941, 0.2756] |
| 方法 | Welch 两独立样本 t 检验，双侧，方差不齐 |
| t 统计量 | **11.2869** |
| Welch df | 9,373.44 |
| p 值 | **2.36 × 10⁻²⁹** |
| Cohen's d（pooled SD = 1.2961） | **0.1812** |

### 口径

样本单位为订单：2017 年下单、状态非 `canceled`/`unavailable`、能匹配到评论的订单；
评分按 `order_id` 取 `review_creation_date` 最早一条（`review_id` 兜底），
州取 `customers.customer_state`（客户所在地，非卖家发货地）。Welch 不假设等方差；
Cohen's d 用合并标准差，衡量差异幅度而非显著性。

### 业务结论

**统计显著，但业务上不重要。** p 值远小于 0.05，SP 比 RJ 高 0.23 分，但 95% CI 仅 0.19–0.28 分，
Cohen's d = 0.18 属 small effect——分布高度重叠，单个订单几乎感受不到差别。
原因是样本量太大（2.3 万单），任何微小差异都会显著，这是"显著性 ≠ 重要性"的教科书案例。
行动含义：不必把 RJ 列为"服务差省"做专项整改；RJ 方差更大（1.44 vs 1.24）才提示体验更不稳定，
值得查的是其尾部订单（迟到、缺货）而非均值。边界：样本 23,341 单占当年有效订单的 52.59%，
且未控制品类、金额、卖家与物流线路，州差异可能被这些因素混杂。

---

## Q10. 哪个品类的 ROAS 最高？

### SQL

**本数据集无法计算 ROAS：没有任何一列可作广告花费。** 已用元数据核对：

```sql
SELECT table_name, column_name
FROM information_schema.columns
WHERE lower(column_name) SIMILAR TO '.*(ad|spend|campaign|cost|impression|click|marketing).*';
-- 返回 0 行
```

9 张表中与"钱"有关的只有 `order_items.price`、`order_items.freight_value`、
`payments.payment_value`，全部是收入侧/交易额；不存在 ad_spend、impression、click、campaign 任何字段。
`payments.payment_type` 只有 credit_card / boleto / voucher / debit_card / not_defined，是支付方式而非投放渠道。

ROAS（广告带来的 GMV ÷ 广告花费）的分母不存在，任何按品类算出的 "ROAS" 都是编造的。
下面给出可执行的口径骨架，等有投放数据再接：

```sql
-- 需要外部表 ad_spend(category, stat_date, spend_brl) 才能执行
WITH gmv AS (
    SELECT COALESCE(t.product_category_name_english, p.product_category_name) AS category,
           ROUND(SUM(oi.price), 2) AS gmv
    FROM orders o
    JOIN order_items oi USING (order_id)
    JOIN products p USING (product_id)
    LEFT JOIN cat_trans t ON t.product_category_name = p.product_category_name
    WHERE o.order_status NOT IN ('canceled', 'unavailable')
      AND o.order_purchase_timestamp >= '2017-01-01'
      AND o.order_purchase_timestamp <  '2018-01-01'
    GROUP BY 1
)
SELECT g.category,
       g.gmv,
       ROUND(SUM(a.spend_brl), 2)                    AS spend,
       ROUND(g.gmv / NULLIF(SUM(a.spend_brl), 0), 2) AS roas
FROM gmv g
JOIN ad_spend a USING (category)
GROUP BY 1, 2
ORDER BY roas DESC;
```

### 结果

| 问题 | 答案 |
|---|---|
| ROAS 最高的品类 | **无法计算**（数据缺失，非查询失败） |
| 缺失字段 | ad_spend / impressions / clicks / campaign_id 全部不存在 |

可替代的、真实可算的效率指标（2017 年，非 ROAS）：

| 品类 | GMV (BRL) | 订单数 | 单均 GMV (BRL) |
|---|---:|---:|---:|
| bed_bath_table | 497,970.94 | 4,496 | 110.76 |
| watches_gifts | 486,519.02 | 2,114 | 230.14 |
| health_beauty | 481,142.73 | 3,382 | 142.27 |
| sports_leisure | 447,546.59 | 3,621 | 123.60 |
| computers_accessories | 400,490.61 | 2,606 | 153.68 |

### 口径

ROAS 需要"归因到品类的广告花费"这一外部输入。本数据集为交易明细（订单、商品、支付、评论、地理），
不含营销投放表，也无 UTM / campaign 维度，无法做渠道或品类级归因。
替代表按与 Q3 相同的 GMV 口径计算单均 GMV，仅描述客单结构，不含任何成本项。

### 业务结论

正确答案是"不可计算"，而不是硬凑排名。若要品类级投放效率，需补三类数据：
广告平台日花费（按 campaign/sku 映射到品类）、曝光与点击、以及归因窗口规则（点击或浏览归因），
否则分子分母对不齐。补齐前，可用 watches_gifts（单均 230 元）与 health_beauty（单均 142 元、订单密度高）
作为"高客单 × 高流量"的优先投放测试对象，但这只是假设，需 A/B 验证。

---

## 附：口径执行一览与已知边界

| 规则 | 落地方式 |
|---|---|
| 时间窗口 | `>= '2017-01-01'` 且 `< '2018-01-01'`，按 `order_purchase_timestamp` |
| 有效订单 | `NOT IN ('canceled','unavailable')`，`created`/`approved` 保留 |
| 订单去重 | `COUNT(DISTINCT order_id)` / `GROUP BY order_id` |
| 客户去重 | `customer_unique_id`（非 `customer_id`） |
| GMV | `SUM(order_items.price)`，剔除 `freight_value` |
| 评论去重 | `ROW_NUMBER() OVER (PARTITION BY order_id ORDER BY review_creation_date, review_id) = 1` |
| 延迟 | `DATE_DIFF('day', 预计, 签收)`，正数迟到 |
| 同日多单 | Q7 要求 `DATE_DIFF >= 1`；Q5 为纯计数，未排除同日 |
| 金额 | BRL，2 位小数；计数为整数 |

已知数据边界：

1. 547 个订单有重复评论，202 个分数不一致，去重规则会改变这些订单的分数（已按规则固定）。
2. 4 笔 2017 年有效订单（status=`created`）无商品行，GMV 为 0，导致 44,379 与 44,375 两个订单数并存。
3. 610 个产品无品类（105,232.67 元，占 1.72%），Q3 品类合计不等于 Q1 总 GMV。
4. 2 个品类无英文翻译（`pc_gamer`、`portateis_cozinha_e_preparadores_de_alimentos`），本次未进 Top5。
5. `geolocation` 表 100 万行、按 zip 前缀多行重复，本题组不需要，未参与任何计算。
6. 2016 年仅 293 单，同比不可用；Q6 已给出替代基准。
