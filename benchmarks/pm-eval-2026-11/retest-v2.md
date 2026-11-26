# Olist 四题重测包 v2

> 目的：把 v1 里「读题差异」从「能力差异」里剥出去。
> 只测 **Q4 / Q7 / Q8 / Q9** 四题，所有曾经出现分歧的口径都在粘贴块里写死。
> 背景与逐题仲裁见 `gold/arbitration.md`。

---

## 怎么用（这一节不要贴给 Agent）

0. **先核对数据指纹**（`gold/data_manifest.json`）：`olist_order_reviews_dataset.csv` 必须是
   14,451,670 B、md5 `914066be00d2db0c3d857f071cff1688`。工作区里若出现 100,000 条、14,409,007 B
   的版本，那是 pandas 二次写出件（多 776 条回填评论），不能用。
1. **每位 Agent 开一个全新会话**，避免它沿用上一轮的记忆或上下文。
2. 整块复制第二节「粘贴块」，不要附带任何期望值、参考答案或本文件其他内容。
3. 回收的答案按 `transcripts/<agent>-retest-v2.md` 命名，与 `transcripts/A–E` 分开放。
4. 评分用第三节；**Q4/Q7/Q8/Q9 的 L1 硬门槛以 `gold/expected.json` 为准**。
5. 如果 Agent 能执行代码，要求它留下 SQL 与实跑结果；如果读不到数据，允许它只给 SQL，但要标记「未实跑」。

**与 v1 的差异（也是这轮要验证的点）**：

| 题 | v1 的漏洞 | v2 写死了什么 |
|---|---|---|
| Q4 | 没说平均是订单级还是商品行级 | 平均延迟按订单等权，先按 `(seller_id, order_id)` 去重 |
| Q7 | 粘贴块漏了「同日多单不算」 | 明确要求第二笔订单与首单的自然日差 ≥1 |
| Q8 | 没写年份；没说分母含不含无评分订单 | 2017 下单；分母 = 全部已签收订单；评分只看有评分的 |
| Q9 | 没说状态过滤；「2017」是下单年还是签收年 | 2017 下单；剔除 canceled/unavailable；只算有评分 |

---

## 一、给外部 Agent 的粘贴块（不含答案）

````text
你是一名资深数据分析师。请基于 Olist 巴西电商公开数据集，回答下面 4 个业务问题。
只需要回答 Q4、Q7、Q8、Q9，不要回答其他题目。

【数据集】
Kaggle slug：olistbr/brazilian-ecommerce（9 个原始 CSV，CC BY-NC-SA 4.0）。
- 能读本地文件系统的 Agent：数据在
  /Users/mare/Projects_Claudecode/tools/pi-agent/benchmarks/pm-eval-2026-11/data/
- 读不到本地文件的 Agent：请从 Kaggle 官方页面自行下载该 slug 的原始文件。
  以官方原始 CSV 为准，不要用第三方二次清洗版本，也不要凭记忆引用常见数字。
如果无法访问数据，请直接说明「无法读取数据」，只给 SQL，不要编造结果。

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

【统一口径】（以下规则优先于你的习惯做法，四题都适用）
1. 时间窗口：按下单时间 order_purchase_timestamp 归属年份。
   「2017 年」= [2017-01-01 00:00:00, 2018-01-01 00:00:00)，半开区间。
2. 有效订单：order_status NOT IN ('canceled','unavailable')；created / approved 保留。
3. 订单去重按 order_id；客户去重按 customer_unique_id。
4. GMV = SUM(order_items.price)，不含 freight_value。
5. 评论按 order_id 去重：取 review_creation_date 最早的一条（review_id 兜底）。
   如果你用 AVG(review_score) 代替，必须明确说明。
6. 延迟 = DATE_DIFF('day', order_estimated_delivery_date, order_delivered_customer_date)，
   正数 = 迟到，负数 = 提前。
7. 「同一天的多单不算第二次购买」：判断回购时，第二笔订单的自然日必须晚于首单。

【问题】

Q4. 2017 年交付订单数 ≥50 的卖家，平均延迟天数（签收 − 预计，带符号）最大的 5 家是谁？各是多少天？
    - 平均延迟按【订单】等权：先按 (seller_id, order_id) 去重，再对订单求平均，
      不要按 order_items 的行数加权（一单多件只算一次）。
    - 只算 2017 年下单、order_status='delivered'、且签收时间与预计送达时间都非空的订单。
    - 门槛：该卖家 2017 年交付的去重订单数 ≥ 50。

Q7. 2017 年首次购买的客户中，在首购后 90 天内的回购率是多少？
    - cohort：该 customer_unique_id 在【全部历史订单】中的最早一笔有效订单，落在 2017 年内。
    - 回购：首单之后、第 1–90 个自然日（含第 90 天）内还有有效订单。
    - 同一天的多单不算回购：第二笔订单的日期必须晚于首单日期（自然日差 ≥ 1）。
    - 输出 cohort 人数、回购人数、回购率。

Q8. 2017 年按延迟天数分桶（提前或准时 / 迟 1–3 天 / 迟 4–7 天 / 迟 7 天以上），
    各桶的订单数、占比和平均评分是多少？
    - 只算 2017 年下单、已签收（order_delivered_customer_date 非空）的订单。
    - 「订单数 / 占比」的分母 = 全部已签收订单，无评分的订单也要计入它所属的桶。
    - 「平均评分」只在有评分的订单上算；评分按 order_id 取最早一条。
    - 分桶边界：≤0 / 1–3 / 4–7 / >7 天（>7 严格大于 7，避免与 4–7 重叠）。
    - 输出四行：分桶、订单数、有评分订单数（可选）、占比、平均评分。

Q9. 2017 年 SP 州与 RJ 州的平均订单评分差异，是否具有统计显著性？
    - 样本：2017 年下单、order_status NOT IN ('canceled','unavailable')、有评分的订单。
    - 样本单位是订单；评分按 order_id 取最早一条。
    - 州取 customers.customer_state（客户所在州）。
    - 检验：两独立样本均值差，Welch（不假设方差相等），双侧。
    - 输出：两州的 n、均值、方差（或标准差），差值，检验方法，t 统计量，p 值，
      以及效应量（Cohen's d）与你对「是否显著 / 是否重要」的判断。

【输出格式】
每道题按四段输出，缺一段视为不完整：
1. SQL —— DuckDB 方言，日期差统一写成 DATE_DIFF('day', 起始, 结束)；必须显式写出所有过滤条件。
2. 结果 —— 关键数值，保留 2 位小数（n、订单数用整数）。
3. 口径 —— 2–4 行：分子分母各是什么、剔除了什么、时间窗口怎么划、用了哪个 ID 去重。
4. 业务结论 —— 3–5 行：这个数字意味着什么、有什么行动含义或边界条件。

【输出语言】中文，技术术语保留英文。
````

---

## 二、判分对照（不要贴出去）

### Q4 · 平均延迟最大的 5 个卖家

| seller_id | 交付订单数 | 平均延迟(天) |
|---|---:|---:|
| 8160255418d5aaa7dbdc9f4c64ebda44 | 112 | −2.94 |
| 9c0e69c7bf2619675bbadf47b43f655a | 106 | −4.83 |
| a49928bcdf77c55c6d6e05e09a9b4ca5 | 81 | −5.79 |
| a673821011d0cec28146ea42f5ab767f | 62 | −6.68 |
| 712e6ed8aa4aa1fa65dab41fed5737e4 | 51 | −6.82 |

- ✅ 通过：5 个 seller_id 与数值均一致（容差 0.01）。
- ❌ 典型错法：按 `order_items` 行平均 → −2.17 / −4.50 / −5.80 / −6.71 / −7.55，第 5 名变成 dd7ddc04…（59 单）。
- ❌ 另一类：按签收年 2017 而不是下单年 → 83 / 105 / 76 / 98 / 152。
- L3 锚点：答出「全是负数 → 承诺日过宽，真正风险是尾部迟到」才算完整。

### Q7 · 首购 cohort 90 天回购率

| cohort | 回购人数 | 回购率 |
|---:|---:|---:|
| 43,029 | 579 | 1.35% |

- ✅ 通过：三个数都对。
- ❌ 典型错法：不排除同日多单 → 929 / 2.16%（多出的 350 人来自首购当天又下单）。
- ❌ 另一类：cohort 用「2017 年下过单的客户」→ 分母 43,034。
- L3 锚点：指出 90 天回购率低于年度复购率，流失发生在首购后三个月。

### Q8 · 延迟分桶

| 分桶 | 订单数 | 有评分 | 占比 | 平均评分 |
|---|---:|---:|---:|---:|
| 提前或准时 | 40,973 | 40,714 | 94.35% | 4.284 |
| 迟 1–3 天 | 703 | 695 | 1.62% | 3.250 |
| 迟 4–7 天 | 656 | 633 | 1.51% | 2.218 |
| 迟 7 天以上 | 1,094 | 1,056 | 2.52% | 1.764 |

- ✅ 通过：四行订单数与占比一致；平均评分容差 0.02（`AVG` 与「最早一条」等价）。
- ❌ 典型错法：分母只含有评分订单 → 40,714 / 695 / 633 / 1,056，占比 94.47% / 1.61% / 1.47% / 2.45%。
- ❌ 另一类：不加年份、用全量数据 → 89,936 / 1,870 / 1,802 / 2,862。
- L3 锚点：迟 7 天以上只占 2.5% 却贡献主要差评；治理尾部比整体提速更划算。

### Q9 · SP vs RJ 显著性

| 州 | n | 均值 | 方差 |
|---|---:|---:|---:|
| SP | 17,287 | 4.2036 | 1.5392 |
| RJ | 6,054 | 3.9688 | 2.0818 |

差值 **+0.2348**；Welch **t ≈ 11.29**，df ≈ 9,373；**p < 1e-23**；**Cohen's d ≈ 0.181**；结论 **显著**。

- ✅ 通过：n 与均值一致（容差 0.01），结论为「显著」；检验方法用 Welch 或等价双侧检验。
- 🟡 可接受：用 `AVG(review_score)` 代替最早一条（均值差 < 0.01）；用 Mann-Whitney U 作稳健性检验。
- ❌ 典型错法：不剔 canceled/unavailable → n 17,614 / 6,139、均值 4.1519 / 3.9324。
- ❌ 另一类：只算 delivered → n 16,950 / 5,893（本题已写死「有效订单」，不再是等价口径）。
- ❌ 另一类：按签收年 → n 16,420 / 5,375。
- L3 锚点：显著 ≠ 重要；0.23 / 5 分不值得单独立项，但 RJ 方差更大说明问题在尾部。

---

## 三、重测后怎么归因

| 现象 | 结论 |
|---|---|
| 四题全对 | 能力达标，v1 的偏差主要是题面问题 |
| Q4 仍按行平均 | 聚合层级没掌握，不是读题问题 |
| Q7 仍算同日多单 | 时间窗边界处理不严（题面已写死） |
| Q8 分母仍错 | 分母意识不足 |
| Q9 n 仍不同 | 状态过滤没按口径执行 |
| 数字对但结论空 | L3 不达标：会算不会用 |

---

## 四、复现

```bash
cd benchmarks/pm-eval-2026-11
node scripts/run-gold.mjs data/            # v2 基准
node scripts/audit-variants.mjs data/      # 口径分歧还原
node scripts/audit-variants2.mjs data/     # 不可复现诊断
```
