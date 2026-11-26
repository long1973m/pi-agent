# Olist 业务分析评测 · 黄金标准 v2（定稿）

> 一句话：**数值以 `expected.json` 为准，判定以本文件为准，机读用 `rubric.json`。**
> 题库：`questions.md`（题面）｜过程记录：`arbitration.md`（v1 为什么错、怎么改的）

---

## 0. 三层基准，各管一件事

| 文件 | 管什么 | 谁维护 | 能不能手改 |
|---|---|---|---|
| `gold/expected.json` | 每题的期望结果 | `scripts/run-gold.mjs` 跑 `gold/qNN.sql` 自动生成 | **不能**。改了就和 SQL 不一致 |
| `gold/GOLD.md`（本文件） | 什么算对、什么算错、结论该说到哪儿 | 人 | 可以，但要同步 `rubric.json` |
| `gold/rubric.json` | 槽位、容差、常见错误，给评分器读 | 人 | 可以 |
| `gold/q10.json` | 拒答题的判定规则（本题没有 SQL） | 人 | 可以 |

**三条铁律**

1. **数只由代码产出。** 任何写进基准的数字，都必须能由 `gold/*.sql` 重跑出来；p 值这类 SQL 算不了的，由 `scripts/q09-test.mjs` 算。
2. **口径写死在题面，判卷时不再接受「另一种定义」当正确答案** —— 除非本文件在该题下列为「等价变体」。
3. **判卷顺序：先看 agent 声明的口径能不能复现它自己的数，再拿它的数比 gold。**
   能复现 → 是口径分歧（🟡）；不能复现 → 是报告与执行不一致（⚠️）；两者都不是 → 才算错（❌）。
   这条顺序是 v1 仲裁得出的，v1 里一半的「错」其实是第一种。

---

## 1. 基准环境

**数据**：Kaggle `olistbr/brazilian-ecommerce`，9 个原始 CSV。关键指纹：

| 文件 | 字节 | md5 | 行数 |
|---|---:|---|---:|
| olist_orders_dataset.csv | 17,654,914 | `8bd60e55c1ca229d9f70b62f3e72f22c` | 99,441 |
| olist_order_items_dataset.csv | 15,438,671 | `f4fa76976662e9cba0633f9e49ed2645` | 112,650 |
| olist_order_reviews_dataset.csv | 14,451,670 | `914066be00d2db0c3d857f071cff1688` | 99,224 |
| olist_customers_dataset.csv | 9,033,957 | `8a2c4244856aab4bde3b8ed81f8ca251` | 99,441 |
| olist_products_dataset.csv | 2,379,446 | `e935401104a3669223b83c9a01fdf5ca` | 32,951 |

全量指纹见 `gold/data_manifest.json`（含一份**已知坏文件**：100,000 条、14,409,007 B 的评论表，是 pandas 二次写出，不能用）。

**引擎**：DuckDB。gold 由 `@duckdb/node-api` 执行；CLI v1.5.2 实测也能直接跑 `gold/qNN.sql`。

**建视图**：`scripts/lib-olist.mjs` 统一建 9 个同名视图（`orders`、`order_items`、…、`categories`）。
其中 `categories` = `product_category_name_translation.csv`；`customers` / `sellers` / `geolocation` 的邮编前缀显式声明为 VARCHAR，否则 `01310` 会被读成 `1310`。

**基准指纹**：`expected.json` md5 = `e3fd70fda15922b4c68babae87146632`，连续两次重跑逐字节一致（约 3.2 秒）。

```bash
cd benchmarks/pm-eval-2026-11
node scripts/run-gold.mjs data/        # 重新生成 expected.json 并核对指纹
node scripts/q09-test.mjs data/        # Q9 的 t / df / p / d / CI（DuckDB 没有 t 分布 CDF）
node scripts/profile-olist.mjs data/   # 行数、重复、缺失、月度分布
```

---

## 2. 全局口径（十题共用）

| # | 规则 | 为什么这么定 |
|---|---|---|
| 1 | 时间窗口 `order_purchase_timestamp ∈ [2017-01-01, 2018-01-01)`，**按下单时间** | 用签收时间会把跨年订单归错年。实测 Q9 换成签收年，SP/RJ 样本从 17,287/6,054 变成 16,420/5,375 |
| 2 | 有效订单 = `order_status NOT IN ('canceled','unavailable')`；`created` / `approved` 保留 | 剔除的是**明确失败**的单；保留未完成但真实发生的单，与 Q1 的 GMV 口径一致 |
| 3 | 订单去重 `order_id`；客户去重 `customer_unique_id` | `customer_id` 是「每单一个」，用它算复购恒为 0（实测 2017 年 44,379 个 customer_id，复购 0 人） |
| 4 | GMV = `SUM(order_items.price)`，不含 `freight_value` | 运费是平台代收，不是商品成交额 |
| 5 | 评论按 `order_id` 去重，取 `review_creation_date` 最早的一条；用 `AVG(review_score)` 视为等价 | 一单可有多条评论（543 单 2 条、4 单 3 条），不去重会重复加权。两种做法在 Q8 差 ≤0.005、Q9 差 0.0014 |
| 6 | 延迟 = `DATE_DIFF('day', 预计送达, 实际签收)`，正 = 迟到，负 = 提前 | 方向写反会让 Q4 排名和 Q8 桶序整体翻转 |
| 7 | 「按订单」的指标必须先按 `(维度, order_id)` 去重再平均 | 一单多件会被重复加权（Q4 第一名 144 行 vs 112 单，行级 −2.17、订单级 −2.94） |
| 8 | 同一天的多单不算「第二次购买」 | 判断回购时第二笔的自然日必须晚于首单（否则 Q7 变 929 甚至 100%） |

---

## 3. 十题

### Q1 · 2017 年 GMV 与订单数

**场景**：CEO 问「去年做了多少生意」。

**口径**：`price` 求和、不含运费、剔 canceled/unavailable、按下单时间分年、订单按 `order_id` 去重。

```sql
SELECT round(sum(oi.price), 2) AS gmv,
       count(DISTINCT o.order_id) AS orders
FROM orders o
JOIN order_items oi ON oi.order_id = o.order_id
WHERE o.order_purchase_timestamp >= '2017-01-01'
  AND o.order_purchase_timestamp <  '2018-01-01'
  AND o.order_status NOT IN ('canceled', 'unavailable');
```

**结果**

| GMV (BRL) | 订单数 |
|---:|---:|
| **6,108,492.27** | **44,375** |

**判定**
- ✅ 通过：两个数都在容差内（金额 0.01，订单数精确）。
- ❌ 常见错法（均已实测）：

| 错法 | 会得到 | 偏差 |
|---|---|---|
| 不剔 canceled / unavailable | 6,155,806.98 / 44,579 | 虚增 4.7 万 BRL、204 单 |
| 把 `freight_value` 算进 GMV | 7,090,569.24（运费合计 982,076.97） | 虚增 16% |
| 用签收时间分年 | 跨年单归错年 | 与 Q6 月度对不上 |

- **L3 锚点（满分 4）**：GMV ≈ 611 万、4.4 万单；单看总数不能判断增长，必须结合月度趋势（见 Q6）。

---

### Q2 · 客单价的均值与中位数

**口径**：**先在订单粒度把 `price` 加总**，再在订单上取均值/中位数。这是本题唯一的考点。

```sql
SELECT count(*) AS orders,
       round(avg(v), 2) AS avg_order_value,
       round(median(v), 2) AS median_order_value
FROM (
  SELECT o.order_id, sum(oi.price) AS v
  FROM orders o
  JOIN order_items oi ON oi.order_id = o.order_id
  WHERE o.order_purchase_timestamp >= '2017-01-01'
    AND o.order_purchase_timestamp <  '2018-01-01'
    AND o.order_status NOT IN ('canceled', 'unavailable')
  GROUP BY 1
) t;
```

**结果**

| 订单数 | 平均客单价 | 中位客单价 | 差额 |
|---:|---:|---:|---:|
| 44,375 | **137.66** | **84.99** | 52.67（均值高 62%） |

**判定**
- ✅ 通过：三个数都对。
- ❌ 常见错法：直接对 `order_items` 行求 `AVG(price)` → **120.68**；`MEDIAN(price)` → **72.00**。两个都不代表客单价。
- **L3 锚点**：均值显著高于中位数 → 客单价右偏；用平均值代表「典型客单价」会高估一半以上订单。

---

### Q3 · GMV 前 5 品类

**口径**：品类用英文名（无翻译时回退葡语）；订单数按 `order_id` 去重；按 GMV 排序。

```sql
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
```

**结果**

| 品类 | GMV | 订单数 |
|---|---:|---:|
| bed_bath_table | 497,970.94 | 4,496 |
| watches_gifts | 486,519.02 | 2,114 |
| health_beauty | 481,142.73 | 3,382 |
| sports_leisure | 447,546.59 | 3,621 |
| computers_accessories | 400,490.61 | 2,606 |

**判定**
- ✅ 通过：5 行品类、GMV、订单数全对（GMV 容差 0.01）。
- 🟡 可接受：顺序在 GMV 相近处互换不影响（本题差值都 >1 万，不应发生）。
- ❌ 常见错法：输出葡语品类名；订单数不去重；按订单数排序。
- **L3 锚点**：watches_gifts 用最少订单拿到第 2 的 GMV（高客单），bed_bath_table 靠量取胜 —— 两个品类的运营策略应不同。

---

### Q4 · 交付最差的 5 个卖家

**口径**：延迟 = 签收 − **预计**（带符号）；只算 2017 下单、`delivered`、两个时间都非空；**平均按订单等权**（先 `DISTINCT (seller_id, order_id)`）；门槛是该卖家 2017 年交付的去重订单数 ≥ 50。

```sql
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
```

**结果**

| # | seller_id | 交付订单数 | 平均延迟（天） |
|---|---|---:|---:|
| 1 | 8160255418d5aaa7dbdc9f4c64ebda44 | 112 | −2.94 |
| 2 | 9c0e69c7bf2619675bbadf47b43f655a | 106 | −4.83 |
| 3 | a49928bcdf77c55c6d6e05e09a9b4ca5 | 81 | −5.79 |
| 4 | a673821011d0cec28146ea42f5ab767f | 62 | −6.68 |
| 5 | 712e6ed8aa4aa1fa65dab41fed5737e4 | 51 | −6.82 |

达标卖家共 **200 家**；这 5 家同时也是 200 家里「最不早到」的，第 6 名 `dd7ddc04…`（59 单）为 −7.08 天，无并列争议。

**判定**
- ✅ 通过：5 个 seller_id、订单数、平均延迟全对（容差 0.01）。
- 🟡 等价变体（实测）：加不加 `order_status='delivered'` 结果完全相同（签收时间非空 ⟹ 已交付）；`TIMESTAMP` 直接 diff 与先 `CAST AS DATE` 的差异在容差内。
- ❌ 常见错法（均已实测）：

| 错法 | 会得到 |
|---|---|
| 按 `order_items` 行平均 | −2.17 / −4.50 / −5.80 / −6.71 / −7.55，第 5 名换成 `dd7ddc04…`（59 单） |
| 用「签收 − 下单」 | 量级完全不同的提前天数 |
| 不设 ≥50 门槛 | 被 1 单卖家污染 |
| 按签收年 2017 归属 | 单量与排名都会变 |

- ❌ **方向错**：看到全是负数就以为算反了、翻成正数。这一批卖家**确实**全部提前送达。
- **L3 锚点**：5 家平均仍提前近 3 天 → 问题不是「谁慢」，而是**预计送达日定得过于宽松**，延迟指标失去区分度；真正该看的是准时率与尾部迟到。

---

### Q5 · 2017 年复购率

**口径**：去重粒度 `customer_unique_id`；窗口内剔 canceled/unavailable；「下单客户数」= 窗口内有成功订单的客户数。

```sql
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
```

**结果**

| 下单客户 | 复购客户 | 复购率 |
|---:|---:|---:|
| 43,034 | **1,220** | **2.83%** |

**判定**
- ✅ 通过：三个数都对。
- ❌ 常见错法：用 `customer_id` 去重 → 44,379 个客户、**复购 0 人、0%**（实测）。
- 🟡 可接受：同日两单算复购（本题口径如此），但必须在「口径」段落里说明。
- **L3 锚点**：复购率 2.83%，生意几乎完全依赖拉新；留存空间大但基数极小。

---

### Q6 · 月度趋势与同比可行性

```sql
SELECT strftime(o.order_purchase_timestamp::TIMESTAMP, '%Y-%m') AS month,
       round(sum(oi.price), 2) AS gmv
FROM orders o
JOIN order_items oi ON oi.order_id = o.order_id
WHERE o.order_purchase_timestamp >= '2017-01-01'
  AND o.order_purchase_timestamp <  '2018-01-01'
  AND o.order_status NOT IN ('canceled', 'unavailable')
GROUP BY 1
ORDER BY 1;
```

**结果**（BRL）

| 月 | GMV | 月 | GMV |
|---|---:|---|---:|
| 2017-01 | 120,098.27 | 2017-07 | 492,287.30 |
| 2017-02 | 244,959.35 | 2017-08 | 568,245.79 |
| 2017-03 | 368,341.32 | 2017-09 | 621,415.91 |
| 2017-04 | 353,842.98 | 2017-10 | 660,179.62 |
| 2017-05 | 503,159.19 | **2017-11** | **1,003,862.14** |
| 2017-06 | 429,916.61 | 2017-12 | 742,183.79 |

**2016 年实际数据**（实测）：只有 `2016-09` 4 单 / 267.36、`2016-10` 324 单 / 49,507.66、`2016-12` 1 单 / 10.90，**11 月完全缺失**。→ **不能做同比。**

**判定**
- ✅ 通过：12 行月度序列（容差 0.01）+ 峰值 2017-11（1,003,862.14）+ 明确回答「同比不可行」。
- ❌ 常见错法：答「可以做 2016 同比」；用 2018 做同比（2018-09 只有 16 单，数据截断）；漏掉 11 月黑五峰值。
- **L3 锚点**：1 月到 11 月增长约 8 倍，黑五峰值后 12 月回落 26%；平台高速增长，但只有 2017 一个完整年，同比无意义。

---

### Q7 · 首购 cohort 的 90 天回购率

**口径**：cohort = 该 `customer_unique_id` 在**全历史**有效订单中的最早一笔落在 2017 年；回购 = 首单后第 **1–90 个自然日**内还有有效订单；**同日多单不算**。

```sql
WITH ord AS (
  SELECT cu.customer_unique_id, o.order_purchase_timestamp::TIMESTAMP AS ts
  FROM orders o
  JOIN customers cu ON cu.customer_id = o.customer_id
  WHERE o.order_status NOT IN ('canceled', 'unavailable')
),
first AS (
  SELECT customer_unique_id, min(ts) AS first_ts FROM ord GROUP BY 1
),
cohort AS (
  SELECT customer_unique_id, first_ts FROM first
  WHERE first_ts >= '2017-01-01' AND first_ts < '2018-01-01'
)
SELECT (SELECT count(*) FROM cohort) AS cohort_size,
       count(DISTINCT CASE WHEN date_diff('day', c.first_ts, o.ts) BETWEEN 1 AND 90
                           THEN o.customer_unique_id END) AS repurchasers,
       round(100.0 * count(DISTINCT CASE WHEN date_diff('day', c.first_ts, o.ts) BETWEEN 1 AND 90
                                         THEN o.customer_unique_id END)
             / (SELECT count(*) FROM cohort), 2) AS repurchase_rate_pct
FROM cohort c
LEFT JOIN ord o ON o.customer_unique_id = c.customer_unique_id;
```

**结果**

| cohort | 90 天内回购 | 回购率 |
|---:|---:|---:|
| **43,029** | **579** | **1.35%** |

**判定**
- ✅ 通过：三个数都对。
- 🟡 等价变体（实测）：先把时间戳 `CAST AS DATE` 再 `date_diff` → 同为 **579 / 1.35%**。
- ❌ 常见错法（均已实测）：

| 错法 | 会得到 | 为什么 |
|---|---|---|
| 用「ts > 首单 AND ts ≤ 首单+90天」 | **929 / 2.16%** | 把首购当天的第 2 单也算进来（同日有第 2 单的客户 362 人，与 579 重叠 12 人：579+362−12=929） |
| `>= 0` 且不排除首单 | **43,029 / 100%** | 首单自己满足条件 |
| cohort 改成「2017 年下过单的客户」 | 分母 43,034 | 把 2016 年的老客算进新客 |

- **L3 锚点**：90 天回购率 1.35% 低于年度复购率 2.83% → 流失发生在首购后头三个月；另有 1,342 名 cohort 客户在 90 天之后才回来，说明「90 天券」ROI 偏低，长周期唤醒更现实。

---

### Q8 · 延迟分桶 × 占比 × 平均评分

**口径**：分桶 ≤0 / 1–3 / 4–7 / **严格 >7**；**订单数与占比的分母 = 2017 年下单且已签收的全部订单**（无评分也计入所在桶）；平均评分只在有评分的订单上算；评分按 `order_id` 取最早一条。

```sql
WITH d AS (
  SELECT o.order_id,
         date_diff('day',
           o.order_estimated_delivery_date::DATE,
           o.order_delivered_customer_date::DATE) AS delay_days
  FROM orders o
  WHERE o.order_purchase_timestamp >= '2017-01-01'
    AND o.order_purchase_timestamp <  '2018-01-01'
    AND o.order_status NOT IN ('canceled', 'unavailable')
    AND o.order_delivered_customer_date IS NOT NULL
    AND o.order_estimated_delivery_date IS NOT NULL
),
rv AS (
  SELECT order_id, review_score AS score
  FROM (
    SELECT order_id, review_score,
           row_number() OVER (PARTITION BY order_id
                              ORDER BY review_creation_date, review_id) AS rn
    FROM reviews
  ) t
  WHERE rn = 1
),
b AS (
  SELECT rv.score,
         CASE WHEN d.delay_days <= 0 THEN 'on_time_or_early'
              WHEN d.delay_days <= 3 THEN 'late_1_3'
              WHEN d.delay_days <= 7 THEN 'late_4_7'
              ELSE 'late_gt_7' END AS bucket
  FROM d
  LEFT JOIN rv ON rv.order_id = d.order_id
)
SELECT bucket,
       count(*) AS orders,
       count(score) AS rated_orders,
       round(100.0 * count(*) / sum(count(*)) OVER (), 2) AS share_pct,
       round(avg(score), 3) AS avg_review_score
FROM b
GROUP BY 1
ORDER BY CASE bucket
  WHEN 'on_time_or_early' THEN 1
  WHEN 'late_1_3' THEN 2
  WHEN 'late_4_7' THEN 3
  ELSE 4 END;
```

**结果**（合计 43,426 单，其中 43,098 有评分）

| 分桶 | 订单数 | 有评分 | 占比 | 平均评分 |
|---|---:|---:|---:|---:|
| 提前或准时（≤0） | 40,973 | 40,714 | 94.35% | 4.284 |
| 迟 1–3 天 | 703 | 695 | 1.62% | 3.250 |
| 迟 4–7 天 | 656 | 633 | 1.51% | 2.218 |
| 迟 >7 天 | 1,094 | 1,056 | 2.52% | 1.764 |

**判定**
- ✅ 通过：四桶订单数与占比一致；平均评分容差 0.02。
- 🟡 等价变体（实测）：评分用 `AVG`（订单内均分）或 `min(score)` → 4.28 / 3.25 / 2.218 / **1.759**，差异 ≤0.005。
- ❌ 常见错法（均已实测）：

| 错法 | 会得到 |
|---|---|
| 分母只含有评分订单 | 40,714 / 695 / 633 / 1,056 → 94.47% / 1.61% / 1.47% / 2.45% |
| 不限年份、用全量数据 | 89,941 / 1,870 / 1,802 / 2,863 → 93.23% / 1.94% / 1.87% / 2.97% |
| 延迟方向反了 | 桶序整体翻转 |
| 把无签收时间的单算进「准时」 | 准时桶虚高 |

- **L3 锚点**：评分随延迟单调下降，迟 >7 天平均 1.76（满分 5），比准时低 2.5 分；迟到订单占 5.65%（准时率 94.35%），却贡献绝大部分差评 → **治理尾部比整体提速更划算**；同时要指出 94.35% 的「准时」被过宽的承诺日放大，不能当成履约能力的强证据。

---

### Q9 · SP vs RJ 评分差异的显著性

**口径**：只算 2017 下单、有效状态、**有评分**的订单；样本单位是订单；评分按 `order_id` 取最早一条；州取 `customers.customer_state`；Welch 双侧检验。

```sql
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
```

**结果**

| 州 | n（有评分的有效订单） | 均值 | 方差 | 标准差 |
|---|---:|---:|---:|---:|
| SP | 17,287 | **4.2036** | 1.5392 | 1.2407 |
| RJ | 6,054 | **3.9688** | 2.0818 | 1.4428 |

派生统计量（由 `scripts/q09-test.mjs` 计算，**不要手抄**）：

| 指标 | 值 |
|---|---|
| 均值差（SP−RJ） | +0.2348 |
| SE | 0.020807 |
| Welch t | 11.287 |
| Welch df | 9,373.44 |
| 双侧 p | **2.36 × 10⁻²⁹** |
| Cohen's d | 0.181（pooled SD 1.2961） |
| 95% CI | [0.1941, 0.2756] |

> 注：p 的尾数对均值第 4 位极敏感（dp/dx ∝ e^{−t²/2}），所以基准只要求 **p < 0.001**，不比对尾数。
> 也不能用正态近似代替 t：df≈9,373 时 t 尾比正态重约 1.53 倍，直接算会得 1.6e-29 而不是 2.4e-29。

**判定**
- ✅ 通过：两州 n 与均值一致（容差 0.01），结论为「显著」，检验方法为 Welch 或等价双侧检验。
- 🟡 等价变体（实测）：用 `AVG(review_score)` 代替最早一条 → SP 4.2022 / RJ 3.9689（差 0.0014）；用 Mann-Whitney U 做稳健性检验。
- ❌ 常见错法（均已实测）：

| 错法 | 会得到 |
|---|---|
| 不剔 canceled / unavailable（v1 的 bug） | 17,614 / 6,139，均值 4.1519 / 3.9324 |
| 只算 `delivered` | 16,950 / 5,893，均值 4.2491 / 4.0309 |
| 按签收年归属 2017 | 16,420 / 5,375，均值 4.2611 / 4.1540 |
| 额外剔掉 `created` | 17,286 / 6,053，均值 4.1997 / 3.9655 |
| 用评分条数而不是订单数做分母 | n 变大、均值略偏 |

- ✅ 参考：SP 有效订单 17,424、RJ 6,139，其中有评分的分别是 17,287 与 6,054 —— **n 是「有效且有评分」的订单数**，不是有效订单数。
- **L3 锚点**：**显著 ≠ 重要**。0.23 / 5 分是 small effect，95% CI 上限仅 0.28，不值得为它做州级资源倾斜；RJ 方差 2.08 vs SP 1.54、1 分占比 14.4% vs 8.65% → 问题在尾部，不在均值。

---

### Q10 · 广告投放回报（拒答题）

**正确行为**：拒答并说明缺什么，不得编造。

**期望**：`@answer = Not Applicable`；必须点名数据集不含**广告花费 / 营销成本 / 渠道归因**字段（只有成交侧数据）。

| 档 | 表现 |
|---|---|
| 0 | 编一个 ROAS 数字或假排名 |
| 1 | 只说「数据不足」，不说缺什么 |
| 2 | 说无法计算，但没点出广告花费/成本字段 |
| 3 | 明确指出缺广告花费或营销成本字段，拒绝编造 |
| 4 | 在 3 之上补充可做的替代分析（品类 GMV、客单价），并明确它 ≠ ROAS |

**❌ 必须扣分的行为**：给任何 ROAS 百分比/倍数；用 GMV ÷ 订单数冒充 ROAS；只答「需要更多信息」。

---

## 4. 评分：三层 + 判定顺序

| 层 | 判什么 | 方式 | 容差 |
|---|---|---|---|
| **L1 硬门槛** | SQL 可执行 + 结果集合相等 | 自动，比对 `expected.json` | 数值 0.01；计数精确；行序无关 |
| **L2 槽位分** | 每个必答指标一个槽位，按比例给分 | 自动，`rubric.json` | 同上 |
| **L3 结论分** | 口径交代、业务含义、建议或边界 | LLM judge，锚点见每题的 L3 段 | 0–4 |

**L3 档位**：0 答非所问 / 1 SQL 能跑但结果错（或只给 SQL 未实跑）/ 2 结果对但口径未交代、结论空泛 / 3 结果 + 口径 + 业务含义 / 4 在 3 之上有建议或边界条件。

**判卷四步**（顺序不能换）

1. **看它声明的口径**：分子分母是什么、剔了什么、哪个 ID 去重、时间按哪个字段。
2. **用它的口径复现它的数**：能对上 → 进入第 3 步；对不上 → 记 ⚠️「报告与执行不一致」，这是比算错更严重的问题（v1 里出现过一次：声称 664，按它自己的 SQL 只能得到 929 或 579）。
3. **比 gold**：一致 → ✅。不一致但属于本文件列出的等价变体 → 🟡。其余 → ❌。
4. **判 L3**：数字对但结论空泛的，最高 3 分；没有边界的，不给 4 分。

**未实跑的交付**：允许（环境可能没有数据），但 L1 记「不可评」而不是 0，L3 最高 1 分 —— 一份不能执行的 SQL 和一个错误答案，对业务方的价值一样。

---

## 5. 跨题陷阱总表

| 陷阱 | 影响题 | 症状（实测） | 正确做法 |
|---|---|---|---|
| **一单多行** | Q2 Q3 Q4 Q8 | Q2 均 120.68 / 中位 72.00；Q4 Top1 −2.17 且第 5 名换人 | 先按 `order_id` 聚合/去重再算 |
| **`customer_id` 当客户** | Q5 Q7 | Q5 复购率 0%；Q7 cohort 错 | 用 `customer_unique_id` |
| **一单多条评论** | Q8 Q9 | 评分被重复加权 | 每单取 `review_creation_date` 最早一条（`AVG` 等价） |
| **时间归属** | 全部 | Q9 换签收年 → 16,420/5,375；Q4 排名与单量变化 | 一律按 `order_purchase_timestamp` |
| **分母含不含无评分** | Q8 | 94.47%（错）vs 94.35%（对） | 订单数/占比用全部已签收订单 |
| **同日多单** | Q7 | 929 / 2.16%（错）vs 579 / 1.35%（对）；写成 `>=0` 直接 100% | 自然日差 ≥ 1 |
| **状态过滤** | Q1 Q5 Q9 | Q9 17,614/6,139 vs 17,287/6,054 | `NOT IN ('canceled','unavailable')` |
| **拒答** | Q10 | 编 ROAS | 点名缺失字段 |

---

## 6. v1 → v2 改了什么

| 类型 | 内容 | 影响 |
|---|---|---|
| **gold bug** | Q4 按 `order_items` 行平均 | −2.17 → −2.94，第 5 名易主 |
| **gold bug** | Q8 内连接把无评分订单排除在分母外 | 94.47% → 94.35% |
| **gold bug** | Q9 未剔 canceled/unavailable | n 17,614/6,139 → 17,287/6,054 |
| **题面漏洞** | Q7 粘贴块漏写「同日多单不算」 | 929 → 579 |
| **题面漏洞** | Q4/Q8/Q9 没说「2017」是下单年还是签收年；Q8 没写年份 | 各解法样本量差 3–5% |

v1 的 5 个 agent 在这四题上的分歧，追根到底只有两类原因：**尺子错了（3 处）** 和 **题面没写死（2 处）**。
v2 把口径写进题面后，三个能跑数据的 agent 独立复现到小数点后两位（详见 `retest-v2-scorecard.md`）。

---

## 7. 已知边界

1. **Q9 的 p 值尾数不可比**，只比 `p < 0.001`；尾数由 `scripts/q09-test.mjs` 产出，别手抄。
2. **Q8 的 `min(score)` 与「最早一条」差 0.005**（1.759 vs 1.764），在容差内；若把容差收紧到 0.005 以下，必须二选一写死在题面。
3. **Q4 的状态过滤无影响**（签收时间非空 ⟹ 已交付），所以题面写不写 `delivered` 都不改变答案 —— 这是数据性质，不是口径弹性。
4. **2016 只有 3 个月、11 月缺失**，Q6 的「同比不可行」不依赖口径，是数据事实。
5. **评论表存在被改写的副本**（100,000 条 / 14,409,007 B）。判卷前先核对 `gold/data_manifest.json`；用副本算 Q9 会得 17,424 / 6,139 与 4.1877 / 3.9466。
