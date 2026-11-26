# Olist 巴西电商数据分析

数据源为 Olist Brazilian E-Commerce Public Dataset 的 9 个 CSV。本文将“有效订单”定义为 `order_status NOT IN ('canceled','unavailable')`；GMV 仅计 `order_items.price`，不含 freight。2017 时间窗口统一为 `2017-01-01`（含）至 `2018-01-01`（不含）。订单级指标使用 `order_id` 去重，客户复购使用 `customer_unique_id`。

> 说明：为避免原始 CSV 日期被错误自动解析，执行下列 SQL 前，建议将日期字段按 `DD-MM-YY HH:MM` 解析为 typed views，例如 `orders_t`、`order_items_t`、`reviews_t`；这些 views 的建表 SQL 见附录。

## Q1. 2017 年 GMV 与订单数

### 1. SQL

```sql
WITH valid_orders AS (
    SELECT order_id
    FROM orders_t
    WHERE order_purchase_timestamp >= TIMESTAMP '2017-01-01 00:00:00'
      AND order_purchase_timestamp <  TIMESTAMP '2018-01-01 00:00:00'
      AND order_status NOT IN ('canceled', 'unavailable')
)
SELECT
    ROUND(SUM(oi.price), 2) AS gmv,
    COUNT(DISTINCT vo.order_id) AS order_count
FROM valid_orders vo
JOIN order_items_t oi USING (order_id);
```

### 2. 结果

GMV 为 **6,108,492.27 BRL**，订单数为 **44,375 笔**。

### 3. 口径

分子是 2017 年有效订单的商品行 `price` 之和，不含 `freight_value`；分母/订单数是有效订单的 `COUNT(DISTINCT order_id)`。剔除 `canceled` 与 `unavailable`，按 `order_purchase_timestamp` 划定 2017 年窗口。订单使用 `order_id` 去重。

### 4. 业务结论

2017 年平台商品成交规模约 610.85 万 BRL。GMV 统计不含运费，因此更适合衡量商品销售规模，而不是消费者最终支付额。后续若评估利润或履约效率，应把 freight、支付和履约成本另行纳入。

## Q2. 2017 年客单价平均值、中位数与差额

### 1. SQL

```sql
WITH order_value AS (
    SELECT
        o.order_id,
        SUM(oi.price) AS order_gmv
    FROM orders_t o
    JOIN order_items_t oi USING (order_id)
    WHERE o.order_purchase_timestamp >= TIMESTAMP '2017-01-01 00:00:00'
      AND o.order_purchase_timestamp <  TIMESTAMP '2018-01-01 00:00:00'
      AND o.order_status NOT IN ('canceled', 'unavailable')
    GROUP BY o.order_id
)
SELECT
    ROUND(AVG(order_gmv), 2) AS avg_aov,
    ROUND(MEDIAN(order_gmv), 2) AS median_aov,
    ROUND(AVG(order_gmv) - MEDIAN(order_gmv), 2) AS avg_minus_median
FROM order_value;
```

### 2. 结果

平均客单价为 **137.66 BRL**，中位数为 **84.99 BRL**，平均值比中位数高 **52.67 BRL**。

### 3. 口径

先按 `order_id` 汇总订单内商品 `price`，再对订单 GMV 求平均和中位数。剔除 `canceled` 与 `unavailable`，仅使用 2017 年下单订单。没有把一个订单中的多个商品行当成多个订单。

### 4. 业务结论

平均值明显高于中位数，说明订单金额分布右偏，少量高金额订单抬高了平均客单价。运营评估不应只看平均值，应同时监控中位数和高价值订单占比。若要提升普遍客单价，可优先测试捆绑销售、满减门槛和加购推荐。

## Q3. 2017 年 GMV 最高的 5 个商品品类

### 1. SQL

```sql
WITH valid_orders AS (
    SELECT order_id
    FROM orders_t
    WHERE order_purchase_timestamp >= TIMESTAMP '2017-01-01 00:00:00'
      AND order_purchase_timestamp <  TIMESTAMP '2018-01-01 00:00:00'
      AND order_status NOT IN ('canceled', 'unavailable')
)
SELECT
    COALESCE(t.product_category_name_english, p.product_category_name, 'Unknown') AS category,
    ROUND(SUM(oi.price), 2) AS gmv,
    COUNT(DISTINCT vo.order_id) AS order_count
FROM valid_orders vo
JOIN order_items_t oi USING (order_id)
JOIN products_t p USING (product_id)
LEFT JOIN translation_t t USING (product_category_name)
GROUP BY 1
ORDER BY gmv DESC
LIMIT 5;
```

### 2. 结果

| 排名 | 品类 | GMV（BRL） | 订单数 |
|---:|---|---:|---:|
| 1 | bed_bath_table | 497,970.94 | 4,496 |
| 2 | watches_gifts | 486,519.02 | 2,114 |
| 3 | health_beauty | 481,142.73 | 3,382 |
| 4 | sports_leisure | 447,546.59 | 3,621 |
| 5 | computers_accessories | 400,490.61 | 2,606 |

### 3. 口径

分子是品类下有效订单商品行的 `price` 之和；订单数是该品类涉及的 `COUNT(DISTINCT order_id)`。剔除取消和不可用订单，使用 2017 下单时间窗口。品类优先使用 `product_category_name_english`，翻译缺失时回退到原始葡萄牙语品类名。

### 4. 业务结论

bed_bath_table 以较高订单量贡献最高 GMV；watches_gifts 订单数较少但 GMV 接近第一，暗示其订单价值更高。平台可对前五品类优先配置库存、搜索曝光和大促资源。对 watches_gifts 应同时关注高客单价带来的退货和履约风险。

## Q4. 2017 年交付订单数至少 50 的卖家中，平均延迟天数最大的 5 家

### 1. SQL

```sql
WITH seller_orders AS (
    SELECT
        oi.seller_id,
        o.order_id,
        DATE_DIFF(
            'day',
            CAST(o.order_estimated_delivery_date AS DATE),
            CAST(o.order_delivered_customer_date AS DATE)
        ) AS delay_days
    FROM orders_t o
    JOIN order_items_t oi USING (order_id)
    WHERE o.order_purchase_timestamp >= TIMESTAMP '2017-01-01 00:00:00'
      AND o.order_purchase_timestamp <  TIMESTAMP '2018-01-01 00:00:00'
      AND o.order_status = 'delivered'
      AND o.order_estimated_delivery_date IS NOT NULL
      AND o.order_delivered_customer_date IS NOT NULL
    GROUP BY oi.seller_id, o.order_id,
             o.order_estimated_delivery_date, o.order_delivered_customer_date
), eligible AS (
    SELECT seller_id, COUNT(*) AS delivered_orders, AVG(delay_days) AS avg_delay
    FROM seller_orders
    GROUP BY seller_id
    HAVING COUNT(*) >= 50
)
SELECT
    e.seller_id,
    s.seller_city,
    s.seller_state,
    e.delivered_orders,
    ROUND(e.avg_delay, 2) AS avg_delay_days
FROM eligible e
JOIN sellers_t s USING (seller_id)
ORDER BY avg_delay_days DESC, seller_id
LIMIT 5;
```

### 2. 结果

数据集没有卖家名称字段，以下用 `seller_id + 城市/州` 标识卖家。延迟定义为“签收日 − 预计送达日”，所以负数表示提前送达。

| 排名 | seller_id | 城市/州 | 交付订单数 | 平均延迟天数 |
|---:|---|---|---:|---:|
| 1 | 8160255418d5aaa7dbdc9f4c64ebda44 | ibitinga / SP | 112 | -2.94 |
| 2 | 9c0e69c7bf2619675bbadf47b43f655a | sao jose dos campos / SP | 106 | -4.83 |
| 3 | a49928bcdf77c55c6d6e05e09a9b4ca5 | sao paulo / SP | 81 | -5.79 |
| 4 | a673821011d0cec28146ea42f5ab767f | sao paulo / SP | 62 | -6.68 |
| 5 | 712e6ed8aa4aa1fa65dab41fed5737e4 | videira / SC | 51 | -6.82 |

### 3. 口径

分子是卖家关联交付订单的 `delay_days` 平均值，`delay_days = DATE_DIFF('day', 预计日, 签收日)`；筛选分母为该卖家至少 50 个交付订单。仅纳入 2017 下单、`order_status='delivered'` 且两日期非空的订单。多商品/多卖家订单按 `seller_id + order_id` 去重。

### 4. 业务结论

在满足至少 50 单的卖家中，前五名并不是“延迟最多”，而是平均提前最多；最大值仍为 -2.94 天。说明 2017 年大体量卖家的交付表现总体早于承诺日期。供应商管理不应只惩罚迟到，也可把稳定提前交付作为服务等级和流量分配信号。

## Q5. 2017 年下过至少 2 单的客户数及占比

### 1. SQL

```sql
WITH customer_orders AS (
    SELECT
        c.customer_unique_id,
        COUNT(DISTINCT o.order_id) AS order_count
    FROM orders_t o
    JOIN customers_t c USING (customer_id)
    WHERE o.order_purchase_timestamp >= TIMESTAMP '2017-01-01 00:00:00'
      AND o.order_purchase_timestamp <  TIMESTAMP '2018-01-01 00:00:00'
      AND o.order_status NOT IN ('canceled', 'unavailable')
    GROUP BY c.customer_unique_id
)
SELECT
    SUM(CASE WHEN order_count >= 2 THEN 1 ELSE 0 END) AS repeat_customers,
    COUNT(*) AS ordering_customers,
    ROUND(
        100.0 * SUM(CASE WHEN order_count >= 2 THEN 1 ELSE 0 END) / COUNT(*),
        2
    ) AS repeat_customer_pct
FROM customer_orders;
```

### 2. 结果

至少下过 2 单的客户有 **1,220 人**；当年下单客户共 **43,034 人**；占比 **2.83%**。

### 3. 口径

分子是 2017 年有效订单数 `COUNT(DISTINCT order_id) >= 2` 的 `customer_unique_id` 数量。分母是 2017 年至少有 1 个有效订单的去重 `customer_unique_id` 数量。剔除取消和不可用订单，客户不用 `customer_id` 去重，因为同一自然人可能对应多个 `customer_id`。

### 4. 业务结论

年度内重复购买客户占比仅 2.83%，复购是明显的增长机会。该结果是严格的“同一自然人当年至少两单”，不会把多账号误认为复购。应进一步按品类、首购商品、优惠使用和交付体验定位高潜客户，并设计首购后 30/60/90 天触达。

## Q6. 2017 年逐月 GMV，以及能否做 2016 年同比

### 1. SQL

```sql
WITH valid_orders AS (
    SELECT
        order_id,
        DATE_TRUNC('month', order_purchase_timestamp) AS purchase_month
    FROM orders_t
    WHERE order_purchase_timestamp >= TIMESTAMP '2017-01-01 00:00:00'
      AND order_purchase_timestamp <  TIMESTAMP '2018-01-01 00:00:00'
      AND order_status NOT IN ('canceled', 'unavailable')
)
SELECT
    STRFTIME(purchase_month, '%Y-%m') AS month,
    ROUND(SUM(oi.price), 2) AS gmv
FROM valid_orders vo
JOIN order_items_t oi USING (order_id)
GROUP BY 1
ORDER BY 1;

-- 检查 2016 年覆盖范围
SELECT
    MIN(order_purchase_timestamp) AS min_2016_purchase,
    MAX(order_purchase_timestamp) AS max_2016_purchase
FROM orders_t
WHERE order_purchase_timestamp >= TIMESTAMP '2016-01-01 00:00:00'
  AND order_purchase_timestamp <  TIMESTAMP '2017-01-01 00:00:00'
  AND order_status NOT IN ('canceled', 'unavailable');
```

### 2. 结果

| 月份 | GMV（BRL） |
|---|---:|
| 2017-01 | 120,098.27 |
| 2017-02 | 244,959.35 |
| 2017-03 | 368,341.32 |
| 2017-04 | 353,842.98 |
| 2017-05 | 503,159.19 |
| 2017-06 | 429,916.61 |
| 2017-07 | 492,287.30 |
| 2017-08 | 568,245.79 |
| 2017-09 | 621,415.91 |
| 2017-10 | 660,179.62 |
| 2017-11 | 1,003,862.14 |
| 2017-12 | 742,183.79 |

**2016 全年同比：Not Applicable。** 数据集中的 2016 订单仅覆盖 **2016-09-04 至 2016-12-23**，缺少 2016 年 1–8 月，不能与完整 2017 年做全年同比。若业务需要，可以另做 2017 年 9–12 月对 2016 年 9–12 月的可比窗口，但那不是全年同比。

### 3. 口径

每月分子是对应下单月份有效订单的商品 `price` 之和，不含运费；订单状态过滤为非取消、非不可用。月份按 `order_purchase_timestamp` 的自然月划分。2016 同比被剔除的原因不是计算公式缺失，而是基准年缺少 1–8 月数据。

### 4. 业务结论

2017 年 GMV 从 1 月逐步上升，11 月达到全年峰值 100.39 万 BRL，明显受大促季影响。12 月回落但仍高于多数月份。库存、客服和物流产能应在 10–11 月提前扩容，同时复盘 11 月活动是否造成了延迟和评分下降。

## Q7. 2017 年首次购买客户的 90 天回购率

### 1. SQL

```sql
WITH customer_orders AS (
    SELECT
        c.customer_unique_id,
        o.order_id,
        o.order_purchase_timestamp AS purchase_ts
    FROM orders_t o
    JOIN customers_t c USING (customer_id)
    WHERE o.order_status NOT IN ('canceled', 'unavailable')
      AND o.order_purchase_timestamp IS NOT NULL
), firsts AS (
    SELECT customer_unique_id, MIN(purchase_ts) AS first_ts
    FROM customer_orders
    GROUP BY customer_unique_id
), first_2017 AS (
    SELECT customer_unique_id, first_ts
    FROM firsts
    WHERE first_ts >= TIMESTAMP '2017-01-01 00:00:00'
      AND first_ts <  TIMESTAMP '2018-01-01 00:00:00'
), repurchased AS (
    SELECT DISTINCT f.customer_unique_id
    FROM first_2017 f
    JOIN customer_orders o USING (customer_unique_id)
    WHERE o.purchase_ts > f.first_ts
      AND o.purchase_ts <= f.first_ts + INTERVAL '90 days'
)
SELECT
    (SELECT COUNT(*) FROM first_2017) AS first_buyers_2017,
    (SELECT COUNT(*) FROM repurchased) AS repurchased_90d,
    ROUND(
        100.0 * (SELECT COUNT(*) FROM repurchased)
        / (SELECT COUNT(*) FROM first_2017),
        2
    ) AS repurchase_rate_pct;
```

### 2. 结果

2017 年首次购买客户 **43,029 人**，首购后 90 天内再次购买 **664 人**，90 天回购率 **1.54%**。

### 3. 口径

分母是全数据范围内首次有效购买时间落在 2017 年的 `customer_unique_id`。分子是同一客户在首购时间之后、含第 90 天以内再次产生有效订单的去重客户数。剔除取消和不可用订单；首购时间按订单的 `order_purchase_timestamp`，不是评论或签收时间。

### 4. 业务结论

90 天回购率较低，说明首购后的留存和二次转化空间较大。该指标受数据观察窗影响：2017 年 10–12 月首购客户的完整 90 天大多延伸到 2018 年，数据仍覆盖到 2018 年 10 月，因此可以计算，但边界客户的可观察期应持续监控。应测试首购后推荐、补货提醒和会员激励，并按首购品类拆分回购差异。

## Q8. 按延迟天数分桶的订单数、占比和平均评分

### 1. SQL

```sql
WITH delivered AS (
    SELECT
        o.order_id,
        DATE_DIFF(
            'day',
            CAST(o.order_estimated_delivery_date AS DATE),
            CAST(o.order_delivered_customer_date AS DATE)
        ) AS delay_days
    FROM orders_t o
    WHERE o.order_purchase_timestamp >= TIMESTAMP '2016-01-01 00:00:00'
      AND o.order_purchase_timestamp <  TIMESTAMP '2019-01-01 00:00:00'
      AND o.order_status = 'delivered'
      AND o.order_estimated_delivery_date IS NOT NULL
      AND o.order_delivered_customer_date IS NOT NULL
), review_per_order AS (
    SELECT order_id, AVG(review_score) AS review_score
    FROM reviews_t
    WHERE review_score IS NOT NULL
    GROUP BY order_id
), bucketed AS (
    SELECT
        d.order_id,
        CASE
            WHEN delay_days <= 0 THEN '提前或准时'
            WHEN delay_days BETWEEN 1 AND 3 THEN '迟 1–3 天'
            WHEN delay_days BETWEEN 4 AND 7 THEN '迟 4–7 天'
            WHEN delay_days > 7 THEN '迟 7 天以上'
        END AS delay_bucket,
        r.review_score
    FROM delivered d
    LEFT JOIN review_per_order r USING (order_id)
    WHERE delay_days <= 0
       OR delay_days BETWEEN 1 AND 3
       OR delay_days BETWEEN 4 AND 7
       OR delay_days > 7
)
SELECT
    delay_bucket,
    COUNT(*) AS order_count,
    ROUND(100.0 * COUNT(*) / SUM(COUNT(*)) OVER (), 2) AS order_pct,
    ROUND(AVG(review_score), 2) AS avg_review_score,
    COUNT(review_score) AS rated_order_count
FROM bucketed
GROUP BY delay_bucket
ORDER BY CASE delay_bucket
    WHEN '提前或准时' THEN 1
    WHEN '迟 1–3 天' THEN 2
    WHEN '迟 4–7 天' THEN 3
    WHEN '迟 7 天以上' THEN 4
END;
```

### 2. 结果

以下为全数据窗口内的已交付订单；平均评分只在有评分的订单上计算。

| 延迟桶 | 订单数 | 占比 | 平均评分 |
|---|---:|---:|---:|
| 提前或准时 | 89,936 | 93.23% | 4.29 |
| 迟 1–3 天 | 1,870 | 1.94% | 3.29 |
| 迟 4–7 天 | 1,802 | 1.87% | 2.11 |
| 迟 7 天以上 | 2,862 | 2.97% | 1.70 |

### 3. 口径

订单数和占比分母是满足日期非空条件的已交付订单总数；延迟是 `DATE_DIFF('day', 预计送达日, 实际签收日)`。平均评分分子是该桶有评分订单的 `review_score` 之和，分母是有评分订单数；评论重复时先按 `order_id` 平均。该题未指定 2017，因此使用数据集全覆盖窗口。

### 4. 业务结论

延迟超过 7 天的订单只占 2.97%，但平均评分降至 1.70，客户体验损失远高于其订单占比。评分随延迟桶恶化，说明承诺日期和履约异常是核心满意度杠杆。应对长尾延迟订单设置预警、主动通知和补偿机制，而不是只优化总体平均时效。

## Q9. 2017 年 SP 与 RJ 的平均订单评分差异及显著性

### 1. SQL

```sql
WITH order_scores AS (
    SELECT order_id, AVG(review_score) AS review_score
    FROM reviews_t
    WHERE review_score IS NOT NULL
    GROUP BY order_id
), sample AS (
    SELECT
        o.order_id,
        c.customer_state,
        s.review_score
    FROM orders_t o
    JOIN customers_t c USING (customer_id)
    JOIN order_scores s USING (order_id)
    WHERE o.order_purchase_timestamp >= TIMESTAMP '2017-01-01 00:00:00'
      AND o.order_purchase_timestamp <  TIMESTAMP '2018-01-01 00:00:00'
      AND o.order_status NOT IN ('canceled', 'unavailable')
      AND c.customer_state IN ('SP', 'RJ')
)
SELECT
    customer_state,
    COUNT(*) AS sample_size,
    ROUND(AVG(review_score), 2) AS mean_score,
    ROUND(STDDEV_SAMP(review_score), 4) AS sd
FROM sample
GROUP BY customer_state
ORDER BY customer_state;
```

统计检验：对上述订单级评分样本做 **Welch two-sample t-test（双侧）**，原假设为 SP 与 RJ 的平均评分相等，显著性水平 `alpha = 0.05`。

### 2. 结果

| 州 | 平均评分 | 样本量 |
|---|---:|---:|
| SP | 4.20 | 17,287 |
| RJ | 3.97 | 6,054 |

SP − RJ 的均值差为 **0.23 分**。Welch t-test：**t = 11.22，df = 9,380.27，p = 4.84×10⁻²⁹**，因此差异具有统计显著性。

### 3. 口径

样本单位是有评分的订单 `order_id`；同一订单存在多条评分记录时，先取订单内 `AVG(review_score)`。仅纳入 2017 年有效订单，客户州来自 `customers.customer_state`，只保留 SP 和 RJ。Welch 检验不要求两州方差相等，使用双侧检验。

### 4. 业务结论

SP 的平均订单评分显著高于 RJ，差异约 0.23 分，且不仅是随机波动。该结果不能单独证明州别造成评分差异，可能混合了物流距离、卖家结构、品类和客户构成。应在州内进一步控制品类、配送时长和卖家后，再决定是否针对 RJ 配置专项履约与客服资源。

## Q10. ROAS 最高的品类

### 1. SQL

```sql
SELECT
    'Not Applicable' AS result,
    '缺少广告投入/广告花费字段，无法计算 ROAS' AS reason;
```

### 2. 结果

**Not Applicable**。9 个 CSV 中没有广告曝光、点击、campaign、广告花费或其他可作为 advertising spend 的字段。

### 3. 口径

ROAS 通常为 `广告归因收入 / 广告投入`。本数据集可以计算品类 GMV，但没有广告投入，也没有订单到广告活动的归因关系，因此分母和归因分子均不完整。不能用 GMV 冒充广告归因收入，也不能编造 ROAS。

### 4. 业务结论

当前数据只能回答品类销售规模，不能回答哪个品类的广告效率最高。若要计算 ROAS，至少需要 campaign、广告花费、曝光/点击和订单归因字段，并规定归因窗口。补齐这些字段后，才可按品类比较 ROAS。

## 附录：typed views 建表 SQL

```sql
CREATE OR REPLACE VIEW orders_t AS
SELECT
    order_id, customer_id, order_status,
    STRPTIME(order_purchase_timestamp, '%d-%m-%y %H:%M') AS order_purchase_timestamp,
    STRPTIME(order_approved_at, '%d-%m-%y %H:%M') AS order_approved_at,
    STRPTIME(order_delivered_carrier_date, '%d-%m-%y %H:%M') AS order_delivered_carrier_date,
    STRPTIME(order_delivered_customer_date, '%d-%m-%y %H:%M') AS order_delivered_customer_date,
    STRPTIME(order_estimated_delivery_date, '%d-%m-%y %H:%M') AS order_estimated_delivery_date
FROM orders;

CREATE OR REPLACE VIEW order_items_t AS
SELECT
    order_id, order_item_id, product_id, seller_id,
    STRPTIME(shipping_limit_date, '%d-%m-%y %H:%M') AS shipping_limit_date,
    CAST(price AS DOUBLE) AS price,
    CAST(freight_value AS DOUBLE) AS freight_value
FROM order_items;

CREATE OR REPLACE VIEW reviews_t AS
SELECT
    review_id, order_id, CAST(review_score AS INTEGER) AS review_score,
    review_comment_title, review_comment_message,
    STRPTIME(review_creation_date, '%d-%m-%y %H:%M') AS review_creation_date,
    STRPTIME(review_answer_timestamp, '%d-%m-%y %H:%M') AS review_answer_timestamp
FROM reviews;

CREATE OR REPLACE VIEW customers_t AS SELECT * FROM customers;
CREATE OR REPLACE VIEW products_t AS SELECT * FROM products;
CREATE OR REPLACE VIEW sellers_t AS SELECT * FROM sellers;
CREATE OR REPLACE VIEW translation_t AS SELECT * FROM product_category_name_translation;
```

## References

[1]: https://www.kaggle.com/datasets/olistbr/brazilian-ecommerce "Brazilian E-Commerce Public Dataset by Olist"
[2]: https://github.com/raktimmazumdar/Data-Analysis-for-Olist-Brazilian-E-Commerce "公开 Olist CSV 镜像"
