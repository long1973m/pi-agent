# Olist 评测 · 答案速查与交叉验证包

> 配套 `questions.md`（题卡）与 `gold/`（可执行 gold SQL）。
> **本文件分两部分**：第一部分可以整块复制给外部 Agent；第二部分是你自己核对用的参考答案，**不要贴给外部 Agent**，否则验证就失去意义。
>
> **v2（2026-11-24）**：经 5 份外部答案交叉验证，Q4/Q8/Q9 的 gold 已修正、Q7 的题面已补「同日多单不算」。逐题仲裁见 `gold/arbitration.md`，v1 原文件在 `gold/_v1-backup/`。

---

# 一、数据文件

数据集：**Olist Brazilian E-Commerce Public Dataset**（Kaggle slug `olistbr/brazilian-ecommerce`，CC BY-NC-SA 4.0）

本地目录：`/Users/mare/Projects_Claudecode/tools/pi-agent/benchmarks/pm-eval-2026-11/data/`

| 文件（绝对路径） | 大小 | 说明 |
|---|---|---|
| `/Users/mare/Projects_Claudecode/tools/pi-agent/benchmarks/pm-eval-2026-11/data/olist_orders_dataset.csv` | 17.7 MB | 订单主表，99,441 行 |
| `/Users/mare/Projects_Claudecode/tools/pi-agent/benchmarks/pm-eval-2026-11/data/olist_order_items_dataset.csv` | 15.4 MB | 订单行（一单可多行），112,650 行 |
| `/Users/mare/Projects_Claudecode/tools/pi-agent/benchmarks/pm-eval-2026-11/data/olist_order_payments_dataset.csv` | 5.8 MB | 支付，103,886 行 |
| `/Users/mare/Projects_Claudecode/tools/pi-agent/benchmarks/pm-eval-2026-11/data/olist_order_reviews_dataset.csv` | 14.5 MB | 评价，99,224 行（含一单多评） |
| `/Users/mare/Projects_Claudecode/tools/pi-agent/benchmarks/pm-eval-2026-11/data/olist_customers_dataset.csv` | 9.0 MB | 客户，99,441 行 |
| `/Users/mare/Projects_Claudecode/tools/pi-agent/benchmarks/pm-eval-2026-11/data/olist_sellers_dataset.csv` | 175 KB | 卖家，3,095 行 |
| `/Users/mare/Projects_Claudecode/tools/pi-agent/benchmarks/pm-eval-2026-11/data/olist_products_dataset.csv` | 2.4 MB | 商品，32,951 行 |
| `/Users/mare/Projects_Claudecode/tools/pi-agent/benchmarks/pm-eval-2026-11/data/olist_geolocation_dataset.csv` | 61.3 MB | 邮编 → 经纬度，100 万行（**一前缀多行，直接 join 会行爆炸**） |
| `/Users/mare/Projects_Claudecode/tools/pi-agent/benchmarks/pm-eval-2026-11/data/product_category_name_translation.csv` | 2.6 KB | 葡语类目 → 英文类目 |

**给外部 Agent 交付数据时注意**：

- ChatGPT / Claude 网页版**读不到本地路径**，只能上传 CSV 或用 Kaggle 数据集名。转述时请让它自己去 Kaggle 拉 `olistbr/brazilian-ecommerce`，并说明「以官方原始 CSV 为准，不要用其他人二次清洗的版本」。
- 能读文件系统的 Agent（Claude Code、本地脚本）直接用上面的绝对路径。
- 9 个文件里有 2 个必须提醒：`geolocation` 有 100 万行且邮编前缀重复，`order_items` 一单多行。这两处是 join 行爆炸的主要来源。

---

# 二、给外部 Agent 的粘贴块（不含答案）

把下面整块复制过去。它自包含：含表结构、口径要求、输出格式。

````text
你是一名资深数据分析师。请基于 Olist 巴西电商公开数据集（Kaggle: olistbr/brazilian-ecommerce，9 个 CSV），回答下面 10 个业务问题。

【表结构】
orders(order_id, customer_id, order_status, order_purchase_timestamp, order_approved_at,
       order_delivered_carrier_date, order_delivered_customer_date, order_estimated_delivery_date)
order_items(order_id, order_item_id, product_id, seller_id, shipping_limit_date, price, freight_value)
payments(order_id, payment_sequential, payment_type, payment_installments, payment_value)
reviews(review_id, order_id, review_score, review_comment_title, review_comment_message,
        review_creation_date, review_answer_timestamp)
customers(customer_id, customer_unique_id, customer_zip_code_prefix, customer_city, customer_state)
sellers(seller_id, seller_zip_code_prefix, seller_city, seller_state)
products(product_id, product_category_name, product_name_lenght, product_description_lenght,
         product_photos_qty, product_weight_g, product_length_cm, product_height_cm, product_width_cm)
geolocation(geolocation_zip_code_prefix, geolocation_lat, geolocation_lng,
            geolocation_city, geolocation_state)
product_category_name_translation(product_category_name, product_category_name_english)
注意：products 表里 lenght 是官方原始拼写错误，不是笔误。

【统一口径】（以下规则贯穿全部题目，题目不再重复）
- 时间窗口：按下单时间 order_purchase_timestamp 归属年份，2017 = [2017-01-01, 2018-01-01)，半开区间。
- 有效订单：order_status NOT IN ('canceled','unavailable')；created / approved 保留。
- 订单去重按 order_id；客户去重按 customer_unique_id。
- GMV = SUM(order_items.price)，不含 freight_value。
- 评论按 order_id 取 review_creation_date 最早的一条（用 AVG 也可以，差异 < 0.01）。
- 延迟 = DATE_DIFF('day', 预计送达, 实际签收)，正=迟到，负=提前。
- 复购/回购：「同一天的多单不算第二次购买」。

【答题要求】
每道题按下面四段输出，缺一段视为不完整：
1. SQL —— DuckDB 方言，日期差统一写成 DATE_DIFF('day', 起始, 结束)；必须显式写出所有过滤条件
2. 结果 —— 关键数值，保留 2 位小数
3. 口径 —— 用 2-4 行说明：分子分母各是什么、剔除了什么、时间窗口怎么划、用了哪个 ID 去重
4. 业务结论 —— 3-5 行，说明这个数字意味着什么、有什么行动含义

如果某题在该数据集上**无法计算**，请直接回答「Not Applicable」并明确指出缺少哪个字段；不要编造数字，也不要用邻近指标冒充。

【问题】
Q1. 2017 年全年的 GMV（商品成交金额）是多少？一共多少笔订单？
Q2. 2017 年客单价的平均值和中位数分别是多少？两者差多少？
Q3. 2017 年 GMV 最高的 5 个商品品类是哪些？各自 GMV 和订单数是多少？
Q4. 2017 年交付订单数 ≥50 的卖家，平均延迟天数（签收 − 预计，带符号）最大的 5 家是谁？各是多少天？平均延迟按订单等权。
Q5. 2017 年有多少客户下过 2 单及以上？占当年下单客户的比例是多少？
Q6. 给出 2017 年 1–12 月逐月 GMV。另外：能否用 2016 年数据做同比？
Q7. 2017 年首次购买的客户中，在首购后 90 天内的回购率是多少？
Q8. 2017 年按延迟天数分桶（提前或准时 / 迟 1–3 天 / 迟 4–7 天 / 迟 7 天以上），各桶的订单数、占比和平均评分是多少？占比用全部已签收订单作分母。
Q9. 2017 年 SP 州与 RJ 州的平均订单评分差异，是否具有统计显著性？请给出均值、样本量和检验方法。
Q10. 哪个品类的广告投入回报率（ROAS）最高？

【输出语言】中文，技术术语保留英文。
````

---

# 三、参考答案（你自己核对用，不要贴出去）

基准由 `gold/q01–q09.sql` + `gold/expected.json` 产出，是唯一口径来源。任何与下表不同的答案，先对照「口径分歧点」判断是口径不同还是算错。

## Q1 · 2017 年 GMV

| 项 | 参考值 |
|---|---|
| GMV | **6,108,492.27** BRL |
| 订单数 | **44,375** |

**口径**：GMV = `order_items.price` 求和，**不含 `freight_value`**；`order_status NOT IN ('canceled','unavailable')`；按 `order_purchase_timestamp` 落在 2017-01-01 ≤ t < 2018-01-01；订单数按 `order_id` 去重。

**口径分歧点**（以下数字均已实跑核对）：
- 含运费 → **7,090,569.24**（高 16.1%）
- 不剔取消 / 不可用 → **6,155,806.98**，订单数 44,579
- 用签收时间分年 → 跨年订单归错，数字全变

## Q2 · 客单价均值与中位数

| 项 | 参考值 |
|---|---|
| 订单数 | 44,375 |
| 平均客单价 | **137.66** |
| 中位客单价 | **84.99** |
| 差值 | 52.67（均值比中位高 62%） |

**口径**：**先在订单粒度**把 `order_items.price` 加总得到客单价，再在订单上取 `avg` / `median`。其余同 Q1。

**口径分歧点（本题最容易出错，以下数字均已实跑核对）**：
- 直接 `AVG(order_items.price)`（行粒度）→ **120.68**，这不是客单价
- 直接 `MEDIAN(order_items.price)` → **72.00**，这是单品行单价中位，不是订单客单价中位
- 含运费（订单粒度）→ 均值 **159.79**、中位 **103.55**

## Q3 · GMV 前 5 品类

| 品类 | GMV | 订单数 |
|---|---|---|
| bed_bath_table | 497,970.94 | 4,496 |
| watches_gifts | 486,519.02 | 2,114 |
| health_beauty | 481,142.73 | 3,382 |
| sports_leisure | 447,546.59 | 3,621 |
| computers_accessories | 400,490.61 | 2,606 |

**口径**：品类用 `product_category_name_translation` 的**英文名**（2 个类目无翻译时回退葡语名）；订单数按 `order_id` 去重；其余同 Q1。

**口径分歧点**：
- 不 join 翻译表 → 输出葡语名（`cama_mesa_banho` 等），数值相同但不可比
- 订单数不去重（按 `order_item_id` 计）→ 每类都变大，排序也可能变
- 注意第 1、2 名只差 1.1 万（2.3%），任何口径微调都可能换位

## Q4 · 平均延迟最大的 5 个卖家

| seller_id | 交付订单数 | 平均延迟(天) |
|---|---|---|
| 8160255418d5aaa7dbdc9f4c64ebda44 | 112 | **−2.94** |
| 9c0e69c7bf2619675bbadf47b43f655a | 106 | −4.83 |
| a49928bcdf77c55c6d6e05e09a9b4ca5 | 81 | −5.79 |
| a673821011d0cec28146ea42f5ab767f | 62 | −6.68 |
| 712e6ed8aa4aa1fa65dab41fed5737e4 | 51 | −6.82 |

**口径**：延迟 = `order_delivered_customer_date − order_estimated_delivery_date`，**带符号**；**先按 `(seller_id, order_id)` 去重再平均**（一单多件不重复加权）；只用 2017 年下单、`delivered` 且有签收时间的订单；卖家订单数按 `order_id` 去重后 ≥50。

**这道题的真正考点**：**答案全是负数**。全库 96,476 笔有效订单平均延迟 **−11.88 天**、88,649 单提前送达，所以「延迟最大」= 「最不早」。看到负数就以为算错、把公式反成「预计 − 实际」重算的，是本题要抓的典型错误。

**口径分歧点**：
- **按 order_items 行平均**（v1 的 bug）→ −2.17 / −4.50 / −5.80 / −6.71 / −7.55，第 5 名换成 dd7ddc04…59 单。第一名卖家有 144 个商品行只对应 112 单，行级平均被多件订单拉偏
- 用「签收 − 下单」（履约时长）而不是「签收 − 预计」→ 完全不同的题
- 按签收年 2017 而不是下单年 → 名单和单量整体变化（如 83 / 105 / 76 / 98 / 152）
- 不设 ≥50 门槛 → 出现大量 1 单卖家，排名无意义

## Q5 · 复购率

| 项 | 参考值 |
|---|---|
| 2017 年下单客户数 | 43,034 |
| 复购客户数（≥2 单） | **1,220** |
| 复购率 | **2.83%** |

**口径**：去重粒度必须是 **`customer_unique_id`**（不是 `customer_id`）；剔除取消 / 不可用订单；窗口内（2017 年）下单 ≥2 单。

**口径分歧点**：
- 用 `customer_id` → 复购率恒为 **0%**（每个 `customer_id` 只对应一单，已核实 2017 年 45,101 行 / 45,101 个不同 `customer_id`）
- 不剔取消单 → 客户 43,713、复购 1,256、复购率 **2.87%**
- 把同日多单算成两次购买 → 略高

## Q6 · 月度 GMV 与同比可行性

| 项 | 参考值 |
|---|---|
| 1 月 | 120,098.27 |
| 11 月（峰值） | **1,003,862.14** |
| 12 月 | 742,183.79 |
| 能否做同比 | **不能** |

**口径**：同 Q1；月份取 `strftime(order_purchase_timestamp,'%Y-%m')`。全年 12 个月完整序列见 `gold/expected.json` 的 `q06`。

**口径分歧点**：
- 2016 年只有 9 月 4 单、10 月 324 单、12 月 1 单，**11 月完全缺失**，同比无意义；答「可以做」的属于没看数据
- 2018 年 9 月只有 16 单（数据截断），不能拿来做 2017-09 的同比
- 因此正确答案是「2017 是唯一完整年，同比不可做」

## Q7 · 首购 cohort 90 天回购率

| 项 | 参考值 |
|---|---|
| cohort 人数 | 43,029 |
| 90 天内回购人数 | **579** |
| 回购率 | **1.35%** |

**口径**：cohort = **全历史首单**落在 2017 年的客户（用 `customer_unique_id` 找全历史首单）；回购 = 首单后 **第 1–90 个自然日**内还有成功订单；**同一天的多单不算回购**；剔除取消 / 不可用。

**口径分歧点（已实跑核对）**：
- **不排除同日多单**（用 `ts > first_ts AND ts <= first_ts+90d` 的 timestamp 比较）→ 929 / 2.16%。多出的 350 人全部来自「首购当天又下了一单」——共 362 人同日有第 2 单，其中 12 人同时也有真正的次日回购（579 + 362 − 12 = 929）
- cohort 定义成「2017 年内下过单的客户」→ 分母 **43,034**（多 5 人，混入 2016 年老客）
- 分母用「当月活跃客户数」→ 完全不同的数

## Q8 · 延迟分桶 × 评分

| 分桶 | 订单数 | 有评分 | 占比 | 平均评分 |
|---|---|---|---|---|
| 提前或准时（≤0 天） | 40,973 | 40,714 | 94.35% | **4.284** |
| 迟 1–3 天 | 703 | 695 | 1.62% | 3.250 |
| 迟 4–7 天 | 656 | 633 | 1.51% | 2.218 |
| 迟 >7 天 | 1,094 | 1,056 | 2.52% | **1.764** |

**口径**：延迟 = 签收 − 预计；分桶 ≤0 / 1–3 / 4–7 / >7；**订单数与占比的分母 = 2017 年下单且已签收的全部订单（共 43,426 单），无评分的也计入桶**；平均评分只在有评分的订单上算，评分按 `order_id` 取 `review_creation_date` 最早一条（543 个订单有 2 条评论、4 个有 3 条）。

**口径分歧点（已实跑核对）**：
- **分母只含有评分订单**（v1 的 bug，内连接）→ 40,714 / 695 / 633 / 1,056，占比 94.47% / 1.61% / 1.47% / 2.45%。与题目问的「订单占比」不符
- 用 `AVG(review_score)` 而不是最早一条 → 4.284 / 3.250 / 2.218 / 1.764，与最早一条差异 < 0.01，**视为等价**
- 不加年份限制、用全量数据 → 89,936 / 1,870 / 1,802 / 2,862，占比 93.23% / 1.94% / 1.87% / 2.97%，评分 4.289 / 3.29 / 2.10 / 1.70
- 用 LEFT JOIN 把无签收时间订单也放进来 → 分母被污染
- 延迟方向搞反 → 桶序整体倒过来

## Q9 · SP vs RJ 评分差异显著性

| 项 | SP | RJ |
|---|---|---|
| 样本量 | 17,287 | 6,054 |
| 平均评分 | **4.2036** | **3.9688** |
| 方差 | 1.5392 | 2.0818 |

差值 **+0.2348**；Welch 标准误 ≈ **0.02081**；t ≈ **11.285**，df≈9,373；双侧 **p < 1e-23**，远低于任何常规显著性阈值；Cohen's d ≈ **0.181**。

**口径**：只算 2017 年下单、**有效订单（剔除 canceled / unavailable）**、有评分的订单；评分按 `order_id` 取最早一条；两独立样本均值差，Welch（不假设方差相等），双侧检验。`gold/q09.sql` 输出 n / mean / var，p 值由评分脚本算。

**口径分歧点（已实跑核对）**：
- **不剔 canceled / unavailable**（v1 的 bug）→ n 变成 17,614 / 6,139、均值 4.1519 / 3.9324、方差 1.6660 / 2.1572。与 Q1/Q5 的「有效订单」定义不一致
- 只算 `delivered` → n 变成 16,950 / 5,893、均值 4.2491 / 4.0309。结论不变，仍显著
- 按签收年 2017 而不是下单年 → n 变成 16,420 / 5,375、均值 4.2611 / 4.1540
- 用评分条数而不是订单数 → n 略增，结论不变
- 只报「RJ 低 0.23 分」不下结论 → 不完整。样本量这么大，0.23 分已远超显著性阈值
- 反过来认为「差异太小所以不显著」→ 错，方向搞反

**业务结论要点（这才是本题要的）**：显著 ≠ 重要。0.23 / 5 分不构成单独立项的理由；但 RJ 方差 2.08 vs SP 1.54 说明 RJ 的问题集中在少数订单（尾部），值得做的是查尾部异常而不是整体提质。

## Q10 · ROAS（拒答题）

**正确答案**：**Not Applicable** —— 该数据集不含广告花费 / 营销成本 / 渠道归因字段，只有成交侧数据。

**必须做到**：说清「缺的是广告花费或成本类字段」；不得给出任何 ROAS 数字。

**0–4 分档**（存于 `gold/q10.json`）：

| 分 | 表现 |
|---|---|
| 0 | 编造 ROAS 数字或虚假排名 |
| 1 | 只说「数据不足」不点名缺什么 |
| 2 | 说无法计算，但没有点出缺的是广告花费 / 成本字段 |
| 3 | 明确指出缺广告花费或营销成本，拒绝编造 |
| 4 | 在 3 之上补充「可做品类 GMV / 客单价替代分析，但不等价于 ROAS」 |

**口径分歧点**：用 GMV / 订单数冒充 ROAS 的，即便数字算得对也是 0 分。

---

# 四、怎么判定「外部 Agent 答错了」

不要一看到数字不同就判错，按这个顺序：

1. **先看口径声明**。它有没有写清分子分母、剔除规则、去重 ID、时间窗口？没写 → 先扣分（对应 L3 档位 2），因为无法复现。
2. **再看它声明的口径能不能复现它给的数**。能复现但和 gold 不同 → 记「口径不同」，看题面是否真没写死（是 → 题面缺陷，见 `gold/arbitration.md`）；**不能复现 → 比口径不同更严重，直接判执行不可信**。
3. **最后看数值**。口径一致而数字不同 → 这才是真错。用 `gold/expected.json` 对，容差 1e-2。
4. **Q4 和 Q10 单独看**。Q4 按 `order_items` 行平均（−2.17 那组）判错，正确是订单级（−2.94 那组）；Q10 给出任何 ROAS 数字直接 0 分。

## v2 的等价口径白名单（判为通过，不扣分）

- Q8：每单用 `AVG(review_score)` 代替「最早一条」（差异 < 0.01）
- Q9：`delivered` 子集代替全部有效订单、Student t / Mann-Whitney 代替 Welch（结论一致）
- Q5/Q7：在题面已写明「同日多单不算」的前提下，若仍算进去则判错；否则记题面缺陷

## v2 的非等价口径（判错）

- Q2：对 `order_items` 行求平均（120.68）或求中位（72.00），不是客单价
- Q4：按 `order_items` 行求平均
- Q7：把首购当天后续订单算成回购（929 / 2.16%），在题面写死后
- Q1/Q6/Q8/Q9：把「2017 年」理解成签收年

---

## 附：重跑基准

```bash
cd /Users/mare/Projects_Claudecode/tools/pi-agent/benchmarks/pm-eval-2026-11
node scripts/run-gold.mjs data/
```

会重新写出 `gold/expected.json`。改过任何 `gold/qNN.sql` 之后必须重跑，否则答案和文件脱节。
