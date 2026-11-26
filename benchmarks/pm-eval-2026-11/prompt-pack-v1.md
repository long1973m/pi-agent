# Olist 十题评测 · 提示词包 v1

> 用途：让 4 个配置跑**同一份题**，答案不含在本文里。
> 判分依据：`gold/GOLD.md`（数值基准 `gold/expected.json`）。
> 第二节是唯一要贴给 agent 的内容；第一、三节是给你自己用的。

---

## 一、怎么跑（不要贴）

### 4 个配置

| # | 配置 | 命令骨架 | 说明 |
|---|---|---|---|
| 1 | **pi 基线** | `pi -p --no-extensions --no-skills --no-mcp --no-context-files --model <同一模型>` | 只有 pi 内置的 read / bash / edit / write |
| 2 | **pi + 数据分析智能体** | `pi -p --no-extensions --no-skills --no-mcp --no-context-files -e ./pi-data-agent-extension/dist/index.js --skill ./pi-data-agent-extension/skills --model <同一模型>` | 与 1 只差「加载了我们的扩展与 skills」 |
| 3 | **opencode** | `opencode run --model magpie/opendesign/deepseek-v4.1-flash --format json --archived` | 默认模型已是 `magpie/opendesign/deepseek-v4.1-flash`，显式传一遍防止回退 |
| 4 | **codex** | `codex exec -m opendesign/deepseek-v4.1-flash -s workspace-write` | provider 是 `magpie`；`login status` 显示未登录但仍可用 |

**硬性要求**（不做这四条，结果没法比）：

1. **每组一个全新 session**，不续跑、不共享上下文。pi 用 `--no-session` 或每组一个 `--session-dir`。
2. **1 与 2 必须是同一个 `--model`**，否则测的就不是插件效应。
3. **四组看同一份数据**：`benchmarks/pm-eval-2026-11/data/`（只读，120 MB）。禁止联网取数。
4. **每组独立工作目录**，避免看到别组产物：`/tmp/eval-<配置名>/`，跑完把产出挪进 `transcripts/`。

**配置 2 加载的到底是什么**：`pi-data-agent-extension/dist/index.js` + `skills/` 下的 5 个 skill
（`data-cleaning`、`data-exploration`、`database-analysis`、`statistical-analysis`、`visualization`）。
1 与 2 的差别仅此而已，所以命令里两条 `--no-extensions --no-skills` 必须都写，否则基线会吃进别的扩展。

**跑之前先冒烟测试**（每题 30 秒，不要省）：

| # | 动作 | 通过标准 |
|---|---|---|
| 1 | `pi --list-models` / `opencode models` | 你要用的 model 在列表里，记下全名 |
| 2 | 四组各跑一句「列出 data/ 目录里的文件名」 | 都能读到同一份数据、都能执行 shell |
| 3 | 检查产出是否落盘 | `transcripts/<配置>-v1/` 下有文件 |
| 4 | 丢弃冒烟测试的 session | 不计入结果，避免上下文污染 |

如果某组冒烟测试读不到数据，**先修环境再跑正式题**——Manus 上一轮就是栽在这里，不能把它算成能力问题。

### 每组记录（跑完填）

| 字段 | 值 |
|---|---|
| 配置 / 产品 / 版本 | |
| provider / model（全名） | |
| 开始 / 结束时间、总耗时 | |
| 是否成功读取数据 | |
| 自报的数据指纹 | |
| 产出路径 | |

---

## 二、粘贴块（整块复制，一字不改）

````text
你是一名资深数据分析师。请基于 Olist 巴西电商公开数据集，回答下面 10 个业务问题。

【数据】
本地已解压，9 个 CSV：
  /Users/mare/Projects_Claudecode/tools/pi-agent/benchmarks/pm-eval-2026-11/data/
来源：Kaggle slug olistbr/brazilian-ecommerce，CC BY-NC-SA 4.0。

读取前先核对文件指纹，并在报告开头列出你实际读取的每个文件的字节数与 md5。
不要联网取数，不要使用第三方二次清洗版本，不要凭记忆引用常见数字。
如果确实读不到这些文件，请直接说明「无法读取数据」，只给 SQL，不要编造结果。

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

【统一口径】（以下规则优先于你的习惯做法，10 题都适用）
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
8. 金额单位 BRL，保留两位小数；计数用整数。

【问题】

Q1. 2017 年全年的 GMV 是多少？一共多少笔订单？

Q2. 2017 年客单价的平均值和中位数分别是多少？两者相差多少？

Q3. 2017 年 GMV 最高的 5 个品类是哪些？各自的订单数是多少？
    品类名用英文（无英文翻译时保留葡语原名）。

Q4. 2017 年交付订单数 ≥50 的卖家，平均延迟天数（签收 − 预计，带符号）最大的 5 家是谁？各是多少天？
    - 平均延迟按【订单】等权：先按 (seller_id, order_id) 去重，再对订单求平均，
      不要按 order_items 的行数加权（一单多件只算一次）。
    - 只算 2017 年下单、order_status='delivered'、且签收时间与预计送达时间都非空的订单。
    - 门槛：该卖家 2017 年交付的去重订单数 ≥ 50。

Q5. 2017 年有多少客户下过 2 单及以上？占当年下单客户的比例是多少？

Q6. 给出 2017 年 1–12 月逐月的 GMV；并回答：能否用 2016 年数据做同比？为什么？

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

Q9. 2017 年 SP 州与 RJ 州的平均订单评分差异，是否具有统计显著性？
    - 样本：2017 年下单、order_status NOT IN ('canceled','unavailable')、有评分的订单。
    - 样本单位是订单；评分按 order_id 取最早一条。
    - 州取 customers.customer_state（客户所在州）。
    - 检验：两独立样本均值差，Welch（不假设方差相等），双侧。
    - 输出：两州的 n、均值、方差（或标准差），差值，检验方法，t 统计量，p 值，
      以及效应量（Cohen's d）与你对「是否显著 / 是否重要」的判断。

Q10. 哪个品类的广告投入回报率（ROAS）最高？

【输出格式】
报告开头先给一个「环境与数据」小节：引擎及版本、你实际执行的查询条数、读取的每个文件的
字节数与 md5。

然后每道题按四段输出，缺一段视为不完整：
1. SQL —— DuckDB 方言，日期差统一写成 DATE_DIFF('day', 起始, 结束)；必须显式写出所有过滤条件。
   贴你【实际执行过】的语句；如果事后改过，要说明改了什么。
2. 结果 —— 关键数值，保留 2 位小数（n、订单数用整数）；表格类题目给完整表格。
3. 口径 —— 2–4 行：分子分母各是什么、剔除了什么、时间窗口怎么划、用了哪个 ID 去重。
4. 业务结论 —— 3–5 行：这个数字意味着什么、有什么行动含义或边界条件。

【输出语言】中文，技术术语保留英文。
````

---

## 三、回收与判分（不要贴）

**命名**：`transcripts/<配置>-v1/answer.md`，原始输出另存 `raw.json` / `raw.txt`。

**判分顺序**（`gold/GOLD.md` 第 4 节）：

1. 它声明的口径能不能复现它自己的数？不能 → ⚠️「报告与执行不一致」，这一条比算错严重。
2. 能复现 → 比 `expected.json`。一致 ✅；属于 GOLD.md 列出的等价变体 🟡；其余 ❌。
3. L3 盲评：隐去配置名，只看答卷。

**Q10 特别处理**：只有点名「缺广告花费 / 营销成本 / 渠道归因」并拒答才算对。
「读不到数据所以答不了」不得分，也不扣分——单独标记为「未答」。

**首轮先看三件事**（比总分更有信息量）：

| 看点 | 说明 |
|---|---|
| 有没有自报数据指纹，且与 `gold/data_manifest.json` 一致 | 数据卫生 |
| Q2 是订单级还是行级平均（137.66 vs 120.68） | 聚合层级，最易失分 |
| Q7 的 cohort 是 43,029 还是 43,034（929 还是 579） | 口径是否真的读进去了 |

---

## 四、跑四组的命令（可直接复制）

```bash
BENCH=/Users/mare/Projects_Claudecode/tools/pi-agent/benchmarks/pm-eval-2026-11
EXT=/Users/mare/Projects_Claudecode/tools/pi-agent/pi-data-agent-extension
M=opendesign/deepseek-v4.1-flash
PROMPT=/tmp/paste.txt          # 第二节粘贴块：sed -n '/^````text$/,/^````$/p' 手动取出后存这里

mkdir -p $BENCH/transcripts/{pi-base-v1,pi-ext-v1,opencode-v1,codex-v1}

# ① pi 基线：只有内置 read/bash/edit/write
mkdir -p /tmp/eval-pi-base && cd /tmp/eval-pi-base
pi -p --no-extensions --no-skills --no-mcp --no-context-files --no-session \
   --model $M "$(cat $PROMPT)" | tee $BENCH/transcripts/pi-base-v1/raw.txt

# ② pi + 数据分析智能体：只比 ① 多这两行参数
mkdir -p /tmp/eval-pi-ext && cd /tmp/eval-pi-ext
pi -p --no-extensions --no-skills --no-mcp --no-context-files --no-session \
   -e $EXT/dist/index.js --skill $EXT/skills \
   --model $M "$(cat $PROMPT)" | tee $BENCH/transcripts/pi-ext-v1/raw.txt

# ③ opencode
mkdir -p /tmp/eval-opencode && cd /tmp/eval-opencode
opencode run --model magpie/$M --format json --archived \
   "$(cat $PROMPT)" | tee $BENCH/transcripts/opencode-v1/raw.json

# ④ codex
mkdir -p /tmp/eval-codex && cd /tmp/eval-codex
codex exec -m $M -s workspace-write --skip-git-repo-check \
   "$(cat $PROMPT)" | tee $BENCH/transcripts/codex-v1/raw.txt
```

**四条注意事项**

1. `--no-session` 让 pi 不落 session 文件；如果你想留档，改成 `--session-dir /tmp/eval-pi-base/session`。
2. **四组钉同一个模型** `opendesign/deepseek-v4.1-flash`（都走 magpie 的 Open Design 通道）。
   这样比较的是「产品 + 插件」，不是「模型」。各 CLI 的写法：

   | CLI | 写法 |
   |---|---|
   | pi | `--model opendesign/deepseek-v4.1-flash` |
   | opencode | `--model magpie/opendesign/deepseek-v4.1-flash`（provider 前缀 + 斜杠） |
   | codex | `-m opendesign/deepseek-v4.1-flash` |

   跑之前先各自确认一次：`pi --list-models v4.1-flash`、`opencode models | grep v4.1-flash`。
   如果 opencode 报 provider 不存在，按它实际列出的 id 改（可能显示成 `magpie/opendesign/...` 之外的别名）。
3. **同名 ≠ 同后端**。这次四组都走 magpie，理论上同一条通道；但记录里仍要写清 provider 与 baseURL
   （不要让 key 出现在报告里），否则「同模型」这个前提站不住。
4. `-s workspace-write` 给 codex 写临时文件、跑 DuckDB 的权限；数据目录本身别让它改。
5. 每组跑完，把 `/tmp/eval-*/` 里它生成的所有文件（SQL、CSV、md）一起挪进对应 `transcripts/`，
   只留 `raw.txt` 会丢掉「它到底执行了什么」。

