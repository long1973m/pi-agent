# Pi Data Agent — 项目地图

> 生成时间：2026-11-19 ｜ 依据 commit：`0613fb1`（v0.23.0）｜ 当前有未提交改动：`.gitignore`、`specs/v0.24-EXECUTION_SPEC.md`

## 1. 它是什么

Pi 的一个数据分析插件：在聊天框里完成取数、查数、画图、出报告，数据不出本机。

比喻：给 Pi 配了一间本地数据科室——DuckDB 是化验室，数据字典是病历，报告和看板是出院小结。它不做通用 BI，也不做多人协作和云上分析。

## 2. 一张图

```mermaid
flowchart TD
  U[你在聊天框提问] --> P[Pi 终端助手]
  P -->|扩展注入数据地图与口径| M[模型决定调哪个工具]
  M --> Q[query_data 等 18 个工具]
  Q --> T[口径解析<br/>用户 > 已验证 > 默认 > 字典 > 模型]
  T --> S[安全检查<br/>只读 / 路径 / 危险语句]
  S --> D[DuckDB 本地执行<br/>限行数 / 限内存]
  D --> C[确定性检查 + provenance 记账]
  C --> R[结果回给模型解释]
  R --> O[图表 / Excel / 报告 / 看板]
  W[pida 本地网页] -->|同一个 AgentSession| Q
```

怎么读：中间那条竖线是同一套执行通道；聊天、导出、图表、报告、定时任务都从这里走，所以同一个问题的数一致。

## 3. 怎么用起来

```bash
# 装成 Pi 包
pi install npm:pi-data-agent-extension

# 直接开本地网页工作台（推荐日常使用）
npx -p pi-data-agent-extension pida

# 开发态
cd pi-data-agent-extension
npm install && npm run build
pi -e ./dist/index.js
```

- 输入：把 CSV / Excel 拖进对话，或说一句「加载 xx.csv 看看」。
- 输出：查询预览、图表、报告库、Excel，落在项目目录 `.pi-data-agent/output/`。
- 绘图需 Python：`pip install -r requirements.txt`。
- 配置优先级：环境变量 > 项目 `.pi-data-agent/config.json` > 默认值。

## 4. 关键角色

扩展不是"另一个 AI"，它只是把 18 个专用工具交给 Pi 的模型。模型负责点菜，工具代码负责真正干活。

| 名字 | 干什么（人话） | 在哪 | 类比 |
|------|----------------|------|------|
| 扩展入口 + 18 个工具 | 开机、注册工具、每次提问前把表清单和口径塞给模型 | `src/index.ts`、`src/tools/` | 店长和岗位 |
| 可信口径管道 | 决定这次用哪套口径，做确定性检查，记下来源 | `src/trust/` | 质检员 + 账本 |
| 安全层 | 只读拦截、路径白名单、写操作确认门 | `src/security.ts` | 门卫 |
| DuckDB 引擎 | 本地数据库；限制返回行数、内存、超时 | `src/engine/duckdb.ts` | 仓库 |
| 知识库 | 数据字典、查询记忆、已验证口径、表卡片 | `src/hooks`、`src/metrics` | 档案室 |
| 本地工作台 | 网页看报告、看板、SQL、定时任务；与终端共用同一会话 | `src/dashboard/`、`src/bin/pida.ts` | 前台 |

## 5. 一件事怎么走完

以「上个月复购率是多少？」为例：

1. 每次提问前，扩展把当前表清单、常用口径、最近查询注入系统提示 → `src/index.ts:339` → 让模型知道有什么，不必猜。
2. 模型生成 SQL，调用 `query_data`，必须同时给 `sql` 和 `user_intent` → `src/tools/query-data.ts:63` → 留下原始问题，后面才能追溯口径。
3. 口径解析按优先级选：用户明说 > 已验证口径 > 默认口径 > 字典 > 模型兜底 → `src/trust/resolve.ts:113` → 同一个问题不因换一轮对话而变数。
4. 安全检查：只读、路径白名单、危险语句拦截 → `src/tools/query-data.ts:178`、`src/security.ts:775` → 模型不能顺手改库。
5. DuckDB 本地执行，默认最多 20 万行 / 256MB，超了给预览 + CSV → `src/engine/duckdb.ts` → 防止一次查询拖垮机器。
6. 确定性检查（粒度、部分期、join 放大等）+ provenance 记账 → `src/tools/query-data.ts:327` → 数字由代码校验，模型只解释。
7. 结果回给模型，用中文说明结论 → 模型不重算数字，只负责组织语言。
8. 需要带走时出图、导 Excel、生成 HTML 报告或落到看板 → 各出口复用同一套口径管道 → 保证「对话里是这个数，报告里也是这个数」。

## 6. 你上次停在哪

证据：

- 最近提交：`0613fb1 docs: record v0.23.0 release`、`a80edf4 chore(release): v0.23.0`。
- 未提交：`.gitignore` 新增忽略 `.screenshots/`；`specs/v0.24-EXECUTION_SPEC.md` 未入库。
- v0.24 文档状态：**草案，待评审**（2026-11-19）；主题是「答案卡 + 分析链」。
- v0.24 的第一道门 G-1（benchmark 数据复位与基线复测）仍为「未开始」。

| 下一步 | 改哪里 | 风险 |
|--------|--------|------|
| 先跑 `npm test` + `npm run bench:regression` 确认 v0.23 基线 | 无代码改动 | 低 |
| 评审并定稿 v0.24，先做 G-1 基线复测 | `specs/v0.24-EXECUTION_SPEC.md` | 低 |
| 开工 AC-1：答案卡构造器，先只接 `query_data` 一个出口 | `src/trust/` + `src/tools/query-data.ts` | 中 |

## 7. 不用管 + 坑

不用管：

- `node_modules/`、`dist/`：依赖与构建产物，可随时重装重编。
- `.pi-data-agent/`：运行时数据（DuckDB 文件、字典、报告），不要手改。
- `.screenshots/`、`vitest.config.ts.timestamp-*.mjs`：验收截图与测试临时文件。
- `specs/` 里 v0.2–v0.20 的历史文档：只在追溯决策时看。

坑：

1. **同一项目开两个入口会抢锁**。现象：后开的面板只能看元数据或写入失败。原因：DuckDB 是单写入者的文件库。避开：一个项目同一时间只开一个 `pida` 或 TUI。
2. **口径不会自动变成「已验证」**。现象：这次纠正了口径，下次模型又按自己的理解算。原因：产品刻意不做零确认自动晋升。避开：关键口径当场说「就按这个口径」，或调 `verify_query`。
3. **画图依赖本机 Python 包**。现象：图出不来，只拿到 CSV。原因：绘图走 `scripts/generate_chart.py`。避开：先 `pip install -r requirements.txt`。
