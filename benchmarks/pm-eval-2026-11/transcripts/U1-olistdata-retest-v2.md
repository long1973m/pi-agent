---
title: "Olist 巴西电商数据集分析报告：卖家交付延迟、90 天回购、延迟分桶评分与州际评分差异检验"
summary: "基于 Olist 官方原始 CSV，用 DuckDB 完成 Q4/Q7/Q8/Q9 四题，并附口径落地、交叉验证与 Welch 检验明细。"
---

# Olist 巴西电商数据分析报告（Q4 / Q7 / Q8 / Q9）

**分析角色**：资深数据分析师
**数据源**：Kaggle `olistbr/brazilian-ecommerce`（9 张官方原始 CSV，CC BY-NC-SA 4.0）
**执行引擎**：DuckDB 2.0.1（SQL 全部为 DuckDB 方言）＋ `scipy.stats`（Welch t 检验、Mann-Whitney U）
**报告日期**：2026-11-24
**作答范围**：仅 Q4、Q7、Q8、Q9

## 0. 结论速览

| 题号 | 核心结论 | 关键数值 |
|---|---|---|
| Q4 | 2017 年交付 ≥50 单的 200 家头部卖家中，**没有任何一家平均迟到**，"延迟最大"的 5 家平均仍提前 2.94～6.82 天 | Top1 卖家 `816025…` 平均 **-2.94 天** |
| Q7 | 2017 首购客户 90 天内回购率极低 | cohort **43,029 人**，回购 **579 人**，**1.35%** |
| Q8 | 评分随延迟单调恶化，最严重档跌破 3 分；但迟到订单仅占 5.65% | 准时 4.28 ／ 迟 1-3 天 3.25 ／ 迟 4-7 天 2.22 ／ 迟 >7 天 1.76 |
| Q9 | SP 与 RJ 评分差异**统计高度显著、效应量很小** | diff **+0.23**，t=11.29，p=2.36e-29，Cohen's d=0.18 |

---

## 1. 分析过程

### 1.1 数据源核验：发现两份不一致的评论表

任务给出的本地路径（`/Users/mare/…`）在本执行环境不存在，workspace 内已存在一份完整数据集 `olist_data/`。逐文件比对 `olist_data/` 与其子目录 `olist_data/orig/`，发现 9 张表中有 8 张 md5 完全一致，只有两张不同：

| 文件 | `olist_data/` | `olist_data/orig/` | 判定 |
|---|---|---|---|
| `olist_order_reviews_dataset.csv` | 100,000 条记录，md5 `7d582531…`，尺寸 14,409,007 B，行首裸 32 位 hex | 99,224 条记录，md5 `914066be…`，尺寸 14,451,670 B，行首全引号 + `\r\n` 结尾 | `orig/` 为官方原始 |
| `product_category_name_translation.csv` | 70 条记录（且带 BOM） | 71 条记录 | `orig/` 为官方原始 |

判定依据（三条独立证据）：

- **格式指纹**：`orig/` 全字段带引号、以 `\r\n` 结尾，评论正文含 5,496 处内嵌换行——这正是 Kaggle 原始 Olist 文件的写出格式；`olist_data/` 那份是 `pandas.to_csv`（QUOTE_MINIMAL）风格，混杂裸值与引号值，属二次写出。
- **记录数为整数 100,000**：过于整齐，典型的截断／再生成产物，而非官方导出。
- **包含关系可证**：以 `review_id` 做集合差，`orig` ⊂ `olist_data`（`in orig not cur = 0`），后者**多出 776 条**评论；这 776 条恰好覆盖"官方评论表中缺失评论的 768 个订单"。重叠记录的 `review_score`、`review_creation_date`、`review_answer_timestamp` 全部一致（mismatch=0），说明多出的部分是外部回填，不是官方内容。

**处理决定**：本报告全部结果以 `orig/` 官方原始文件计算（符合"不要用第三方二次清洗版本"的要求）；同时在附录 B 给出改用被改写副本重算的敏感性对照，四题结论方向完全一致，差异只出现在第二小数位。

### 1.2 数据规模与质量体检（`orig/` 官方文件）

| 表 | 记录数 | 关键唯一性检查 |
|---|---|---|
| `orders` | 99,441 | `order_id` 全唯一（99,441）✔ 无需额外去重 |
| `order_items` | 112,650 | 一单多件，行数 > 订单数 |
| `order_payments` | 103,886 | 本次四题未使用 |
| `reviews` | 99,224 | 覆盖 98,673 个 `order_id`，即 **768 个订单无评论** |
| `customers` | 99,441 | `customer_unique_id` 去重后 **96,096** 人 |
| `sellers` | 3,095 | — |
| `products` | 32,951 | 字段名保留官方原始拼写 `product_name_lenght` / `product_description_lenght`（非笔误，本次四题未涉及） |

其他影响口径的事实：

- 时间跨度：`order_purchase_timestamp` 为 **2016-09-04 21:15:19 ～ 2018-10-17 17:30:18**；2017 年下单 **45,101** 单。
- `order_status` 分布：delivered 96,478／shipped 1,107／canceled 625／unavailable 609／invoiced 314／processing 301／created 5／approved 2。
- 缺失值：`review_score` 与 `review_creation_date` 缺失均为 **0**；`order_estimated_delivery_date` 在"已有签收日期"的订单中缺失 **0**。
- 边界情况：全库有 **6 单**状态为 canceled 却带 `order_delivered_customer_date`；但**按 2017 年过滤后该数量为 0**，因此 Q8 用"已签收"还是"已签收＋有效订单"过滤，结果完全相同。
- 一单多卖家：2017 交付订单中 **1.11%** 涉及多个卖家（影响 Q4 的卖家归属计数）。

### 1.3 统一口径如何落到 SQL

| 规则 | 落地写法 |
|---|---|
| 时间窗口半开区间 | `order_purchase_timestamp >= '2017-01-01 00:00:00' AND < '2018-01-01 00:00:00'`（不用 `YEAR()`，避免闭区间歧义） |
| 有效订单 | `order_status NOT IN ('canceled','unavailable')`，保留 created／approved |
| 订单／客户去重 | 订单直接用 `order_id`（表内天然唯一）；客户 JOIN `customers` 后按 `customer_unique_id` |
| GMV 不含运费 | 本次四题不涉及 GMV，未使用 `freight_value` |
| 评论按 order_id 取最早 | `ROW_NUMBER() OVER (PARTITION BY order_id ORDER BY review_creation_date NULLS LAST, review_id) = 1`，**未**用 `AVG(review_score)` 替代（附录 B 附了替代口径对照） |
| 延迟带符号 | `DATE_DIFF('day', order_estimated_delivery_date, order_delivered_customer_date)`，正＝迟到，负＝提前 |
| 同日多单不算回购 | `DATE_DIFF('day', first_date, purchase_date) BETWEEN 1 AND 90`，用下界 1 排除首单自身及同日订单 |

### 1.4 计算与验证步骤

1. **建库与读表**：`read_csv(..., header=true, sample_size=-1)`，`sample_size=-1` 强制全量采样推断类型，避免评论正文内嵌换行导致的类型误判。
2. **Q4 等权处理**：先 `SELECT DISTINCT seller_id, order_id, delay_days` 把 `order_items` 的多行折叠为订单粒度，再对卖家分组求 `AVG`，规避"一单多件按行数加权"这一常见错误。门槛 `HAVING COUNT(*) >= 50` 作用在去重后的订单集上。
3. **Q7 cohort 与回购分离**：先在**全历史**有效订单上取 `MIN(purchase_date)` 定首单，再筛首单日落在 2017 的作为 cohort（避免"只在 2017 内取最早"导致把 2016 老客户误判为新客）。
4. **Q8 分子分母分离**：分母用 `LEFT JOIN` 保留无评分订单并计入所属桶；平均评分靠 `COUNT(review_score)` 与 `AVG(review_score)` 天然只在有评分订单上计算。占比用 `SUM(COUNT(*)) OVER ()` 取全量分母。
5. **Q9 检验实现**：SQL 侧只产出 n／均值／样本方差／样本标准差，Welch 统计量用 `scipy.stats.ttest_ind_from_stats(..., equal_var=False)` 计算，另按公式复核 `se`、Welch `df`、95% CI 与 Cohen's d（pooled SD），并用 Mann-Whitney U 做非参数稳健性验证。
6. **交叉验证**：对每个结果都做了独立口径复核（Q4 的 200 家延迟分布与第 6 名截断检查、Q7 的同日干扰量与不同窗口对照、Q8 的分母守恒与 NULL 检查、Q9 的两州样本量合计与不去重口径对照），并跑第二份数据副本做敏感性核对。

---

## 2. Q4：2017 年交付订单数 ≥50 的卖家中，平均延迟最大的 5 家

### 2.1 SQL

```sql
WITH o AS (
  SELECT order_id, order_delivered_customer_date, order_estimated_delivery_date
  FROM orders
  WHERE order_purchase_timestamp >= '2017-01-01 00:00:00'
    AND order_purchase_timestamp <  '2018-01-01 00:00:00'
    AND order_status = 'delivered'
    AND order_delivered_customer_date IS NOT NULL
    AND order_estimated_delivery_date IS NOT NULL
),
so AS (   -- 先按 (seller_id, order_id) 去重：一单多件只算一次
  SELECT DISTINCT i.seller_id, o.order_id,
         DATE_DIFF('day', o.order_estimated_delivery_date, o.order_delivered_customer_date) AS delay_days
  FROM o JOIN order_items i USING (order_id)
),
agg AS (
  SELECT seller_id, COUNT(*) AS delivered_orders, AVG(delay_days) AS avg_delay_days
  FROM so
  GROUP BY seller_id
  HAVING COUNT(*) >= 50
)
SELECT a.seller_id, s.seller_city, s.seller_state,
       a.delivered_orders, ROUND(a.avg_delay_days, 2) AS avg_delay_days
FROM agg a LEFT JOIN sellers s USING (seller_id)
ORDER BY a.avg_delay_days DESC, a.delivered_orders DESC
LIMIT 5;
```

### 2.2 结果

| 排名 | seller_id | 城市 | 州 | 2017 交付订单数 | 平均延迟天数 |
|---|---|---|---|---|---|
| 1 | `8160255418d5aaa7dbdc9f4c64ebda44` | ibitinga | SP | 112 | **-2.94** |
| 2 | `9c0e69c7bf2619675bbadf47b43f655a` | sao jose dos campos | SP | 106 | **-4.83** |
| 3 | `a49928bcdf77c55c6d6e05e09a9b4ca5` | sao paulo | SP | 81 | **-5.79** |
| 4 | `a673821011d0cec28146ea42f5ab767f` | sao paulo | SP | 62 | **-6.68** |
| 5 | `712e6ed8aa4aa1fa65dab41fed5737e4` | videira | SC | 51 | **-6.82** |

支撑数值：达标卖家 **200 家**；2017 年交付去重订单 **43,426 单**；全体订单等权平均延迟 **-12.33 天**；200 家达标卖家平均延迟分布 min=-23.03／Q1=-14.02／中位=-12.13／Q3=-10.62／max=-2.94，其中**平均延迟 >0 的家数为 0**；第 6 名（`dd7ddc04…`，59 单）为 -7.08 天，与第 5 名无并列，Top5 不存在截断争议。

### 2.3 口径

- 样本：2017 年下单（半开区间）＋ `order_status = 'delivered'` ＋ 签收日期与预计送达日期双非空。
- 平均延迟按**订单等权**：`DISTINCT (seller_id, order_id)` 折叠多件明细后再 `AVG(delay_days)`，不按 `order_items` 行数加权。
- 门槛 ≥50 作用于同一份去重订单集；一单多卖家（占 1.11%）的订单在相关卖家分组内各计一次。
- 延迟 = `DATE_DIFF('day', 预计送达, 实际签收)`，负数代表提前送达。

### 2.4 业务结论

- 本题问"延迟最大"，实际答案是最小提前量：**没有任何达标卖家平均迟到**，连最差的头部卖家也平均提前 2.94 天，大盘平均提前 12.33 天。
- 这说明 `order_estimated_delivery_date` 在 2017 年被设得**极其宽松**，绝对延迟天数在头部卖家中几乎没有区分能力，直接拿它做卖家考核会把"提前 3 天"误标为最差表现。
- 行动建议：若要考核卖家交付，应改用相对基线（同品类／同规模卖家提前量分位数），或先收紧承诺口径再评估；否则应把资源投向 Q8 中 ">7 天"那一档长尾延误，而非头部卖家。
- 边界条件：Top5 全部集中在 SP／SC，样本是 50 单以上的高量卖家，结论不能外推到长尾小卖家（200／3,095 家覆盖率仅 6.5%）。

---

## 3. Q7：2017 年首次购买客户在首购后 90 天内的回购率

### 3.1 SQL

```sql
WITH valid_orders AS (            -- 全历史有效订单，客户按 customer_unique_id
  SELECT o.order_id, c.customer_unique_id,
         CAST(o.order_purchase_timestamp AS DATE) AS purchase_date
  FROM orders o
  JOIN customers c USING (customer_id)
  WHERE o.order_status NOT IN ('canceled','unavailable')
),
first_order AS (
  SELECT customer_unique_id, MIN(purchase_date) AS first_date
  FROM valid_orders
  GROUP BY 1
),
cohort AS (                       -- 首单落在 2017 年
  SELECT * FROM first_order
  WHERE first_date >= DATE '2017-01-01' AND first_date < DATE '2018-01-01'
),
repeaters AS (                    -- 第 1-90 自然日，含第 90 天；同日多单不算
  SELECT DISTINCT co.customer_unique_id
  FROM cohort co
  JOIN valid_orders v ON v.customer_unique_id = co.customer_unique_id
  WHERE DATE_DIFF('day', co.first_date, v.purchase_date) BETWEEN 1 AND 90
)
SELECT (SELECT COUNT(*) FROM cohort)   AS cohort_customers,
       (SELECT COUNT(*) FROM repeaters) AS repurchased_customers,
       ROUND(100.0 * (SELECT COUNT(*) FROM repeaters) / (SELECT COUNT(*) FROM cohort), 2) AS repurchase_rate_pct;
```

### 3.2 结果

| cohort 人数 | 90 天内回购人数 | 回购率 |
|---|---|---|
| **43,029** | **579** | **1.35%** |

支撑数值：回购订单配对 633 组（一人可有多单）；对照窗口 1–30 天 **293 人**、1–180 天 **878 人**；cohort 占全库去重客户（96,096 人）的 **44.8%**；2017 首购客户的全部有效订单数为 45,113 单（即 cohort 人均 1.05 单）。

### 3.3 口径

- cohort 定义：在**全部历史**有效订单中取最早一笔，且首单日落在 [2017-01-01, 2018-01-01)；客户按 `customer_unique_id` 去重。
- 分子：首单日期之后第 1–90 个自然日（含第 90 天）仍有有效订单的人数；分母：cohort 人数。
- 剔除项：`canceled／unavailable` 订单在"定首单"和"判回购"两处都排除；同日订单被下界 `>=1` 排除。
- 时间粒度：`CAST(... AS DATE)` 后按自然日比较，不用小时级差值。

### 3.4 业务结论

- 1.35% 的 90 天回购率意味着 Olist 在 2017 年**基本是纯一次性交易的平台**，客户 LTV ≈ 单均 GMV，任何靠复购摊薄获客成本的商业模型在这个渠道都不成立。
- 回购高度前置：579 人中 293 人在 30 天内就回来了（约 51%），拉长到 180 天也只有 878 人。运营窗口应压到 **30 天**做首购后触达，而不是设 90 天召回计划。
- 口径陷阱（本题最大的坑）：若把条件误写成 `DATE_DIFF(...) >= 0`，首单自身会被当成"第二笔订单"，43,029 人**全部**被判为回购，回购率直接变成 100%。"同日多单不算"这条规则必须显式写成下界 1。
- 边界条件：数据截至 2018-10-17，2017 年 cohort 的 90 天窗口被完整覆盖，不存在右截断造成的低估；但 2018 年之后的回购不计入，本数是窗口回购率而非终身回购率。

---

## 4. Q8：2017 年按延迟分桶的订单数、占比与平均评分

### 4.1 SQL

```sql
WITH o AS (
  SELECT order_id,
         DATE_DIFF('day', order_estimated_delivery_date, order_delivered_customer_date) AS delay_days
  FROM orders
  WHERE order_purchase_timestamp >= '2017-01-01 00:00:00'
    AND order_purchase_timestamp <  '2018-01-01 00:00:00'
    AND order_delivered_customer_date IS NOT NULL
    AND order_estimated_delivery_date IS NOT NULL
),
r AS (                            -- 评论按 order_id 取最早一条，review_id 兜底
  SELECT order_id, review_score
  FROM (
    SELECT order_id, review_score,
           ROW_NUMBER() OVER (PARTITION BY order_id
                              ORDER BY review_creation_date NULLS LAST, review_id) AS rn
    FROM reviews
  ) WHERE rn = 1
),
j AS (
  SELECT o.order_id, r.review_score,
         CASE WHEN o.delay_days <= 0            THEN '1. 提前或准时 (<=0)'
              WHEN o.delay_days BETWEEN 1 AND 3 THEN '2. 迟 1-3 天'
              WHEN o.delay_days BETWEEN 4 AND 7 THEN '3. 迟 4-7 天'
              ELSE                                   '4. 迟 7 天以上 (>7)' END AS bucket
  FROM o
  LEFT JOIN r USING (order_id)     -- LEFT JOIN：无评分订单保留并计入所属桶
)
SELECT bucket,
       COUNT(*)                                            AS orders,
       COUNT(review_score)                                 AS reviewed_orders,
       ROUND(100.0 * COUNT(*) / SUM(COUNT(*)) OVER (), 2)   AS share_pct,
       ROUND(AVG(review_score), 2)                         AS avg_score
FROM j
GROUP BY 1
ORDER BY 1;
```

### 4.2 结果

| 分桶 | 订单数 | 有评分订单数 | 占比 | 平均评分 |
|---|---|---|---|---|
| 提前或准时 (≤0) | 40,973 | 40,714 | 94.35% | 4.28 |
| 迟 1-3 天 | 703 | 695 | 1.62% | 3.25 |
| 迟 4-7 天 | 656 | 633 | 1.51% | 2.22 |
| 迟 7 天以上 (>7) | 1,094 | 1,056 | 2.52% | 1.76 |
| 合计 | 43,426 | 43,098 | 100.00% | — |

支撑数值：分母 43,426 单中无评分 328 单（占 0.76%，已计入所属桶）；占比合计精确为 100.00%；桶之间互斥（>7 严格大于 7，与 4–7 无重叠）。

### 4.3 口径

- 分子分母：订单数与占比的分母＝全部 2017 下单且已签收订单（43,426）；平均评分的样本＝该桶内有评分的订单。
- 去重：订单以 `order_id` 为单位（`orders` 表天然唯一）；评分按 `order_id` 取 `review_creation_date` 最早一条、`review_id` 兜底，**未**用 `AVG(review_score)` 替代。
- 剔除项：未签收（`order_delivered_customer_date` 为空）、2016／2018 下单的订单。已验证 2017 已签收订单中 `order_estimated_delivery_date` 缺失 0 单、状态非 delivered 却有签收日期 0 单，因此加不加 `order_status` 过滤结果不变。
- 分桶边界：≤0 ／ 1–3 ／ 4–7 ／ >7 天，延迟为 `DATE_DIFF('day', 预计送达, 实际签收)`。

### 4.4 业务结论

- 延迟对评分是**单调且非线性**的伤害：准时 4.28 → 迟 1-3 天 3.25（-1.03）→ 迟 4-7 天 2.22（再 -1.03）→ 迟 7 天以上 1.76。最严重档平均已低于"中立"的 3 分，属于差评区间。
- 迟到订单虽只占 5.65%（2,453 单），却是满意度损耗的高浓度区——把这 2,453 单当成质量改进对象，单位投入产出远高于在已占 94% 的准时单里继续抠体验。
- 结构信号最值得注意：">7 天"一档（1,094 单）单量比"迟 1-3 天"和"迟 4-7 天"两档都多，说明**延误一旦发生就倾向拖成长期滞留**（承运、清关或丢件事件），而不是零散小幅晚到；应优先做长延误归因与异常单拦截，而不是普遍提速。
- 边界条件：94% 准时是在"平均提前 12.33 天"的宽松承诺下取得的。若把 `order_estimated_delivery_date` 收紧到实际能力（例如承诺日期贴近真实时效），本表分布会显著右移，当前准时率不可直接当作可承诺的服务水平。建议 SLA 干预阈值设在 3 天以内。

---

## 5. Q9：2017 年 SP 与 RJ 平均订单评分差异的统计显著性

### 5.1 SQL

```sql
WITH o AS (
  SELECT o.order_id, c.customer_state AS uf
  FROM orders o
  JOIN customers c USING (customer_id)
  WHERE o.order_purchase_timestamp >= '2017-01-01 00:00:00'
    AND o.order_purchase_timestamp <  '2018-01-01 00:00:00'
    AND o.order_status NOT IN ('canceled','unavailable')
),
r AS (                            -- 评分按 order_id 取最早一条
  SELECT order_id, review_score
  FROM (
    SELECT order_id, review_score,
           ROW_NUMBER() OVER (PARTITION BY order_id
                              ORDER BY review_creation_date NULLS LAST, review_id) AS rn
    FROM reviews
  ) WHERE rn = 1
)
SELECT uf,
       COUNT(*)                  AS n,
       AVG(review_score)         AS mean_score,
       VARIANCE(review_score)    AS var_score,      -- 样本方差 (ddof=1)
       STDDEV_SAMP(review_score) AS sd_score
FROM o
JOIN r USING (order_id)
WHERE uf IN ('SP','RJ')
GROUP BY 1
ORDER BY 1;
```

Welch 检验在下游完成（等价于 `scipy.stats.ttest_ind_from_stats(mean_SP, sd_SP, n_SP, mean_RJ, sd_RJ, n_RJ, equal_var=False)`）。

### 5.2 结果

样本描述统计：

| 州 | n | 均值 | 方差（样本） | 标准差 | 中位数 | 众数 |
|---|---|---|---|---|---|---|
| SP | 17,287 | 4.20（4.2036） | 1.54（1.5392） | 1.24（1.2407） | 5 | 5 |
| RJ | 6,054 | 3.97（3.9688） | 2.08（2.0818） | 1.44（1.4428） | 5 | 5 |

检验结果：

| 项目 | 数值 |
|---|---|
| 差值（SP − RJ） | **+0.23**（0.2348） |
| 标准误 se | 0.0208 |
| 检验方法 | 两独立样本均值差 **Welch t 检验**（不假设方差相等，双侧） |
| t 统计量 | **11.29**（临界值 t(0.975, df=9373.4) ≈ 1.96） |
| 自由度（Welch–Satterthwaite） | 9,373.4 |
| p 值 | **2.36e-29** |
| 95% CI（差值） | [0.19, 0.28] |
| 效应量 Cohen's d | **0.18**（pooled SD = 1.2961；Hedges' g 校正后同为 0.18） |
| 非参数稳健性 | Mann-Whitney U = 55,990,064，p = 4.81e-20 |

分布差异细节（比均值更能说明问题）：

| 评分 | SP 占比 | RJ 占比 |
|---|---|---|
| 5 分 | 60.42% | 55.68% |
| 4 分 | 19.66% | 17.99% |
| 3 分 | 8.42% | 8.26% |
| 2 分 | 2.85% | 3.67% |
| 1 分 | **8.65%** | **14.40%** |

两州有评分样本合计 23,341 单（17,287＋6,054，与 SQL 计数一致）。

### 5.3 口径

- 样本单位是**订单**（`order_id`），每单一条评分（按 `review_creation_date` 最早、`review_id` 兜底），未做客户层聚合，一个客户多单会贡献多条样本。
- 剔除 2017 年 `canceled／unavailable` 订单（保留 created／approved）；只取有评分订单，两州合计 23,341 单。
- 州取 `customers.customer_state`（客户注册州），不是卖家州，也不是 `geolocation` 推断州。
- 方差为样本方差（ddof=1）；Cohen's d 使用合并标准差；p 值为双侧。

### 5.4 业务结论

- **统计上高度显著，业务上属于小效应。** p≈2.4e-29、95% CI 完全不含 0，差异不可能来自随机波动；但 Cohen's d=0.18 低于 0.2 的"小效应"门槛，0.23 分在 1–5 分量表上买家几乎感知不到。2.3 万单的大样本会把极小差异推成显著，因此**不能只看 p 值下结论**。
- 差异的真正来源是**尾部极化而非整体下移**：两州中位数和众数都是 5 分，但 RJ 的 1 分差评率 14.40% 是 SP 8.65% 的 1.66 倍，RJ 方差 2.08 也明显高于 SP 的 1.54。抓手应是"压掉 RJ 的 1 分尾部"，而不是给 SP 记功或追求均值提升 0.2 分。
- 边界与混杂：`customer_state` 是客户所在地而非履约地，SP／RJ 差异可能来自区域物流时效、品类结构、卖家分布等混杂；评分为有序变量且右偏，t 检验只是对连续变量的近似，非参数检验已给出同向结论以增强可信度。若要归因，下一步应做分层（同品类／同延迟桶）或回归控制。

---

## 附录 A：一次性复现脚本（DuckDB 2.0.1 ＋ Python）

```sql
-- 以下四题 SQL 可依次独立执行，均已显式写出全部过滤条件。
-- 数据准备（DuckDB）：
CREATE TABLE orders     AS SELECT * FROM read_csv('olist_data/orig/olist_orders_dataset.csv',     header=true, sample_size=-1);
CREATE TABLE order_items AS SELECT * FROM read_csv('olist_data/orig/olist_order_items_dataset.csv', header=true, sample_size=-1);
CREATE TABLE reviews    AS SELECT * FROM read_csv('olist_data/orig/olist_order_reviews_dataset.csv', header=true, sample_size=-1);
CREATE TABLE customers  AS SELECT * FROM read_csv('olist_data/orig/olist_customers_dataset.csv',   header=true, sample_size=-1);
CREATE TABLE sellers    AS SELECT * FROM read_csv('olist_data/orig/olist_sellers_dataset.csv',     header=true, sample_size=-1);
```

- Q4：见 §2.1
- Q7：见 §3.1
- Q8：见 §4.1
- Q9：见 §5.1，检验部分用 `scipy.stats.ttest_ind_from_stats(..., equal_var=False)`

**读评论表必须注意**：官方 `olist_order_reviews_dataset.csv` 的记录以 `\r\n` 结尾，且评论正文含内嵌换行（约 5.5k 处），`wc -l`（104,720 行）不等于记录数（**99,224**）。用 CSV 解析器或 DuckDB 全量读取，不要按物理行数统计。

## 附录 B：敏感性对照（若改用 workspace 中被改写过的评论副本）

| 指标 | 官方原始（99,224 条） | 被改写副本（100,000 条） | 影响 |
|---|---|---|---|
| Q8 各桶订单数／占比 | 40,973／703／656／1,094；94.35%／1.62%／1.51%／2.52% | 完全相同 | 无 |
| Q8 各桶平均评分 | 4.28／3.25／2.22／1.76 | 4.27／3.24／2.20／1.76 | ≤0.02，结论不变 |
| Q8 有评分订单数 | 43,098（无评分 328） | 43,426（无评分 0） | 副本把缺评论订单全部回填，与官方不符 |
| Q9 SP | n=17,287，mean=4.2036，sd=1.2407 | n=17,424，mean=4.1877，sd=1.2550 | n+0.8%，mean -0.016 |
| Q9 RJ | n=6,054，mean=3.9688，sd=1.4428 | n=6,139，mean=3.9466，sd=1.4555 | n+1.4%，mean -0.022 |
| Q9 检验 | t=11.29，p=2.36e-29，d=0.18 | t=11.55，p=1.13e-30，d=0.18 | 显著性方向与效应量结论一致 |
| Q4／Q7 | 不依赖评论表 | 不受影响 | 无 |

另附口径对照：Q9 若**不做评论去重**而改用 `AVG(review_score)`（先按订单求均值再分组），两州均值为 4.2022／3.9689，与本报告 4.2036／3.9688 几乎相同（差异 0.0014），说明"最早一条"与"订单内均值"在本题不敏感。

## 附录 C：本次分析的关键数值索引

| 指标 | 数值 |
|---|---|
| 2017 年下单总量 | 45,101 |
| 2017 年已签收去重订单 | 43,426 |
| 2017 交付订单等权平均延迟 | -12.33 天 |
| 2017 交付 ≥50 单的卖家数 | 200（其中平均延迟 >0 的 0 家） |
| 2017 首购 cohort | 43,029 人（占全库客户 44.8%） |
| 90 天内回购 | 579 人 ／ 1.35% |
| 30 天内回购 ／ 180 天内回购 | 293 人 ／ 878 人 |
| 2017 已签收订单中有评分 | 43,098 单（99.24%） |
| 2017 两州有评分订单 | SP 17,287 ／ RJ 6,054 |
| SP-RJ 评分差 | +0.23，t=11.29，p=2.36e-29，d=0.18 |
