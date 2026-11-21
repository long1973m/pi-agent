# Pi Data Agent 提示词注入对照表

> 生成时间：2026-11-21 ｜ 代码基线：v0.23.0（`0613fb1`）
> 代码目录：`pi-data-agent-extension/`
> 用途：改提示词前先查这张表，确认「改哪里、影响谁、有没有预算」。

---

## 0. 一张图

```mermaid
flowchart TD
  subgraph 主对话上下文
    A[P-01 固定身份与规则] --> B[P-02 数据导航]
    B --> C[P-03 高频分析 / P-04 指标定义]
    C --> D[P-05 查询记忆]
    D --> E[P-06 确认口径 / P-07 已验证口径]
    E --> F[P-08 字典权重 / P-09 报告规则]
    G[P-10~P-27 十八个工具定义] --> H[模型]
    F --> H
    I[P-28~P-32 五个技能目录] --> H
  end
  H --> J[工具执行]
  J --> K[P-33 L2 语义附注]
  J --> L[P-34 口径徽标 / 警示 / provenance]
  J --> M[P-35 歧义拦截]
  M --> N[P-36 ask_clarification 结构化选项]
  N --> E
  subgraph 旁路独立 LLM 调用
    Q1[Q-01 看板提案]
    Q2[Q-02 字典推断]
    Q3[Q-03 分析报告]
    Q4[Q-04 定时报告叙述]
  end
```

怎么读：上半部分是每次对话都会进入模型上下文的内容；下半部分是「执行后才补进去」的反馈；右下角是不进主对话、单独调模型的提示词。

---

## 1. 主对话注入口总表

| ID | 注入口 | 时机 | 进入方式 | 预算 / 上限 | 代码位置 |
|----|--------|------|----------|-------------|----------|
| P-01 | 固定身份与规则 | 每轮 | 系统提示追加 | 无显式上限（约 300 字） | `src/index.ts:481` |
| P-02 | 数据导航 | 每轮 | 系统提示追加 | 1600 字符（≈400 token） | `src/index.ts:385`、`src/navigation/nav-context.ts:141` |
| P-03 | 高频/固定分析 | 每轮 | 导航段内 | 最多 10 条 | `src/navigation/nav-context.ts:86` |
| P-04 | 指标定义 | 每轮 | 导航段内 | 最多 20 条 | `src/navigation/nav-context.ts:99` |
| P-05 | 查询记忆 | 每轮 | 系统提示追加 | 1500 字符；召回 3 条 | `src/index.ts:415`、`src/hooks/query-memory.ts:270` |
| P-06 | 用户确认口径 | 每轮 | 系统提示追加 | 1200 字符；最近 10 条 | `src/index.ts:423` |
| P-07 | 已验证口径 | 每轮 | 系统提示追加 | 1500 字符；最近 5 条 | `src/index.ts:441` |
| P-08 | 字典状态权重 | 每轮 | 系统提示追加 | 固定 5 条规则 | `src/index.ts:464` |
| P-09 | 会话报告规则 | 每轮 | 系统提示追加 | 固定 4 条规则 | `src/index.ts:474` |
| P-10~27 | 18 个工具定义 | 每次请求常驻 | Tool schema | 无显式上限 | `src/index.ts:528`、`src/tools/*.ts` |
| P-28~32 | 5 个技能目录 | 常驻 | `<available_skills>` | 只放名称/描述/路径 | `skills/*/SKILL.md` |
| P-33 | L2 语义附注 | 每次查询后 | 工具结果正文前置 | 800 字符；最多 2 表 | `src/tools/query-data.ts:283` |
| P-34 | 口径徽标/警示/provenance | 每次查询后 | 工具结果正文 | 无单独上限 | `src/tools/query-data.ts:296` |
| P-35 | 歧义拦截 | 触发时 | 工具调用被 block | 一句原因 | `src/hooks/active-questioning.ts:321` |
| P-36 | 结构化反问 | 模型调用时 | `ask_clarification` 参数 | 2–4 个选项 | `src/tools/ask-clarification.ts:64` |

---

## 2. 系统提示词内的九段

### P-01 固定身份与规则（`src/index.ts:481`）

```text
## Pi Data Agent Extension
You are a data analysis assistant powered by DuckDB. ...
Always use the provided tools rather than writing raw SQL in responses.

### Important Rules for query_data tool
- 必带 sql 和 user_intent
- user_intent 必须是用户原话
- 开放式请求先调 ask_clarification

### Table Knowledge Rule
- 不确定表内容时先调 get_table_card，不要猜
```

**改这里会影响**：模型是否直接写 SQL、是否先反问、是否先查表卡片。

### P-02 数据导航（`src/navigation/nav-context.ts:141`）

每张表一行：

```text
- orders · 订单/交易 · 订单主表，含支付与退款状态
- users: 120,000 rows, 18 columns
```

超预算时折叠：

```text
共 37 张表，超出导航预算，已折叠为分类标签：...
请勿猜测表内容——需要任何表的信息时，先调用 get_table_card 工具查看详情。
```

**改这里会影响**：模型是否知道有哪些表、是否倾向于先看卡片。

### P-03 高频/固定分析（`src/navigation/nav-context.ts:86`）

```text
### 用户的高频/固定分析（用户固定或高频复用的问法，优先沿用其口径）
- "上个月复购率" (orders)
```

最多 10 条，来自 `QueryMemoryManager.getPinnedEntries(10)`。

### P-04 指标定义（`src/navigation/nav-context.ts:99`）

```text
### 指标定义（涉及下列指标时，SQL 必须遵守此计算规则）
- 复购率 = 窗口内有 ≥2 次购买的用户 / 购买用户
```

最多 20 条；超出按 `updatedAt` 最近优先截断，并提示「另有 N 条未列出」。

### P-05 查询记忆（`src/hooks/query-memory.ts:270`）

```text
## Query Memory
Previously answered similar questions:
- "上个月复购率" → SQL: SELECT ... → 复购率 18.2%

⚠️ Schema Change Detected: ...
```

召回 3 条；条目上限由 `maxQueryMemoryEntries` 控制（默认 5）。

### P-06 用户确认口径（`src/index.ts:423`）

```text
## User Confirmed Calibers
The user has previously confirmed the following analysis calibers.
Do NOT re-ask about these questions — apply the confirmed assumption directly.
- **Q: 复购率怎么算** → ... (假设...) [时间]
```

最近 10 条，1200 字符截断。

### P-07 已验证口径（`src/index.ts:441`）

```text
## Verified Calibers (已验证口径)
- **Q: ...** → 备注 [日期]
Rules:
- 命中就自动执行已验证 SQL 并标注，不要偷偷改写
- 用户要改口径：先用 use_verified:"off" 跑，再 verify_query(update)
- 用户说「就按这个口径」：调一次 verify_query(confirm)
```

最近 5 条；只给问法和备注，不给 SQL 全文。

### P-08 字典状态权重（`src/index.ts:464`）

```text
[已修正] > [已确认] > [AI推测] > [不确定]
- uncertain 不能当定论；报告里必须写进局限
```

### P-09 会话报告规则（`src/index.ts:474`）

```text
- 完成一轮完整分析后，主动调 generate_session_report
- 用户说「生成报告 / 给我看看结果」时调用
- 不要每调一次工具就生成
- 单次查询的报告用 generate_report
```

---

## 3. 工具定义（P-10~P-27）

工具定义 = 名字 + 说明 + 参数结构，随每次请求常驻。你的工具说明里有大量**行为约束**。

| 工具 | 核心约束 / 提示词作用 | 位置 |
|------|----------------------|------|
| `load_data` | 文件/glob/zip；多文件必须同结构；append 拒绝列漂移；sheet、编码、JSON flatten | `src/tools/load-data.ts:1481` |
| `describe_data` | 结构 + 统计 + 字典状态；引导用户确认字段语义 | `src/tools/describe-data.ts:18` |
| `query_data` | 必带 `user_intent`；开放式先反问；只读；uncertain 警示 | `src/tools/query-data.ts:53` |
| `transform_data` | 写操作，需用户确认 | `src/tools/transform-data.ts:26` |
| `list_datasets` | 列出本地表与 attach 表 | `src/tools/list-datasets.ts:13` |
| `ask_clarification` | 2–4 个选项，每个带 `implied_assumption`；只澄清不执行 | `src/tools/ask-clarification.ts:64` |
| `export_result` | CSV/XLSX/JSON/Parquet；XLSX 带 summary/chart/provenance | `src/tools/export-result.ts:75` |
| `visualize` | 7 类图；超 5000 行自动采样并声明；失败回退 CSV | `src/tools/visualize.ts:77` |
| `show_image` | 路径白名单；过大或不支持时回退文本路径 | `src/tools/show-image.ts:69` |
| `connect_database` | SQLite/MySQL 只读；host 白名单；密码不走工具参数 | `src/tools/connect-database.ts:163` |
| `confirm_dictionary` | 确认/修正/标 uncertain，持久化 | `src/tools/confirm-dictionary.ts:49` |
| `generate_report` | Markdown 分析报告；用户要求才触发 | `src/tools/generate-report.ts:42` |
| `generate_session_report` | 自包含 HTML；完成一轮分析后用 | `src/tools/generate-session-report.ts:34` |
| `get_table_card` | 写 SQL 前查用途/边界/字段；不要猜表 | `src/tools/get-table-card.ts:53` |
| `run_analysis_template` | 7 个模板；统计确定性计算；不要重算 | `src/tools/run-analysis-template.ts:309` |
| `materialize_remote_table` | 只读复制；行数熔断；确认门；tmp→rename | `src/tools/materialize-remote.ts:175` |
| `verify_query` | 唯一晋升入口；confirm/update/revoke/list | `src/tools/verify-query.ts:47` |
| `schedule_report` | report/alert；SELECT-only；连续失败自暂停 | `src/tools/schedule-report.ts:70` |

注意：

- 18 个工具都**没有写 `promptSnippet`**，所以不会出现在 Pi 默认的「Available tools」清单里；工具 schema 仍然会传给模型。
- 参数说明也是提示词。例如 `use_verified` 教模型「改口径时传 off」，`user_intent` 教模型「开放式问题先反问」。

---

## 4. 技能（P-28~P-32）

Pi 只注入目录，不注入正文：

```xml
<available_skills>
  <skill>
    <name>data-cleaning</name>
    <description>数据清洗 Skill — ...</description>
    <location>/.../skills/data-cleaning/SKILL.md</location>
  </skill>
</available_skills>
```

模型判断匹配后才用 `read` 读全文。

| 技能 | 触发方向 | 正文行数 | 优先级 |
|------|----------|----------|--------|
| `data-exploration` | 第一次看数据集、分布、概览 | 126 | 10 |
| `database-analysis` | 有哪些表、整体情况、数据质量 | 111 | 8 |
| `data-cleaning` | 缺失、重复、异常、格式一致性 | 249 | 10 |
| `statistical-analysis` | 描述统计、相关性、趋势、异常 | 225 | 10 |
| `visualization` | 选图、字段映射、图表规范 | 265 | 10 |

**改这里会影响**：模型是否「读到」详细方法论。描述写得像触发词清单，命中率更高。

---

## 5. 工具结果里的附注（P-33~P-34）

L2 附注拼在查询结果正文前（`src/hooks/l2-injection.ts:148`）：

```text
📋 语义附注（自动注入，无需回复）
【表卡片】orders: 订单主表；边界: 不含退款单
【指标口径】复购率 = ...（SQL 涉及该指标时必须遵守）
【字段警示】orders 字段 status 语义未确认（uncertain）
```

预算：800 字符、最多 2 张表、2 条指标、2 条边界、3 个 uncertain 字段。
开关：`PI_DATA_AGENT_L2_INJECTION=off`。

同一段正文里还可能带：

| 文本 | 含义 | 位置 |
|------|------|------|
| `✅ 已验证口径：... 命中 N 次` | 复用了知识层 SQL | `src/tools/query-data.ts:144` |
| `⚠ 已验证口径...表结构已变更` | 指纹漂移，未复用 | `src/tools/query-data.ts:134` |
| `📐 默认口径：...` | 命中出厂口径 | `src/metrics/default-calibers.ts:208` |
| 粒度警示 | 「每单/每人」问法但 SQL 没有对应聚合 | `src/metrics/default-calibers.ts:248` |
| `⚠️ 不确定性警告` | SQL 用了 uncertain 字段 | `src/tools/query-data.ts:355` |
| `🔍 provenance: ...` | 本次查询的来源记录 ID | `src/tools/query-data.ts:360` |

注意：粒度、部分期、join 放大、结果合理性等确定性检查，结果主要写在 `details`（`src/tools/query-data.ts:395`），供界面和 provenance 使用；进入模型正文的主要是粒度警告文本。

---

## 6. 拦截与反问（P-35~P-36）

拦截（`src/hooks/active-questioning.ts:321`）：

```text
Ambiguity detected: 开放式表达"分析一下" — 缺少明确的分析目标、指标或维度.
Please clarify before executing.
```

触发规则：

- Level 1：开放式表达一票触发（分析一下 / 看看数据 / overview）。
- Level 1.5：明确度量词 + 明确对象 → 豁免。
- Level 2：缺目标/指标/维度 ≥3 项一票触发，2 项提示。
- Level 3：模糊关键词 + 时间范围不明。
- Level 4：SQL 层兜底（SELECT * 无 LIMIT、聚合无分组等）。

反问工具（`src/tools/ask-clarification.ts:64`）要求：

```json
{
  "question": "...",
  "why": "...",
  "options": [
    { "id": "overview", "label": "整体概览", "implied_assumption": "..." }
  ],
  "default_if_skip": "overview"
}
```

用户选择后写入 `agent.md` 口径，下一轮以 P-06 身份重新注入，形成闭环。

---

## 7. 旁路 LLM 提示词（不进主对话）

这些是产品里**另起的模型调用**，不占用主对话上下文。

| ID | 用途 | 提示词要点 | 位置 |
|----|------|-----------|------|
| Q-01 | 自动探索看板提案 | 「senior BI analyst」；只用给定 schema；每卡一条 SELECT；产出 6–8 张卡 JSON | `src/exploration/propose.ts:20` |
| Q-02 | 数据字典推断 | 「你是一个数据字典专家」；按字段返回 JSON，含 confidence/status/evidence/uncertainties | `src/dictionary/inference/infer-dictionary.ts:393` |
| Q-03 | 分析报告生成 | 只能引用 Evidence Package；不得创造数字；推测必须标 hypothesis；executive/detailed 两种约束 | `src/report/analysis/generate-analysis-report.ts:363` |
| Q-04 | 定时报告叙述 | 2–3 句中文；只能引用标题与行数；不重算、不编造 | `src/scheduler/runner.ts:275` |
| Q-05 | 面板技能选择 | 把用户输入变成 `/skill:<name> <text>`，触发 Pi 加载技能 | `src/dashboard/chat/service.ts:407` |

---

## 8. 改提示词速查

| 你想改什么 | 改哪里 | 注意 |
|-----------|--------|------|
| 模型何时该反问 | `src/index.ts:486`、`src/tools/query-data.ts:53`、`src/hooks/active-questioning.ts:36` | 三处规则要一致 |
| 口径优先级 | `src/trust/resolve.ts:113`、`src/index.ts:441` | 系统提示只是说明，真正执行在 resolve |
| 数据地图显示什么 | `src/navigation/nav-context.ts:141` | 预算 1600 字符，改长会挤掉表清单 |
| 表卡片/指标怎么附注 | `src/hooks/l2-injection.ts:148` | 预算 800 字符，整行装填 |
| 某个工具的行为 | `src/tools/<tool>.ts` 的 description + execute | 描述影响选择，代码影响结果 |
| 技能的触发范围 | `skills/*/SKILL.md` frontmatter 的 description | 正文按需读，描述决定会不会被读 |
| 报告写作约束 | `src/report/analysis/generate-analysis-report.ts:363` | 证据包之外不得新增数字 |
| 看板卡片提案 | `src/exploration/propose.ts:20` | 卡片会被确定性校验，不是照单全收 |
| 字典推断口径 | `src/dictionary/inference/infer-dictionary.ts:393` | 结果默认是 ai-guessed，需人工确认 |

---

## 9. 预算与开关

| 项 | 默认 | 调整方式 |
|----|------|----------|
| 数据导航 | 1600 字符 | 改 `NAV_CHAR_BUDGET` |
| 查询记忆注入 | 1500 字符 / 3 条 | 改 `QUERY_MEMORY_CHAR_BUDGET`、`recallRelevantQueries(3)` |
| 查询记忆存储 | 5 条 | `PI_DATA_AGENT_MAX_QUERY_MEMORY` |
| 用户确认口径 | 1200 字符 / 10 条 | 改 `CALIBER_CHAR_BUDGET`、`getRecentCalibers(10)` |
| 已验证口径 | 1500 字符 / 5 条 | 改 `getTop(5)` |
| L2 附注 | 800 字符 / 2 表 | `PI_DATA_AGENT_L2_INJECTION=off` |
| 已验证口径总量 | 200 条 | `PI_DATA_AGENT_MAX_VERIFIED_QUERIES` |
| 图表采样 | 5000 行 | `PI_DATA_AGENT_VISUALIZE_MAX_ROWS` |
| Trust 检查 | 开启 | `PI_DATA_AGENT_TRUST_PIPELINE=off`（不关提示词，只关检查/记账） |

---

## 10. 现状三个注意点

1. **工具没有 `promptSnippet`**：不会出现在 Pi 默认的 Available tools 清单。补一行短说明，成本最低、收益直接。
2. **确定性检查大多在 `details`**：模型正文只稳定看到粒度警告。v0.24 的答案卡应把检查结论带到界面，而不是继续依赖模型转述。
3. **规则有重复**：「开放式先反问」同时写在系统提示、`query_data` 描述、`ask_clarification` 描述和技能模板里；改规则时要同步，否则会出现「系统提示让反问、工具描述让直接查」的冲突。
