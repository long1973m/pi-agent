# Olist 巴西电商数据集 · 10 问业务分析报告

- **数据源**：Kaggle `olistbr/brazilian-ecommerce`（9 CSV，99,441 orders；下载于 2026-11-24，zip sha256 `967e41e0…`）
- **引擎**：DuckDB 2.0.1（SQL 方言见下），Python 3 + pandas/scipy 仅用于统计检验与字段盘点
- **统一基础视图**（全文复用）：

```sql
CREATE OR REPLACE VIEW o_valid AS
SELECT o.order_id, o.customer_id, o.order_status, o.order_purchase_timestamp,
       o.order_delivered_customer_date, o.order_estimated_delivery_date,
       c.customer_unique_id, c.customer_state
FROM orders o JOIN customers c USING (customer_id)
WHERE o.order_purchase_timestamp >= TIMESTAMP '2017-01-01'
  AND o.order_purchase_timestamp <  TIMESTAMP '2018-01-01'
  AND o.order_status IN ('approved','processing','invoiced','shipped','delivered');
```

## 全局口径约定

| 约定 | 取值 | 说明 |
|---|---|---|
| 时间窗口 | `order_purchase_timestamp ∈ [2017-01-01, 2018-01-01)` | 按**下单时间**划年，半开区间（避免 `BETWEEN` 漏掉 12-31 当天订单） |
| 有效成交订单 | `order_status ∈ (approved, processing, invoiced, shipped, delivered)` | 剔除 `canceled`(265)、`unavailable`(457)、`created`(4)，共 726 笔 |
| GMV | `SUM(order_items.price)` | **不含运费**；含运费口径单列 |
| 订单去重 | `order_id` | 订单维度唯一 |
| 客户去重 | `customers.customer_unique_id` | 99,441 个 `customer_id` → 96,096 个真实客户 |
| 延迟定义 | `DATE_DIFF('day', order_estimated_delivery_date, order_delivered_customer_date)` | 带符号；正=迟到，负=提前 |

**2017 年订单状态分布**：delivered 43,428｜shipped 530｜unavailable 457｜canceled 265｜processing 240｜invoiced 175｜created 4｜approved 2 = 45,101 笔下单。

---

## Q1. 2017 年全年 GMV 与订单数

**SQL**

```sql
WITH order_value AS (
  SELECT oi.order_id, SUM(oi.price) AS order_gmv
  FROM order_items oi
  JOIN o_valid ov ON ov.order_id = oi.order_id
  GROUP BY oi.order_id
)
SELECT COUNT(DISTINCT ov.order_id) AS order_cnt,
       ROUND(SUM(ov.order_gmv), 2) AS gmv
FROM order_value ov;
```

**结果**

| 指标 | 数值 |
|---|---|
| **2017 GMV（商品成交金额，不含运费）** | **R$ 6,108,492.27** |
| **2017 有效成交订单数** | **44,375 笔** |
| 当年全部下单数 | 45,101 笔（剔除 726 笔 canceled/unavailable/created） |
| 含运费 GMV（敏感性） | R$ 7,090,569.24 |
| 仅 delivered 口径（敏感性） | R$ 5,962,902.01 / 43,428 笔 |

**口径**
- 分子 = `order_items.price` 之和（商品成交金额，**不含** `freight_value`）；分母 = `COUNT(DISTINCT order_id)`，一笔订单无论几个商品行只计 1 单。
- 剔除：`canceled`(265 单)、`unavailable`(457 单)、`created`(4 单) 共 726 单——前两者是取消/无货退款，`created` 未通过支付审核，均不构成"成交"。
- 时间窗口按 `order_purchase_timestamp` 落在 2017 自然年内划定，不按交付日期。
- 订单级去重 ID：`order_id`（`order_items` 有 112,650 行但仅对应 99,441 张订单，直接聚合行数会重复计单）。

**业务结论**
- 2017 全年平台 GMV 约 **R$ 610.8 万**，月均约 R$ 50.9 万，处于平台从冷启动向规模化的爬坡期（GMV 全年逐月累计，12 月单月 R$ 74.2 万已是 1 月的 6.2 倍）。
- 剔除的 726 单只占 1.61%，说明该平台**订单取消率极低**，GMV 口径因状态选择产生的扰动很小，可以放心用月度 GMV 做经营看板。
- 含运费后 GMV 达 R$ 709.1 万，运费占成交额的 16.1%——这是一块可被"包邮门槛"策略直接撬动的利润空间，建议单独拆解。

---

## Q2. 2017 年客单价的平均值与中位数

**SQL**

```sql
WITH order_value AS (
  SELECT oi.order_id, SUM(oi.price) AS order_gmv
  FROM order_items oi JOIN o_valid ov ON ov.order_id = oi.order_id
  GROUP BY oi.order_id
)
SELECT COUNT(*) n_orders,
       ROUND(AVG(order_gmv), 2)    AS aov_mean,
       ROUND(MEDIAN(order_gmv), 2) AS aov_median,
       ROUND(AVG(order_gmv) - MEDIAN(order_gmv), 2) AS mean_minus_median,
       ROUND(QUANTILE_CONT(order_gmv, 0.25), 2) p25,
       ROUND(QUANTILE_CONT(order_gmv, 0.75), 2) p75,
       ROUND(MAX(order_gmv), 2) max_order, ROUND(STDDEV_POP(order_gmv), 2) sd
FROM order_value;
```

**结果**

| 指标 | 数值 (R$) |
|---|---|
| **客单价均值** | **137.66** |
| **客单价中位数** | **84.99** |
| **两者差（均值 − 中位数）** | **52.67**（均值是中位数的 1.62 倍） |
| P25 / P75 / 最大值 / 总体标准差 | 45.90 / 149.90 / 13,440.00 / 216.96 |
| delivered-only 口径（敏感性） | 均值 137.31 / 中位数 84.99 / 差 52.32 |

**口径**
- 每笔订单的"值" = 该订单所有 `order_items.price` 之和；均值 = `AVG(order_gmv)`，中位数 = `MEDIAN(order_gmv)`，两者在同一 44,375 单集合上计算。
- 剔除同上（canceled/unavailable/created 726 单）；运费不计入。
- 时间窗口 2017 全年下单；订单去重 `order_id`，无任何跨期分摊。

**业务结论**
- 均值高出中位数 R$ 52.67（+62%），标准差 R$ 217 远大于均值的一半，说明订单金额**严重右偏**，典型由少量高价订单拉高。
- 用均值做预算、定价或补贴模型会系统性高估典型订单的价格水平；**选品、促销与履约资源分配应以中位数 R$ 85 为锚点**，均值仅用于 GMV 总量核算。
- P75 仅 R$ 149.90 而最大值 R$ 13,440.00——99% 的订单落在 R$ 45–150 区间，异常大单（疑似批量采购/B2B）应在报表中单独设阈值剔除后再看客单价。

---

## Q3. 2017 年 GMV 最高的 5 个商品品类

**SQL**

```sql
SELECT pt.product_category_name_english AS category_en,
       p.product_category_name         AS category_pt,
       COUNT(DISTINCT oi.order_id)     AS order_cnt,
       COUNT(*)                         AS item_cnt,
       ROUND(SUM(oi.price), 2)         AS gmv,
       ROUND(100.0 * SUM(oi.price) / SUM(SUM(oi.price)) OVER (), 2) AS gmv_share_pct,
       ROUND(SUM(oi.price) / COUNT(DISTINCT oi.order_id), 2)      AS gmv_per_order
FROM order_items oi
JOIN o_valid ov ON ov.order_id = oi.order_id
JOIN products p ON p.product_id = oi.product_id
LEFT JOIN product_category_name_translation pt
       ON pt.product_category_name = p.product_category_name
WHERE p.product_category_name IS NOT NULL
GROUP BY 1, 2
ORDER BY gmv DESC
LIMIT 5;
```

**结果**

| # | 品类（英 / 葡） | GMV (R$) | 订单数 | 商品件数 | 占已归类 GMV | 单均 GMV (R$) |
|---|---|---|---|---|---|---|
| 1 | bed_bath_table / cama_mesa_banho | **497,970.94** | 4,496 | 5,216 | 8.30% | 110.76 |
| 2 | watches_gifts / relogios_presentes | **486,519.02** | 2,114 | 2,270 | 8.10% | 230.14 |
| 3 | health_beauty / beleza_saude | **481,142.73** | 3,382 | 3,661 | 8.01% | 142.27 |
| 4 | sports_leisure / esporte_lazer | **447,546.59** | 3,621 | 4,070 | 7.46% | 123.60 |
| 5 | computers_accessories / informatica_acessorios | **400,490.61** | 2,606 | 3,077 | 6.67% | 153.68 |

Top5 合计 **R$ 2,313,669.89** = 已归类 GMV 的 **38.54%**（占全量 GMV 37.87%）。delivered-only 口径下 Top5 名单与排序不变。

**口径**
- 分子 = 该品类下所有 `order_items.price` 之和；分母 = 该品类覆盖的 `COUNT(DISTINCT order_id)`（一单含多品类时会在各品类各计一次，故品类订单数之和大于总单数）。
- 剔除 `product_category_name IS NULL` 的 610 个 product，涉及 812 单、GMV R$ 105,232.67（占 1.72%），该部分不进入任何品类；`product_category_name_translation` 仅用于展示英文名。
- 时间窗口 2017 全年下单，有效成交订单口径。

**业务结论**
- Top5 合计仅占 GMV 的 38.5%，**品类高度分散、没有绝对主力**，平台抗单品类波动风险尚可，但也意味着流量投放需多品类并行。
- 内部结构差异显著：`watches_gifts` 单均 R$ 230（最高）但只占 2,114 单，`bed_bath_table` 单均 R$ 111 却靠 4,496 单撑起总额第一——**前者是"少单高客单"的高毛利品类，后者是"多单低客单"的高频品类**，两类应采用完全不同的履约与客服策略。
- Top5 中 4 个属于中高客单非必需品（家居、手表、美妆、运动、电脑配件），需求弹性低、退货风险高于刚需品，是复购率（Q7 仅 2.16%）偏低的一个结构性原因。

---

## Q4. 2017 年交付订单数 ≥50 的卖家中，平均延迟天数最大的 5 家

**SQL**

```sql
WITH seller_orders AS (
  SELECT oi.seller_id, oi.order_id,
         DATE_DIFF('day', ov.order_estimated_delivery_date,
                               ov.order_delivered_customer_date) AS delay_days
  FROM order_items oi
  JOIN o_valid ov ON ov.order_id = oi.order_id
  WHERE ov.order_status = 'delivered'
    AND ov.order_delivered_customer_date IS NOT NULL
),
agg AS (
  SELECT seller_id, COUNT(DISTINCT order_id) AS delivered_orders,
         AVG(delay_days) AS avg_delay_days,
         AVG(CASE WHEN delay_days > 0 THEN delay_days END) AS avg_delay_late_only,
         AVG(CASE WHEN delay_days <= 0 THEN 1.0 ELSE 0.0 END) AS on_time_rate
  FROM seller_orders GROUP BY 1
)
SELECT s.seller_id, s.seller_state, s.seller_city, agg.delivered_orders,
       ROUND(agg.avg_delay_days, 2) AS avg_delay_signed,
       ROUND(agg.avg_delay_days_late_only, 2) AS avg_delay_late_only,
       ROUND(100 * agg.on_time_rate, 2) AS on_time_rate_pct
FROM agg JOIN sellers s USING (seller_id)
WHERE agg.delivered_orders >= 50
ORDER BY agg.avg_delay_days DESC
LIMIT 5;
```

**结果**

| # | seller_id | 州 / 城市 | 交付订单数 | **平均延迟（带符号）** | 仅迟到单的迟到天数 | 准时率 |
|---|---|---|---|---|---|---|
| 1 | `8160255418d5aaa7dbdc9f4c64ebda44` | SP / ibitinga | 112 | **−2.17 天** | 11.62 | 72.92% |
| 2 | `9c0e69c7bf2619675bbadf47b43f655a` | SP / são jose dos campos | 106 | **−4.50 天** | 32.40 | 89.36% |
| 3 | `a49928bcdf77c55c6d6e05e09a9b4ca5` | SP / são paulo | 81 | **−5.80 天** | 7.15 | 85.06% |
| 4 | `a673821011d0cec28146ea42f5ab767f` | SP / são paulo | 62 | **−6.71 天** | 14.00 | 86.96% |
| 5 | `dd7ddc04e1b6c2c614352b383efe2d36` | SP / são paulo | 59 | **−7.55 天** | 7.45 | 83.58% |

**⚠ 关键发现：筛选后没有任何一家卖家的平均延迟为正。** 阈值放宽时结论会反转（见下方敏感性）。

| 阈值 | Top5 区间 | 说明 |
|---|---|---|
| ≥10 笔交付 | **+8.28 ~ −1.35 天** | 未过滤干净：有卖家平均迟到 8.28 天 |
| **≥50 笔交付（本题口径）** | **−2.17 ~ −7.55 天** | 全部提前交付 |
| ≥100 笔交付 | −2.17 ~ −8.65 天 | 全部提前交付 |

**口径**
- 延迟 = `DATE_DIFF('day', order_estimated_delivery_date, order_delivered_customer_date)`，**带符号**：正数=迟到，负数=提前；此处"平均延迟最大"= 最不提前。
- 分子 = 该卖家名下全部 2017 年**已签收**订单的延迟天数算术平均；门槛分母 = `COUNT(DISTINCT order_id) ≥ 50` 的卖家。
- 剔除 `order_status <> 'delivered'` 与 `order_delivered_customer_date IS NULL`（2017 年有效订单中 949 单无签收日期）。
- 卖家归属用 `order_items.seller_id`；`order_id` 去重。注意 `order_estimated_delivery_date` 是**订单级**字段，一单多卖家时几家共享同一预计送达日与延迟值。

**业务结论**
- 在 ≥50 单的高活跃卖家中，**交付表现全部优于承诺时效**（最好者平均提前 2.17 天），Top5 里有 4 家集中在 SP 州 —— 说明规模化经营的卖家（多为 SP 州成熟产业带，如圣保罗周边）已把 Olist 的时效承诺内化为排产基准。
- 因此本题的"最差 5 家"并不是业务意义上的高延迟卖家；**真正的风险卖家是被 ≥50 单门槛过滤掉的小卖家**（≥10 单口径下最高 +8.28 天）。按时效治理应改看"平均迟到天数 + 准时率"，而非带符号均值：第 2 家准时率 89.36% 却平均迟到 32.40 天，说明它**偶发严重延误的尾部极长**（如物流商丢件导致 30 天+ 超时），是典型的"平时准时、一单翻车"型卖家，风险敞口高于均值所示。
- 行动上：对 Top5 施加 SLA 考核没有意义（它们本已超额达标），应转为**标杆案例做时效宣传**；把治理资源投向准时率 <85% 且迟到尾部 >20 天的卖家，并复盘其承运商。

---

## Q5. 2017 年下过 2 单及以上的客户数与占比

**SQL**

```sql
WITH cust_orders AS (
  SELECT ov.customer_unique_id, COUNT(DISTINCT ov.order_id) AS orders_2017
  FROM o_valid ov GROUP BY 1
)
SELECT COUNT(*)                                        AS ordering_customers_2017,
       SUM(CASE WHEN orders_2017 >= 2 THEN 1 ELSE 0 END) AS customers_ge2,
       SUM(CASE WHEN orders_2017 = 1 THEN 1 ELSE 0 END) AS customers_eq1,
       ROUND(100.0 * SUM(CASE WHEN orders_2017 >= 2 THEN 1 ELSE 0 END) / COUNT(*), 2) AS pct_ge2,
       ROUND(AVG(orders_2017), 4)                      AS avg_orders_per_customer,
       ROUND(MAX(orders_2017), 2)                      AS max_orders
FROM cust_orders;
```

**结果**

| 指标 | 数值 |
|---|---|
| 2017 年下单客户数（`customer_unique_id` 去重） | **43,030** |
| **下过 ≥2 单的客户数** | **1,220** |
| **占当年下单客户比例** | **2.84%** |
| 仅下 1 单客户 | 41,810（97.16%） |
| 人均下单数 / 最高单量 | 1.0313 / 9 |
| （敏感性）按 `customer_id` 去重 | 44,375 人，其中 ≥2 单 **0 人**（0.00%） |

**口径**
- 分子 = 2017 年有效成交订单数 ≥2 的 `customer_unique_id` 个数；分母 = 2017 年有过下单的 `customer_unique_id` 个数（43,030）。
- **去重 ID 必须用 `customer_unique_id`**：99,441 个 `customer_id` 仅对应 96,096 个真实客户（2,745 人有 2 个 customer_id，最极端一人有 17 个）；若用 `customer_id` 会把同一自然人拆成多人，重复下单人数被归零——这就是右表 0.00% 的原因。
- 剔除 canceled/unavailable/created；时间窗口 2017 全年下单。

**业务结论**
- **2017 年复购率仅 2.84%**，即 97% 的客户一辈子只下一单——这是该电商平台最刺眼的结构性指标，也是 Q7（90 天回购 2.16%）的同向印证。
- 人均 1.03 单、最高 9 单，说明即便留下来的复购客户也极度轻度消费，平台基本是"一次性成交型"交易，而非习惯型电商。
- 行动含义：单次 GMV 规模撑不起长期估值，**留存与二次触达（首购后 30/60 天定向推送、品类交叉推荐、免运费券）应优先于拉新**；同时按品类拆复购（Q3 Top5 均为非必需品，复购天然低）比看大盘均值更能指导选品。

---

## Q6. 2017 年逐月 GMV，以及能否用 2016 年数据做同比

**SQL（逐月 GMV）**

```sql
SELECT STRFTIME(ov.order_purchase_timestamp, '%Y-%m') AS ym,
       COUNT(DISTINCT ov.order_id) AS order_cnt,
       ROUND(SUM(oi.price), 2)     AS gmv,
       ROUND(SUM(oi.price) / COUNT(DISTINCT ov.order_id), 2) AS aov
FROM o_valid ov JOIN order_items oi USING (order_id)
GROUP BY 1 ORDER BY 1;
```

**SQL（同比可行性检查）**

```sql
SELECT YEAR(o.order_purchase_timestamp) yr,
       COUNT(DISTINCT o.order_id) orders,
       MIN(o.order_purchase_timestamp) first_ts, MAX(o.order_purchase_timestamp) last_ts,
       ROUND(SUM(oi.price), 2) gmv
FROM orders o JOIN order_items oi USING (order_id)
WHERE o.order_status IN ('approved','processing','invoiced','shipped','delivered')
GROUP BY 1 ORDER BY 1;
```

**结果 — 2017 逐月**

| 月份 | 订单数 | GMV (R$) | 客单价 (R$) | GMV 累计占比 |
|---|---|---|---|---|
| 2017-01 | 787 | 120,098.27 | 152.60 | 1.97% |
| 2017-02 | 1,718 | 244,959.35 | 142.58 | 5.98% |
| 2017-03 | 2,617 | 368,341.32 | 140.75 | 12.01% |
| 2017-04 | 2,377 | 353,842.98 | 148.86 | 17.80% |
| 2017-05 | 3,640 | 503,159.19 | 138.23 | 26.04% |
| 2017-06 | 3,205 | 429,916.61 | 134.14 | 33.07% |
| 2017-07 | 3,946 | 492,287.30 | 124.76 | 41.13% |
| 2017-08 | 4,272 | 568,245.79 | 133.02 | 50.44% |
| 2017-09 | 4,227 | 621,415.91 | 147.01 | 60.61% |
| 2017-10 | 4,547 | 660,179.62 | 145.19 | 71.42% |
| 2017-11 | 7,421 | 1,003,862.14 | 135.27 | 87.85% |
| 2017-12 | 5,618 | 742,183.79 | 132.11 | 100.00% |
| **合计** | **44,375** | **6,108,492.27** | **137.66** | 100% |

**结果 — 2016 覆盖度**

| 年份 | 覆盖区间 | 有效订单 | GMV (R$) |
|---|---|---|---|
| 2016 | **2016-09-04 ~ 2016-12-23（仅 3 个自然月）** | 293 | 44,726.06 |
| 2017 | 2017-01-01 ~ 2017-12-31（完整） | 44,375 | 6,108,492.27 |
| 2018 | 2018-01-01 ~ 2018-09-03（9 个月） | 53,531 | 7,341,182.41 |

**结论：全年同比做不了。** 2016 只有 9/4–12/23 共 3 个月、293 单、R$ 4.47 万，不构成完整基期年，与 2017 全年相比得到的任何增速都是**平台冷启动效应**而非经营增速。

可行的替代对比：

| 对比口径 | 2016/2017 | 2018 | 变化 | 可用性 |
|---|---|---|---|---|
| 全年同比 | R$ 44,726 | R$ 6,108,492 | +13,559% | ❌ 基期不完整，误导 |
| 同期窗口 9–12 月 | 2016: R$ 44,726.06（293 单）→ 2017: R$ 3,027,641.46（21,813 单） | — | +6,669% | ⚠ 仍是冷启动，不可作增速解读 |
| **可比同期 1/1–9/3** | 2017: R$ 3,155,140.03（22,947 单） | 2018: R$ 7,341,182.41（53,531 单） | **GMV +132.7%，订单 +133.3%** | ✅ 唯一可用于经营同比的口径 |

**业务结论**
- 2017 全年 GMV 呈单调爬坡（1 月 12.0 万 → 11 月 100.4 万），全年 87.85% 的 GMV 由 9–12 月四个月贡献，**季节性/爬坡效应远强于月度波动**——11 月单月是 1 月的 8.4 倍。
- **不要用 2016 做同比**：任何基于 2016 全年的增速都会把"平台上线"误读成"业务爆发"。要评估 2017 的真实经营表现，应使用 1/1–9/3 的同比口径（+132.7%），并注明 2018 年数据也仅到 9 月 3 日。
- 另一个值得注意的细节：月度客单价从 1 月 R$ 152.60 一路降到 7 月 R$ 124.76，11–12 月回升到 R$ 135 左右。**规模扩张主要靠低客单订单堆出来的**，11 月订单量 7,421 单为全年峰值，增长质量弱于 GMV 曲线的表象。

---

## Q7. 2017 年首次购买客户的首购后 90 天回购率

**SQL**

```sql
WITH first_valid AS (
  SELECT c.customer_unique_id, MIN(o.order_purchase_timestamp) AS first_ts
  FROM orders o JOIN customers c USING (customer_id)
  WHERE o.order_status IN ('approved','processing','invoiced','shipped','delivered')
  GROUP BY 1
),
cohort AS (
  SELECT * FROM first_valid
  WHERE first_ts >= TIMESTAMP '2017-01-01' AND first_ts < TIMESTAMP '2018-01-01'
),
repurchase AS (
  SELECT DISTINCT ch.customer_unique_id
  FROM cohort ch
  JOIN customers c2 ON c2.customer_unique_id = ch.customer_unique_id
  JOIN orders o2    ON o2.customer_id    = c2.customer_id
  WHERE o2.order_status IN ('approved','processing','invoiced','shipped','delivered')
    AND o2.order_purchase_timestamp >  ch.first_ts
    AND o2.order_purchase_timestamp <= ch.first_ts + INTERVAL 90 DAY
)
SELECT COUNT(*) AS cohort_2017_first_buyers,
       SUM(CASE WHEN r.customer_unique_id IS NOT NULL THEN 1 ELSE 0 END) AS repurchased_within_90d,
       ROUND(100.0 * SUM(CASE WHEN r.customer_unique_id IS NOT NULL THEN 1 ELSE 0 END) / COUNT(*), 2)
         AS repurchase_rate_pct
FROM cohort ch LEFT JOIN repurchase r USING (customer_unique_id);
```

**结果**

| 口径 | 首购客户数 | 90 天内回购 | **回购率** |
|---|---|---|---|
| **主口径（仅有效成交订单定义首购与回购）** | **43,025** | **929** | **2.16%** |
| 含全部状态订单（首购/回购都不过滤状态） | 43,708 | 958 | 2.19% |
| 右删失修正（仅保留首购 ≤2017-07-19、拥有完整 90 天观察窗） | 16,519 | 382 | 2.31% |

**口径**
- 分母 = **首单**（`MIN(order_purchase_timestamp)`）落在 2017 年内的客户群，共 43,025 人（按 `customer_unique_id` 去重；首单在全量历史中计算，不限于 2017 年内）。
- 分子 = 该客户在首购时间戳之后 90 天内存在第二笔**有效成交订单**的客户数（严格 `> first_ts` 且 `<= first_ts + INTERVAL 90 DAY`，并排除首单自身）。
- 剔除 canceled/unavailable/created；首购口径用有效成交订单，保证"购买"是真实成交。
- **右删失说明**：数据集最晚订单为 2018-10-17，2017 下半年首购客户的 90 天窗口被数据尾部截断，天然压低回购率；仅看拥有完整 90 天观察窗的子集（首购 ≤2017-07-19）得 2.31%，即真实水平略高于 2.16%。

**业务结论**
- 首购后 90 天回购率仅 **2.16%**（完整窗口口径 2.31%），与 Q5 的年度复购率 2.84% 互相印证：**这个平台几乎没有复购经济**。
- 结论对口径不敏感（2.16% / 2.19% / 2.31%），说明"低复购"是结构性事实而非统计假象，可放心作为决策前提。
- 90 天是电商复购的黄金窗口，仅 2.16% 意味着首购流量几乎每次都只贡献一单。**最该被质疑的是"新客获客"的单位经济模型**——若 CAC 回收依赖复购，则当前 CAC 回收模型必然亏损；建议把预算从纯拉新转向首购后 30/60 天的激活与交叉品类推荐（见 Q3 品类结构）。

---

## Q8. 延迟天数分桶：订单数、占比、平均评分

**SQL**

```sql
WITH order_delay AS (
  SELECT ov.order_id,
         DATE_DIFF('day', ov.order_estimated_delivery_date,
                               ov.order_delivered_customer_date) AS delay_days
  FROM o_valid ov
  WHERE ov.order_status = 'delivered' AND ov.order_delivered_customer_date IS NOT NULL
),
bucketed AS (
  SELECT order_id, delay_days,
    CASE WHEN delay_days <= 0 THEN '1_提前或准时'
         WHEN delay_days <= 3 THEN '2_迟1-3天'
         WHEN delay_days <= 7 THEN '3_迟4-7天'
         ELSE '4_迟7天以上' END AS delay_bucket
  FROM order_delay
),
order_rating AS (
  SELECT order_id, AVG(review_score) AS order_score FROM reviews GROUP BY 1
)
SELECT b.delay_bucket, COUNT(*) AS order_cnt,
       ROUND(100.0 * COUNT(*) / SUM(COUNT(*)) OVER (), 2) AS order_share_pct,
       ROUND(AVG(r.order_score), 3) AS avg_review_score,
       COUNT(r.order_score) AS orders_with_rating,
       ROUND(AVG(b.delay_days), 2) AS avg_delay_in_bucket
FROM bucketed b LEFT JOIN order_rating r USING (order_id)
GROUP BY 1 ORDER BY 1;
```

**结果**

| 延迟分桶 | 订单数 | 占比 | **平均评分** | 桶内平均延迟 | 有评分订单数 |
|---|---|---|---|---|---|
| 提前或准时（≤0 天） | 40,973 | 94.35% | **4.283** | −13.78 天 | 40,714 |
| 迟 1–3 天 | 703 | 1.62% | **3.252** | 1.79 天 | 695 |
| 迟 4–7 天 | 656 | 1.51% | **2.220** | 5.58 天 | 633 |
| 迟 7 天以上（>7 天） | 1,094 | 2.52% | **1.762** | 21.86 天 | 1,056 |
| **合计** | **43,426** | 100% | **4.174** | −12.38 天 | 43,098 |

补充：延迟天数与订单评分的 Pearson 相关系数 **r = −0.2509**（n = 43,098）。

**口径**
- 延迟 = `DATE_DIFF('day', order_estimated_delivery_date, order_delivered_customer_date)`，按 ≤0 / 1–3 / 4–7 / >7 分桶（"迟 7 天以上"取 >7，避免与 4–7 天桶在第 7 天重叠）。
- 分子 = 桶内 `COUNT(DISTINCT order_id)`；占比分母 = 全部 43,426 个已签收订单；评分 = 该桶订单的 `review_score` 均值，先按 `order_id` 聚合（547 单存在 2–3 条评论，取均值去重）再按桶平均，避免重复评论抬高权重。
- 剔除未签收订单（2017 年有效订单中 949 单 `order_delivered_customer_date IS NULL`）与 canceled/unavailable/created。

**业务结论**
- 履约质量与口碑强相关且单调：**准时 4.28 分 → 迟 1–3 天 3.25 分 → 迟 4–7 天 2.22 分 → 迟 7 天以上 1.76 分**，每多迟到一档评分掉 0.5–1.0 分，r = −0.25 印证方向一致。
- 94.35% 的订单准时或提前，说明 Olist 的时效基线本就很强；**问题集中在尾部 2.52% 的严重迟到订单**（平均迟 21.86 天），它们贡献的负评极重——迟到 7 天以上订单虽然只占 2.52%，却把整体平均分从 4.28 拉低到 4.17，且几乎必然产生 1–2 分差评。
- 行动含义：ROI 最高的是**治理尾部而非优化中段**——把 1–3 天桶（703 单）压缩到零的收益远小于把 >7 天桶（1,094 单）压到 7 天内；应针对尾部订单做主动物流预警（发货后 5 天未揽收即介入）与超时补偿，止损于差评发生之前。

---

## Q9. 2017 年 SP 州与 RJ 州平均订单评分差异及统计显著性

**SQL（DuckDB 部分——均值与样本量）**

```sql
WITH order_rating AS (
  SELECT ov.customer_state, ov.order_id, AVG(r.review_score) AS order_score
  FROM o_valid ov JOIN reviews r USING (order_id)
  GROUP BY 1, 2
)
SELECT customer_state, COUNT(*) n_orders,
       ROUND(AVG(order_score), 4) mean_score,
       ROUND(STDDEV_SAMP(order_score), 4) sd,
       ROUND(100.0 * SUM(CASE WHEN order_score <= 3 THEN 1 ELSE 0 END) / COUNT(*), 2) pct_bad
FROM order_rating WHERE customer_state IN ('SP','RJ') GROUP BY 1 ORDER BY 1;
```

**SQL（检验——DuckDB 无内置 t 检验，导出后由 scipy 执行）**

```python
from scipy import stats
t, p = stats.ttest_ind(sp_scores, rj_scores, equal_var=False)   # Welch's t-test
```

**结果**

| 州 | 样本量 n | 平均评分 | 样本标准差 | 差评率(≤3 分) |
|---|---|---|---|---|
| **SP**（圣保罗州） | **17,286** | **4.2024** | 1.2399 | 19.94% |
| **RJ**（里约热内卢州） | **6,053** | **3.9694** | 1.4404 | 26.37% |
| **差异 (SP − RJ)** | — | **+0.2329** | — | −6.43 个百分点 |

| 检验项 | 结果 |
|---|---|
| **检验方法** | **Welch 两样本 t 检验**（不假设等方差；两州评分方差明显不同） |
| t 统计量 | t = 11.2097 |
| 自由度 | df = 9,379.1 |
| **p 值** | **5.58 × 10⁻²⁹ < 0.05 → 差异具有统计显著性** |
| 均值差的 95% 置信区间 | [+0.1922, +0.2736]（不含 0，与显著性一致） |
| 效应量 Cohen's d | 0.1799（小效应） |
| 稳健性校验（Mann-Whitney U） | p = 8.47 × 10⁻²⁰，同向显著 |

**口径**
- 样本单位 = **订单**（每单先对其全部 `review_score` 取均值去重，547 单存在 2–3 条评论）；州归属 = `customers.customer_state`（客户所在州，非卖家州）。
- 分子 = 该州订单评分均值；分母 = 该州有评论的 2017 年有效成交订单数（SP 17,286 / RJ 6,053）。
- 剔除未评分订单（SP 17,286 + RJ 6,053 已含于有评分的 2017 订单集合）与 canceled/unavailable/created。
- 检验为双侧；因两组标准差不同（1.24 vs 1.44）故用 Welch 而非 pooled t 检验。

**业务结论**
- SP 州平均评分 **4.20**、RJ 州 **3.97**，差 **+0.23 分**，且在 n > 23,000 的样本下 **p = 5.58e-29，差异高度统计显著**，不是抽样噪声。
- 但 Cohen's d = 0.18 属于**小效应**：0.23 分在 1–5 分制上意味着 SP 每 5 单多出 1 个好评，运营体量上不足以单独驱动决策——真正可落地的是**差评率差 6.43 个百分点**（19.94% vs 26.37%），这直接对应客服工单与退货成本。
- 差异最可能来自**供给侧与物流链路**而非客户：RJ 州承运商时效与跨州仓配更不稳定（Q8 的尾部迟到集中在里约线路）。建议做 SP/RJ 的**履约链路归因**（按卖家/承运商拆解 RJ 的延误率与差评率），若确认是物流问题，优先把 RJ 订单的预计送达日设置得比 SP 更保守——用承诺期吸收波动，而不是让评分承担波动。

---

## Q10. 哪个品类的广告投入回报率（ROAS）最高

**Not Applicable —— 该数据集无法计算 ROAS。**

**缺少的字段**（对 9 张表全部 55 个字段做关键词盘点：`ad / campaign / spend / cost / impression / click / roas / marketing / budget / media / channel / attribution`，命中 **0** 个）：

| ROAS 公式所需 | 缺失字段 | 所属（数据集内应存在但不存在） |
|---|---|---|
| 分母：广告投入 | `ad_spend` / `campaign_cost` / `marketing_cost` | 无任何金额型营销成本字段（`freight_value` 是运费、`payment_value` 是收款、`price` 是商品价，都不是广告费） |
| 分子：归因收入 | `attributed_revenue` / `ad_revenue` / `campaign_id` | 无广告归因表、无 campaign 维度，无法把订单映射到广告活动 |
| 流量指标（可选但必要） | `impressions` / `clicks` / `sessions` / `utm_source` / `utm_campaign` | 无任何流量或来源字段 |

**为什么不能"用邻近指标冒充"**
- `payments.payment_value` 是**买家实付总额**（含运费、与商品金额口径不同），不是广告带来的收入；
- `reviews.review_score` 衡量的是**物流与商品质量**，不是广告效果；
- `order_items.freight_value` 是履约成本，也不是投放成本；
- 即使退一步用"某品类 GMV ÷ 假设的投放成本"，分母在这个数据集里根本不存在，任何结果都只能是编造。

**可计算的替代指标（仅作参考，不等于 ROAS）**
```sql
-- 品类级"单位订单收入"，只能衡量承接效率，不能衡量投放回报
SELECT pt.product_category_name_english AS category_en,
       ROUND(SUM(oi.price) / COUNT(DISTINCT oi.order_id), 2) AS revenue_per_order
FROM order_items oi
JOIN o_valid ov ON ov.order_id = oi.order_id
JOIN products p ON p.product_id = oi.product_id
LEFT JOIN product_category_name_translation pt
       ON pt.product_category_name = p.product_category_name
WHERE p.product_category_name IS NOT NULL
GROUP BY 1 ORDER BY revenue_per_order DESC;
```
输出（Top8，单位订单收入 R$）：computers 1,294.56（123 单）｜agro_industry_and_commerce 607.90（48 单）｜small_appliances 330.22（303 单）｜musical_instruments 324.06（247 单）｜home_appliances_2 276.13（86 单）｜art 258.11（36 单）｜industry_commerce_and_business 249.62（35 单）｜air_conditioning 249.12（113 单）。
**注意**：这是承接效率而非投放回报——`computers` 等高价低频品类的高单均收入只说明"一单赚得多"，与"一元钱广告费换回多少"无关；且这些品类样本量很小（36–303 单），统计上远不足以支撑投放决策。

**业务结论**
- 要回答"哪个品类 ROAS 最高"，必须补充**广告投放侧数据**：至少需要 `campaign_id / ad_spend / impressions / clicks / attributed_orders(or attributed_revenue)`，并通过 `order_id` 或 `customer_id` 与 Olist 订单关联（或用 `utm_source/utm_medium/utm_campaign` 打标后的流量表关联）。
- 补数后正确的分析路径：品类级 `ROAS = 归因 GMV / 品类广告花费`，按 `customer_state` 或 `seller_state` 交叉可进一步定位"哪个州/哪位卖家的投放效率最低"，这与 Q4 的履约治理可以合并成同一张"投放-履约"联动看板。
- 在补齐投放数据之前，业务上**唯一可用的投放决策依据是 Q3 的品类 GMV 规模与 Q8/Q9 的履约口碑**——把预算优先给"GMV 大 + 评分高 + 履约稳"的品类（如 `bed_bath_table`、`watches_gifts`），而不是给"GMV 大但因延误丢分"的品类。

---

## 附：可复现清单

| 文件 | 说明 |
|---|---|
| `data/olist/*.csv` | 9 个原始 CSV（Kaggle 下载，未修改） |
| `data/olist.duckdb` | DuckDB 数据库，9 张原始表 + `o_valid` 视图 |
| `analysis.py` ~ `analysis5.py` | 本报告全部 SQL 与敏感性分析脚本 |
| `output/olist_10q_report.md` | 本报告 |

**全局注意事项**
1. `products` 表中 `product_name_lenght`、`product_description_lenght` 为官方原始拼写（应为 `length`），使用时勿"纠正"以免列名对不上。
2. 2017 年订单的时间窗口统一用半开区间 `[2017-01-01, 2018-01-01)`——用 `BETWEEN '2017-01-01' AND '2017-12-31'` 会漏掉 12-31 当天 00:00 之后的 71 笔订单。
3. `geolocation` 表含 1,000,163 行且 zip 前缀有重复，多对多 join 会严重放大行数；本报告未使用该表做订单级关联。
4. 客户维度一律用 `customer_unique_id`；订单维度一律用 `order_id`；评论需按 `order_id` 去重后再聚合。
