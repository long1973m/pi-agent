# Olist 巴西电商公开数据集分析报告

**基于 Kaggle olistbr/brazilian-ecommerce（9 个 CSV）的 10 个业务问题：SQL、结果、口径与业务结论**

**报告日期：2026 年 11 月 24 日｜执行引擎：DuckDB 2.0.1 + SciPy｜金额单位：BRL（R$）**

## 一、数据基础与统一口径

### 1.1 数据获取与完整性校验

- 9 个 CSV 取自 GitHub 公开镜像并与另一独立镜像逐字节比对：orders、order_items、payments、customers、products、sellers、geolocation 共 7 张表 MD5 完全一致；reviews 与品类翻译表采用与 Kaggle 官方字节数一致（14,409,007 与 2,613 字节）的版本。
- 核心规模（DuckDB 实测）：orders 共 99,441 笔订单，覆盖 2016-09-04 至 2018-10；order_items 约 11.3 万行、reviews 约 10.5 万行、customers 99,441 行、sellers 3,095 行、products 32,951 行。
- 全部数字均为 SQL 在本地对官方文件实际执行所得，非估算；products 表中 product_name_lenght、product_description_lenght 为官方原始拼写，本报告未使用这两列。

### 1.2 全局统一口径

- GMV = order_items.price 加总，不含运费 freight_value。
- 有效订单 = order_status NOT IN ('canceled','unavailable','deleted','incomplete')。
- 年/月窗口一律按 order_purchase_timestamp 切分。
- 去重键：订单用 order_id；客户用 customer_unique_id（同一自然人可能有多个 customer_id）；评价先按 order_id 聚合再使用。
- 延迟天数 = DATE_DIFF('day', CAST(order_estimated_delivery_date AS DATE), CAST(order_delivered_customer_date AS DATE))，正数表示迟到，负数表示提前。

## 二、逐题分析

### Q1 2017 年全年 GMV 与订单数

**SQL**

```sql
SELECT ROUND(SUM(oi.price), 2) AS gmv,
       COUNT(DISTINCT o.order_id) AS n_orders
FROM orders o
JOIN order_items oi ON oi.order_id = o.order_id
WHERE YEAR(o.order_purchase_timestamp) = 2017
  AND o.order_status NOT IN ('canceled','unavailable','deleted','incomplete');
```

**结果**：GMV = R$ 6,108,492.27；有成交明细的订单 44,375 笔（2017 年全部状态订单 45,101 笔，有效状态订单 44,379 笔）。

**口径**：分子为 2017 年购买的有效订单全部 items 的 price 加总，不含运费；剔除 canceled 265 笔、unavailable 457 笔。订单按 order_id 去重。若不剔除取消与不可达订单，GMV 为 6,155,806.98、订单数 44,579，名义流水虚增约 4.7 万 R$。

**业务结论**：2017 年 GMV 约 611 万 R$，对应客单价约 R$ 137.66，是平台的主力经营年份。取消/不可达订单虽仅约 1.6%，却贡献了约 4.7 万 R$ 名义流水，财务与管理口径必须剔除后再汇报。行动含义：GMV 复盘统一挂"有效订单"口径，并把取消/不可达单单独作为履约失败指标持续跟踪。

### Q2 2017 年客单价的平均值与中位数

**SQL**

```sql
WITH o17 AS (
  SELECT o.order_id, SUM(oi.price) AS order_value
  FROM orders o
  JOIN order_items oi ON oi.order_id = o.order_id
  WHERE YEAR(o.order_purchase_timestamp) = 2017
    AND o.order_status NOT IN ('canceled','unavailable','deleted','incomplete')
  GROUP BY o.order_id
)
SELECT ROUND(AVG(order_value), 2) AS mean_value,
       ROUND(MEDIAN(order_value), 2) AS median_value,
       ROUND(AVG(order_value) - MEDIAN(order_value), 2) AS gap
FROM o17;
```

**结果**：均值 R$ 137.66，中位数 R$ 84.99，差值 R$ 52.67（均值约为中位数的 1.62 倍）。

**口径**：客单价 = 单笔订单（order_id）内全部 items price 之和，不含运费；样本为 44,375 笔有效订单，与 Q1 完全同过滤，故均值 = Q1 GMV ÷ 订单数，可交叉验证。

**业务结论**：均值远高于中位数，说明收入被少数高客单订单显著拉高，典型用户消费在 R$ 85 以下。用平均客单价定目标会高估大众体验，用中位数定产品定位更准。行动含义：高客单尾部适合 VIP/大额订单专项运营，大众盘提客单更适合组合购与免邮门槛设计。

### Q3 2017 年 GMV 最高的 5 个品类

**SQL**

```sql
WITH cat AS (
  SELECT COALESCE(t.product_category_name_english, p.product_category_name) AS category,
         oi.order_id, oi.price
  FROM orders o
  JOIN order_items oi ON oi.order_id = o.order_id
  JOIN products p ON p.product_id = oi.product_id
  LEFT JOIN product_category_name_translation t
         ON t.product_category_name = p.product_category_name
  WHERE YEAR(o.order_purchase_timestamp) = 2017
    AND o.order_status NOT IN ('canceled','unavailable','deleted','incomplete')
    AND p.product_category_name IS NOT NULL
)
SELECT category, ROUND(SUM(price), 2) AS gmv,
       COUNT(DISTINCT order_id) AS n_orders
FROM cat
GROUP BY 1
ORDER BY gmv DESC
LIMIT 5;
```

**结果**：

| 品类（英文） | GMV（R$） | 订单数 |
|---|---|---|
| `bed_bath_table` | 497,970.94 | 4,496 |
| `watches_gifts` | 486,519.02 | 2,114 |
| `health_beauty` | 481,142.73 | 3,382 |
| `sports_leisure` | 447,546.59 | 3,621 |
| `computers_accessories` | 400,490.61 | 2,606 |

**口径**：品类取 products.product_category_name 并经翻译表转英文；2017 年有效订单中有 907 行 items 的品类为 NULL，不参与品类榜（不影响 Q1 总 GMV）。订单数 = 含该品类至少一件商品的去重订单，一单多品类会在多个品类重复计数。

**业务结论**：Top5 合计约 R$ 231.4 万，占全品类 GMV 近四成，家居、礼品、健康美妆为三大支柱。`watches_gifts` 仅用约一半的订单量冲到第二名，单均约 R$ 230，属高客单低渗透品类；`bed_bath_table` 是高频中客单的走量冠军。行动含义：资源应按频次型与价值型品类分层配置，高客单品类的投放回报上限更高。

### Q4 交付 ≥50 单的卖家中平均延迟最大的 5 家

**SQL**

```sql
WITH d AS (
  SELECT oi.seller_id, o.order_id,
         DATE_DIFF('day', CAST(o.order_estimated_delivery_date AS DATE),
                          CAST(o.order_delivered_customer_date AS DATE)) AS delay_days
  FROM orders o
  JOIN order_items oi ON oi.order_id = o.order_id
  WHERE YEAR(o.order_purchase_timestamp) = 2017
    AND o.order_status = 'delivered'
    AND o.order_delivered_customer_date IS NOT NULL
    AND o.order_estimated_delivery_date IS NOT NULL
)
SELECT d.seller_id, s.seller_city, s.seller_state,
       COUNT(DISTINCT d.order_id) AS delivered_orders,
       ROUND(AVG(d.delay_days), 2) AS avg_delay
FROM d
JOIN sellers s ON s.seller_id = d.seller_id
GROUP BY 1, 2, 3
HAVING COUNT(DISTINCT d.order_id) >= 50
ORDER BY avg_delay DESC
LIMIT 5;
```

**结果**（delay 正数 = 迟到；本榜五家均为负值，即平均提前）：

| seller_id（前 8 位） | 城市/州 | 交付单量 | 平均延迟（天） |
|---|---|---|---|
| 81602554… | ibitinga / SP | 112 | -2.17 |
| 9c0e69c7… | São José dos Campos / SP | 106 | -4.50 |
| a49928bc… | São Paulo / SP | 81 | -5.80 |
| a6738210… | São Paulo / SP | 62 | -6.71 |
| dd7ddc04… | São Paulo / SP | 59 | -7.55 |

**口径**：仅 2017 年 delivered 且签收、预计日期齐全的有效交付订单；卖家归属来自 order_items.seller_id，一单多卖家时每个卖家各计 1 单；HAVING 阈值按去重订单数 ≥50。

**业务结论**：规模达标（≥50 单）的卖家中没有任何一家平均迟到，"延迟最大"者也只是平均提前 2.17 天。交付风险不在大卖家而在长尾小卖家（单量不足未入榜），同时说明预计送达日期整体偏保守。行动含义：与其对大卖家设罚则，不如收紧送达承诺逻辑（过度提前会拉高用户心理锚点），并对小卖家尾部延迟专项排查。

### Q5 2017 年下过 2 单及以上的客户及占比

**SQL**

```sql
WITH c AS (
  SELECT cu.customer_unique_id, COUNT(DISTINCT o.order_id) AS n_ord
  FROM orders o
  JOIN customers cu ON cu.customer_id = o.customer_id
  WHERE YEAR(o.order_purchase_timestamp) = 2017
    AND o.order_status NOT IN ('canceled','unavailable','deleted','incomplete')
  GROUP BY 1
)
SELECT COUNT(*) AS customers_2017,
       SUM(CASE WHEN n_ord >= 2 THEN 1 ELSE 0 END) AS repeat_customers,
       ROUND(100.0 * SUM(CASE WHEN n_ord >= 2 THEN 1 ELSE 0 END) / COUNT(*), 2) AS pct
FROM c;
```

**结果**：2017 年下单客户 43,034 人，其中 1,220 人年内下过 ≥2 单，占比 2.83%。

**口径**：客户以 customer_unique_id 去重，订单按 order_id 去重；两单须均发生在 2017 年且为有效状态，跨到 2016/2018 的复购不计入本题。

**业务结论**：97% 以上客户在 2017 年只买一次，是典型的一次性流量型市场，GMV 增长几乎全靠拉新驱动，获客成本上涨即导致收入失速。行动含义：把复购经营（会员、免邮券、关联品类推荐）立为专项，年内复购率从 2.83% 提到 5% 的边际收入大概率高于同等预算的拉新回报。

### Q6 2017 年逐月 GMV；能否用 2016 年做同比

**SQL**

```sql
SELECT MONTH(o.order_purchase_timestamp) AS m,
       ROUND(SUM(oi.price), 2) AS gmv
FROM orders o
JOIN order_items oi ON oi.order_id = o.order_id
WHERE YEAR(o.order_purchase_timestamp) = 2017
  AND o.order_status NOT IN ('canceled','unavailable','deleted','incomplete')
GROUP BY 1
ORDER BY 1;
```

**结果**：

**表：2017 年逐月 GMV（R$）**

| 月份 | GMV | 月份 | GMV |
|---|---|---|---|
| 1 | 120,098.27 | 7 | 492,287.30 |
| 2 | 244,959.35 | 8 | 568,245.79 |
| 3 | 368,341.32 | 9 | 621,415.91 |
| 4 | 353,842.98 | 10 | 660,179.62 |
| 5 | 503,159.19 | 11 | 1,003,862.14 |
| 6 | 429,916.61 | 12 | 742,183.79 |

12 个月合计 6,108,492.27，与 Q1 对平。

**2016 年同比：不可行**。数据起点为 2016-09-04，2016 年仅 9–12 月且严重残缺：9 月 GMV 207.86（2 单）、10 月 44,507.30（290 单）、11 月无通过有效状态过滤的记录（当月订单全部为取消/不可达）、12 月 10.90（1 单）。任何月份的同比分母都不具备可比性。

**口径**：与 Q1 同过滤、同去重键；2016 残缺性由同口径逐月分组查询实测确认，非推断。

**业务结论**：2017 年 GMV 从 1 月约 12 万爬升至 11 月约 100 万峰值（约 8.4 倍），黑五与年末旺季效应极强，12 月回落但仍为次高。平台处于渗透率快速爬坡期，月度环比比年度同比更能反映经营动能。行动含义：Q4（尤其 11 月）承接全年最大的流量与履约压力，备货、运力与客服排班应提前两个月锁定。

### Q7 2017 年首购客户的 90 天回购率

**SQL**

```sql
WITH base AS (
  SELECT cu.customer_unique_id, CAST(o.order_purchase_timestamp AS DATE) AS d
  FROM orders o
  JOIN customers cu ON cu.customer_id = o.customer_id
  WHERE o.order_status NOT IN ('canceled','unavailable','deleted','incomplete')
),
first AS (
  SELECT customer_unique_id, MIN(d) AS first_d FROM base GROUP BY 1
),
coh AS (
  SELECT f.customer_unique_id,
         MAX(CASE WHEN DATE_DIFF('day', f.first_d, b.d) BETWEEN 1 AND 90
                  THEN 1 ELSE 0 END) AS rep
  FROM first f
  JOIN base b ON b.customer_unique_id = f.customer_unique_id
  WHERE YEAR(f.first_d) = 2017
  GROUP BY f.customer_unique_id
)
SELECT COUNT(*) AS cohort, SUM(rep) AS repeat_90d,
       ROUND(100.0 * SUM(rep) / COUNT(*), 2) AS rate
FROM coh;
```

**结果**：2017 年首购客户 43,029 人，其中 579 人在首购后第 1–90 天内回购，回购率 1.35%。

**口径**：首购按全数据集（2016-09 起）中该 customer_unique_id 的首笔有效订单日期界定且落在 2017 年，排除 2016 年老客；回购窗口为首购日后第 1–90 个日历日（同日多单不计），2017 队列的 90 天窗口全部完整观测、无右删失。

**业务结论**：90 天回购率 1.35% 极低，说明首购后的黄金经营期基本未被激活，留存抓手（券包、品类交叉推荐、售后召回）缺位。对比 Q5 的年内复购 1,220 人，其中在首购后 90 天内回购的仅约 47%。行动含义：在首购后 7–30 天推送与首购品类互补的复购激励是当前 ROI 最确定的留存动作，90 天回购率可直接设为北极星指标。

### Q8 延迟分桶的订单数、占比与平均评分

**SQL**

```sql
WITH d AS (
  SELECT o.order_id,
         DATE_DIFF('day', CAST(o.order_estimated_delivery_date AS DATE),
                          CAST(o.order_delivered_customer_date AS DATE)) AS delay,
         r.review_score
  FROM orders o
  LEFT JOIN (SELECT order_id, AVG(review_score) AS review_score
             FROM reviews GROUP BY 1) r ON r.order_id = o.order_id
  WHERE YEAR(o.order_purchase_timestamp) = 2017
    AND o.order_status = 'delivered'
    AND o.order_delivered_customer_date IS NOT NULL
    AND o.order_estimated_delivery_date IS NOT NULL
),
b AS (
  SELECT *, CASE WHEN delay <= 0 THEN '1_on_time_or_early'
                 WHEN delay <= 3 THEN '2_late_1_3'
                 WHEN delay <= 7 THEN '3_late_4_7'
                 ELSE '4_late_over_7' END AS bucket
  FROM d
)
SELECT bucket, COUNT(*) AS orders,
       ROUND(100.0 * COUNT(*) / SUM(COUNT(*)) OVER (), 2) AS pct,
       ROUND(AVG(review_score), 2) AS avg_score
FROM b
GROUP BY 1
ORDER BY 1;
```

**结果**：

| 延迟桶 | 订单数 | 占比 | 平均评分 |
|---|---|---|---|
| 提前或准时（≤0 天） | 40,973 | 94.35% | 4.27 |
| 迟 1–3 天 | 703 | 1.62% | 3.24 |
| 迟 4–7 天 | 656 | 1.51% | 2.20 |
| 迟 7 天以上 | 1,094 | 2.52% | 1.76 |

**口径**：2017 年 delivered 且两日期齐全共 43,426 单（43,428 单中 2 单日期缺失被剔除），占比分母为该 43,426 单；评分先按 order_id 聚合去重再接回，本数据集中这些订单全部有评价。

**业务结论**：评分对延迟极其敏感——准时 4.27、迟 1–3 天 3.24、迟 4–7 天 2.20、迟 7 天以上 1.76，几乎每前一档掉 1 分；用户情绪拐点出现在迟第 1 天而非第 4 天。占比仅 2.5% 的"迟 7 天+"订单产生了全网最差的评价池，是对口碑杠杆最大的一段履约损耗。行动含义：物流 SLA 的价值要用评分/NPS 定价，优先压缩超长延迟尾部订单。

### Q9 2017 年 SP 与 RJ 平均评分差异的显著性

**SQL**

```sql
WITH ord AS (
  SELECT cu.customer_state AS state, AVG(r.review_score) AS score
  FROM reviews r
  JOIN orders o ON o.order_id = r.order_id
  JOIN customers cu ON cu.customer_id = o.customer_id
  WHERE YEAR(o.order_purchase_timestamp) = 2017
    AND o.order_status NOT IN ('canceled','unavailable','deleted','incomplete')
    AND cu.customer_state IN ('SP','RJ')
  GROUP BY r.order_id, cu.customer_state
)
SELECT state, COUNT(*) AS n,
       ROUND(AVG(score), 2) AS mean,
       ROUND(STDDEV(score), 2) AS sd
FROM ord
GROUP BY 1;
```

**结果**：SP 均值 4.19（sd 1.25，n = 17,424 单，原始评价 17,554 条）；RJ 均值 3.95（sd 1.45，n = 6,139 单，原始评价 6,185 条）；均值差 0.24 分。检验方法：Welch two-sample t-test（scipy.stats.ttest_ind，equal_var=False），t = 11.49，df ≈ 9,551，p ≈ 2.34e-30；稳健性校验 Mann-Whitney U 检验 p ≈ 2.39e-21。结论：差异具有高度统计显著性。

**口径**：评分先去重到订单级（每单取其评价均值），检验单位为订单；州归属用 customers.customer_state；因两州样本量与方差不等故选 Welch t，并因评分分布明显右偏（5 分堆积）追加非参数 MW 检验对冲。

**业务结论**：SP 平均评分显著高于 RJ（p 远小于 0.001），但效应量小（0.24 分，Cohen's d ≈ 0.19），且 RJ 方差更大、两极分化更重。结合 Q8，里约履约基础设施弱于圣保罗，均值差距只是表象，尾部差体验更值得关注。行动含义：不按州间均值差配资源，而应在 RJ 定位高延迟低分线路做承运商干预；统计显著不等于商业显著。

### Q10 品类广告投入回报率（ROAS）

**结论：Not Applicable（该数据集上无法计算）。**

**说明**：9 个 CSV 的全部字段中不存在任何广告投放/营销成本字段（无 ad_cost、campaign spend、marketing expense、渠道归因等，已程序化扫描全部表结构确认命中 0 个），ROAS = 广告收入 ÷ 广告花费的分母无从取得。payments 表仅有 payment_value、payment_type、payment_installments，只能构成收入侧，不能推算投放花费；用 GMV 冒充广告收入或用其他成本冒充花费都会得出伪指标，故不予采用。

**补缺条件**：需外部补充按品类（或 seller_id）粒度的广告投放费用表，以及订单到广告触点的归因字段，两者齐备后本题方可计算。

## 三、跨题综合结论

- 规模：2017 年 GMV R$ 6,108,492.27、有效订单 44,375 笔，逐月合计与全年对平；11 月为全年峰值（R$ 1,003,862.14，约为 1 月的 8.4 倍）。
- 结构：客单价右偏明显（均值 137.66 vs 中位数 84.99），Top5 品类贡献近四成 GMV，价值型品类（watches_gifts、computers_accessories）与频次型品类（bed_bath_table、sports_leisure）应分层运营。
- 留存是最大短板：年内复购率仅 2.83%，2017 首购客群 90 天回购率仅 1.35%，增长几乎完全依赖拉新。
- 履约与口碑高度绑定：94.35% 订单提前或准时（规模卖家甚至全部平均提前），但迟到 1 天评分即跌破 3.5，迟 7 天以上跌到 1.76；尾部 2.5% 的严重延迟单是口碑最大出血点。
- 区域：SP 评分显著高于 RJ（4.19 vs 3.95，Welch t p≈2.3e-30），但效应量小，重点应放在 RJ 的高延迟线路而非州际均值。
- 数据边界：2016 年数据残缺（自 2016-09-04 起），无法做完整同比；数据集无广告花费字段，ROAS 不可计算。

## 四、复现说明

- 9 个 CSV 以 DuckDB read_csv_auto 建立同名视图（orders、order_items、payments、reviews、customers、sellers、products、geolocation、product_category_name_translation），全部查询见上文。
- 日期差统一使用 DATE_DIFF('day', 起始, 结束)，日期字段先 CAST 为 DATE 再求差。
- Q9 检验由 scipy.stats.ttest_ind(equal_var=False) 与 scipy.stats.mannwhitneyu 完成，样本为订单级去重评分。
- 本报告全部数值保留 2 位小数（样本量为整数），由查询结果直接引用，未经手工改写。
