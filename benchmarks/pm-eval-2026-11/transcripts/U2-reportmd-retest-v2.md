# Olist 巴西电商 · Q4 / Q7 / Q8 / Q9 分析报告

**数据源**: Kaggle `olistbr/brazilian-ecommerce` 官方原始 9 个 CSV(CC BY-NC-SA 4.0),经 `scripts/01_download_data.sh` 直连 Kaggle 官方 API 下载,指纹见 `out/data_manifest.csv`。
**引擎**: DuckDB 2.0.1。**校验**: pandas + scipy 独立复算 46/46 项全部一致(`out/validation_report.txt`)。
**复现**: `bash scripts/run_all.sh`(下载 → 建库 → 跑 SQL → 交叉校验)。

## 统一口径

1. **时间窗口**:按 `order_purchase_timestamp` 归属年份,`[2017-01-01 00:00:00, 2018-01-01 00:00:00)` 半开区间(2017 年共 45,101 单)。
2. **有效订单**:`order_status NOT IN ('canceled','unavailable')`;`created` / `approved` 保留。
3. **去重**:订单按 `order_id`;客户按 `customer_unique_id`(非 `customer_id`)。
4. **延迟**:`DATE_DIFF('day', order_estimated_delivery_date, order_delivered_customer_date)`,正数=迟到、负数=提前。
5. **评论**:按 `order_id` 取 `review_creation_date` 最早一条(`review_id` 兜底);全库 99,224 条评论对应 98,673 个订单,551 个订单有多条评论,故去重必须做。

---

## Q4. 2017 年交付订单数 ≥50 的卖家中,平均延迟最大的 5 家

### 1) SQL(DuckDB)

```sql
WITH base AS (
    SELECT o.order_id,
           DATE_DIFF('day', o.order_estimated_delivery_date, o.order_delivered_customer_date) AS delay_days
    FROM orders o
    WHERE o.order_status = 'delivered'
      AND o.order_purchase_timestamp >= TIMESTAMP '2017-01-01 00:00:00'
      AND o.order_purchase_timestamp <  TIMESTAMP '2018-01-01 00:00:00'
      AND o.order_delivered_customer_date IS NOT NULL
      AND o.order_estimated_delivery_date  IS NOT NULL
),
seller_order AS (            -- (seller_id, order_id) 去重: 一单多件只算一次
    SELECT DISTINCT i.seller_id, b.order_id, b.delay_days
    FROM order_items i
    JOIN base b ON b.order_id = i.order_id
),
seller_avg AS (              -- 门槛: 2017 年交付去重订单数 >= 50
    SELECT seller_id,
           COUNT(DISTINCT order_id) AS delivered_orders_2017,
           AVG(delay_days)          AS avg_delay_days
    FROM seller_order
    GROUP BY seller_id
)
SELECT seller_id, delivered_orders_2017, ROUND(avg_delay_days, 2) AS avg_delay_days
FROM seller_avg
WHERE delivered_orders_2017 >= 50
ORDER BY avg_delay_days DESC, seller_id
LIMIT 5;
```

### 2) 结果

| 排名 | seller_id | 2017 交付去重订单数 | 平均延迟(天,带符号) |
|---|---|---|---|
| 1 | `8160255418d5aaa7dbdc9f4c64ebda44` | 112 | **-2.94** |
| 2 | `9c0e69c7bf2619675bbadf47b43f655a` | 106 | **-4.83** |
| 3 | `a49928bcdf77c55c6d6e05e09a9b4ca5` | 81 | **-5.79** |
| 4 | `a673821011d0cec28146ea42f5ab767f` | 62 | **-6.68** |
| 5 | `712e6ed8aa4aa1fa65dab41fed5737e4` | 51 | **-6.82** |

### 3) 口径

- 分子 = 每笔订单的 `DATE_DIFF('day', 预计送达, 实际签收)`;分母 = 该卖家的去重订单数。两侧均**按订单等权**,不按 `order_items` 行数加权(先 `DISTINCT (seller_id, order_id)`)。
- 剔除:`order_status <> 'delivered'`(2017 年 delivered 共 43,428 单)、签收时间或预计送达时间为空的订单。
- 门槛用"2017 年 delivered 的去重订单数 ≥ 50";若改按"全部有效订单"计数,达标卖家同为 200 家,排名不变。

### 4) 业务结论

- **前 5 名全为负值**——"平均延迟最大"在此等价于"平均提前最多",最差的一家也平均提前 2.94 天交付。
- 满足 ≥50 单门槛的 **200 家卖家 100% 平均提前交付**(区间 -2.94 ~ -23.03 天);全库仅 71 家卖家平均延迟为正,且规模最大者仅 46 单,被门槛排除。
- 根因是 `order_estimated_delivery_date` 为平台侧保守承诺,真实配送普遍快于承诺,延迟在该口径下丧失区分度。
- 行动含义:改用**准时率 / P95 分位**考核头部卖家,把履约改善目标下沉到 n<50 的长尾(那里才是延迟集中区)。门槛敏感性:≥45 时榜单首位变为 `54965bbe3e4f07ae045b90b0b8541f52`(46 单,**+8.26 天**,真正滞后);≥60 时第 5 名变为 `e5a3438891c0bfdb9394643f95273d8e`(-7.31 天 / 111 单)。

---

## Q7. 2017 年首购客户 90 天内回购率

### 1) SQL(DuckDB)

```sql
WITH valid_orders AS (
    SELECT o.order_id,
           CAST(o.order_purchase_timestamp AS DATE) AS purchase_date,
           c.customer_unique_id
    FROM orders o
    JOIN customers c ON c.customer_id = o.customer_id
    WHERE o.order_status NOT IN ('canceled','unavailable')
),
first_order AS (             -- 全历史最早一笔有效订单
    SELECT customer_unique_id, MIN(purchase_date) AS first_date
    FROM valid_orders GROUP BY customer_unique_id
),
cohort AS (                  -- 首购日落在 2017 年
    SELECT customer_unique_id, first_date
    FROM first_order
    WHERE first_date >= DATE '2017-01-01' AND first_date < DATE '2018-01-01'
),
repurchase AS (              -- 首单后第 1-90 自然日(含 90), 同日多单不算
    SELECT DISTINCT c.customer_unique_id
    FROM cohort c JOIN valid_orders v ON v.customer_unique_id = c.customer_unique_id
    WHERE DATE_DIFF('day', c.first_date, v.purchase_date) BETWEEN 1 AND 90
)
SELECT (SELECT COUNT(*) FROM cohort)     AS cohort_customers,
       (SELECT COUNT(*) FROM repurchase) AS repurchased_customers,
       ROUND(100.0 * (SELECT COUNT(*) FROM repurchase)
                   / (SELECT COUNT(*) FROM cohort), 2) AS repurchase_rate_pct;
```

### 2) 结果

| cohort 人数 | 90 天内回购人数 | 90 天回购率 |
|---|---|---|
| **43,029** | **579** | **1.35%** |

### 3) 口径

- 分母 = cohort:`customer_unique_id` 在**全部历史**有效订单中最早一笔下单日落在 2017 年内的客户数;分子 = 其中在首单后第 **1–90 自然日(含第 90 天)** 内还有一笔有效订单的客户数。
- 剔除 `order_status IN ('canceled','unavailable')`;同日多单不算回购(`DATE_DIFF` ≥ 1 才计入)。
- 去重键:客户用 `customer_unique_id`,订单用 `order_id`;时间戳统一 cast 为自然日再相减。

### 4) 业务结论

- **90 天回购率仅 1.35%**:43,029 名 2017 年新客仅 579 人回头再买,典型的一次性交易型电商,而非订阅型生意。
- 全量印证:有有效订单的 94,990 名客户中,历史下单 >1 次的仅 **2,888 人(3.04%)**,低复购不是窗口选择造成的假象。
- 行动含义:增长杠杆在**首购→二购转化**(会员/复购券、订阅制、分期与免运门槛);把 1.35% 抬到 3% 的历史平均即约新增 700 名回购客户。
- 边界:同期群留存口径,未做 2016/2018 对照;数据仅覆盖平台内交易,站外复购不可观测,真实回购率可能被低估。

---

## Q8. 2017 年延迟分桶:订单数、占比、平均评分

### 1) SQL(DuckDB)

```sql
WITH delivered_2017 AS (
    SELECT o.order_id,
           DATE_DIFF('day', o.order_estimated_delivery_date, o.order_delivered_customer_date) AS delay_days
    FROM orders o
    WHERE o.order_purchase_timestamp >= TIMESTAMP '2017-01-01 00:00:00'
      AND o.order_purchase_timestamp <  TIMESTAMP '2018-01-01 00:00:00'
      AND o.order_status NOT IN ('canceled','unavailable')
      AND o.order_delivered_customer_date IS NOT NULL
      AND o.order_estimated_delivery_date  IS NOT NULL
),
first_review AS (             -- 按 order_id 取最早一条评论(review_id 兜底)
    SELECT order_id, review_score
    FROM (SELECT order_id, review_score,
                 ROW_NUMBER() OVER (PARTITION BY order_id
                                    ORDER BY review_creation_date, review_id) AS rn
          FROM reviews WHERE review_score IS NOT NULL)
    WHERE rn = 1
),
bucketed AS (
    SELECT CASE WHEN d.delay_days <= 0 THEN '1) 提前或准时 (delay<=0)'
                WHEN d.delay_days <= 3 THEN '2) 迟 1-3 天'
                WHEN d.delay_days <= 7 THEN '3) 迟 4-7 天'
                ELSE '4) 迟 7 天以上 (>7)' END AS delay_bucket,
           r.review_score
    FROM delivered_2017 d
    LEFT JOIN first_review r ON r.order_id = d.order_id   -- 无评分也进桶
)
SELECT delay_bucket,
       COUNT(*)            AS orders_n,          -- 分母 = 全部已签收订单
       COUNT(review_score) AS rated_orders_n,
       ROUND(100.0 * COUNT(*) / SUM(COUNT(*)) OVER (), 2) AS orders_pct,
       ROUND(AVG(review_score), 2) AS avg_review_score  -- 仅在有评分的订单上计算
FROM bucketed GROUP BY delay_bucket ORDER BY delay_bucket;
```

### 2) 结果

| 分桶 | 订单数 | 有评分订单数 | 占比 | 平均评分 |
|---|---|---|---|---|
| 提前或准时 (delay ≤ 0) | **40,973** | 40,714 | **94.35%** | **4.28** |
| 迟 1–3 天 | **703** | 695 | **1.62%** | **3.25** |
| 迟 4–7 天 | **656** | 633 | **1.51%** | **2.22** |
| 迟 7 天以上 (>7) | **1,094** | 1,056 | **2.52%** | **1.76** |
| 合计 | **43,426** | 43,098 | 100.00% | — |

### 3) 口径

- 分母 = 2017 年下单且**已签收**(`order_delivered_customer_date` 非空)的**全部**订单 43,426 单;无评分订单用 `LEFT JOIN` 计入其所属桶。
- 分子 = 桶内订单数;占比 = 桶内订单数 / 43,426。
- 平均评分**只在有评分的订单上计算**(各桶有分订单数见上表);评分按 `order_id` 取 `review_creation_date` 最早一条(`review_id` 兜底)。
- 分桶边界 ≤0 / 1–3 / 4–7 / >7(严格 >7,避免与 4–7 重叠)。2017 年无 `order_estimated_delivery_date` 为空的订单;全库亦无"已签收但状态非 delivered"的 2017 订单,"已签收"口径无歧义。

### 4) 业务结论

- **准时率 94.35%,超 7 天长尾仅 2.52%(1,094 单)**,但该桶平均评分只有 **1.76 分**,是准时桶(4.28)的 41%,准时性是评分的首要驱动因子。
- 业务价值集中在长尾:1,094 单占比小但每单极可能触发差评与退货/客诉,期望损失远大于其订单占比,改善 >7 天桶属**低投入高回报**的履约项目。
- 注意 0 值的迷惑性:94.35% 的"准时"被保守的预计送达日放大(见 Q4),准时率本身并非履约能力的强证据。
- 边界:评分率随延迟下降(准时桶 99.4% 有分,>7 天桶 96.5% 有分),最差订单更易不评,故桶内平均评分可能偏乐观。

---

## Q9. 2017 年 SP 与 RJ 平均订单评分的统计显著性

### 1) SQL(DuckDB)

```sql
WITH first_review AS (
    SELECT order_id, review_score
    FROM (SELECT order_id, review_score,
                 ROW_NUMBER() OVER (PARTITION BY order_id
                                    ORDER BY review_creation_date, review_id) AS rn
          FROM reviews WHERE review_score IS NOT NULL)
    WHERE rn = 1
),
scored AS (
    SELECT c.customer_state, r.review_score
    FROM orders o
    JOIN customers c ON c.customer_id = o.customer_id
    JOIN first_review r ON r.order_id = o.order_id
    WHERE o.order_purchase_timestamp >= TIMESTAMP '2017-01-01 00:00:00'
      AND o.order_purchase_timestamp <  TIMESTAMP '2018-01-01 00:00:00'
      AND o.order_status NOT IN ('canceled','unavailable')
      AND c.customer_state IN ('SP','RJ')
),
stats_by_state AS (
    SELECT customer_state, COUNT(*) AS n, AVG(review_score) AS mean_score,
           VAR_SAMP(review_score) AS var_score, STDDEV_SAMP(review_score) AS sd_score
    FROM scored GROUP BY customer_state
),
pivoted AS (
    SELECT MAX(CASE WHEN customer_state='SP' THEN n END)          AS n_sp,
           MAX(CASE WHEN customer_state='SP' THEN mean_score END) AS m_sp,
           MAX(CASE WHEN customer_state='SP' THEN var_score END)  AS v_sp,
           MAX(CASE WHEN customer_state='SP' THEN sd_score END)   AS sd_sp,
           MAX(CASE WHEN customer_state='RJ' THEN n END)          AS n_rj,
           MAX(CASE WHEN customer_state='RJ' THEN mean_score END) AS m_rj,
           MAX(CASE WHEN customer_state='RJ' THEN var_score END)  AS v_rj,
           MAX(CASE WHEN customer_state='RJ' THEN sd_score END)   AS sd_rj
    FROM stats_by_state
),
welch AS (
    SELECT *, m_sp - m_rj AS mean_diff,
           SQRT(v_sp/n_sp + v_rj/n_rj) AS se_diff,
           (m_sp - m_rj) / SQRT(v_sp/n_sp + v_rj/n_rj) AS t_stat,
           POWER(v_sp/n_sp + v_rj/n_rj, 2)
             / ( POWER(v_sp/n_sp,2)/(n_sp-1) + POWER(v_rj/n_rj,2)/(n_rj-1) ) AS df_welch,
           SQRT(((n_sp-1)*v_sp + (n_rj-1)*v_rj) / (n_sp+n_rj-2)) AS pooled_sd
    FROM pivoted
)
SELECT n_sp, n_rj,
       ROUND(m_sp,4) AS mean_sp, ROUND(m_rj,4) AS mean_rj,
       ROUND(v_sp,4) AS var_sp,  ROUND(v_rj,4) AS var_rj,
       ROUND(sd_sp,4) AS sd_sp_out, ROUND(sd_rj,4) AS sd_rj_out,
       ROUND(mean_diff,4) AS mean_diff, ROUND(se_diff,6) AS se_diff,
       ROUND(t_stat,4) AS t_stat, ROUND(df_welch,2) AS df_welch,
       ROUND((m_sp-m_rj)/pooled_sd, 4) AS cohens_d,
       ROUND(m_sp-m_rj - 1.959964*se_diff, 4) AS ci95_low,
       ROUND(m_sp-m_rj + 1.959964*se_diff, 4) AS ci95_high
FROM welch;
-- p 值: DuckDB 无内置 t 分布 CDF, 由 scipy.stats.t.sf(|t|, df) 计算
```

### 2) 结果

| 指标 | SP | RJ |
|---|---|---|
| n(订单) | **17,287** | **6,054** |
| 平均评分 | **4.2036** | **3.9688** |
| 方差(样本) | **1.5392** | **2.0818** |
| 标准差 | **1.2407** | **1.4428** |

- 差值(SP − RJ):**+0.2348 分**;95% CI **[0.194, 0.276]**
- 检验方法:**Welch 两独立样本均值差(不假设方差相等),双侧**
- t 统计量 **t = 11.29**,自由度 **df = 9,373.44**,**p = 2.36 × 10⁻²⁹**
- Cohen's d = **0.18**(Hedges g = 0.18)

### 3) 口径

- 样本单位 = 订单:2017 年下单、`order_status NOT IN ('canceled','unavailable')`、**有评分**的订单;评分按 `order_id` 取 `review_creation_date` 最早一条(`review_id` 兜底)。
- 州取 `customers.customer_state`(客户所在州);两州样本量差异大(SP 为 RJ 的 2.86 倍)且方差不等(1.5392 vs 2.0818),故用 Welch 而非合并方差 t 检验。
- 时间窗口按 `order_purchase_timestamp ∈ [2017-01-01, 2018-01-01)`;本次仅 1 组预设对比,未做多重比较校正。

### 4) 业务结论

- **统计上显著**:p = 2.36×10⁻²⁹,方向为 SP 平均分高于 RJ(4.20 vs 3.97),差异无法由抽样误差解释。
- **业务上不重要**:Cohen's d = 0.18 属**小效应**,0.23 分差不足 5 分制量表半档,95% CI 上限仅 0.28 分。**"显著"≠"重要"**,本题两者结论相反。
- 真正值得追的是**离散度**:RJ 方差比 SP 高 35%,1 分差评占比 14.4%(SP 8.7%),5 分占比 55.7%(SP 60.4%)——RJ 的问题是**差评长尾**而非整体水平,应按"差评集中度 / 迟到单"设 KPI,而非州均分。
- 边界:州级总体平均对比,未控制品类、物流商与客户结构差异;p 值对样本量极敏感,实务决策应看 d 与 CI。

---

## 附:方法学备忘

- **scipy 1.17 的 `ttest_ind_from_stats(equal_var=False)` 对 Welch 统计量计算有误**(本例得 t=8.04,合成数据同样出错)。最终 p 值取自两条相互独立路径:手写 Welch 公式与 `scipy.stats.ttest_ind(equal_var=False)` 直接作用于原始评分数组,二者一致到小数点后 6 位(t = 11.286862)。
- **DuckDB CSV 读取注意**:`olist_order_reviews_dataset.csv` 含带引号的内嵌换行,与 `null_padding` 同用时并行扫描器会报错,必须加 `parallel = false`。
- **评论去重必要性**:99,224 条评论 / 98,673 个订单,若不按 `order_id` 取最早一条,Q8 与 Q9 的评分分布会被多评论订单重复加权。
- **Q8 分母一致性**:2017 年 `order_status='delivered'` 与"已签收(签收时间非空)"两个口径在 43,426 单上完全重合(仅 2 单 delivered 但签收时间为空),因此"已签收"无口径歧义。
