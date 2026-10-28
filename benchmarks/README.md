# benchmarks — 智能体横向对比测试集

> 目的：为 pi-data-agent 与同类 AI 数据分析产品提供**同一份数据、同一套问题、同一把尺子**的横向对比，产出可追溯的分数与差距归因，反哺优化方向。
> 方法论（四步）：**准备数据 → 设定标准 → 测试打分 → 寻找方向**。

## 四步方法论

| 步骤 | 做什么 | 产物 |
|------|--------|------|
| 1. 准备数据 | 选第三方公开数据集（真实、带口径陷阱优先），落盘并记录来源/许可/哈希 | `data/` + `compute_gold.py` 的 meta |
| 2. 设定标准 | 设计分层问题（事实/分组/复合/口径陷阱/行为题），用确定性脚本计算金标准，写清每题评分要点 | `questions.md` + `gold/gold.json` |
| 3. 测试打分 | 按协议对每个被测智能体逐题提问，A/B/C/D 四维度打分，留存完整证据 | `scorecard.md` 打分表 + transcripts |
| 4. 寻找方向 | 分维度得分率 → 弱项题型 → 产品问题归因 → 候选动作（进 BACKLOG/spec） | scorecard §五 映射表 |

## 目录结构

```
benchmarks/
├── README.md                      # 本文件：方法论与使用流程
└── testset-01-online-retail/      # 第一测试集：零售交易明细（单表，口径陷阱密集）
    ├── data/
    │   ├── Online Retail.xlsx     # UCI Online Retail（541,909 行）
    │   └── online-retail.zip      # 原始下载包（校验用）
    ├── compute_gold.py            # 金标准计算（pandas + openpyxl，纯本地）
    ├── gold/gold.json             # 全部标准答案（机器可读）
    ├── questions.md               # 15 道题：提问脚本 + 金标 + 评分要点
    └── scorecard.md               # 测评协议 + 打分表 + 方向映射
└── testset-02-movielens/          # 第二测试集：MovieLens ml-latest-small（多表 join + explode 陷阱）
    ├── data/                      # ratings/movies/tags/links 四表 CSV（GroupLens 原包）
    ├── compute_gold.py            # 金标准计算（pandas，纯本地，幂等可复算）
    ├── gold/gold.json             # 全部标准答案（机器可读）
    ├── questions.md               # 15 道题：提问脚本 + 金标 + 评分要点
    ├── scorecard.md               # 测评协议 + 打分表 + 方向映射
    ├── run-benchmark.py           # 逐题独立会话 runner（--agent pi|claude）
    └── results-claude-code.md     # Claude Code 基线打分（86/112）
```

## 使用流程

1. **取数据**：`data/` 不入库（公开数据集体积大）。按 `gold/gold.json` 的 `meta` 下载并校验：
   - testset-01：UCI Online Retail → `testset-01-online-retail/data/Online Retail.xlsx`（sha256 见 meta）
   - testset-02：MovieLens ml-latest-small → `testset-02-movielens/data/`（ratings/movies/tags/links 四表 CSV）
2. **复现金标准**（可选）：`python3 compute_gold.py`，输出应与 `gold/gold.json` 一致（数据哈希见 meta.sha256）。
3. **测评**：按 `scorecard.md` §一 协议执行；每个被测智能体复制一份打分表。
4. **归因**：填 `scorecard.md` §四 横向汇总 + §五 方向映射，弱项直接对应优化动作。

## 题目设计原则（后续 testset 沿用）

- **分层**：事实题 → 分组/时间题 → 复合分析题 → 口径陷阱题 → 行为题，能力与"可信"分开考。
- **金标必须确定性可算**：`compute_gold.py` 与被测对象无关，任何人可复算；无标准数值的题（澄清/拒答）明确标注"评分看行为"。
- **陷阱内置**：好测试集的杀手锏是口径歧义（含退货/剔退货、部分月、异常单、未定义指标），而不只是查询难度。
- **留痕**：原始回答 + 工具调用证据是 C 维度评分与后续归因的依据。

## 后续规划

| 测试集 | 主题 | 考察重点 | 状态 |
|--------|------|----------|------|
| testset-01 | 零售交易单表 | 口径治理、时间陷阱、澄清行为 | ✅ 就绪 |
| testset-02 | MovieLens 多表（评分/电影/标签/链接） | SQL join、explode 多值字段、时间戳/门槛陷阱 | ✅ 就绪（Claude 基线 86/112；pi 基线待端点恢复补跑） |
| testset-03 | 产品行为事件流 | 漏斗/留存/AB 模板与确定性统计 | 待建 |
