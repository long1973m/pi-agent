# Olist 巴西电商数据分析报告（Q4 / Q7 / Q8 / Q9）

**数据源**：Kaggle `olistbr/brazilian-ecommerce`，9 个官方原始 CSV（CC BY-NC-SA 4.0）
**计算环境**：本地原始 CSV → DuckDB 2.0.1 → Python 3.12（`scipy.stats` 完成 Q9 检验）
**统计窗口**：2017-01-01 00:00:00 至 2018-01-01 00:00:00（半开区间，按下单时间归属）
**报告范围**：仅 Q4、Q7、Q8、Q9

---

## 0. 数据核验与统一口径

### 0.1 原始文件核验

为避免引用二次清洗版本，先核对行数与官方公开口径是否一致：

| 表 | 行数（不含表头） | 校验结论 |
|---|---|---|
| orders | 99,441 | 与官方一致 |
| order_items | 112,650 | 与官方一致 |
| payments | 103,886 | 与官方一致 |
| reviews | 99,224 | 与官方一致（文件 104,720 行，含评论正文换行） |
| customers | 99,441 | 与官方一致 |
| sellers | 3,095 | 与官方一致 |
| products | 32,951 | 与官方一致 |
| geolocation | 1,000,163 | 与官方一致 |
| product_category_name_translation | 71 | 与官方一致 |

**建库要点**：所有列显式声明类型后 `read_csv` 导入，不用 `read_csv_auto`。
原因是自动推断在本数据集上会出错——`order_item_id` 与部分编码列会被误判为 `TIMESTAMP`，导致后续数值转换报错；`review_score` 也需固定为整型。`products` 表列名 `product_name_lenght` / `product_description_lenght` 是官方原始拼写错误，按原样保留，不做重命名。

```python
SCHEMA = {
 "orders": ("VARCHAR,VARCHAR,VARCHAR,TIMESTAMP,TIMESTAMP,TIMESTAMP,TIMESTAMP,TIMESTAMP",
            "olist_orders_dataset.csv"),
 "order_items": ("VARCHAR,INTEGER,VARCHAR,VARCHAR,TIMESTAMP,DOUBLE,DOUBLE",
            "olist_order_items_dataset.csv"),
 "reviews": ("VARCHAR,VARCHAR,INTEGER,VARCHAR,VARCHAR,TIMESTAMP,TIMESTAMP",
            "olist_order_reviews_dataset.csv"),
 # 其余表同理，逐列声明类型
}
for t, (types, f) in SCHEMA.items():
    con.execute(f"CREATE OR REPLACE TABLE {t} AS "
                f"SELECT * FROM read_csv('{DATA}/{f}', header=true, columns={...})")
```

### 0.2 四题共用口径（本报告统一执行，不逐题重述）

| 规则 | 落地方式 |
|---|---|
| 时间窗口 | `order_purchase_timestamp >= '2017-01-01' AND < '2018-01-01'` |
| 有效订单 | `order_status NOT IN ('canceled','unavailable')`，created / approved 保留 |
| 订单去重 | `order_id` |
| 客户去重 | `customer_unique_id`（不是 `customer_id`） |
| GMV | `SUM(order_items.price)`，不含 `freight_value`（本四题未用 GMV） |
| 评论去重 | 按 `order_id` 取 `review_creation_date` 最早一条，`review_id` 兜底 |
| 延迟定义 | `DATE_DIFF('day', order_estimated_delivery_date, order_delivered_customer_date)`，正数 = 迟到 |
| 回购判定 | 次单自然日须严格晚于首单（同日多单不算回购） |

### 0.3 全局建视图：评论按订单去重

四题中 Q8、Q9 都要用评分，统一建一个视图，避免每题各写一遍导致口径漂移：

```sql
CREATE OR REPLACE VIEW rev_one AS
SELECT order_id, review_score, review_creation_date, review_id
FROM (
  SELECT r.*,
         ROW_NUMBER() OVER (PARTITION BY order_id
                            ORDER BY review_creation_date ASC NULLS LAST,
                                     review_id ASC) AS rn
  FROM reviews r
) t
WHERE rn = 1;

-- 效果：99,224 条评论 → 98,673 个订单，551 个订单存在多条评论
```

### 0.4 样本基数盘点

各题的样本起点先盘清楚，后续所有比例都以此为准：

| 口径 | 订单数 |
|---|---|
| 全部订单 | 99,441 |
| 2017 年下单（不限状态） | 45,101 |
| 2017 年下单且有效（非 canceled / unavailable） | 44,379 |
| Q4 基数：2017 + delivered + 两个日期均非空 | 43,426 |
| Q8 基数：2017 + 有效 + 已签收 | 43,426 |
| 其中 2017 已签收但状态为 canceled / unavailable | 0 |

结论：本题四题的有效订单过滤与「已签收」过滤在本数据上不冲突，Q8 加不加状态过滤结果完全一致。

---

## Q4. 2017 年交付订单 ≥50 的卖家，平均延迟最大的 5 家

### SQL

```sql
WITH base AS (                       -- 2017 下单 + delivered + 两个日期都非空
    SELECT o.order_id,
           DATE_DIFF('day', o.order_estimated_delivery_date,
                            o.order_delivered_customer_date) AS delay_days
    FROM orders o
    WHERE o.order_status = 'delivered'
      AND o.order_purchase_timestamp >= TIMESTAMP '2017-01-01 00:00:00'
      AND o.order_purchase_timestamp <  TIMESTAMP '2018-01-01 00:00:00'
      AND o.order_delivered_customer_date IS NOT NULL
      AND o.order_estimated_delivery_date IS NOT NULL
),
seller_order AS (                    -- 按 (seller_id, order_id) 去重，一单多件只算一次
    SELECT DISTINCT i.seller_id, i.order_id
    FROM order_items i
    JOIN base USING (order_id)
),
agg AS (
    SELECT so.seller_id,
           COUNT(DISTINCT so.order_id) AS delivered_orders,
           AVG(b.delay_days)           AS avg_delay_days
    FROM seller_order so
    JOIN base b USING (order_id)
    GROUP BY so.seller_id
    HAVING COUNT(DISTINCT so.order_id) >= 50      -- 门槛按去重订单数
)
SELECT a.seller_id, s.seller_state, s.seller_city,
       a.delivered_orders,
       ROUND(a.avg_delay_days, 2) AS avg_delay_days
FROM agg a
LEFT JOIN sellers s USING (seller_id)
ORDER BY a.avg_delay_days DESC, a.delivered_orders DESC
LIMIT 5;
```

### 结果

门槛内共 **200 家**卖家。

| # | seller_id | 州 / 城市 | 去重交付订单 | 平均延迟（天） |
|---|---|---|---|---|
| 1 | 8160255418d5aaa7dbdc9f4c64ebda44 | SP / ibitinga | 112 | **−2.94** |
| 2 | 9c0e69c7bf2619675bbadf47b43f655a | SP / sao jose dos campos | 106 | **−4.83** |
| 3 | a49928bcdf77c55c6d6e05e09a9b4ca5 | SP / sao paulo | 81 | **−5.79** |
| 4 | a673821011d0cec28146ea42f5ab767f | SP / sao paulo | 62 | **−6.68** |
| 5 | 712e6ed8aa4aa1fa65dab41fed5737e4 | SC / videira | 51 | **−6.82** |

参照系：

| 指标 | 数值 |
|---|---|
| 2017 年已签收订单整体平均延迟 | −12.33 天 |
| 中位数延迟 | −13 天 |
| 延迟范围 | −140 ~ +181 天 |
| 迟到订单（>0 天） | 2,453 单，占 5.65% |
| 200 家卖家中平均延迟为正的家数 | **0** |
| 200 家卖家平均延迟的分布区间 | −23.03 ~ −2.94 天 |

**补充校验：均值口径 vs 行加权口径**

若不做 `(seller_id, order_id)` 去重、直接按 `order_items` 行加权，Top5 会发生变化（第 5 名被 `dd7ddc04e1b6c2c614352b383efe2d36` 以 −7.55 天替换），且 Top1 从 −2.94 变为 −2.17 天。说明一单多件确实会扭曲卖家层面的延迟均值，必须按订单等权。

**补充校验：Top5 的迟到率**

| seller_id | 订单数 | 平均延迟 | 迟到单数 | 迟到率 | 最坏单笔延误 |
|---|---|---|---|---|---|
| 8160…da44 | 112 | −2.94 | 28 | 25.00% | 35 天 |
| 9c0e…f655a | 106 | −4.83 | 12 | 11.32% | 155 天 |
| a499…b4ca5 | 81 | −5.79 | 12 | 14.81% | 29 天 |
| a673…b767f | 62 | −6.68 | 8 | 12.90% | 50 天 |
| 712e…37e4 | 51 | −6.82 | 13 | 25.49% | 94 天 |

200 家卖家的迟到率：中位数 4.25%，均值 5.23%，最高 25.49%。

### 口径

- **分子 / 分母**：某卖家的平均延迟 = 该卖家 2017 年已签收订单的「签收 − 预计」日之和 / 该卖家去重订单数；门槛分母同为 `COUNT(DISTINCT order_id)`，≥50 才入选。
- **剔除**：非 `delivered` 状态、下单时间不在 2017 半开区间、`order_delivered_customer_date` 或 `order_estimated_delivery_date` 为空的订单；订单内多件商品不重复计数（先 `DISTINCT (seller_id, order_id)`）。
- **时间窗口**：按下单时间划入 2017 年；日期差用 `DATE_DIFF('day', 预计, 签收)`，正数为迟到、负数为提前。
- **去重键**：卖家维度按 `seller_id`，订单维度按 `order_id`，二者组合去重后再求均值。

### 业务结论

1. 这 5 家并不「迟到」，它们是 200 家里**最不早到**的；最差也只有 −2.94 天，而 200 家全部为负值（最好 −23.03 天）。Olist 的预计送达日期系统性留了大量 buffer，平均值排名度量的是「buffer 用掉多少」，不是「是否违约」。
2. 真正的履约问题会被均值掩盖：Top1 迟到率 25.00%（112 单中 28 单迟到，最坏 35 天），而 200 家迟到率中位数只有 4.25%。卖家考核应把平均延迟与**迟到率 / 长尾延误**并列使用，单看均值会漏掉问题卖家。
3. 样本量偏小是主要边界：入选卖家仅 51–112 单，单笔极端值影响显著（如 Top2 有一笔迟到 155 天）。做正式排名时建议补中位数或截尾均值，并对 <100 单的卖家标注置信区间。
4. 若目标是「找出拖累体验的卖家」，改用迟到率排序或「P90 延误天数」排序，比平均延迟更贴近业务痛点——平均延迟在本数据上几乎是普遍负值，缺乏区分度。

---

## Q7. 2017 年首购客户的 90 天回购率

### SQL

```sql
WITH valid AS (                       -- 全部历史有效订单（不限年份，用于定位“最早一笔”）
    SELECT o.order_id, c.customer_unique_id,
           o.order_purchase_timestamp,
           CAST(o.order_purchase_timestamp AS DATE) AS purchase_date
    FROM orders o
    JOIN customers c USING (customer_id)
    WHERE o.order_status NOT IN ('canceled','unavailable')
),
first_order AS (
    SELECT customer_unique_id, order_id, purchase_date,
           ROW_NUMBER() OVER (PARTITION BY customer_unique_id
                              ORDER BY order_purchase_timestamp ASC, order_id ASC) AS rn
    FROM valid
),
cohort AS (                           -- 首单落在 2017 年
    SELECT customer_unique_id, order_id AS first_order_id, purchase_date AS first_date
    FROM first_order
    WHERE rn = 1
      AND purchase_date >= DATE '2017-01-01'
      AND purchase_date <  DATE '2018-01-01'
),
repurchase AS (                       -- 第 1–90 个自然日内，且日期严格晚于首单
    SELECT c.customer_unique_id,
           MAX(CASE WHEN v.order_id <> c.first_order_id
                     AND DATE_DIFF('day', c.first_date, v.purchase_date) BETWEEN 1 AND 90
                    THEN 1 ELSE 0 END) AS has_repeat
    FROM cohort c
    JOIN valid v USING (customer_unique_id)
    GROUP BY c.customer_unique_id
)
SELECT COUNT(*)                                     AS cohort_customers,
       SUM(has_repeat)                              AS repeat_customers,
       ROUND(SUM(has_repeat) * 100.0 / COUNT(*), 2) AS repeat_rate_pct
FROM repurchase;
```

### 结果

| cohort 人数 | 回购人数 | 90 天回购率 |
|---|---|---|
| **43,029** | **579** | **1.35%** |

参照值：

| 指标 | 数值 |
|---|---|
| 2017 年有过有效订单的客户数 | 43,034 |
| cohort（首单落在 2017 年） | 43,029 |
| cohort 中首单后任意时点有第二单的人数 | 1,342 |
| 全体有效客户中「任意时点 ≥2 笔订单」的比例 | 2,888 / 94,990 = 3.04% |
| 首单年份分布（2016 / 2017 / 2018） | 293 / 43,029 / 51,668 |

**敏感性校验：口径对结果的影响**

| 回购判定方式 | 回购人数 | 回购率 |
|---|---|---|
| 自然日差 1–90（本报告口径） | 579 | 1.35% |
| 时间戳差 ≤ 90×24 小时（含同日更晚下单） | 929 | 2.16% |
| 全历史任意时点 ≥2 单 | — | 3.04% |

同日稍后下的第二单造成 350 人的差异，是跨公司对比中最容易产生 1.6 倍误差的地方，必须在报告里声明口径。

**辅助校验**：改用「取首单之后最早一笔次单日期，再判断是否 ≤90 天」的独立算法，结果同为 579 人，说明 `MAX(CASE WHEN...)` 与存在性判断等价，无遗漏。

### 口径

- **分母** = 43,029 名 `customer_unique_id`，其**全部历史**最早一笔有效订单的自然日落在 2017 年。首单在 2016 年的 293 人、2018 年的 51,668 人被排除（即使他们在 2017 年复购）。
- **分子** = 其中在首单后第 1–90 个自然日（含第 90 天）出现至少一笔有效订单的人数，按客户去重。
- **剔除**：`canceled` / `unavailable` 订单不计入首单定位，也不计为回购；同日多单不计（要求 `DATE_DIFF('day', 首单, 次单) ≥ 1`）。
- **去重键**：`customer_unique_id`（不是 `customer_id`——后者每笔订单都会变，用它会把回购率算成 0）。

### 业务结论

1. 首购后 90 天留存仅 1.35%，是典型的一次性交易品类结构（家具、家电、汽配等低频耐用消费品），不是运营失效，而是品类属性决定的复购天花板；把它当作「留存运营失败」会误判。
2. 大部分复购发生在 90 天之后：1,342 名有二次购买的客户中，仅 579 人（43%）落在 90 天内。把预算押在「90 天回购券」ROI 偏低，更现实的是长周期唤醒（180–365 天）加交叉品类推荐（耗材、配件）。
3. 口径敏感性极高：含同日多单则为 2.16%，与 1.35% 相差 1.6 倍。任何对外披露都必须写明「同日多单是否计入」与「首单是否要求在观察窗内有 90 天完整观察期」。
4. 边界条件：cohort 未做右端截尾——2017 年 12 月首购的客户不足 90 天观察期，真实 90 天回购率会被轻微低估；严格做法是只取首购在 2017-01-01 至 2017-10-03 之间的客户。

---

## Q8. 2017 年延迟分桶的订单数、占比与平均评分

### SQL

```sql
WITH rev_one AS (                     -- 评分按 order_id 去重：最早 review_creation_date，review_id 兜底
    SELECT order_id, review_score
    FROM (SELECT r.*,
                 ROW_NUMBER() OVER (PARTITION BY order_id
                                    ORDER BY review_creation_date ASC NULLS LAST,
                                             review_id ASC) AS rn
          FROM reviews r) t
    WHERE rn = 1
),
base AS (
    SELECT o.order_id,
           DATE_DIFF('day', o.order_estimated_delivery_date,
                            o.order_delivered_customer_date) AS delay_days
    FROM orders o
    WHERE o.order_purchase_timestamp >= TIMESTAMP '2017-01-01 00:00:00'
      AND o.order_purchase_timestamp <  TIMESTAMP '2018-01-01 00:00:00'
      AND o.order_status NOT IN ('canceled','unavailable')
      AND o.order_delivered_customer_date IS NOT NULL
),
scored AS (
    SELECT b.order_id, b.delay_days,
           CASE WHEN b.delay_days <= 0 THEN 'A_提前或准时'
                WHEN b.delay_days <= 3 THEN 'B_迟1-3天'
                WHEN b.delay_days <= 7 THEN 'C_迟4-7天'
                ELSE                       'D_迟7天以上' END AS bucket,
           r.review_score
    FROM base b
    LEFT JOIN rev_one r USING (order_id)          -- LEFT JOIN：无评分订单仍计入分母
)
SELECT bucket,
       COUNT(*)                                           AS orders,        -- 分母 = 全部已签收订单
       COUNT(review_score)                                AS scored_orders,
       ROUND(COUNT(*) * 100.0 / SUM(COUNT(*)) OVER (), 2) AS share_pct,
       ROUND(AVG(review_score), 2)                        AS avg_score      -- 仅在已评分订单上
FROM scored
GROUP BY bucket
ORDER BY bucket;
```

### 结果

总已签收订单 **43,426**，其中有评分 **43,098**（覆盖率 99.24%）。

| 分桶 | 订单数 | 有评分订单数 | 占比 | 平均评分 | 评分标准差 |
|---|---|---|---|---|---|
| 提前或准时（≤0 天） | 40,973 | 40,714 | 94.35% | **4.28** | 1.14 |
| 迟 1–3 天 | 703 | 695 | 1.62% | **3.25** | 1.61 |
| 迟 4–7 天 | 656 | 633 | 1.51% | **2.22** | 1.58 |
| 迟 7 天以上（>7 天） | 1,094 | 1,056 | 2.52% | **1.76** | 1.30 |
| **合计** | **43,426** | **43,098** | 100.00% | — | — |

**校验**：四桶订单数之和 40,973 + 703 + 656 + 1,094 = 43,426，与基数完全一致，无重叠、无遗漏。分桶边界为 ≤0 / 1–3 / 4–7 / 严格 >7，第 8 天起归入最后一桶。

### 口径

- **分母** = 2017 年下单且 `order_delivered_customer_date` 非空的 43,426 笔订单；无评分订单照样计入其所属桶（本数据未评分仅 328 笔，占 0.76%）。
- **分子** = 各桶订单数；平均评分的小分母单列为「有评分订单数」（43,098）。
- **剔除**：`canceled` / `unavailable`（实测影响 0 单）、未签收订单；同一订单多条评论只取最早一条（99,224 条压到 98,673 个订单）。
- **时间窗口 / 去重**：按下单时间划入 2017 年，订单维度按 `order_id` 去重，不按 `order_items` 行计数。

### 业务结论

1. 时效是评分的第一驱动因子：从准时到迟到 >7 天，平均评分由 4.28 跌至 1.76，落差 2.52 分（5 分制上相当于掉了一半以上），且近似单调——每多迟到一档再掉约 0.5–1.0 分。
2. 迟到订单只占 5.65%，却贡献了绝大部分低分：迟到各桶的评分标准差（1.58–1.61）明显高于准时桶（1.14），说明迟到订单呈两极分化，大量直接打 1 分，而非温和下调。
3. 行动含义：物流改善的边际收益远高于服务话术优化。把「迟 1–3 天」这 1.62%（703 单）拉回准时，可避免一批 3.25 分的评价；对迟到 >7 天的 1,094 单应主动触达与补偿，因为这部分平均只有 1.76 分，几乎必然产生 1 分差评。
4. 边界：相关性不等于因果，迟到订单可能同时叠加长途运输、大件商品、缺货重发等因素；且未评分订单（0.76%）若集中在特定状态，会造成轻微的选择性偏差，正式分析需做缺失检验。

---

## Q9. 2017 年 SP 与 RJ 平均订单评分的显著性检验

### SQL

DuckDB 无内置 t 检验，SQL 侧负责构造样本与矩估计，Welch 检验由 `scipy.stats.ttest_ind(equal_var=False)` 完成。

```sql
WITH rev_one AS (
    SELECT order_id, review_score
    FROM (SELECT r.*,
                 ROW_NUMBER() OVER (PARTITION BY order_id
                                    ORDER BY review_creation_date ASC NULLS LAST,
                                             review_id ASC) AS rn
          FROM reviews r) t
    WHERE rn = 1
),
sample AS (
    SELECT o.order_id, c.customer_state, r.review_score
    FROM orders o
    JOIN customers c USING (customer_id)          -- 州取客户所在州
    JOIN rev_one r USING (order_id)               -- 只有有评分的订单进入样本
    WHERE o.order_status NOT IN ('canceled','unavailable')
      AND o.order_purchase_timestamp >= TIMESTAMP '2017-01-01 00:00:00'
      AND o.order_purchase_timestamp <  TIMESTAMP '2018-01-01 00:00:00'
      AND c.customer_state IN ('SP','RJ')
)
SELECT customer_state,
       COUNT(*)                            AS n,             -- 样本单位 = 订单
       ROUND(AVG(review_score), 2)          AS mean_score,
       ROUND(VAR_SAMP(review_score), 4)     AS var_samp,
       ROUND(STDDEV_SAMP(review_score), 4)  AS sd_samp
FROM sample
GROUP BY customer_state
ORDER BY customer_state;
```

检验部分（Python）：

```python
import numpy as np
from scipy import stats

se  = np.sqrt(v1/n1 + v2/n2)
t   = (m1 - m2) / se
dfw = (v1/n1 + v2/n2)**2 / ((v1/n1)**2/(n1-1) + (v2/n2)**2/(n2-1))
p   = 2 * stats.t.sf(abs(t), dfw)                       # 双侧
d   = (m1 - m2) / np.sqrt(((n1-1)*v1 + (n2-1)*v2) / (n1+n2-2))   # pooled Cohen's d
```

### 结果

样本总量 23,341 笔订单。

| 州 | n（订单） | 均值 | 方差 | 标准差 |
|---|---|---|---|---|
| SP | 17,287 | **4.20** | 1.5392 | 1.2407 |
| RJ | 6,054 | **3.97** | 2.0818 | 1.4428 |

| 指标 | 数值 |
|---|---|
| 均值差（SP − RJ） | **+0.23**（0.2348），95% CI [0.19, 0.28] |
| 检验方法 | Welch's two-sample t-test（不假设等方差，双侧） |
| t 统计量 | **11.29** |
| Welch 自由度 | 9,373.44 |
| p 值 | **2.36 × 10⁻²⁹** |
| Cohen's d（pooled SD） | **0.18** |
| 结论 | 统计显著，但效应量小（small effect），业务上不重要 |

**补充校验：评分分布差异**

| 州 | 1 分 | 2 分 | 3 分 | 4 分 | 5 分 | 5 分占比 |
|---|---|---|---|---|---|---|
| SP | 1,495 | 492 | 1,456 | 3,399 | 10,445 | 60.42% |
| RJ | 872 | 222 | 500 | 1,089 | 3,371 | 55.68% |

RJ 的 1 分占比 14.40%（872 / 6,054），SP 为 8.65%（1,495 / 17,287）。评分分布卡方检验：χ² = 180.0，df = 4，p = 7.3e-38。

### 口径

- **样本单位** = 订单，n = 23,341；评分按 `order_id` 取最早一条，不按评论行、不按多评论重复计。
- **分母 / 剔除**：2017 年半开区间内下单、状态非 `canceled` / `unavailable`、且该订单存在评分的 SP 与 RJ 订单；无评分订单不进入检验。
- **分组变量**：`customers.customer_state`（客户所在州），不是卖家州。
- **统计设定**：Welch 不假设等方差，双侧检验，方差用样本方差 `VAR_SAMP`（ddof = 1）；未做配对、未做多重比较校正（只比一组州对）。

### 业务结论

1. 差异**统计显著**：p ≈ 2.4e-29，t = 11.29，95% CI 不含 0，方向为 SP 优于 RJ 约 0.23 分。但在 2.3 万级别的样本量下，几乎任何微小差异都会显著，显著性本身信息量有限，不能作为资源倾斜的依据。
2. 差异**业务上不重要**：Cohen's d = 0.18 属 small effect，0.23 分在 5 分制上不足 5%，不足以单独支撑州级运营策略调整。
3. 真实差距在尾部而非均值：RJ 方差 2.08 明显高于 SP 的 1.54，1 分占比 14.40% vs 8.65%，卡方 p = 7.3e-38。RJ 的问题是「低分尾部更厚」，只用均值比较会低估真实体验差距。
4. 行动含义：不要为 0.23 分做州级资源倾斜；若要改善 RJ，应聚焦「1 分订单」的成因（物流时效、履约失败），与 Q8 的结论一致——迟到是低分的主要来源。
5. 边界：本检验按订单等权，未按客户去重，重度购买客户权重更高；且未控制品类结构、客单价与配送时效等混杂变量，属描述性比较而非因果推断。

---

## 附录：复现流程与关键实现决策

### A. 计算链路

```
原始 CSV（9 个，官方版本）
  → 显式声明 schema 导入 DuckDB（避免 read_csv_auto 类型误判）
  → 建 rev_one 视图（评论按 order_id 去重）
  → 各题 SQL 聚合（DuckDB 2.0.1）
  → Q9 用 scipy 完成 Welch t 检验与 Cohen's d
  → 交叉校验（备用算法 / 口径敏感性 / 分桶加总）
```

### B. 关键实现决策及原因

| 决策 | 原因 |
|---|---|
| 显式声明列类型，不用 `read_csv_auto` | 自动推断会把 `order_item_id` 等列误判为 `TIMESTAMP`，导致 `ALTER ... TYPE DOUBLE` 报 `Unimplemented type for cast` |
| Q4 先 `DISTINCT (seller_id, order_id)` 再求均值 | 一单多件会让行加权均值失真（Top1 从 −2.94 变为 −2.17，Top5 名单变化） |
| Q7 首单排序用 `order_purchase_timestamp, order_id` 双键 | 存在同一客户同一时间戳的多单，单键排序结果不确定 |
| Q7 回购用 `DATE_DIFF('day', ...) BETWEEN 1 AND 90` | 天然排除同日多单，且按自然日而非时间戳，符合「自然日差 ≥ 1」的定义 |
| Q8 用 `LEFT JOIN rev_one` | 保证无评分订单仍计入分母；若用 INNER JOIN 会把占比分母缩小到 43,098 |
| Q8 分桶用 ≤0 / ≤3 / ≤7 / ELSE | 边界闭区间，`ELSE` 严格对应 >7，避免 4–7 与 >7 重叠 |
| 所有评分分析走 `rev_one` 视图 | 551 个订单有多条评论，直接 `AVG(review_score)` 会按评论条数加权 |

### C. 已执行的交叉校验清单

| 校验项 | 方法 | 结论 |
|---|---|---|
| Q4 订单等权 vs 行加权 | 两版 Top5 对比 | 名单与数值均不同，确认必须去重 |
| Q4 门槛内平均延迟是否为正 | 计数 | 200 家中 0 家为正 |
| Q7 回购人数 | `MAX(CASE WHEN...)` vs 「取最早次单日期」两套算法 | 均为 579，一致 |
| Q7 同日多单敏感性 | 时间戳差 ≤90×24h | 929 人（2.16%），差异 350 人 |
| Q8 分桶加总 | 四桶订单数求和 | 43,426，与基数一致 |
| Q8 状态过滤影响 | 有无 `NOT IN ('canceled','unavailable')` | 0 单差异 |
| Q9 检验实现 | `scipy.stats.ttest_ind(equal_var=False)` 与手算 t / df 互校 | t = 11.2869，p 一致 |
| Q9 分布差异 | 卡方检验 + 分档计数 | χ² = 180.0，p = 7.3e-38 |

### D. 未作答范围

按任务要求，Q1–Q3、Q5–Q6 未计算。本报告未使用 `payments`、`geolocation`、`products` 与类目翻译表（四题均不涉及 GMV、支付方式、地理距离或品类维度）。

> （注：部分内容由豆包 AI 生成）