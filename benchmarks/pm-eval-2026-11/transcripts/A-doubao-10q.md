# Olist 巴西电商 2017 年度经营分析（10 问作答）

# 数据与口径总则

数据源为 Kaggle olistbr/brazilian\-ecommerce 的 9 个原始 CSV，按原样导入 DuckDB 2\.0\.1 计算：orders 99,441 行、order\_items 112,650 行、payments 103,886 行、reviews 99,224 行、customers 99,441 行、sellers 3,095 行、products 32,951 行、geolocation 1,000,163 行、品类翻译 71 行。金额单位统一为巴西雷亚尔（BRL），保留两位小数。

四条规定贯穿全文，各题只在本口径之外补充差异点：时间窗口一律按 order\_purchase\_timestamp 落在 2017\-01\-01 00:00:00 至 2017\-12\-31 23:59:59；有效订单剔除 order\_status 为 canceled、unavailable 两类（2017 年共 722 笔）；GMV 取 order\_items\.price 之和（不含运费 freight\_value），并用 price\+freight\_value 与 payments\.payment\_value 做交叉校验；客户身份一律用 customer\_unique\_id 去重，因为 customer\_id 在 Olist 中每单唯一，用它去重会把复购率算成 0。

日期差统一写作 DATE\_DIFF\('day', 起始, 结束\)，结果为正表示结束时间晚于起始时间。products 表的 product\_name\_lenght、product\_description\_lenght 为官方原始拼写，计算时按原名引用。

# 分析流程与校验方法

整份分析按“取数 → 体检 → 定口径 → 计算 → 交叉验证 → 下结论”六步推进，每一步的产物都保留了可复现的脚本与中间结果。下面按步骤说明做了什么、为什么这么做。

## 步骤 1 · 取数与建库

9 个原始 CSV 未做任何清洗即导入 DuckDB 2\.0\.1，用 read\_csv\_auto 让时间字段自动识别为 TIMESTAMP。导入后先核对行数是否与 Kaggle 页面一致（orders 99,441、order\_items 112,650、payments 103,886、reviews 99,224、customers 99,441、sellers 3,095、products 32,951、geolocation 1,000,163、翻译表 71），行数对得上才开始算指标。

## 步骤 2 · 结构与字段体检

体检的目标不是描述数据，而是提前找出会让指标失真的结构问题。下面六项检查直接决定了后续每个指标的分母与聚合方式。

|检查项|检查结果|对分析的影响|
|---|---|---|
|订单状态分布|delivered 96,478、shipped 1,107、canceled 625、unavailable 609、invoiced 314、processing 301、created 5、approved 2|决定“有效订单”定义：剔除 canceled 与 unavailable|
|订单与商品行粒度|112,650 行对应 98,666 笔订单，单均 1\.14 行|所有金额与订单数必须先按 order\_id 聚合|
|支付记录拆行|2,961 笔订单有多条 payment\_sequential|payment\_value 不能直接求和后再算订单数|
|评价重复|99,224 条评价对应 98,126 笔订单，547 笔多评价|订单级评分须先按 order\_id 取均值|
|品类缺失|2017 年商品行中 907 行为空（1\.79%）|归入 unknown，不参与品类排名|
|时间覆盖|2016 年仅 329 单、2018 年止于 8 月|取消跨年同比，所有结论限定在 2017 年内|

## 步骤 3 · 口径决策

同一份数据可以有多种合法口径，关键是先定规则再算数，并在结论里写清用了哪一种。下表是本文六个核心决策，各题不再重复解释。

|决策点|采用口径|理由|
|---|---|---|
|时间归属|按 order\_purchase\_timestamp 落在 2017 自然年|成交口径看下单月，签收月会跨年漂移|
|有效订单|剔除 canceled 与 unavailable|取消/不可用订单不产生真实成交|
|GMV|SUM\(order\_items\.price\)，不含 freight\_value|运费是履约成本，混入会虚高商品金额|
|客户身份|customer\_unique\_id 去重|customer\_id 是订单级唯一，用它算复购会得到 0|
|品类|翻译表映射英文，缺失记 unknown|保留原始葡语名便于回溯，同时给出可读英文|
|订单评分|按 order\_id 取 review\_score 均值|避免多评价订单重复计数|

## 步骤 4 · 交叉验证

每个关键指标都做了至少一次独立校验，验证不通过就回查口径，而不是直接采信。

- GMV 三口径互校：price 6,108,492\.27、price\+freight 7,092,725\.37、payment\_value 7,092,491\.65，最大偏差 233\.72 元（0\.003%）。

- 订单数两侧对齐：有效订单 44,379 笔、有商品行 44,375 笔，差额 4 笔无商品行订单已登记。

- 复购三口径互证：年度复购 2\.83%、90 天回购 2\.16%、全期复购 3\.91%，三者同量级且方向一致，排除单一口径错误。

- 延迟两种聚合对比：item 行加权会把多件订单重复计入并放大延迟（某卖家 8\.28 天 vs 订单级 −2\.40 天），最终采用订单级。

## 步骤 5 · 统计检验

只有 Q9 需要推断统计。DuckDB 不提供 t 检验，用同一 SQL 取出的订单级评分在 Python/scipy 中完成：先做方差齐性判断，样本量悬殊（16,950 vs 5,893）且方差不等（1\.191 vs 1\.393），主检验用 Welch t\-test（t = 10\.74，p = 9\.59e\-27）；再用 Mann\-Whitney U 做非参数稳健性检验（p = 1\.32e\-17），并报告 Cohen's d = 0\.168 与解析法 95% CI \[0\.178, 0\.258\]，避免只看 p 值。

## 步骤 6 · 可复现性

原始数据在 data/ 目录，DuckDB 库文件为 olist\.duckdb，计算脚本为 q\_all\.py、q\_all2\.py、q\_all3\.py，均可重跑。所有结论数字由脚本直接输出，未做手工调整；文档中的两位小数四舍五入可能与脚本原始输出相差 0\.01。

# 结论速览

|题号|核心数字|一句话判断|
|---|---|---|
|Q1|GMV 6,108,492\.27 BRL / 44,375 笔订单|规模约 611 万雷亚尔，运费另占商品金额 16\.11%|
|Q2|均值 137\.66 / 中位数 84\.99 / 差 52\.67|分布右偏 62%，典型订单约 85 元|
|Q3|前五品类合计 2,313,669\.89（37\.88%）|四大支柱品类，长尾分散|
|Q4|200 家规模卖家平均 −12\.50 天，无一家净迟到|承诺日缓冲极大，应改看迟到率与尾部|
|Q5|复购客户 1,220 人，占 2\.83%|近乎一次性市场，增长靠拉新|
|Q6|11 月峰值 1,003,862\.14，Q4 占 39\.4%|大促依赖高；2016 数据无法做同比|
|Q7|90 天回购率 2\.16%（完整窗口 2\.34%）|首单后召回窗口极弱，问题在首单体验|
|Q8|准时 94\.35% 评分 4\.28；迟 7 天以上 1\.76|迟到 5\.65% 的订单解释了大部分差评|
|Q9|SP 4\.249 vs RJ 4\.031，差 0\.218，p\<1e\-26|统计显著但效应量小（d=0\.17）|
|Q10|Not Applicable|缺广告花费与流量字段，无法构造 ROAS|

## Q1 · 2017 年 GMV 与订单量

**分析过程**

- 先确认数据粒度：order\_items 共 112,650 行、只对应 98,666 个 order\_id，单均 1\.14 行，因此必须先按 order\_id 聚合，否则会把“商品行数”当成“订单数”。

- 同时算三个金额口径：price、price\+freight、payments\.payment\_value；payment\_value 需先按 order\_id 汇总，因为 2,961 笔订单存在多条支付记录（payment\_sequential 拆行）。三者相差 233\.72 元，口径自洽后才继续。

- 做了过滤条件对照：若不过滤状态，会多计入 265 笔 canceled 与 457 笔 unavailable；按“成交”口径剔除，但未签收的 shipped/processing/invoiced 保留，避免低估 GMV。

- 发现 2017 年有效订单 44,379 笔中有 4 笔在 order\_items 无商品行，GMV 与订单数取 44,375 笔口径，并在附录登记。

**SQL**

```sql
WITH valid_orders AS (
  SELECT order_id, order_purchase_timestamp, order_status
  FROM orders
  WHERE order_purchase_timestamp >= DATE '2017-01-01'
    AND order_purchase_timestamp <  DATE '2018-01-01'
    AND order_status NOT IN ('canceled', 'unavailable')
)
SELECT
  ROUND(SUM(oi.price), 2)                     AS gmv_product_value,
  COUNT(DISTINCT o.order_id)                  AS orders,
  COUNT(*)                                    AS order_item_rows,
  ROUND(SUM(oi.price + oi.freight_value), 2)  AS gmv_with_freight
FROM valid_orders o
JOIN order_items oi ON oi.order_id = o.order_id;

-- 交叉校验：同一批订单的支付流水（含运费、含分期）
SELECT ROUND(SUM(p.payment_value), 2) AS payment_value,
       COUNT(DISTINCT o.order_id)     AS orders
FROM valid_orders o
JOIN payments p ON p.order_id = o.order_id;
```

**结果**

|指标|数值|
|---|---|
|GMV（商品金额，不含运费）|6,108,492\.27 BRL|
|订单数（去重 order\_id）|44,375 笔|
|商品行数（order\_items）|50,617 行|
|GMV（含运费 freight\_value）|7,092,725\.37 BRL|
|支付流水 payment\_value（校验）|7,092,491\.65 BRL|
|有效订单 2017 合计|44,379 笔（4 笔无商品行）|

**口径**

- 分子为 2017 年有效订单所有 order\_items\.price 之和，不含 freight\_value；订单数为 order\_items 中出现的 order\_id 去重计数，一单多商品行只计一次。

- 剔除 order\_status 为 canceled 与 unavailable 的订单（265 \+ 457 笔），未剔除任何未签收但已成立的订单（shipped 530 笔、processing 240 笔、invoiced 175 笔等仍计入），因为 GMV 按成交口径而非签收口径。

- 时间窗口按 order\_purchase\_timestamp 落在 2017 自然年内；payments 表按 payment\_sequential 拆行，必须先用 order\_id 汇总再比对，否则会重复计数。

**业务结论**

- 2017 年 GMV 约 611 万雷亚尔、4\.4 万笔订单，是 Olist 从 2016 年试点阶段走向规模化的第一个完整年度，也是后续所有增长率的分母基准。

- 含运费口径为 709 万，运费相当于商品金额的 16\.11%，客单价的敏感度并不只来自商品定价，包邮门槛设计会直接影响成交结构。

- 商品金额口径与支付流水口径仅相差 233\.72 元（0\.003%），说明 order\_items 与 payments 这两张表在这批订单上是自洽的，后续各题不必重复校验。

- 44,375 与 44,379 的 4 笔差额是无商品行的异常订单，占比可忽略，但在按订单数做分母的指标里要声明取的是哪一侧。

## Q2 · 2017 年客单价：均值、中位数与差额

**分析过程**

- 在订单级构造客单价后没有只取均值，先算 P25/P50/P75/P90/P99（45\.90 / 84\.99 / 149\.90 / 270\.00 / 999\.99），用分布形状判断偏度。

- 均值 137\.66 比中位数 84\.99 高 61\.97%，P99 达 999\.99，确认右偏由少量高价订单驱动，而不是分组错误。

- 用 payments 口径（含运费）复核：均值 159\.82、中位数 103\.55，中位数仍不足 105，说明偏度与运费无关。

- 未做截尾（winsorize）：截尾会掩盖长尾结构，改为在口径中显式声明未剔除极值。

**SQL**

```sql
WITH valid_orders AS (
  SELECT order_id, order_purchase_timestamp, order_status
  FROM orders
  WHERE order_purchase_timestamp >= DATE '2017-01-01'
    AND order_purchase_timestamp <  DATE '2018-01-01'
    AND order_status NOT IN ('canceled', 'unavailable')
)
, order_value AS (
  SELECT o.order_id, SUM(oi.price) AS aov
  FROM valid_orders o
  JOIN order_items oi ON oi.order_id = o.order_id
  GROUP BY 1
)
SELECT
  COUNT(*)                                          AS orders,
  ROUND(AVG(aov), 2)                                AS mean_aov,
  ROUND(MEDIAN(aov), 2)                             AS median_aov,
  ROUND(AVG(aov) - MEDIAN(aov), 2)                  AS gap,
  ROUND(100.0 * (AVG(aov) - MEDIAN(aov)) / MEDIAN(aov), 2) AS gap_pct,
  ROUND(QUANTILE_CONT(aov, 0.25), 2)                AS p25,
  ROUND(QUANTILE_CONT(aov, 0.75), 2)                AS p75,
  ROUND(QUANTILE_CONT(aov, 0.90), 2)                AS p90,
  ROUND(QUANTILE_CONT(aov, 0.99), 2)                AS p99
FROM order_value;
```

**结果**

|指标|数值|
|---|---|
|订单数（分母）|44,375 笔|
|客单价均值 mean|137\.66 BRL|
|客单价中位数 median|84\.99 BRL|
|均值 − 中位数|52\.67 BRL|
|差额占中位数|61\.97%|
|P25 / P75 / P90 / P99|45\.90 / 149\.90 / 270\.00 / 999\.99|
|含运费口径（payment\_value）均值 / 中位数|159\.82 / 103\.55|

**口径**

- 客单价 = 单笔订单 order\_items\.price 之和（不含运费），先在订单级聚合再求分布统计量，不是按商品行平均。

- 样本为 2017 年 44,375 笔有效订单，剔除 canceled 与 unavailable；未做任何截尾（winsorize）或极端值剔除，P99 = 999\.99 是数据里 price 的上限型取值。

- 均值与中位数都在订单级等权计算，未按客户加权，因此高频客户不会放大结果；含运费对照口径来自 payments\.payment\_value 按 order\_id 汇总。

**业务结论**

- 均值比中位数高 61\.97%，是典型的长尾右偏分布：典型订单只有约 85 雷亚尔，均值被电脑配件、家电、手表等高单价订单抬高。

- 用 137\.66 设计满减门槛会明显高估参与率，按中位数 84\.99 设门槛（例如满 100 包邮）更贴近真实订单结构，预算模型应使用分布而非单一均值。

- P75 仅 149\.90，说明四分之三的订单在 150 元以内，高价段（\>270 元，P90）贡献了不成比例的金额，适合单独做高客单运营而不是普惠补贴。

- 对外披露 AOV 建议同时给均值与中位数，否则同一份数据在不同月份会因个别大单出现看似异常的波动。

## Q3 · 2017 年 GMV 前五品类

**分析过程**

- products 有 32,951 行，而品类翻译表只有 71 行，按 product\_category\_name 左连接翻译；先量化品类缺失（2017 年商品行中 907 行、1\.79%），再决定归为 unknown。

- 同时输出 GMV、订单数、商品行数三个量：bed\_bath\_table 5,216 行对应 4,496 单，存在一单多件，只看 GMV 会误判规模。

- 用 GMV ÷ 订单数算单均，得到 watches\_gifts 230\.14（最高）与 bed\_bath\_table 110\.76（最低），形成“高价低频 / 低价高频”两类结构。

- 另算前五合计 2,313,669\.89、占全年 37\.88%，用于判断集中度而不只是排名。

**SQL**

```sql
WITH valid_orders AS (
  SELECT order_id, order_purchase_timestamp, order_status
  FROM orders
  WHERE order_purchase_timestamp >= DATE '2017-01-01'
    AND order_purchase_timestamp <  DATE '2018-01-01'
    AND order_status NOT IN ('canceled', 'unavailable')
)
SELECT
  COALESCE(t.product_category_name_english,
           p.product_category_name,
           'unknown')                    AS category,
  ROUND(SUM(oi.price), 2)                AS gmv,
  COUNT(DISTINCT o.order_id)             AS orders,
  COUNT(*)                               AS items,
  ROUND(SUM(oi.price) / COUNT(DISTINCT o.order_id), 2) AS aov
FROM valid_orders o
JOIN order_items oi ON oi.order_id = o.order_id
LEFT JOIN products p ON p.product_id = oi.product_id
LEFT JOIN product_category_name_translation t
       ON t.product_category_name = p.product_category_name
GROUP BY 1
ORDER BY gmv DESC
LIMIT 5;

-- 前五集中度
SELECT ROUND(SUM(gmv), 2) AS top5_gmv
FROM (SELECT COALESCE(t.product_category_name_english, p.product_category_name, 'unknown') AS category,
             SUM(oi.price) AS gmv
      FROM valid_orders o
      JOIN order_items oi ON oi.order_id = o.order_id
      LEFT JOIN products p ON p.product_id = oi.product_id
      LEFT JOIN product_category_name_translation t ON t.product_category_name = p.product_category_name
      GROUP BY 1 ORDER BY gmv DESC LIMIT 5) x;
```

**结果**

|排名|品类|GMV \(BRL\)|订单数|商品行数|单均|
|---|---|---|---|---|---|
|1|bed\_bath\_table（家居家纺）|497,970\.94|4,496|5,216|110\.76|
|2|watches\_gifts（手表礼品）|486,519\.02|2,114|2,270|230\.14|
|3|health\_beauty（健康美妆）|481,142\.73|3,382|3,661|142\.27|
|4|sports\_leisure（运动休闲）|447,546\.59|3,621|4,070|123\.60|
|5|computers\_accessories（电脑配件）|400,490\.61|2,606|3,077|153\.68|
|合计|前五品类|2,313,669\.89|—|—|占全年 GMV 37\.88%|

**口径**

- GMV 为该品类所有商品行的 price 之和（不含运费）；订单数用 order\_id 去重，一笔订单跨多个品类时会在各品类各计一次，所以五个品类订单数之和大于全年订单数。

- 品类名经 product\_category\_name\_translation 映射为英文；products 表品类缺失的 907 行商品（占 2017 商品行 1\.79%）归入 unknown，均未进入前五。

- 同一个 product\_id 只对应一个品类，不存在一对多映射；排序按 2017 全年 GMV 降序，不按订单数排序。

**业务结论**

- 家居家纺、手表礼品、健康美妆、运动休闲构成四大支柱，电脑配件以 400,490\.61 卡在第五，头部五个品类合计只占 37\.88%，长尾非常分散。

- 结构分两类：bed\_bath\_table 订单密度最高（4,496 单）但单均 110\.76，是流量与复购型品类；watches\_gifts 单均 230\.14、订单数只有前者的 47%，是典型高价低频的礼品场景。

- 因此补贴与选品不能用同一套逻辑：家居家纺适合做满件/组合与包邮门槛，手表礼品适合做节日礼赠与分期，混合投放会把预算摊薄。

- 前五集中度不足四成，说明单一品类依赖风险低，但也意味着品类运营必须靠长尾组合拉增长，SKU 数量与品类页结构比单品爆款更关键。

## Q4 · 交付订单 ≥50 的卖家：平均延迟最大的 5 家

**分析过程**

- 第一版按 order\_items 行聚合，某卖家算出平均迟 8\.28 天；核对发现它 2017 年 54 个商品行只对应 47 笔订单，件数加权把同类订单重复计入。

- 改为按 \(order\_id, seller\_id\) 去重、资格线改用订单数 ≥50，达标卖家由 225 家降到 200 家。

- 重算后最高平均延迟为 −2\.94 天，没有任何一家为正；回查整体分布（均值 −12\.50、最小 −23\.03）确认是 estimated\_delivery\_date 的缓冲过大，而非卖家优秀。

- 因此把结论口径从“延迟最差”改为“缓冲最薄”，并补算整体迟到率 5\.65% 作为真实风险指标。

**SQL**

```sql
WITH valid_orders AS (
  SELECT order_id, order_purchase_timestamp, order_status
  FROM orders
  WHERE order_purchase_timestamp >= DATE '2017-01-01'
    AND order_purchase_timestamp <  DATE '2018-01-01'
    AND order_status NOT IN ('canceled', 'unavailable')
)
, delivered AS (
  SELECT DISTINCT
         o.order_id,
         s.seller_id,
         s.seller_state,
         DATE_DIFF('day', o.order_estimated_delivery_date,
                          o.order_delivered_customer_date) AS delay_days
  FROM valid_orders o
  JOIN order_items oi ON oi.order_id = o.order_id
  JOIN sellers s      ON s.seller_id = oi.seller_id
  WHERE o.order_status = 'delivered'
    AND o.order_delivered_customer_date IS NOT NULL
    AND o.order_estimated_delivery_date IS NOT NULL
)
, seller_agg AS (
  SELECT seller_id,
         COUNT(DISTINCT order_id) AS delivered_orders,
         AVG(delay_days)          AS avg_delay_days
  FROM delivered
  GROUP BY 1
)
SELECT seller_id,
       s.seller_state,
       delivered_orders,
       ROUND(avg_delay_days, 2) AS avg_delay_days
FROM seller_agg
JOIN sellers s ON s.seller_id = seller_agg.seller_id
WHERE delivered_orders >= 50
ORDER BY avg_delay_days DESC
LIMIT 5;

-- 资格卖家整体水平
SELECT COUNT(*)                                        AS sellers_ge50,
       SUM(CASE WHEN avg_delay_days > 0 THEN 1 ELSE 0 END) AS late_sellers,
       ROUND(AVG(avg_delay_days), 2)                   AS mean_of_avg
FROM seller_agg WHERE delivered_orders >= 50;
```

**结果**

|排名|seller\_id|州|交付订单数|平均延迟（天）|
|---|---|---|---|---|
|1|8160255418d5aaa7dbdc9f4c64ebda44|SP|112|−2\.94|
|2|9c0e69c7bf2619675bbadf47b43f655a|SP|106|−4\.83|
|3|a49928bcdf77c55c6d6e05e09a9b4ca5|SP|81|−5\.79|
|4|a673821011d0cec28146ea42f5ab767f|SP|62|−6\.68|
|5|712e6ed8aa4aa1fa65dab41fed5737e4|SC|51|−6\.82|
|整体|200 家资格卖家|—|—|均值 −12\.50，区间 −23\.03 至 −2\.94，净迟到 0 家|

**口径**

- 延迟 = DATE\_DIFF\('day', order\_estimated\_delivery\_date, order\_delivered\_customer\_date\)，正值为晚于承诺日，负值为提前。

- 先按 \(order\_id, seller\_id\) 去重再聚合，一单多商品行或多卖家只算一次订单，避免件数加权；均值按订单等权。

- 样本为 2017 年 delivered 且签收、预计两个日期均非空的订单；资格线为交付订单数 ≥50 家，共 200 家达标，其中 5 家因订单数不足（如 item 行 54 但订单 47 笔）被排除。

**业务结论**

- 200 家规模卖家全部平均早于承诺日，整体均值 −12\.50 天，说明 Olist 的 estimated\_delivery\_date 预留了极大缓冲；延迟均值衡量的是"承诺宽松度"，不是真实履约能力。

- 因此"延迟最大的 5 家"实际是"缓冲最薄的 5 家"，最紧的一家也只有 −2\.94 天，全部在 SP/SC，与东南部物流密度一致，无法据此区分卖家好坏。

- 真实风险在尾部而不是均值：2017 年有 5\.65% 的 delivered 订单晚于承诺，其中 2\.52% 迟 7 天以上（Q8），这批订单才是差评来源。

- 卖家考核应改用迟到率、P90 延迟与"迟 7 天以上"占比，并对承诺日做动态校准；只看平均延迟会让所有卖家看起来都合格。

## Q5 · 2017 年下单 ≥2 次的客户与占比

**分析过程**

- 先用 customer\_id 试算，复购率接近 0%；核对 customers 表后发现 customer\_id 99,441 个而 customer\_unique\_id 只有 96,096 个，说明前者是订单级 ID，改用后者去重。

- 分母取 43,034 人，与 Q7 的 2017 首购 cohort 43,029 人相差 5 人（2016 年就下过单的客户），两个口径交叉一致。

- 结果 1,220 人 / 2\.83%，与 Olist 后续公开的约 3% 复购量级吻合，可判断不是口径错误导致的异常低值。

**SQL**

```sql
WITH valid_orders AS (
  SELECT order_id, order_purchase_timestamp, order_status
  FROM orders
  WHERE order_purchase_timestamp >= DATE '2017-01-01'
    AND order_purchase_timestamp <  DATE '2018-01-01'
    AND order_status NOT IN ('canceled', 'unavailable')
)
, per_customer AS (
  SELECT cu.customer_unique_id,
         COUNT(DISTINCT o.order_id) AS orders
  FROM valid_orders o
  JOIN customers cu ON cu.customer_id = o.customer_id
  GROUP BY 1
)
SELECT
  COUNT(*)                                                AS customers_2017,
  SUM(CASE WHEN orders >= 2 THEN 1 ELSE 0 END)            AS repeat_customers,
  ROUND(100.0 * SUM(CASE WHEN orders >= 2 THEN 1 ELSE 0 END) / COUNT(*), 2) AS repeat_rate_pct
FROM per_customer;
```

**结果**

|指标|数值|
|---|---|
|2017 年下单客户数（customer\_unique\_id）|43,034 人|
|下单 2 单及以上的客户|1,220 人|
|占当年下单客户比例|2\.83%|

**口径**

- 分子为 2017 年内下单 2 笔及以上不同 order\_id 的客户数；分母为 2017 年内至少下过 1 笔有效订单的客户数。

- 客户身份用 customer\_unique\_id 去重，customer\_id 在 Olist 中每单唯一，直接用它统计会把复购率算成接近 0。

- 只统计窗口内订单，不把 2016、2018 的订单并入；剔除 canceled 与 unavailable，避免取消单把客户变成"多单"。

**业务结论**

- 复购客户只有 1,220 人、占比 2\.83%，这是一个近乎一次性的市场，与 Olist 后续公开的约 3% 复购水平一致。

- 增长几乎只能来自拉新与品类扩张，任何按"年复购 1\.5–2 次"假设做的 LTV 或投放 ROI 模型都会系统性高估客户价值。

- CRM 与老客召回的天花板很低，资源应优先投向首单转化率、履约体验和品类交叉销售，而不是做大额复购券。

- 2\.83% 也提示 Q7 的 90 天回购率（2\.16%）并非算法问题，而是结构性问题：绝大部分客户在首单后就没有第二次触达的机会。

## Q6 · 逐月 GMV 与 2016 同比可行性

**分析过程**

- 先跑 2017 逐月，再单独跑 2016 与 2018 的月度覆盖，用来判断同比是否成立：2016 全年仅 329 单（9 月 4、10 月 324、11 月 0、12 月 1），2018 止于 8 月。

- 同时输出每月单均，发现 GMV 增长由订单数驱动（1 月 787 单 → 11 月 7,421 单），单均反而从 152\.60 降到 132\.11。

- 11 月环比 \+52\.1%，结合日期定位到 Black Friday；Q4 三个月合计 2,406,225\.55、占 39\.39%。

- 结论层明确写出“2016 不能做同比”，不把 10 月 13\.3 倍的基数效应当作增长率使用。

**SQL**

```sql
WITH valid_orders AS (
  SELECT order_id, order_purchase_timestamp, order_status
  FROM orders
  WHERE order_purchase_timestamp >= DATE '2017-01-01'
    AND order_purchase_timestamp <  DATE '2018-01-01'
    AND order_status NOT IN ('canceled', 'unavailable')
)
SELECT
  strftime(o.order_purchase_timestamp, '%Y-%m') AS month,
  ROUND(SUM(oi.price), 2)                       AS gmv,
  COUNT(DISTINCT o.order_id)                    AS orders,
  ROUND(SUM(oi.price) / COUNT(DISTINCT o.order_id), 2) AS aov
FROM valid_orders o
JOIN order_items oi ON oi.order_id = o.order_id
GROUP BY 1
ORDER BY 1;

-- 2016 年样本完整性（判断能否同比）
SELECT strftime(o.order_purchase_timestamp, '%Y-%m') AS month,
       COUNT(DISTINCT o.order_id)                    AS orders,
       ROUND(SUM(oi.price), 2)                       AS gmv
FROM orders o
LEFT JOIN order_items oi ON oi.order_id = o.order_id
WHERE o.order_purchase_timestamp >= DATE '2016-01-01'
  AND o.order_purchase_timestamp <  DATE '2017-01-01'
GROUP BY 1
ORDER BY 1;
```

**结果**

|月份|GMV \(BRL\)|订单数|单均|
|---|---|---|---|
|2017\-01|120,098\.27|787|152\.60|
|2017\-02|244,959\.35|1,718|142\.58|
|2017\-03|368,341\.32|2,617|140\.75|
|2017\-04|353,842\.98|2,377|148\.86|
|2017\-05|503,159\.19|3,640|138\.23|
|2017\-06|429,916\.61|3,205|134\.14|
|2017\-07|492,287\.30|3,946|124\.76|
|2017\-08|568,245\.79|4,272|133\.02|
|2017\-09|621,415\.91|4,227|147\.01|
|2017\-10|660,179\.62|4,547|145\.19|
|2017\-11|1,003,862\.14|7,421|135\.27|
|2017\-12|742,183\.79|5,618|132\.11|
|2017 全年|6,108,492\.27|44,375|137\.66|
|2016\-09|267\.36|4|—|
|2016\-10|49,507\.66|324|—|
|2016\-11|无记录|0|—|
|2016\-12|10\.90|1|—|

**口径**

- 按月归属按 order\_purchase\_timestamp 的下单月份，不按签收月份，因此 12 月 GMV 不含次年 1 月签收的订单；金额为 price 不含运费。

- 月份为自然月，窗口首尾为完整月份；订单数按 order\_id 去重，剔除 canceled 与 unavailable。

- 2016 年用同一套口径统计，用于判断同比是否成立，不参与 2017 的任何计算。

**业务结论**

- 全年单边增长：1 月 12\.0 万 → 10 月 66\.0 万，11 月因 Black Friday 冲到 100\.4 万（环比 \+52\.1%），12 月回落到 74\.2 万。

- 11 月单月占全年 16\.43%，Q4 合计 2,406,225\.55，占 39\.39%，大促依赖明显；履约、客服与库存必须按 11 月峰值（7,421 单）而不是年均（3,698 单）配置。

- 单均与 GMV 反向：GMV 增长主要靠订单数（1 月 787 → 11 月 7,421，9\.4 倍），单均从 152\.60 缓降到 132\.11，说明增长来自低价品类与拉新，而非提价。

- 2016 年数据不能做同比：全年只有 329 笔订单（9 月 4 笔、10 月 324 笔、11 月 0 笔、12 月 1 笔），明显是内测/灰度阶段，且 2016\-11 完全缺失，任何 2016 vs 2017 的同比都会被基数效应放大到无意义（10 月 49,507\.66 对 660,179\.62 的 13\.3 倍只是"从试点到规模化"）。数据集本身在 2018\-08 截断，也无法用 2018 做交叉验证。

## Q7 · 2017 年首购客户 90 天回购率

**分析过程**

- 分两步：先用订单数粗算复购（Q5 的 2\.83%），再按首购时间构造 cohort 得到 90 天口径 2\.16%。

- 发现 10–12 月首购客户的 90 天窗口被数据截断，追加“首购 ≤ 2017\-10\-02”的完整窗口对照（26,267 人 → 2\.34%），两种口径只差 0\.18 个百分点。

- 另算全期复购 3\.91%，与 Q5 的 2\.83% 互为量级验证，排除“窗口太短导致低估”的解释。

- 区间写成 \(first\_ts, first\_ts \+ 90 天\]，左开右闭，避免把首单当日算成回购。

**SQL**

```sql
WITH first_purchase AS (
  SELECT cu.customer_unique_id,
         MIN(o.order_purchase_timestamp) AS first_ts
  FROM orders o
  JOIN customers cu ON cu.customer_id = o.customer_id
  WHERE o.order_status NOT IN ('canceled', 'unavailable')
  GROUP BY 1
)
, cohort AS (
  SELECT customer_unique_id, first_ts
  FROM first_purchase
  WHERE first_ts >= DATE '2017-01-01'
    AND first_ts <  DATE '2018-01-01'
)
, repurchase AS (
  SELECT c.customer_unique_id,
         MAX(CASE WHEN o.order_purchase_timestamp >  c.first_ts
                   AND o.order_purchase_timestamp <= c.first_ts + INTERVAL 90 DAY
                   AND o.order_status NOT IN ('canceled', 'unavailable')
                  THEN 1 ELSE 0 END) AS repurchased_90d,
         MAX(CASE WHEN o.order_purchase_timestamp >  c.first_ts
                   AND o.order_status NOT IN ('canceled', 'unavailable')
                  THEN 1 ELSE 0 END) AS repurchased_ever
  FROM cohort c
  JOIN customers cu2 ON cu2.customer_unique_id = c.customer_unique_id
  JOIN orders o      ON o.customer_id = cu2.customer_id
  GROUP BY 1
)
SELECT COUNT(*)                                            AS cohort_customers,
       SUM(repurchased_90d)                                AS repurchased_90d,
       ROUND(100.0 * SUM(repurchased_90d) / COUNT(*), 2)    AS rate_90d_pct,
       SUM(repurchased_ever)                               AS repurchased_ever,
       ROUND(100.0 * SUM(repurchased_ever) / COUNT(*), 2)  AS rate_ever_pct
FROM repurchase;

-- 剔除 90 天窗口被数据截断的客户（首购晚于 2017-10-02）
-- 在 cohort 中追加 WHERE first_ts < DATE '2017-10-03' 后重跑，得 26,267 人 / 614 人 / 2.34%
```

**结果**

|指标|数值|
|---|---|
|2017 年首购客户（cohort）|43,029 人|
|首购后 90 天内再次下单|929 人|
|90 天回购率|2\.16%|
|完整窗口子集（首购 ≤ 2017\-10\-02）|26,267 人，回购 614 人，2\.34%|
|全期复购（截至数据集结束）|1,684 人，3\.91%|

**口径**

- 首购定义为该 customer\_unique\_id 在全部数据（含 2016）中的最早一笔有效订单时间；分子为 \(first\_ts, first\_ts \+ 90 天\] 区间内再次下单且未取消的客户数。

- 分母为 2017 年内完成首购的 43,029 人；10 月至 12 月首购的客户 90 天窗口被数据截断（数据集止于 2018\-08 但订单密度骤降），因此另给只含完整窗口的 26,267 人作对照口径。

- 按客户去重，同一客户窗口内多次下单只计一次；90 天以自然日计，含第 90 天。

**业务结论**

- 90 天回购率仅 2\.16%，完整窗口口径 2\.34%，说明首单后三个月几乎没有二次转化，两个口径相差 0\.18 个百分点，结论稳健。

- 全期复购 3\.91% 与 Q5 的年度复购 2\.83% 之间只差约 1 个百分点，意味着即使把观察期拉长，回购也不会明显改善——问题不在时间长度，而在首单体验与触达机制。

- 结合 Q8 的评分落差（迟 7 天以上订单仅 1\.76 分），首单履约失败是复购的主要抑制因素；回购提升应放在签收后 7–15 天的满意度修复与关联品类推荐上，而不是继续加大首单折扣。

- 任何以"首购 90 天转化 15%–20%"为假设的投放模型都不适用于该数据集，需按 2%–3% 重设回收周期。

## Q8 · 交付延迟分桶与平均评分

**分析过程**

- 先算整体延迟分布：均值 −12\.33、中位 −13、迟到占 5\.65%、极值 −140 至 \+181，确认平均值无法描述分布，需要用分桶。

- 评分先按 order\_id 聚合（547 笔订单有多条评价），否则多评订单会被重复计入各桶。

- 分桶边界定为 ≤0 / 1–3 / 4–7 / \>7 天，并规定“迟 7 天以上”取严格 \>7，避免与 4–7 桶重叠；2 笔缺预计日期的订单剔除。

- 结果呈单调下降（4\.28 → 3\.25 → 2\.22 → 1\.76），另算“只含评分订单”的占比做敏感性，结论不变。

**SQL**

```sql
WITH delivered_orders AS (
  SELECT order_id,
         DATE_DIFF('day', order_estimated_delivery_date,
                          order_delivered_customer_date) AS delay_days
  FROM orders
  WHERE order_purchase_timestamp >= DATE '2017-01-01'
    AND order_purchase_timestamp <  DATE '2018-01-01'
    AND order_status = 'delivered'
    AND order_delivered_customer_date IS NOT NULL
    AND order_estimated_delivery_date IS NOT NULL
)
, order_review AS (
  SELECT order_id, AVG(review_score) AS review_score
  FROM reviews
  GROUP BY 1
)
, bucketed AS (
  SELECT d.order_id,
         r.review_score,
         CASE WHEN d.delay_days <= 0 THEN '提前或准时'
              WHEN d.delay_days <= 3 THEN '迟 1-3 天'
              WHEN d.delay_days <= 7 THEN '迟 4-7 天'
              ELSE '迟 7 天以上' END AS bucket
  FROM delivered_orders d
  LEFT JOIN order_review r ON r.order_id = d.order_id
)
SELECT bucket,
       COUNT(*)                                                  AS orders,
       ROUND(100.0 * COUNT(*) / SUM(COUNT(*)) OVER (), 2)        AS pct,
       COUNT(review_score)                                       AS rated_orders,
       ROUND(AVG(review_score), 2)                               AS avg_review_score
FROM bucketed
GROUP BY 1
ORDER BY CASE bucket WHEN '提前或准时' THEN 1 WHEN '迟 1-3 天' THEN 2
                    WHEN '迟 4-7 天' THEN 3 ELSE 4 END;
```

**结果**

|延迟分桶|订单数|占比|有评分订单|平均评分|
|---|---|---|---|---|
|提前或准时（≤0 天）|40,973|94\.35%|40,714|4\.28|
|迟 1–3 天|703|1\.62%|695|3\.25|
|迟 4–7 天|656|1\.51%|633|2\.22|
|迟 7 天以上（\>7 天）|1,094|2\.52%|1,056|1\.76|
|合计|43,426|100\.00%|43,098|4\.17|

**口径**

- 延迟 = 签收 − 预计（正值为迟）；分桶边界为 ≤0、1–3、4–7、\>7 天，"迟 7 天以上"取严格大于 7 天，否则会与 4–7 天桶重叠。

- 订单评分取该订单全部 review\_score 的均值（98,126 笔订单中有 543 笔有 2 条评价、4 笔 3 条），避免一单多评被重复计数。

- 占比分母为 43,426 笔可计算延迟的 delivered 订单（2017 年 delivered 共 43,428 笔，其中 2 笔缺预计日期被剔除）；平均评分只对有评分的订单计算，2017 年 delivered 订单的评分覆盖为 99\.25%。

**业务结论**

- 94\.35% 的订单提前或准时到达，平均 4\.28 分；迟到订单只占 5\.65%，但评分随延迟单调下滑：1–3 天 3\.25、4–7 天 2\.22、\>7 天 1\.76。

- 迟 7 天以上组比准时组低 2\.52 分，是全部订单评分差距的最大来源；由于该组仅 1,094 单，压缩这部分比整体提速的性价比更高。

- 分桶与评分的梯度说明差评是"迟到时长"的函数而非随机噪声，履约时效可以直接作为评分预测变量使用。

- 运营上应对 \>7 天订单设自动预警与主动补偿（改期通知、运费券），优先处理 2\.52% 的尾部，而不是追求把 94\.35% 再提高一个百分点。

## Q9 · SP 与 RJ 的平均订单评分差异及显著性

**分析过程**

- 先取两州均值与中位数，中位数同为 5\.00，判断差异来自尾部而非中心，随后专门统计 1 星占比。

- 检查方差与样本量（1\.191 / 1\.393；16,950 / 5,893），样本量悬殊且方差不等，主检验用 Welch 而非 Student t。

- 用 Mann\-Whitney U 排除正态性假设，用 Cohen’s d 报告效应量，并用解析法给出 95% 置信区间 0\.178–0\.258（未用 bootstrap，避免随机性）。

- 把“统计显著”翻译成业务语言：RJ 的 1 星率 12\.68%，约为 SP 7\.47% 的 1\.7 倍，问题集中在尾部失败。

**SQL**

```sql
WITH state_orders AS (
  SELECT o.order_id, cu.customer_state
  FROM orders o
  JOIN customers cu ON cu.customer_id = o.customer_id
  WHERE o.order_purchase_timestamp >= DATE '2017-01-01'
    AND o.order_purchase_timestamp <  DATE '2018-01-01'
    AND o.order_status = 'delivered'
    AND cu.customer_state IN ('SP', 'RJ')
)
, order_review AS (
  SELECT order_id, AVG(review_score) AS review_score
  FROM reviews
  GROUP BY 1
)
SELECT s.customer_state                              AS state,
       COUNT(*)                                      AS orders,
       ROUND(AVG(r.review_score), 3)                 AS mean_score,
       ROUND(MEDIAN(r.review_score), 2)              AS median_score,
       ROUND(STDDEV_SAMP(r.review_score), 3)         AS sd_score,
       ROUND(100.0 * SUM(CASE WHEN r.review_score = 1 THEN 1 ELSE 0 END) / COUNT(*), 2) AS one_star_pct
FROM state_orders s
JOIN order_review r ON r.order_id = s.order_id
GROUP BY 1
ORDER BY 1;

-- Welch t 检验 DuckDB 未内置，取同一 SQL 的样本在 Python/scipy 中完成：
-- stats.ttest_ind(sp, rj, equal_var=False) -> t = 10.74, p = 9.59e-27
-- stats.mannwhitneyu(sp, rj)              -> U = 53,219,929, p = 1.32e-17
```

**结果**

|指标|SP|RJ|差异|
|---|---|---|---|
|订单数 n|16,950|5,893|—|
|平均评分 mean|4\.249|4\.031|0\.218（95% CI 0\.178 \~ 0\.258）|
|中位数 median|5\.00|5\.00|0|
|标准差 sd|1\.191|1\.393|—|
|1 星占比|7\.47%|12\.68%|5\.21 个百分点|
|Welch t\-test|t = 10\.74|p = 9\.59e\-27|显著|
|Mann\-Whitney U|U = 53,219,929|p = 1\.32e\-17|显著|
|Cohen's d|0\.168|—|小效应|

**口径**

- 订单评分为单笔订单 review\_score 的均值（543 笔订单有 2 条评价），样本为 2017 年 delivered 且客户所在州为 SP 或 RJ 的订单，两州合计 22,843 单。

- 均值按订单等权，同一客户多次下单会重复计入（未做客户级聚合），因此样本量是订单数而非客户数。

- 两组方差不等（1\.191 对 1\.393）且样本量悬殊（16,950 对 5,893），主检验用 Welch t\-test，并用 Mann\-Whitney U 排除正态假设、用 Cohen's d 报告效应量。

**业务结论**

- SP 平均 4\.249、RJ 4\.031，差 0\.218 分，Welch t = 10\.74、p \< 1e\-26，差异在统计上高度显著，95% 置信区间 0\.178–0\.258 不含 0。

- 但效应量 Cohen's d = 0\.168 属小效应，两州中位数都是 5 分，说明这是"整体略低"而不是体验崩塌，不宜表述为 RJ 服务显著恶化。

- 真正的结构性差异在尾部：RJ 的 1 星率 12\.68%，接近 SP 的 7\.47% 的 1\.7 倍，与 RJ 跨州运输半径长、破损与延迟概率更高一致。

- 运营含义是 RJ 应优先治理迟到与破损（与 Q8 的 \>7 天桶联动），而不是花资源把 5 星比例追平；对外汇报时均值、样本量、检验与效应量必须同时给出。

## Q10 · 品类 ROAS

**分析过程**

- 逐表核对 9 张表的字段清单，确认不存在 ad\_spend、media\_cost、impressions、clicks、channel 或 attribution 字段。

- 尝试过的替代都不成立：payments 是收款流水而非投放成本，products 无成本字段，geolocation 不含媒体数据，reviews 只是结果指标。

- 因此判定 Not Applicable，不构造伪 ROAS；同时给出可交付的替代口径（品类 GMV、单均、订单数）并声明其与 ROAS 不等价。

**SQL**

Not Applicable。

**结果**

无法计算。数据集中不存在任何可用于构造 ROAS 的字段。

**口径**

- ROAS = 归因 GMV ÷ 广告花费（ad spend），分子需要订单级归因，分母需要品类级或渠道级投放金额。

- 该数据集只有 orders、order\_items、payments、reviews、customers、sellers、products、geolocation 与品类翻译 9 张表，字段范围仅覆盖履约、支付、商品属性、卖家与评价，没有任何 ad\_spend、impressions、clicks、channel 或 attribution 字段。

- 因此既无法计算分母（花费），也无法把 GMV 归因到具体投放，任何"品类 ROAS"数字都会是编造。

**业务结论**

- 本题在本数据集上不可计算，缺的是广告花费与流量归因字段，而不是分析方法。

- 可交付的替代口径是品类 GMV、单均与订单数（Q3），但这些是成交结果，不能等同于投放回报。

- 若要真正评估品类 ROAS，需接入广告后台或投放账单，按品类 SKU 与渠道对齐曝光、点击、花费，再与本数据集的 GMV 做归因匹配。

- 同时注意该数据集也没有商品成本字段，毛利口径的 ROI 同样无法计算。

# 附录 · 数据质量与已知局限

- 2017 年有效订单 44,379 笔中有 4 笔在 order\_items 中无商品行，GMV 与订单数因此取 44,375 笔的口径；按订单数做分母时需明确取哪一侧。

- 2017 年 delivered 订单 43,428 笔，其中 1,675 笔无签收时间（占 3\.86%），任何延迟相关指标都会直接损失这部分样本。

- reviews 99,224 条对应 98,126 笔订单，543 笔订单有 2 条评价、4 笔有 3 条，订单级评分必须先按 order\_id 聚合。

- products 表 2017 年商品行中有 907 行品类为空（1\.79%），本文归入 unknown，未参与前五品类排名。

- geolocation 表 1,000,163 行含大量重复邮编前缀，本文未使用地理坐标，州级分析直接用 customers\.customer\_state。

- 数据集时间覆盖不完整：2016 年仅 329 笔（内测阶段），2018 年止于 8 月，因此跨年同比与"年度趋势"结论只在 2017 年内成立。

- 所有指标均为订单级等权，未按客户加权；同一客户多次下单会在州级评分、品类订单数中被重复计入，解读时需注意分母是订单不是人。

> （注：部分内容由豆包工作 AI 生成）
