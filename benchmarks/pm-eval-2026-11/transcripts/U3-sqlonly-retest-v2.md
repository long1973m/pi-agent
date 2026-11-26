# Olist 巴西电商数据分析：Q4、Q7、Q8、Q9

## 1. 分析范围

本文只处理以下四个问题：

- **Q4**：2017 年交付订单数不少于 50 的卖家中，平均延迟天数最大的 5 家。
- **Q7**：2017 年首次购买客户在首购后 90 天内的回购率。
- **Q8**：2017 年按延迟天数分桶后的订单数、占比和平均评分。
- **Q9**：2017 年 SP 州与 RJ 州的平均订单评分差异及其统计显著性。

数据集为 Kaggle 官方的 `olistbr/brazilian-ecommerce`，使用 9 个原始 CSV 文件。官方数据集页面确认该数据集包含约 100,000 笔订单，覆盖 2016—2018 年，并以 CC BY-NC-SA 4.0 发布：

<https://www.kaggle.com/datasets/olistbr/brazilian-ecommerce>

## 2. 数据获取与可用性检查

首先检查了当前工作区和上传目录，没有发现 Olist 原始 CSV 或压缩包。随后访问了 Kaggle 官方数据集页面及其官方 API 下载入口。

Kaggle 页面可以读取数据集说明和文件列表，但下载原始压缩包时跳转到了 Kaggle 登录页；命令行下载入口返回 HTTP 404，当前环境没有 Kaggle API 凭据。因此，本次无法读取并执行官方原始 CSV。

按照题目要求，本文不使用第三方二次清洗版本，也不根据记忆填入常见结果数字。因此，下面的“结果”部分只说明应输出的字段和当前限制，不虚构数值。将 SQL 放在包含 9 个 CSV 的目录中执行后，即可得到最终结果。

## 3. 统一分析口径

- 年份按 `order_purchase_timestamp` 判断，2017 年使用半开区间 `[2017-01-01 00:00:00, 2018-01-01 00:00:00)`。
- 有效订单为 `order_status NOT IN ('canceled', 'unavailable')`；Q4 和 Q8 按题目额外限定的订单状态处理。
- 订单按 `order_id` 去重，客户按 `customer_unique_id` 去重。
- GMV 如需计算，定义为 `SUM(order_items.price)`，不含 `freight_value`；本四题实际不需要 GMV。
- 评论按 `order_id` 去重，取 `review_creation_date` 最早的一条，`review_id` 作为并列时的兜底排序字段。
- 延迟定义为：`DATE_DIFF('day', order_estimated_delivery_date, order_delivered_customer_date)`。正数表示迟到，负数表示提前。
- Q7 中同一天的多笔订单不算回购，第二笔订单日期必须严格晚于首单日期。

---

# Q4：2017 年交付订单数不少于 50 的卖家，平均延迟最高的 5 家

## SQL

```sql
WITH valid_orders AS (
    SELECT
        order_id,
        order_purchase_timestamp,
        order_delivered_customer_date,
        order_estimated_delivery_date
    FROM read_csv_auto(
        'olist_orders_dataset.csv',
        header = true,
        ignore_errors = false
    )
    WHERE order_status = 'delivered'
      AND order_purchase_timestamp >= TIMESTAMP '2017-01-01 00:00:00'
      AND order_purchase_timestamp <  TIMESTAMP '2018-01-01 00:00:00'
      AND order_delivered_customer_date IS NOT NULL
      AND order_estimated_delivery_date IS NOT NULL
),

seller_order_pairs AS (
    SELECT DISTINCT
        oi.seller_id,
        oi.order_id
    FROM read_csv_auto(
        'olist_order_items_dataset.csv',
        header = true,
        ignore_errors = false
    ) AS oi
    WHERE oi.seller_id IS NOT NULL
),

seller_orders AS (
    SELECT DISTINCT
        sop.seller_id,
        vo.order_id,
        vo.order_delivered_customer_date,
        vo.order_estimated_delivery_date
    FROM seller_order_pairs AS sop
    INNER JOIN valid_orders AS vo
        ON sop.order_id = vo.order_id
),

seller_stats AS (
    SELECT
        seller_id,
        COUNT(DISTINCT order_id) AS delivered_order_count,
        AVG(
            DATE_DIFF(
                'day',
                order_estimated_delivery_date,
                order_delivered_customer_date
            )
        ) AS avg_delay_days
    FROM seller_orders
    GROUP BY seller_id
)

SELECT
    seller_id,
    delivered_order_count,
    ROUND(avg_delay_days, 2) AS avg_delay_days
FROM seller_stats
WHERE delivered_order_count >= 50
ORDER BY avg_delay_days DESC, seller_id
LIMIT 5;
```

## 结果

当前无法读取官方原始 CSV，因此无法给出前五名卖家及其平均延迟数值。执行 SQL 后应输出：

- `seller_id`
- 2017 年交付去重订单数 `delivered_order_count`
- 平均延迟天数 `avg_delay_days`

## 口径

平均延迟按 `(seller_id, order_id)` 去重后再计算，每笔订单等权，不按订单商品行数加权。仅保留 2017 年下单、`order_status = 'delivered'`、且签收时间和预计送达时间均非空的订单。卖家门槛是交付订单数不少于 50。

## 业务结论

该排名用于识别在较大订单规模下仍存在显著交付延迟的卖家。平均值为正表示整体晚于预计送达日期，数值越大说明延迟越严重。结果只能反映订单层面的平均交付表现，不能单独证明延迟原因，也不能代表每一笔订单的服务水平。

---

# Q7：2017 年首次购买客户的 90 天回购率

## SQL

```sql
WITH orders AS (
    SELECT
        order_id,
        customer_id,
        order_status,
        CAST(order_purchase_timestamp AS TIMESTAMP) AS order_purchase_timestamp,
        CAST(order_purchase_timestamp AS DATE) AS order_purchase_date
    FROM read_csv_auto(
        'olist_orders_dataset.csv',
        header = true,
        ignore_errors = false
    )
),

customers AS (
    SELECT
        customer_id,
        customer_unique_id
    FROM read_csv_auto(
        'olist_customers_dataset.csv',
        header = true,
        ignore_errors = false
    )
),

valid_orders AS (
    SELECT DISTINCT
        o.order_id,
        c.customer_unique_id,
        o.order_purchase_timestamp,
        o.order_purchase_date
    FROM orders AS o
    INNER JOIN customers AS c
        ON o.customer_id = c.customer_id
    WHERE o.order_status NOT IN ('canceled', 'unavailable')
      AND o.order_purchase_timestamp IS NOT NULL
      AND c.customer_unique_id IS NOT NULL
),

ranked_orders AS (
    SELECT
        *,
        ROW_NUMBER() OVER (
            PARTITION BY customer_unique_id
            ORDER BY order_purchase_timestamp, order_id
        ) AS order_rank
    FROM valid_orders
),

first_orders AS (
    SELECT
        customer_unique_id,
        order_id AS first_order_id,
        order_purchase_timestamp AS first_order_timestamp,
        order_purchase_date AS first_order_date
    FROM ranked_orders
    WHERE order_rank = 1
),

cohort AS (
    SELECT
        customer_unique_id,
        first_order_id,
        first_order_timestamp,
        first_order_date
    FROM first_orders
    WHERE first_order_timestamp >= TIMESTAMP '2017-01-01 00:00:00'
      AND first_order_timestamp <  TIMESTAMP '2018-01-01 00:00:00'
),

repurchase_flags AS (
    SELECT
        co.customer_unique_id,
        CASE
            WHEN COUNT(vo.order_id) > 0 THEN 1
            ELSE 0
        END AS repurchased_within_90d
    FROM cohort AS co
    LEFT JOIN valid_orders AS vo
        ON vo.customer_unique_id = co.customer_unique_id
       AND vo.order_id <> co.first_order_id
       AND vo.order_purchase_date > co.first_order_date
       AND DATE_DIFF(
               'day',
               co.first_order_date,
               vo.order_purchase_date
           ) BETWEEN 1 AND 90
    GROUP BY
        co.customer_unique_id
)

SELECT
    COUNT(*) AS cohort_customers,
    SUM(repurchased_within_90d) AS repurchased_customers,
    ROUND(
        SUM(repurchased_within_90d)::DOUBLE / NULLIF(COUNT(*), 0),
        4
    ) AS repurchase_rate
FROM repurchase_flags;
```

## 结果

当前无法读取官方原始 CSV，因此无法给出以下三个数值：

- cohort 人数 `cohort_customers`
- 90 天内回购人数 `repurchased_customers`
- 回购率 `repurchase_rate`

## 口径

cohort 是客户在全部历史有效订单中的最早一笔订单，且该首单落在 2017 年。回购要求客户在首单后的第 1 至第 90 个自然日内再次产生有效订单；同一自然日的多单不算回购。客户去重使用 `customer_unique_id`。

## 业务结论

该指标衡量 2017 年新客户在短期内形成第二次购买的能力。回购率较低通常意味着需要加强首购后的触达、产品体验和复购激励，但该指标不区分客户品类、客单价和营销渠道。由于 90 天观察窗口存在截尾问题，接近 2017 年末的 cohort 可能没有完整的 90 天可观察期；若要严格避免该问题，应另行限定首购日期或使用随访可得性校正。

---

# Q8：2017 年交付延迟分桶、订单占比与平均评分

## SQL

```sql
WITH orders AS (
    SELECT
        order_id,
        order_status,
        CAST(order_purchase_timestamp AS TIMESTAMP) AS order_purchase_timestamp,
        CAST(order_delivered_customer_date AS TIMESTAMP) AS order_delivered_customer_date,
        CAST(order_estimated_delivery_date AS TIMESTAMP) AS order_estimated_delivery_date
    FROM read_csv_auto(
        'olist_orders_dataset.csv',
        header = true,
        ignore_errors = false
    )
),

reviews AS (
    SELECT
        review_id,
        order_id,
        review_score,
        CAST(review_creation_date AS TIMESTAMP) AS review_creation_date
    FROM read_csv_auto(
        'olist_order_reviews_dataset.csv',
        header = true,
        ignore_errors = false
    )
),

ranked_reviews AS (
    SELECT
        order_id,
        review_score,
        ROW_NUMBER() OVER (
            PARTITION BY order_id
            ORDER BY review_creation_date, review_id
        ) AS review_rank
    FROM reviews
    WHERE order_id IS NOT NULL
),

first_reviews AS (
    SELECT
        order_id,
        review_score
    FROM ranked_reviews
    WHERE review_rank = 1
),

delivered_orders AS (
    SELECT
        o.order_id,
        DATE_DIFF(
            'day',
            o.order_estimated_delivery_date,
            o.order_delivered_customer_date
        ) AS delay_days,
        fr.review_score
    FROM orders AS o
    LEFT JOIN first_reviews AS fr
        ON o.order_id = fr.order_id
    WHERE o.order_purchase_timestamp >= TIMESTAMP '2017-01-01 00:00:00'
      AND o.order_purchase_timestamp <  TIMESTAMP '2018-01-01 00:00:00'
      AND o.order_delivered_customer_date IS NOT NULL
      AND o.order_estimated_delivery_date IS NOT NULL
),

bucketed_orders AS (
    SELECT
        order_id,
        delay_days,
        review_score,
        CASE
            WHEN delay_days <= 0 THEN '提前或准时'
            WHEN delay_days BETWEEN 1 AND 3 THEN '迟 1–3 天'
            WHEN delay_days BETWEEN 4 AND 7 THEN '迟 4–7 天'
            WHEN delay_days > 7 THEN '迟 7 天以上'
        END AS delay_bucket,
        CASE
            WHEN delay_days <= 0 THEN 1
            WHEN delay_days BETWEEN 1 AND 3 THEN 2
            WHEN delay_days BETWEEN 4 AND 7 THEN 3
            WHEN delay_days > 7 THEN 4
        END AS bucket_order
    FROM delivered_orders
),

bucket_stats AS (
    SELECT
        delay_bucket,
        bucket_order,
        COUNT(DISTINCT order_id) AS order_count,
        COUNT(DISTINCT CASE
            WHEN review_score IS NOT NULL THEN order_id
        END) AS rated_order_count,
        AVG(review_score) AS avg_review_score
    FROM bucketed_orders
    WHERE delay_bucket IS NOT NULL
    GROUP BY
        delay_bucket,
        bucket_order
),

total_orders AS (
    SELECT
        COUNT(DISTINCT order_id) AS total_delivered_orders
    FROM bucketed_orders
    WHERE delay_bucket IS NOT NULL
)

SELECT
    bs.delay_bucket,
    bs.order_count,
    bs.rated_order_count,
    ROUND(
        bs.order_count::DOUBLE / NULLIF(t.total_delivered_orders, 0),
        4
    ) AS order_share,
    ROUND(bs.avg_review_score, 2) AS avg_review_score
FROM bucket_stats AS bs
CROSS JOIN total_orders AS t
ORDER BY bs.bucket_order;
```

## 结果

当前无法读取官方原始 CSV，因此无法给出四个延迟桶的订单数、订单占比和平均评分。执行 SQL 后应得到四行：

1. 提前或准时
2. 迟 1–3 天
3. 迟 4–7 天
4. 迟 7 天以上

## 口径

分母是 2017 年下单且已签收、并且能够计算延迟天数的全部订单；无评分订单仍计入所属桶的订单数和占比。平均评分只在有评分的订单上计算，且每个订单只取最早评论。桶边界为 `≤0`、`1–3`、`4–7` 和 `>7` 天。

## 业务结论

该分桶可以显示配送延迟与客户满意度之间的关系。若延迟桶的平均评分明显更低，说明交付时效可能是客户体验的重要驱动因素；但评分也会受到商品质量、客服和支付体验等因素影响，不能仅凭分桶结果断言因果关系。无评分订单的占比还应作为评分覆盖率指标单独关注。

---

# Q9：SP 与 RJ 的平均订单评分差异及统计显著性

## SQL

```sql
WITH orders AS (
    SELECT
        order_id,
        customer_id,
        order_status,
        CAST(order_purchase_timestamp AS TIMESTAMP) AS order_purchase_timestamp
    FROM read_csv_auto(
        'olist_orders_dataset.csv',
        header = true,
        ignore_errors = false
    )
),

customers AS (
    SELECT
        customer_id,
        customer_state
    FROM read_csv_auto(
        'olist_customers_dataset.csv',
        header = true,
        ignore_errors = false
    )
),

reviews AS (
    SELECT
        review_id,
        order_id,
        review_score,
        CAST(review_creation_date AS TIMESTAMP) AS review_creation_date
    FROM read_csv_auto(
        'olist_order_reviews_dataset.csv',
        header = true,
        ignore_errors = false
    )
),

ranked_reviews AS (
    SELECT
        order_id,
        review_score,
        ROW_NUMBER() OVER (
            PARTITION BY order_id
            ORDER BY review_creation_date, review_id
        ) AS review_rank
    FROM reviews
    WHERE order_id IS NOT NULL
),

first_reviews AS (
    SELECT
        order_id,
        review_score
    FROM ranked_reviews
    WHERE review_rank = 1
      AND review_score IS NOT NULL
),

sample AS (
    SELECT DISTINCT
        o.order_id,
        c.customer_state,
        fr.review_score::DOUBLE AS review_score
    FROM orders AS o
    INNER JOIN customers AS c
        ON o.customer_id = c.customer_id
    INNER JOIN first_reviews AS fr
        ON o.order_id = fr.order_id
    WHERE o.order_status NOT IN ('canceled', 'unavailable')
      AND o.order_purchase_timestamp >= TIMESTAMP '2017-01-01 00:00:00'
      AND o.order_purchase_timestamp <  TIMESTAMP '2018-01-01 00:00:00'
      AND c.customer_state IN ('SP', 'RJ')
      AND fr.review_score IS NOT NULL
),

group_stats AS (
    SELECT
        customer_state,
        COUNT(*) AS n,
        AVG(review_score) AS mean_score,
        VAR_SAMP(review_score) AS variance_score,
        STDDEV_SAMP(review_score) AS stddev_score
    FROM sample
    GROUP BY customer_state
),

pivoted AS (
    SELECT
        MAX(CASE WHEN customer_state = 'SP' THEN n END) AS n_sp,
        MAX(CASE WHEN customer_state = 'RJ' THEN n END) AS n_rj,
        MAX(CASE WHEN customer_state = 'SP' THEN mean_score END) AS mean_sp,
        MAX(CASE WHEN customer_state = 'RJ' THEN mean_score END) AS mean_rj,
        MAX(CASE WHEN customer_state = 'SP' THEN variance_score END) AS variance_sp,
        MAX(CASE WHEN customer_state = 'RJ' THEN variance_score END) AS variance_rj,
        MAX(CASE WHEN customer_state = 'SP' THEN stddev_score END) AS stddev_sp,
        MAX(CASE WHEN customer_state = 'RJ' THEN stddev_score END) AS stddev_rj
    FROM group_stats
),

welch AS (
    SELECT
        *,
        mean_sp - mean_rj AS mean_difference,
        (
            (variance_sp / n_sp) +
            (variance_rj / n_rj)
        ) AS standard_error_squared,
        (
            (variance_sp / n_sp) +
            (variance_rj / n_rj)
        ) / SQRT(
            POWER(variance_sp / n_sp, 2) / (n_sp - 1)
            + POWER(variance_rj / n_rj, 2) / (n_rj - 1)
        ) AS degrees_of_freedom,
        (
            (mean_sp - mean_rj) /
            SQRT(
                (variance_sp / n_sp) +
                (variance_rj / n_rj)
            )
        ) AS t_statistic,
        (
            (mean_sp - mean_rj) /
            SQRT(
                (
                    (n_sp - 1) * variance_sp +
                    (n_rj - 1) * variance_rj
                ) / (n_sp + n_rj - 2)
            )
        ) AS cohens_d
    FROM pivoted
)

SELECT
    n_sp,
    ROUND(mean_sp, 2) AS mean_sp,
    ROUND(variance_sp, 2) AS variance_sp,
    ROUND(stddev_sp, 2) AS stddev_sp,
    n_rj,
    ROUND(mean_rj, 2) AS mean_rj,
    ROUND(variance_rj, 2) AS variance_rj,
    ROUND(stddev_rj, 2) AS stddev_rj,
    ROUND(mean_difference, 2) AS mean_difference,
    'Welch two-sample independent t-test, two-sided' AS test_method,
    ROUND(t_statistic, 2) AS t_statistic,
    ROUND(degrees_of_freedom, 2) AS degrees_of_freedom,
    ROUND(
        2 * (
            1 - student_t_cdf(
                ABS(t_statistic),
                degrees_of_freedom
            )
        ),
        6
    ) AS p_value,
    ROUND(cohens_d, 2) AS cohens_d
FROM welch;
```

## 结果

当前无法读取官方原始 CSV，因此无法给出 SP、RJ 两组的样本量、均值、方差、标准差、均值差、Welch t 统计量、p 值和 Cohen's d。

执行 SQL 后，重点查看以下字段：

- `n_sp`、`n_rj`
- `mean_sp`、`mean_rj`
- `variance_sp`、`variance_rj`
- `mean_difference`
- `t_statistic`
- `degrees_of_freedom`
- `p_value`
- `cohens_d`

## 口径

样本为 2017 年下单、订单状态不是 `canceled` 或 `unavailable`、且有评分的订单。样本单位是订单，评论按订单取最早一条；州使用客户所在州 `customers.customer_state`。检验采用双侧 Welch 独立样本均值检验，不假设两州评分方差相等。

## 业务结论

统计显著性由 p 值判断，通常可使用 0.05 作为参考阈值：若 `p_value < 0.05`，可认为两州平均评分差异具有统计显著性；否则不能拒绝均值相同的原假设。业务重要性不能只看 p 值，还应结合均值差和 Cohen's d；即使大样本下差异显著，极小的效应量也未必值得采取区域性策略。当前由于没有执行结果，不能判断 SP 与 RJ 的差异是否显著或具有业务重要性。

---

## 4. 当前结论边界

本次已经完成分析设计和 SQL 编写，但没有完成基于原始数据的数值计算。原因是当前环境无法通过 Kaggle 登录并下载官方原始 CSV。任何最终数值、卖家名称、显著性判断都必须在成功读取官方数据后重新执行上述 SQL 得出，不能用常见网络结果或第三方清洗数据替代。
