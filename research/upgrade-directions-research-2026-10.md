# pi-data-agent 升级方向研究（2026-10）

> 性质：竞品调研 + 方向探索，非执行 spec。承接 [upgrade-directions-research-2026-09.md](./upgrade-directions-research-2026-09.md)（2026-09 六方向），在其落地进度之上给出 v0.15+ 建议。
> 调研日期：2026-10-12 | 信息截止：2026-10 | 信源：官方文档/官网/定价页为主（P0），第三方评测与论文辅助。
> 说明：`[cite:N]` 对应文末 Sources；厂商自测数字标注口径；缺证据处标 `[INSUFFICIENT DATA]`。

---

## 0. 摘要

对 14 个同类产品（治理型 BI 5 个、对话式分析 5 个、分析工作台与开源 Text2SQL 4 个）+ 3 组可靠性工程研究做了横向调研。五个跨产品一致的结论：

1. **语义层全面回潮，裸 Text2SQL 被主流放弃**。ThoughtSpot / Snowflake / Power BI / Tableau / Databricks 全部以语义模型/指标定义/NL 取数唯一入口 [cite:1][cite:9][cite:11][cite:14][cite:5]；dbt 官方基准中语义层方案 98.2–100% vs text-to-SQL 84.1–90%（厂商自测，11 题×20 次）[cite:40]。**本项目的字典/指标口径/表卡片方向正确，但目前只在"查询时展示"，还没到"命中即复用"。**
2. **"人审验证资产"（verified query/answer）已成企业产品标配**：Snowflake VQR（含 verified_at/verified_by/推荐待验证条目）[cite:10]、Power BI verified answers（命中优先于生成、按语义相似触发）[cite:13]、Databricks Trusted（示例查询原样命中即标注）[cite:6]。**本项目 BACKLOG 里的 Query Recipe + SQL 历史晋升正好缺这一块。**
3. **可信靠透明而非黑盒**：SQL/推理步骤全量可见 [cite:7][cite:11]、AI 编辑走 diff、先试跑再采纳 [cite:30]、歧义时反问而非硬答 [cite:4]、交付前显式校验工序（Claude Data 插件的 `/validate`）[cite:29]。本项目已有证据门/质量门/澄清 hook，是少数做到"拒绝硬答"的产品，值得做穿并外显。
4. **交付从"单图/单报告"升级为"订阅式推送 + 可交互产物"**：Tableau Pulse digest 定期推趋势/异常 [cite:14]、ChatGPT Tasks 定时运行 [cite:22]、Deepnote 定时 notebook（连续失败自暂停）[cite:32]、Claude `/build-dashboard` 交互式 HTML [cite:29]。本项目的报告还停在一次性 HTML。
5. **本地/私有部署 + 个人语义口径是市场空位**：主流产品全部云端 SaaS（少数企业档单租户）[cite:17][cite:33][cite:21]；开源侧 Vanna 仅裸 RAG 路线 [cite:35]。**"本地数据不出机器 + 口径可控 + 确定性统计"的组合目前没有直接对标物，是应守住并强化的定位。**

**对下一阶段的建议（详见 §5）**：主线做"查询资产化 + 反馈闭环"（验证资产 + 纠错沉淀），配套做"交付升级"（定时报告 + 导出 + 图表本地化），穿插 MCP 只读面；不建议卷裸 Text2SQL 准确率和全功能 BI。

---

## 1. 现状盘点（v0.14.4）

2026-09 六方向的落地进度：

| 2026-09 方向 | 当前状态（v0.14.4） |
|---|---|
| 方向 1 语义层驱动化 | L2 即时注入已交付（v0.13）；**Query Recipe / SQL 历史晋升 / 冷历史召回未动** |
| 方向 2 PM 分析模板包 | 已交付（v0.14：漏斗/留存/AB 检验，确定性统计） |
| 方向 3 主动洞察 | 未动（自动周期报告仍在 BACKLOG） |
| 方向 4 验证闭环 | 质量门管线已有；critic 自查、图表产物检查未做 |
| 方向 5 MCP 暴露 | 未动（BACKLOG "MCP 服务暴露知识库"） |
| 方向 6 欠账清理 | MySQL 真机验收主要项已过（v0.14.2）、远程表物化已交付（v0.14.1）；**ECharts CDN 硬编码仍欠**（BACKLOG 标红） |

另有 v0.14.3 图表中心/物化视图/视觉翻新、v0.14.4 打包发布 + 易用性修复落地。

---

## 2. 同类产品做法对比

> 维度统一为：取数路径 / 口径治理 / 可信保障 / 交付形态 / 记忆复用 / 部署与定价。数据为 2026-10 公开信息，产品迭代快，采用前建议复核。

### 2.1 治理型 BI / 语义层

| 维度 | ThoughtSpot Spotter | Databricks Genie | Snowflake Cortex Analyst | Power BI Copilot / Fabric IQ | Tableau Pulse / Agent |
|---|---|---|---|---|---|
| 取数路径 | 专有 search token 架构，编译为受治理查询 [cite:1] | Unity Catalog 注释 + 专家示例 SQL/指引生成 [cite:5] | 语义模型 YAML / semantic view，API-first [cite:9] | Q&A 引擎 + 语义模型/ontology，可生成 ad-hoc DAX [cite:11][cite:12] | metric definition 为唯一真相源 [cite:14] |
| 口径治理 | org 级 Spotter instructions（输出格式/歧义/敏感数据护栏）[cite:1] | Trusted assets + Ontology/Knowledge Store 按权威度排序 [cite:6][cite:8] | YAML 定义维度/度量/同义词/默认聚合；Autopilot 自动生成 [cite:9] | verified answers + AI instructions/同义词/linguistic modeling [cite:13][cite:12] | 指标定义（量度/维度/好坏方向）多指标共享 [cite:14] |
| 可信保障 | token 逐词可解释；歧义直接报错要求澄清 [cite:4] | SQL+结果表全量展示；Trusted 标签分级 [cite:7][cite:6] | 命中 VQR 时标注所用 verified query + confidence 字段；人审"试跑→Save as verified" [cite:10] | "How Copilot arrived at this" 暴露 DAX 与推理步骤 [cite:11][cite:13] | 统计模型打底、LLM 只润色语言；官方明示幻觉需复核 [cite:16] |
| 交付形态 | Liveboard、SpotIQ 异常告警、Embedded/MCP 嵌入 [cite:1] | AI/BI Dashboards、自动可视化 [cite:7] | REST API 接入 Slack/Teams/自定义 chat [cite:9] | 图/表/DAX 三视图、入报表、operations agent [cite:11] | digest 邮件/Slack 定期推趋势异常、follower 订阅 [cite:14] |
| 记忆复用 | chat history；偏好学习 [INSUFFICIENT DATA] | 好答案一键沉淀为 instruction/benchmark [cite:7] | verified queries 即复用资产；多轮上下文弱 [cite:10] | 从 verified answer 交互学习措辞/同义词 [cite:13] | follow 指标形成订阅；显式偏好 [INSUFFICIENT DATA] |
| 部署/定价 | SaaS；$25–$50/用户/月，AI 费用打包 [cite:3] | 按 DBU 计量，含免费额度期 [cite:5] | 仅 Snowflake SaaS；token + warehouse 计费 [cite:9] | 容量制（F2+/P1+），Copilot 按 CU 消耗 [cite:11] | SaaS；Creator $75 / Explorer $42 / Viewer $15 [cite:14] |

### 2.2 对话式 AI 数据分析

| 维度 | Julius AI | ChatGPT ADA | Gemini（应用/Notebook） | Rows AI | Claude（代码执行 + Data 插件） |
|---|---|---|---|---|---|
| 工作流 | 对话→Python/R 执行→图表→报告；代码可见可重跑 [cite:17] | 沙箱 Python，代码可展开复用；Canvas 逐步编辑 [cite:20] | 上传问答出图；Notebook 配"安全云电脑"执行代码 [cite:24] | 云表格 + `=AI()` 单元格函数，逐格可审计 [cite:27] | 无网沙箱容器执行；`/analyze` `/write-query` `/create-viz` 命令化 [cite:28][cite:29] |
| 可信保障 | 无固定校验层；第三方指小样本易编造统计量 [cite:19] | 隔离沙箱 + 代码可见自查 [cite:20] | 来源接地（Notebook）；确定性校验 [INSUFFICIENT DATA] | 计算落在真实公式/单元格可审计 [cite:27] | `/validate` 专查幸存者偏差/错误聚合等口径问题 [cite:29] |
| 交付形态 | Slides/HTML artifacts/图表导出；定时报告分档 [cite:17] | PNG/文件导出；Tasks 定时运行 [cite:22] | 内联 HTML 图表（Deep Research）；图表导出 [cite:24] | 可分享仪表盘/嵌入；数据自动刷新 [cite:27] | 文件经 Files API 下载（Excel/PPT/PDF）[cite:28] |
| 记忆复用 | Semantic Schema Learning + Custom Agents + 数据字典 [cite:17] | saved memories + 聊天历史引用 [cite:23] | Notebook 跨应用同步、保留来源引用 [cite:24] | AI Tasks 自动化 + 表格即模板 [cite:27] | 容器复用 + Skills/插件命令化模板 [cite:28][cite:29] |
| 数据/限制 | 数据集约 50–100MB 上限 [cite:19] | 单文件 512MB、CSV 约 50MB [cite:21] | 一次 10 个文件、单个 100MB [cite:26] | 50+ 集成拉活数据 [cite:27] | Files API + 数仓连接器 [cite:29] |
| 部署/定价 | 纯云；Free→$20/$45/$200/$450 月档 [cite:17] | 云；Business 标准席约 $20/月 [cite:21] | 云；代码执行按档位开放 [cite:24] | 云；Free→$8/人/月→$79+$8 [cite:27] | 云沙箱；代码执行全档可用 [cite:28] |

### 2.3 分析工作台 + 开源 Text2SQL

| 维度 | Hex Magic | Deepnote AI | PopSQL | Vanna.ai | Defog / SQLCoder |
|---|---|---|---|---|---|
| AI 介入点 | text-to-SQL→补 join→整份分析；Notebook Agent 跨 cell 修复 [cite:30] | Auto AI 生成整本 notebook；Agent 调用可复用 Skill [cite:32] | SQL 解释/错误修复/性能建议 [cite:34] | train(RAG)→提问→SQL→可自动执行 [cite:35] | 开源模型（SQLCoder）+ 商业自适应 [cite:36] |
| 口径治理 | Context Studio：semantic models + endorse + AI rules；接 Databricks Metric Views [cite:31] | 感知工作区代码/数据集/集成；独立指标层 [INSUFFICIENT DATA] | Data Catalog 注入表列描述/流行度；官方明说不懂业务术语需自定义 [cite:34] | DDL+文档+问题-SQL 示例三件套入向量库 [cite:35] | 按反馈自适应、跨库与 CSV [cite:36] |
| 可信保障 | AI 编辑 diff 视图、先跑 cell 再采纳；对话可展开为可检查 project [cite:30] | notebook 版本/评审/人类可读 diff [cite:32] | AI 默认关闭、admin 才可开；数据发送第三方 LLM 有明示 [cite:34] | SQL 本地执行、DB 内容不进 LLM/向量库 [cite:35] | SQLEval 评测框架 [cite:36] |
| 交付/复用 | data apps、Slack/MCP 触发、scheduled runs；Ask Magic 分流到受信 app [cite:30] | data apps、定时 notebook（失败自暂停）、block 提升为 HTTP endpoint [cite:32] | dashboard、定时查询、共享查询库 [cite:34] | Jupyter 场景 auto-train 自我学习 [cite:35] | — |
| 部署/定价 | ≈$36/$75 编辑/月（第三方口径）、可单租户 [cite:30] | Free 3 编辑；Team $39/编辑/月；BYO LLM/单租户/私有云 [cite:33] | Business $15/编辑；AI 按 token 配额、可 BYO key [cite:34] | 开源 MIT、20,000+ stars（自述）[cite:35] | 开源模型 CC BY-SA；商业版私有 [cite:36] |

### 2.4 可靠性工程研究（NL2SQL）

- **基准落差**：Spider 2.0 上最佳代码 agent 仅 21.3%，对比 Spider 1.0 的 91.2%；BIRD 人类工程师 92.96% [cite:37][cite:41] —— 纯 Text2SQL 在企业复杂查询上远未解决，指望"模型变强自动解决"不现实。
- **自修复**：执行反馈纠错第一轮收益最大、逐轮递减；工程上 1–2 轮报错回灌重试是性价比最优 [cite:38]。本项目现有"错误自修复"设计与此一致，不需再加码。
- **失败记忆**：从错误对合成纠错指南（MAGIC，BIRD dev 59.13%）；用户历史反馈注入可避免重复犯同类错 [cite:39]。
- **混合架构共识**：LLM 只做"选指标/维度 + 解释"，SQL 由确定性引擎/受治理口径产出；"能答必对、不能答明说、不静默给错数" [cite:40]。本项目"确定性统计 + LLM 解释"的模板路线与此同构。

---

## 3. 共同趋势（交叉验证）

| # | 趋势 | 证据强度 | 证据 |
|---|---|---|---|
| T1 | 语义层/指标定义取代裸 Text2SQL 成为 NL 取数入口 | [CONFIRMED] 5 家独立产品 + 1 基准 | [cite:1][cite:5][cite:9][cite:11][cite:14][cite:40] |
| T2 | 人审验证资产（verified query/answer）+ 命中即标注成标配 | [CONFIRMED] 3 家 | [cite:6][cite:10][cite:13] |
| T3 | 可信靠透明：SQL/推理全可见、diff、先跑后采纳、歧义反问 | [CONFIRMED] 5+ 家 | [cite:4][cite:7][cite:11][cite:30][cite:32] |
| T4 | 交付订阅化：定时运行/异常推送/失败自暂停 | [CONFIRMED] 4 家 | [cite:14][cite:22][cite:32][cite:17] |
| T5 | 反馈闭环资产化：点赞/纠错一键沉淀为示例、指令、基准 | [CONFIRMED] 3 家 | [cite:7][cite:10][cite:13] |
| T6 | 统计确定性打底、LLM 只做表达与解释 | [MAJORITY] 2 家 + 论文/基准 | [cite:16][cite:40][cite:37] |
| T7 | 交互产物升级：HTML 仪表盘/Slides/可复跑 notebook | [MAJORITY] 4 家 | [cite:17][cite:20][cite:24][cite:29] |
| T8 | 云 SaaS 为主，个人本地优先 + 语义治理组合缺位 | [CONFIRMED] 全样本部署形态 | [cite:17][cite:21][cite:33][cite:35] |

---

## 4. 竞争定位

以「口径治理深度」×「数据可控（本地/私有）」两个最分化维度做定位：

| 象限 | 特征 | 代表产品 |
|---|---|---|
| 高治理 + 云 | 企业级语义层 BI | Snowflake Cortex Analyst、Power BI/Fabric IQ、ThoughtSpot、Tableau Pulse、Databricks Genie |
| 低治理 + 云 | 开箱即用对话分析 | Julius、ChatGPT ADA、Gemini、Rows |
| **高治理 + 本地** | **个人可信分析工作台（空位）** | **本项目（目标位）**；WrenAI/SuperSonic（开源语义层，偏平台） |
| 低治理 + 本地 | 裸 RAG Text2SQL | Vanna 裸用、早期开源方案 |

结论：市场呈"治理型大厂 BI（贵、重、云）"与"轻量对话工具（无口径、云端）"两极；**"个人本地 + 有口径 + 有验证"没有直接对标物**。竞品的抱怨点（Julius 改 credit 制差评潮 [cite:18]、Snowflake YAML 建设数月 [cite:9]、ThoughtSpot 建模重/图表简陋 [cite:3]）都指向同一件事：轻量、可控、可信是尚未被满足的诉求，与本项目定位吻合。

---

## 5. 下一阶段优化方向建议

按「补齐竞品标配（Catch-up）/ 强化独有优势（Differentiate）/ 预研蓝海（Innovate）」分层，并标注与 BACKLOG 的对应关系。

### 5.1 Catch-up —— 竞品已成标配、我们缺失

| 优先 | 事项 | 竞品依据 | BACKLOG 对应 | 建议做法 |
|---|---|---|---|---|
| ⭐⭐⭐ | **Verified Query 查询资产** | Snowflake VQR [cite:10]、Power BI verified answers [cite:13]、Genie Trusted [cite:6] | "Query Recipe"、"从 SQL 历史自动晋升"（两项欠账一次还清） | 已验证 Q→SQL 入库（name/question/sql/verified_at/verified_by）；`query_data` 检索命中即用并在结果标注「已验证口径」；从 query-memory 高频项 + 用户纠错项半自动推荐待验证条目（对齐 Snowsight 的行为驱动推荐 [cite:10]） |
| ⭐⭐⭐ | **反馈闭环** | Genie thumbs + add as instruction/benchmark [cite:7]、verified answers 学习措辞 [cite:13] | 无（新增） | 查询结果加「对/不对」反馈；纠错后的修正 SQL 一键沉淀为 Query Recipe 或口径修正；失败对合成纠错要点回流 prompt（MAGIC 模式 [cite:39]） |
| ⭐⭐ | **交付前校验工序** | Claude `/validate` 查幸存者偏差/错误聚合 [cite:29]、Tableau 统计打底 [cite:16] | "验证闭环"（2026-09 方向 4 半新增） | 报告生成前跑一轮 rubric 自查（口径引用对不对、结论是否被数据支撑、局限是否保留）；图表产物检查（非空/坐标轴/量纲）；不通过自动重试一轮即可（自修复收益递减 [cite:38]） |
| ⭐⭐ | **定时报告 / 订阅推送** | Pulse digest [cite:14]、ChatGPT Tasks [cite:22]、Deepnote 定时 + 失败自暂停 [cite:32] | "自动周期报告"、"多报告对比" | 从"周报"最小形态起步：cron/headless 触发 → 按指标口径逐项跑数 → 统计检测异常 + LLM 解释 → HTML 存档入 Dashboard 报告库；连续失败自暂停 + 静默期防告警疲劳。**前置：调度运行时是唯一架构新题，需先定（cron 触发 vs 常驻会话）** |
| ⭐ | **导出与交付格式** | Julius Slides/HTML [cite:17]、Claude Excel/PPT/PDF [cite:28] | "PDF / Excel 导出" | PDF（打印样式 v0.7 已预留）→ Excel（图表数据 + 汇总表）→ 顺手还 ECharts CDN 硬编码欠账（离线自包含原则） |

### 5.2 Differentiate —— 强化"本地可信"独有组合

| 优先 | 事项 | 竞品依据 | 建议做法 |
|---|---|---|---|
| ⭐⭐⭐ | **可信机制外显** | T3：SQL/推理全可见、歧义反问 [cite:4][cite:11] | 我们已有证据门/质量门/澄清 hook，但用户感知弱：报告固定展示「口径来源 → SQL → 数字溯源 → 局限」链路；Dashboard 查询历史页展示证据覆盖度徽章。低成本高感知 |
| ⭐⭐ | **确定性统计模板扩容** | T6 [cite:16][cite:40]；Claude `/validate` 的口径检查清单 [cite:29] | 漏斗/留存/AB 之外补：同比环比拆解、贡献度分解（价格×量）、异常检测（z-score/环比），延续"统计负责检测、LLM 负责解释"原则 |
| ⭐⭐ | **MCP 只读面** | PostHog 转 MCP 趋势（2026-09 调研）；Hex MCP Server [cite:30] | 本地 MCP server 暴露只读查询面 + 报告库给外部 Agent；复用 pii-guard/安全层/审计日志；这是"本地私有数据面"定位的分发渠道 |
| ⭐ | **跨会话记忆共享** | ChatGPT saved memories [cite:23]、Genie 沉淀资产 [cite:7] | query-memory 已按 project 持久化，补"主动共享"语义：新会话开场注入项目级口径摘要与已验证查询 Top-N |

### 5.3 Innovate —— 预研（先验证需求再投入）

| 事项 | 依据 | 建议 |
|---|---|---|
| 数据应用/可交互报告 | Claude `/build-dashboard` [cite:29]、Deepnote data apps [cite:32]、Gemini 内联 HTML 图表 [cite:24] | 报告 HTML 增加可切换维度/时间窗的轻交互（本地单文件内实现）；先做 1 个模板试点 |
| 多报告对比 / 逐期回看 | BACKLOG 欠账 + digest 逐期趋势 [cite:14] | 依赖定时报告跑起来后的真实需求再设计 |
| 本地模型（Ollama） | BACKLOG 欠账；Deepnote BYO LLM [cite:33] | LLM 已收敛到 llm/call-llm.ts，接口就绪；隐私敏感用户的价值项，成本低可顺手 |

### 5.4 不建议做

1. **裸 Text2SQL 准确率军备**：Spider 2.0 显示上限很低 [cite:37]，正确路线是口径确定性生成 + 拒答（已是本项目原则）。
2. **全功能 BI / 拖拽看板**：与"分析在对话里完成"的定位冲突（既有结论维持）。
3. **云 SaaS 化多用户**：正面撞大厂 [cite:17][cite:21]，且与本地隐私卖点自相矛盾。

### 5.5 推荐路线（v0.15 候选）

1. **v0.15「查询资产化」**：Verified Query + 反馈闭环（5.1 前两项）——一次还清 BACKLOG 两项最老欠账，且是全行业验证的准确率第一杠杆 [cite:40]。
2. **v0.16「主动交付」**：定时报告 + 导出 + 图表本地化（5.1 后两项 + 5.2 首项外显）。
3. **穿插**：MCP 只读面（成本小、随时可插）；确定性统计模板扩容可拆散并入。

---

## 6. 附录：Sources

**治理型 BI / 语义层**
- [cite:1] [ThoughtSpot Spotter capabilities](https://docs.thoughtspot.com/cloud/26.8.0.cl/spotter-capabilities)（2026）
- [cite:2] [ThoughtSpot: Introducing Spotter](https://www.thoughtspot.com/blog/introducing-spotter-ai-analyst)（2025-01）
- [cite:3] [ThoughtSpot Pricing](https://www.thoughtspot.com/pricing)（2026）
- [cite:4] [ThoughtSpot: Why questions in Spotter](https://docs.thoughtspot.com/cloud/10.11.0.cl/spotter-why)（2026）
- [cite:5] [Databricks Genie Spaces concepts](https://docs.databricks.com/gcp/en/genie/concepts)（2026-06）
- [cite:6] [Databricks Genie: trusted assets / add instructions](https://docs.databricks.com/gcp/en/genie/add-instructions)（2026）
- [cite:7] [Databricks: Talk to a Genie Agent（反馈闭环）](https://docs.databricks.com/aws/en/genie-agents/talk-to-genie)（2026）
- [cite:8] [Databricks: Operationalizing Genie Ontology](https://www.databricks.com/blog/operationalizing-genie-ontology-your-data-stack)（2026）
- [cite:9] [Snowflake Cortex Analyst](https://docs.snowflake.com/en/user-guide/snowflake-cortex/cortex-analyst)（2025–2026）
- [cite:10] [Snowflake: Verified Query Repository](https://docs.snowflake.com/en/user-guide/snowflake-cortex/cortex-analyst/verified-query-repository)（2026）
- [cite:11] [Microsoft: Ask data questions with Copilot and Fabric IQ](https://learn.microsoft.com/en-us/power-bi/create-reports/copilot-ask-data-question)（2026-09）
- [cite:12] [Microsoft: Fabric IQ overview](https://learn.microsoft.com/en-us/fabric/iq/overview)（2026-07）
- [cite:13] [Microsoft: Power BI verified answers](https://learn.microsoft.com/en-us/power-bi/create-reports/copilot-prepare-data-ai-verified-answers)（2026）
- [cite:14] [Tableau Pulse: create metrics](https://help.tableau.com/current/online/en-gb/pulse_create_metrics.htm)（2025）
- [cite:15] [Tableau Agent in Pulse Q&A](https://help.tableau.com/current/online/en-us/pulse_ask_discover_qa.htm)（2025）
- [cite:16] [Tableau: AI and Trust](https://help.tableau.com/current/tableau/en-gb/tableau_gai_einstein_trust.htm)（2025）

**对话式 AI 数据分析**
- [cite:17] [Julius AI Pricing](https://julius.ai/pricing)（2026-10）
- [cite:18] [Julius AI Review（credit 争议）](https://www.aiinsiders.net/tools/reviews/julius)（2026-08，第三方）
- [cite:19] [Julius AI 定价与限制](https://rightaichoice.com/tools/julius-ai)（2026，第三方）
- [cite:20] [OpenAI: Data analysis solutions](https://openai.com/solutions/use-case/data-analysis/)（2026-10）
- [cite:21] [OpenAI Help: ADA 文件上传限制](https://help.openai.com/en/articles/8555545-uploading-files-with-advanced-data-analysis-in-chatgpt)（2025）
- [cite:22] [OpenAI Help: Tasks in ChatGPT](https://help.openai.com/en/articles/10291617-tasks-in-chatgpt)（2026）
- [cite:23] [OpenAI: Memory and new controls](https://openai.com/index/memory-and-new-controls-for-chatgpt/)（2025）
- [cite:24] [Google: NotebookLM is now Gemini Notebook](https://blog.google/innovation-and-ai/products/gemini-notebook/notebooklm-gemini-notebook/)（2026-07）
- [cite:25] [Gemini API: Code execution](https://ai.google.dev/gemini-api/docs/code-execution)（2026）
- [cite:26] [Gemini Help: 上传与分析文件](https://support.google.com/gemini/answer/14903178)（2026）
- [cite:27] [Rows Pricing](https://rows.com/pricing)（2026-10）
- [cite:28] [Anthropic: Code execution tool](https://platform.claude.com/docs/en/agents-and-tools/tool-use/code-execution-tool)（2026-01）
- [cite:29] [Claude: Data Plugin](https://claude.com/plugins/data)（2026-10）

**分析工作台 + 开源 Text2SQL + 工程研究**
- [cite:30] [Hex: Magic AI](https://hex.tech/product/magic-ai/)（2026-10）
- [cite:31] [Hex Changelog: Databricks Metric Views](https://learn.hex.tech/changelog/2025-10-15)（2025-10）
- [cite:32] [Deepnote AI](https://deepnote.com/ai)（2026）
- [cite:33] [Deepnote Pricing](https://deepnote.com/pricing)（2026-10）
- [cite:34] [PopSQL: SQL Assistant / Data Catalog](https://docs.popsql.com/docs/sql-assistant)（2025）
- [cite:35] [Vanna.ai Docs](https://vanna.ai/docs/)（2026-10）
- [cite:36] [Defog: SQLCoder-70B / SQLEval](https://defog.ai/blog/open-sourcing-sqlcoder-70b/)（2024）
- [cite:37] [Spider 2.0 benchmark](https://arxiv.org/pdf/2411.07763v2.pdf)（2024-11）
- [cite:38] [执行反馈自修复收益递减](https://arxiv.org/html/2510.09014)（2025-10）
- [cite:39] [MAGIC 纠错指南 / 用户反馈记忆](https://staff.fnwi.uva.nl/a.s.z.belloum/LiteratureStudies/Reports/2026-LLM-Agents-Text-to-SQL.pdf)（2026）
- [cite:40] [dbt: Semantic Layer vs Text-to-SQL 基准](https://docs.getdbt.com/blog/semantic-layer-vs-text-to-sql-2026)（2026-04，厂商自测）
- [cite:41] [BIRD benchmark](https://bird-bench.github.io/)（2024–2026）

> 时效提示：产品功能与定价迭代快，本文数据截至 2026-10；超过 6 个月的定价/功能信息（如 [cite:36]）采用前需复核。`[INSUFFICIENT DATA]` 项为公开信源不足，未做推测。
