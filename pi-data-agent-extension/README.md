# Pi Data Agent Extension

基于 [Pi Extension API](https://pi.dev) + DuckDB 的数据分析智能体扩展：让 Pi 具备加载数据、SQL 查询、可视化、生成报告的完整分析能力，并以数据字典、查询记忆、表卡片三层知识库沉淀分析资产。

当前版本：**v0.35.0**（2026-11-28）。v0.35 补上了一条一直缺失的写入通道，顺手清掉三页里重复的东西，并收回一个越权的自动化。**表卡片写入**：新增 `update_table_card` 工具——在此之前 `get_table_card` 只读、18 个工具里没有任何一个能写 `table-cards.json`，让 Agent「把表卡片写好」时它其实无能为力，只能嘴上答应。两条红线写死在代码里：Agent 写入的状态恒为 `ai-drafted`（确认权只在 Dashboard），已确认的卡片需显式 `overwrite_confirmed` 才可覆盖且覆盖后降级回草稿。Dashboard 表卡片查看态同时恢复「AI 起草」按钮。**三页去重**：概览删掉与 4 张 stat card 重复的 6 个资产 chip、最近查询压到 3 条；数据页的「列统计」并入「体检」子 Tab，预览页只留前 N 行表格；知识页子 Tab 从 5 个并为 2 个（口径 / AI 注入），原「字段字典 / 指标口径 / 已验证口径」三个子 Tab 与口径中心逐条重复，降级为口径页下方三个默认收起的编辑区，旧深链 `?sub=metrics|verified|dictionary` 仍可用。**会话报告改为按需**：P-09 原文「proactively call generate_session_report」让每轮完整分析结束后都会写一份 HTML 并弹出浏览器，现在只有你明确说「生成报告 / 导出报告 / 整理成报告」才会生成。此外：项目名下拉补了悬停全名，侧栏常驻的「＋ 连接数据库」按钮与「远程连接：未启用」标签已移除（前者与下拉入口重复，后者暴露的是实现细节）。v0.34 把 v0.32 的线性「分析链」升级成可分支、可回放的**分析地图**：一级 Tab「地图」把分析过程摊开成一张有向图，答案卡可钉成节点（对话 / 查询页 / 分析链三个入口），下钻自动连父节点；边分显式与建议（评分 ≥3 的虚线，确认才落盘），服务端做环检测；选中节点可看**推理路径**、**逐步回放**，整图可导出**确定性 Markdown**。完整用法见下方「[怎么用分析地图](#怎么用分析地图)」。v0.33 让「做出来的东西」能带走、能追责：**图表下载**、**看板快照**、**口径中心**（四类定义统一视图 + 命中统计 + 影响面回放）。v0.31 让每个答案带一张**答案卡**：口径来源、时间窗、样本量、确定性检查结果都由代码算出来、模型改不了。问题与建议请提 [GitHub Issues](https://github.com/long1973m/pi-agent/issues)。

## 功能概览

- **数据加载**：CSV / Excel（.xlsx/.xls）上传自动建表，DuckDB 本地存储
- **SQL 查询**：自然语言 → SQL，带错误自修复（error-recovery）与查询记忆
- **知识库**：数据字典（AI 推断 + 用户确认状态机）、表卡片、指标口径、查询记忆，按 L0 导航 / L1 按需 / L2 注入三层渐进披露；L2 在 query_data 结果前置语义附注（表卡片/指标口径/uncertain 警示，单次 ≤200 token、每轮 ≤2 表，可用 `PI_DATA_AGENT_L2_INJECTION=off` 关闭）
- **PM 分析模板（v0.13）**：`run_analysis_template` 一键跑漏斗 / 留存 cohort / A/B 检验——统计全部确定性计算（LLM 只解释不计算），uncertain 字段 fail-closed，结果自带"方法与局限"说明
- **可视化**：matplotlib 静态图（bar/line/scatter/histogram/pie/box/heatmap），Python 失败时自动回退 CSV
- **报告**：会话报告（HTML 单文件离线自包含）+ 正式分析报告（executive/detailed，证据覆盖度质量门）
- **真实数据接入（v0.23）**：多 Sheet Excel（每 sheet 一张表）、CSV/TSV 编码探测（BOM / UTF-8 / GB18030）、多文件与 glob 合并 + `append`（列漂移拒绝）、`.zip` / `.gz` 解包（拒绝 `../` 路径穿越与超大成员）、JSON `flatten`（一层对象压成 `a.b`、单层标量数组展开成多行）；Excel 导出含 `data` / `summary` / chart data / `_provenance` 多 Sheet
- **Dashboard + 面板对话（v0.19/v0.20）**：`npx -p pi-data-agent-extension pida` 直启本地 Web 面板，按任务流分八个一级页：**对话**（流式问答 / 工具调用与思考折叠 / 图片附件 / 技能选择 / 写操作确认门）、**看板**（连接或加载数据后自动探索：AI 提议维度指标 → 确定性校验后生成 KPI / 趋势 / 分布 / 明细卡片，可编辑、单卡重算、删除；未通过校验的提议单独列出）、**概览**（项目状态快照 + 待办提醒）、**数据**（主从浏览：左表清单 / 右预览·体检·表卡片·**关系**）、**知识**（字段字典 / 指标口径 / 已验证口径）、**产物**（报告 / 图表 / 本地副本）、**查询**（只读 SQL 编辑器 + 结果分页/复制/导出 CSV/存为已验证口径/固定到看板）、**自动化**（定时任务与告警的创建/暂停/恢复/立即运行/事件历史）、**SQL 历史**；深浅双主题，暗色为默认。数据页「关系」子 Tab 用内置 Mermaid 渲染 ER 图（推断关系标注置信度，可确认/删除、可复制 Mermaid 文本）。对话消息在会话内存中保留，刷新不丢；多标签页仅最新一个可写，其余只读
- **分析地图（v0.34）**：一级 Tab「地图」把分析过程摊开成一张有向图。答案卡可钉成节点（对话、查询页、分析链三个入口），下钻钉入自动连父节点；边分显式（用户画线）与建议（同口径/同表/同 SQL 骨架评分 ≥3 的虚线，确认后才落盘），服务端做环检测。选中节点可看**推理路径**（上下游高亮 + 文字链路）、**逐步回放**（沿单链走一遍），整图可导出**确定性 Markdown**（拓扑序、同层按钉入时间；同一份数据两次导出逐字相同）。每图独立文件，容量上限 8MB / 200 节点 / 500 边 / 50 组；图表快照按 captured > rerun > preview 三级取数，rerun 走完整只读安全链，digest 不一致标「已变化」。200 节点实测首屏约 0.22s、拖动/缩放 60fps、切 Tab 回来重建约 0.95s。用法与边界见下方「[怎么用分析地图](#怎么用分析地图)」
- **外部数据库**：MySQL 远程只读连接（v0.12），SQLite 本地文件；ATTACH 架构，远程表即普通 DuckDB 表，19 个工具可复用；MySQL 全链路已真机验收（v0.14.2），远程表物化见 `materialize_remote_table`
- **已验证口径（v0.15）**：纠错/确认过的 Q→SQL 一键晋升为知识层资产（`verify_query`），同类问题自动沿用并标注「✓ 已验证口径」，表结构变更自动降级提示；记忆层自动沉淀纠错候选，晋升必经显式确认
- **定时报告（v0.15）**：`schedule_report` 定义任务 + 系统 cron 调 headless `run-report.js` 周期跑数，离线 HTML 入报告库，静默期 + 连续失败自暂停，逐期对比；LLM 叙事可选（`PI_DATA_AGENT_LLM_*` 环境变量）

## 怎么用分析地图

地图不帮你算得更快，它帮你**回答「这个结论是怎么一步步来的」**。老板或者同事追问「这个数哪来的」，能当场把过程摊开。

### 它不会自动生成

这点必须先说清楚：**地图靠你手动钉，不是打开就有。** 它的成本在「边分析边记录」，不在点按钮。如果你不打算回头解释过程，就别建地图——单看答案卡就够了。

### 第一次用：从一次真实提问开始

不要先建一张空地图，空图会让你不知道往里放什么。直接去问一个你真的关心的问题，拿到答案卡之后，在左栏「**可钉卡片**」里找到它，点一下钉进地图。

可钉的来源有三类：对话里生成的答案卡、查询页的结果、分析链的步骤。左栏「**节点**」子 Tab 则用来浏览已钉进地图的节点（可按标题 / 问题搜索）。

### 地图会自己长出边

- **下钻后钉入**：从上一轮结果再切一刀，新节点会自动连到父节点
- **手动画边**：确定两条结论有因果关系时，自己连
- **建议边**：系统按「同口径 / 同表 / 同 SQL 骨架」打分，≥3 分的画成**虚线**提醒你。它**不会自动写进地图**，你确认了才变成实线

虚线就是在说「我觉得这俩可能有关，你说了算」。

### 读图的四件事

| 想干什么 | 怎么做 |
|---|---|
| 看某一步到底算了什么 | 点节点，右侧出详情卡（口径、时间窗、样本量、SQL、检查结果） |
| 找到某个节点 | 左栏搜索框按标题 / 问题过滤节点列表（按 `/` 快速聚焦）；节点多到看不过来时用 |
| 这个结论依赖哪些上游 | **双击节点**（或详情面板的「聚焦」按钮）→ 聚焦模式：上下游高亮、其余变淡，同时出现**推理路径**文字链路 |
| 顺序讲一遍 | 工具栏点**回放**，选中节点后沿单链一步一步走（可用工具栏或回放条前进 / 后退） |

### 导出给别人看

工具栏点**导出 Markdown**，先出预览（可**复制**或**下载 .md**）。它是确定性模板拼装：同一份数据导出两次**逐字相同**，适合贴进文档、发给同事核对。地图含环时会自动回退为按钉入时间排序，预览里会给出提示。

注意它**不是报告生成器**——只按拓扑顺序把每个节点的事实列出来，不替你写叙事，也不下结论。

### 几个边界

- **规模**：技术上支持 200 节点，但那不是建议值。十几到几十个节点才是「一眼看得懂」的舒服区间
- **回放的限制**：起点本身就是分叉（比如「总览 → 华东 / 华南」）时，自动回放启动不了，因为第一步就得猜你想看哪支——手点即可，这不是故障
- **聚焦和回放不能同时用**：两者高亮语义会冲突，进入一个会退出另一个
- **删除没有回收站**：删节点 / 删地图都要二次确认（第一次点只是「上膛」，再点才真删）
- **不适合**：当成知识库往里堆业务资料；当协作文档多人同时改；当正式报告直接交付

## 工具清单

| 工具 | 用途 |
|------|------|
| load_data | 加载 CSV/Excel 文件为 DuckDB 表（`read_options` 可透传 read_csv_auto 逃生参数：dateformat/types/ignore_errors 等） |
| describe_data | 查看表结构、样例与统计概要 |
| query_data | 执行 SQL 查询（必填 sql + user_intent） |
| transform_data | 建表/物化转换结果 |
| list_datasets | 列出已加载数据集 |
| ask_clarification | 分析方向不明确时主动反问 |
| export_result | 导出查询结果 |
| visualize | 生成统计图表 |
| show_image | 在 TUI 展示图片 |
| connect_database | 连接外部数据库（sqlite 文件 / MySQL 只读远程） |
| confirm_dictionary | 数据字典确认入口 |
| generate_report | 生成正式分析报告 |
| generate_session_report | 生成会话报告 |
| get_table_card | 查询表卡片（用途/边界/字段含义） |
| update_table_card | 写入表卡片（用途/边界/时机/标签，v0.35）。状态恒为 `ai-drafted`，确认权在 Dashboard；已确认卡片需 `overwrite_confirmed` 才可覆盖 |
| run_analysis_template | PM 分析模板：funnel 状态漏斗 / cohort 留存分群 / ab_test 双比例检验（确定性统计，v0.13） |
| materialize_remote_table | 远程表物化到本地（只读复制 + 行数熔断 + 原子替换，v0.14） |
| verify_query | 已验证口径管理（confirm 晋升 / update / revoke / list + 晋升推荐，v0.15） |
| schedule_report | 定时报告任务（create/pause/resume/run_now/list，SELECT-only 强制 + 失败自暂停，v0.15） |

### PM 分析模板（v0.13）

`run_analysis_template` 提供三种模板：

- **funnel（状态漏斗）**：2–8 个条件步 + 去重键（`user_key`），可选时间窗口（`time_column` + `window_days`，窗口 = 数据最新时间往前 N 天）。第 k 步 = 满足前 k 步条件**合取**的 distinct user_key（用户级条件叠加，不含步序时间约束）。状态互斥型数据（每行一个 status）不适用——请用分组对比或 cohort。
- **cohort（留存分群）**：`user_key` + `activity_time` + `period`（week/month）+ 可选 `activity_condition`（排除噪声行为）+ `lookback`（默认 12，上限 24）。长期格式输出各群 × 期偏移的留存率与简单平均。
- **ab_test（A/B 双比例检验）**：`variant_column`（恰好 2 个非空取值）+ `success_condition` + `unit`（去重粒度）+ 可选 `segment_columns`（≤3，辛普森扫描）+ `alpha`（默认 0.05）。双侧两比例 z 检验（合并比例），p 值由 TypeScript 确定性正态 CDF 计算（Zelen–Severo 近似，误差 < 1e-7）。内置四项护栏：样本量不足（n<100 或期望计数 <5）、辛普森悖论扫描（段内方向 vs 总体方向）、边缘显著提示（p ∈ (0.01, 0.2)）、效应量（绝对差 + 相对 lift）。

两条统一约束：**统计数值全部由确定性代码计算**，模型只按返回的 method_notes 解释、不得改写或自行计算；映射列触及 `uncertain` 状态字段时**拒绝执行**（fail-closed）。golden 数据集（`src/eval/fixtures/funnel-known.csv`、`cohort-known.csv`）保证统计口径有精确已知答案回归。

## 安装与加载

```bash
# 方式一：作为 Pi 包从 npm 安装（推荐）
pi install npm:pi-data-agent-extension

# 方式二：本地目录安装（开发/未发布场景）
pi install /path/to/pi-data-agent-extension

# 方式三：开发模式显式加载
npm install
npm run build
pi -e /path/to/pi-data-agent-extension/dist/index.js
```

**面板直启（推荐日常使用）**：

`pida` 是 Pi 的扩展入口，**必须跑在 Pi 里**，所以先装扩展、再给短命令入口：

```bash
# 1) 把扩展装进 Pi（二选一）
pi install npm:pi-data-agent-extension
pi install /path/to/pi-data-agent-extension

# 2) 让 pida 随手可敲（pi install 不会把 bin 放进 PATH）
printf '#!/bin/sh\nexec "$HOME/.pi/agent/npm/node_modules/.bin/pida" "$@"\n' \
  > ~/.local/bin/pida && chmod +x ~/.local/bin/pida
```

之后在任意项目目录敲 `pida` 即可打开本地面板，不进入 TUI。常用参数 `pida --help`（`--port`、`--no-open`、`--session`、`--cwd`、`--model`）；`Ctrl+C` 退出时会关闭 DuckDB 连接并释放文件锁。TUI 里的 `/dashboard` 行为不变，`pi -e <本包>/dist/index.js` 也可以只在这一次会话里带扩展。

> **别用 `npm install -g pi-data-agent-extension` 或 `npx -p pi-data-agent-extension pida`。**
> `pida` 依赖 Pi 运行时（`@earendil-works/pi-coding-agent`），而它被声明成 optional peer：
> npm 不会替你装，于是 `pida` 起不来。早期版本里它是普通 peer，npm 会顺手装一份，
> 结果是全局多出第二个 `pi` 并覆盖你已有的那个——两种情况都别走 npm 这条路。
> 走 npm 装的话，`pida` 会直接打印正确装法再退出，不会抛模块找不到的堆栈。
>
> 升级：`pi update`（一份 Pi、一份扩展）；本地目录安装则 `git pull && npm run build`。

**网页端加项目（v0.29）**：面板左上角项目菜单里「＋ 连接数据库」可以填 MySQL / SQLite，
「＋ 添加文件夹」把已有目录登记成项目；切换项目后在行内点「打开」，会为那个项目另起一个
面板（对话跟着项目走，切浏览只换数据不换对话）。

Python 绘图依赖见 `requirements.txt`（matplotlib / pandas / seaborn / numpy / scipy），安装：`pip install -r requirements.txt`。测试继承调用方 PATH，不再注入个人虚拟环境；缺依赖时相关用例会明确 skip 并打印安装命令（不再伪装成测试失败）。历史依赖版本矩阵冲突仍见 `../specs/BACKLOG.md`，本次未验证全新安装。

## 测试

```bash
npm test            # 全量（vitest；2026-11-28 v0.35 实测 143 文件 / 1549 用例：1548 passed | 1 skipped，skip 项为缺 Python 绘图依赖时的明确提示）
npm run test:watch  # watch 模式
npm run test:coverage
```

v0.11 起测试统一到 vitest（含 DuckDB 单连接串行约束，singleFork）。

## 数据库连接（v0.12）

`connect_database` 支持两类目标：

```text
# SQLite 本地文件
connect_database(db_type="sqlite", file_path="/path/to/data.db")

# MySQL 远程（只读）
connect_database(db_type="mysql", host="db.internal", port=3306, user="analyst", database="sales")
```

**MySQL 只读语义与配置**：

1. **连接强制 READ_ONLY**（客户端约束）。服务端账号请使用 `GRANT SELECT ONLY`——客户端 READ_ONLY 不是安全边界。写入远程库不支持，此类请求应拒绝。
2. **白名单前置**：只有 `dbAllowedHosts` 白名单内的 host 才允许连接，**默认空 = 拒绝一切远程**。配置方式（二选一）：
   - env：`PI_DATA_AGENT_DB_ALLOWED_HOSTS="db.internal:3306;10.0.0.5"`（分号分隔，支持 `host` 与 `host:port` 两种格式；`localhost` 与 `127.0.0.1` 视为不同目标）
   - config.json（`.pi-data-agent/config.json`）：`{ "dbAllowedHosts": ["db.internal:3306"] }`
3. **凭据三种配置方式**（密码永不作为工具参数——工具参数会整体进入模型上下文）：
   - env `PI_DATA_AGENT_MYSQL_PWD`（项目命名空间，优先）
   - env `MYSQL_PWD`（DuckDB mysql 扩展原生识别）
   - 交互模式下弹出密码输入框（结果仅存入 temporary secret，不落盘）
4. **查询超时**：`dbQueryTimeoutMs`（默认 300000，夹紧 5s~10min），传给 `mysql_query_timeout_max_ms`。超时设置在创建凭据与连接之前，设置失败即拒绝连接；慢查询是否被可靠中断仍需真机验证（见 `../specs/v0.12-EXECUTION_SPEC.md` §12）。
5. **离线环境**：首次连接需下载 mysql/sqlite 扩展（约 10MB）。注意引擎把 `home_directory` 指向项目目录，DuckDB 因此从 `<项目>/.pi-data-agent/.duckdb/extensions/<duckdb版本>/<os>_<arch>/` 找扩展，**`~/.duckdb/extensions` 下的缓存不会被命中**（此时 `INSTALL` 会重新联网，受限网络下直接失败）。离线预置二选一：把缓存复制到上述项目路径，或 `SET extension_directory` 指向已含扩展的目录。连接失败时返回的指引会打印**当前引擎实际查找的目录**。
6. **已知精度坑**：MySQL `DECIMAL(p>38)` 列落地为 DOUBLE（DuckDB 上限 DECIMAL(38)）；`mysql_query()` 表函数因 issue #65 禁用，统一走 ATTACH。

### 远程表物化（v0.14）

`materialize_remote_table` 把已 ATTACH 的远程表**只读复制**到本地 DuckDB（不修改远程数据）：

```text
materialize_remote_table(alias="sales", table="orders")            # 默认本地表名 sales_orders
materialize_remote_table(alias="sales", table="orders", row_limit=100000)
```

- **何时该物化**：大表要反复分析（避免每次跨网查询）、给生产库减压、离线场景。偶尔看几行用 `SELECT * FROM alias.table LIMIT 10` 即可，不需要物化。
- **行数熔断**：先 `COUNT(*)`（下推远端执行），超过 `dbMaxMaterializeRows`（默认 500000，env `PI_DATA_AGENT_DB_MAX_MATERIALIZE_ROWS`）**直接 block**（不是确认）。三条出路：设 `row_limit`、调大阈值、先在远端 WHERE 过滤再物化子集。
- **确认门**：本地写操作走 S-1 fail-closed 确认门——交互模式弹窗（文案含预估行数/目标表/是否替换现有表）；headless 无 `PI_DATA_AGENT_AUTO_CONFIRM_WRITE=true` 即拒绝。
- **原子替换**：tmp → rename 单事务交换；任一步失败自动 ROLLBACK + 清理临时表，已有目标表不受影响、可立即重试。
- **精度坑**：源表 `DECIMAL(p>38)` 落地为 DOUBLE，返回摘要会显式提示（同上 MySQL 精度坑）。
- **物化后**：自动生成数据字典（ai-guessed，用 `confirm_dictionary` 校正）；返回摘要含行数/列数/耗时/endpoint（无凭据）/本地 .duckdb 体积变化。

## 目录结构

```
pi-data-agent-extension/
├── src/
│   ├── index.ts            # Extension 入口（生命周期 + 18 工具注册）
│   ├── config.ts           # 配置加载（env > 项目配置 > 默认值）
│   ├── security.ts         # SQL 安全检查（确认门 fail-closed、路径白名单）
│   ├── persistence.ts      # 配置/字典/记忆持久化
│   ├── error-recovery.ts   # 错误自修复
│   ├── engine/             # DuckDB 引擎 + Python 无状态调用
│   ├── tools/              # 19 个工具实现
│   ├── dashboard/          # 本地 Web Dashboard（server/routes/services/middleware）
│   ├── hooks/              # 数据字典、查询记忆、主动反问
│   ├── navigation/         # L0 导航上下文渲染
│   ├── metrics/            # 指标口径定义
│   ├── report/             # 分析报告生成管线
│   ├── table-cards/        # 表卡片存储
│   ├── llm/                # LLM 调用收敛层
│   └── eval/               # 全部测试（vitest）+ fixtures
├── scripts/                # generate_chart.py / check_python_env.py
└── dist/                   # 构建产物（pi -e 加载入口）
```

## 安全模型

一句话：**写操作确认门 fail-closed（无 UI 环境不静默放行）、SQL 内嵌路径白名单 + 危险操作拦截、模型侧 ATTACH/DETACH 一律拦截（远程连接只允许走 connect_database 工具实现层）、远程目标白名单 fail-closed（默认拒绝一切远程）、凭据不进工具参数/错误文本/审计日志（redactCredentials 兜底）、Dashboard 仅绑定本地回环并叠 Origin 校验 / 速率限制 / 安全响应头 / 写令牌四层中间件。**

## 版本历史

- **v0.35（2026-11-28）**：表卡片写入通道 + 三页去重 + 会话报告按需生成。① **`update_table_card`**（`src/tools/update-table-card.ts`）：此前 `get_table_card` 只读、18 个工具中没有任何一个写 `table-cards.json`，Agent 无法响应「把表卡片写好」这类请求。新工具支持 summary / suitableFor / boundaries / whenToUse / tags 的部分更新（未传字段保留原值），表名不存在时回传可用表清单，fingerprint 用当前 schema 实时计算。两条红线：状态恒写 `ai-drafted`（确认权只在 Dashboard）、已确认卡片默认拒绝覆盖（需显式 `overwrite_confirmed: true`，且覆盖后降级回草稿）。`TableCardStore.putFromAgent` 走同一条 atomic 写路径。P-01 补「Writing Table Cards」段；Dashboard 查看态恢复「AI 起草」（v0.10.1 撤掉的前端入口，后端 draft 路由一直都在）。② **三页去重**：概览删掉与 stat card 重复的 6 个资产 chip、最近查询压到 3 条 + 「查看全部」；数据页「列统计」并入「体检」子 Tab 并进体检卡（`clearStats()` 集中清理 + `statsTable` 防慢请求跨表写入）；知识页子 Tab 5 → 2（口径 / AI 注入），原三个子 Tab 降级为口径页下方默认收起的编辑区——折叠只切 `display` 不重建内容，未保存的编辑不丢；口径抽屉保持只读审计视图，顶部加定位说明与「去编辑」跳转。旧深链 `?sub=dictionary|metrics|verified` 在 `switchSubTab` 别名映射到「口径」，prompt catalog 的 `editRoute` 未改。③ **会话报告按需**：P-09 原文「proactively call generate_session_report」会被模型当作指令执行，导致每轮完整分析后自动写 HTML 并 `openBrowser()`。改为「ONLY when the user explicitly asks」，并写明反例（完成分析 / 给出答案 / 调过工具都不算要求）与该动作的代价（会弹浏览器）；工具描述同步收敛。`generate_report`（Markdown 数据报告）本来不弹窗，未改。④ **入口收敛**：项目名与下拉每行补 `title`（侧栏 220px 会截断）；删侧栏常驻「＋ 连接数据库」按钮（与下拉 `.project-menu-foot` 重复）与「远程连接：未启用」常驻标签（暴露 `dbAllowedHosts` 实现细节）。
- **v0.34（2026-11-28）**：分析地图。① **存储**（`src/maps/map-store.ts`）：每张图一个独立 JSON 文件，走 revisioned store（`.bak` + 损坏隔离 + 旧 schema 拒绝 + 409 冲突）；上限 20 图 / 200 节点 / 500 边 / 50 组 / 8MB，节点标题 120、备注 2000、边标签与依据 80，超限明确报 `MAP_TOO_LARGE` / `NODE_LIMIT` 等错误码而不是静默截断。② **API**（`src/dashboard/routes/maps.ts`）：写接口全部写令牌 + 项目作用域；`mapId` 与子资源 id 拒绝 `../`、分隔符、绝对路径；节点可带 `parentNodeId` 自动建 `derived` 边。③ **图表快照三级**：captured（客户端现场结果 + digest）> rerun（服务端重跑，5s / 200 行 / 2MB，先过 `checkSql` 再强制 `isReadOnly`）> preview（卡片前 20 行）；digest 对不上降级 rerun 并标 `stale`，不落伪造数据。④ **建议边**（`suggest-edges` 纯计算）：同口径 +3 / 同表 +2 / 同 SQL 骨架 +2 / 时间窗 +1 / 同数据源 +1，≥3 分、最多 3 条、方向旧→新、不落盘；前端按无向语义再滤一次已存在的边。⑤ **画布**（`src/dashboard/static/map.js`，vendor Cytoscape + dagre）：拖动落点、缩放、适配、左栏节点搜索过滤、详情卡、分组；聚焦路径与逐步回放互斥；删除节点/地图二次确认（先上膛再执行）。⑥ **导出**：确定性 Markdown（Kahn 拓扑序，同层按 `pinnedAt`，环回退并警告，SQL 进 `<details>`）；标题（地图与节点）都过 `oneLine` 压成一行，防止用户文本伪造 Markdown 标题层级。
- **v0.33**：图表下载 + 看板快照 + 口径中心。① **EX-1 图表下载**：索引与下载共用同一套抽取规则（`src/report/chart-images.ts`），所以「报告里的第 N 张图」两处永远不会对不上；读取路径用 `resolve` + `startsWith` 锁死在项目 `reports/` 下，`../`、绝对路径、协议 URL、`reports2/` 兄弟目录一律拒绝；取 PNG 而该图只有 SVG 时回 `CHART_FORMAT_UNAVAILABLE` 并说明可用格式，前端据此自动回退，绝不拿 PNG 冒充 SVG；文件名消毒后按 RFC 5987 下发（ASCII 兜底 + `filename*`）。前端三处入口：图表列表、图表放大、看板 ECharts 卡（2× 出图），外加对话工具图缩略图的下载。② **EX-3 看板快照**（`src/dashboard/services/board-snapshot.ts`）：逐卡跑 SQL（每卡 5s、≤5000 行/2MB），单卡失败只写进该卡、不拖垮整份；生成自包含 HTML——ECharts 内联、零 `http(s)://` 外链、`prefers-color-scheme` 跟随系统深浅色（图表按两套配色预计算后重绘）；每卡附 provenance 脚注（卡片 ID / 更新时间 / SQL）；≤8 卡、≤8MB，超限 400 说原因；落 `reports/board-snapshots/board-<时间戳>-<rand>.html`，回取只认自己的命名。③ **KC-1 口径中心**（`src/dashboard/services/caliber-center.ts`）：把指标 / 默认口径 / 已验证口径 / 字段字典四类定义聚成一个视图，**同名不合并**（id 是唯一键，界面按类型分组）；已验证口径直接读 `hitCount`，指标与默认口径新增可选 `hitCount`/`lastUsedAt`，在 Trust 命中默认口径时经 revision 递增——**best-effort，冲突就放弃、绝不影响查询**；`hitCount=0` 的定义单独标「未使用」。④ **KC-2 影响面与回放**（`src/dashboard/services/caliber-impact.ts`）：扫最近 1000 条 provenance 找出用过该口径的答案；选中 ≤20 条重跑，走完整安全链 + 10s + ≤5000 行/2MB，五态 `same / changed / no_baseline / blocked / error`。回放**只发现问题**：不写历史、不改口径、不动 provenance，且 fail-closed——只有记录里真的写了这条口径才允许回放，不让接口变成任意 SQL 通道。⑤ 页面：知识页新增「口径」子 Tab（列表七列 + 类型筛选 + 详情抽屉含定义全文/影响面/回放结果徽标），空态区分「没有任何定义」与「有定义但从未命中」。
- **v0.32**：分析上下文 + 下钻 + 分析链。① **CT-1 分析上下文**（`src/analysis/context.ts`）：会话级记忆「表 / 数据源 / 时间窗 / 口径 / 过滤」，表与口径只由答案卡合并（代码写，模型无写权），时间窗与过滤只认用户显式设置、绝不从 SQL 反推；以 P-10 段落注入 prompt，预算 300 字，超长按 过滤 → 口径 → 数据源 逐级降级，表与时间窗永不丢。会话内存态、按项目 cwd 分桶、不落盘；对话页常驻上下文条可逐项移除。② **CT-2 下钻**（`src/analysis/drill.ts` + `POST /api/chat/drill`）：六种动作（按列拆 / Top N / 换粒度 / 对比上一窗口 / 分布 / 归因）。**不解析原 SQL**——整段包成 `SELECT … FROM (<base>) AS __drill`，所以任何合法只读查询都能下钻，不存在改写语义的错误；CTE / 集合运算 / 窗口函数 / 子查询 FROM / JOIN / 逗号多表 / 多远程别名一律 fail-closed 并给出原因。参数只认白名单（标识符正则 + `quoteSqlIdentifier`、`YYYY-MM-DD`、范围校验），生成物再跑一次 `validateWrappableSql` 自检。接口只产出 SQL、不执行——前端面板「填入查询页」，执行仍走原有安全链。③ **CT-3 分析链**（`src/chains/chain-store.ts` + `/api/chains/*`）：问 → 查 → 看钉成可回放步骤，入链时对卡片**深拷贝**做快照，之后内存怎么变都改不动已钉的步骤；每项目 50 链 / 每链 50 步，超限明确报错不静默丢弃；草稿 `renderChainMarkdown` 纯模板拼装（不调 LLM），同一份数据两次导出逐字相同。产物页新增「分析链」子 Tab。
- **v0.31**：答案卡 + 归因护栏。卡片由代码生成（`src/trust/answer-card.ts`），模型无写权；口径来源、时间窗、样本量、确定性与局限性进卡，未知字段一律省略不猜。五个出口（`query_data` / `sql_runner` / `visualize` / `run_analysis_template` / `export_result`）都在 `details.answerCard` 回传，对话时间线、会话报告「工具卡」、分析报告「可信链路 ③」三处复用同一份 `trust/card-read.ts` 做形状校验（工具结果按不可信数据对待）。复制为 Markdown 由 `answer-card-markdown.ts` 预生成，超 16KB 按四级降级仍保一段完整结论。归因护栏 `trust/speculation.ts` 对「因为/由于/导致/原因是/归因于/这说明」做检测，本轮跑过分析模板或句子含数字比较则豁免，命中只在卡片旁标注、不改正文。开关：`PI_DATA_AGENT_SPECULATION_GUARD=off`。
- **v0.30**（修复）：headless（`pi -p`、无 UI）下 `load_data` 建表被确认门静默取消——三处叠加缺陷。① `hasUi: Boolean(ctx.ui)` 误判：pi 在 headless 下注入 no-op UI 对象，`ctx.ui` 恒为 truthy，确认门走 `confirm` 分支而 `confirm()` 恒返回 false；改用 `ctx.hasUI`（6 个工具同步修正）。② `CREATE OR REPLACE TABLE` 未被 `classifySql` 识别（落到 unknown），且被 `isDestructiveSql` 误列为破坏性，`autoConfirmWrite` 也放不出去；新增 `SecurityChecker.checkTableBuild` 专管建表（只允许 `CREATE [OR REPLACE] TABLE <名> AS <只读查询>`，数据体禁写操作，路径仍走白名单）。③ 审计日志把 `details.cancelled` 落成 `success`，掩盖了 9/9 取消的事实；新增 `cancelled` 态。另有 16 项回归测试（`src/eval/v030-headless-load.test.ts`）。评测复跑：0 次 cancelled，8 张表落地，310s → 225s。
- **v0.29**：网页端建项目（本地文件夹 / MySQL / SQLite 统一入口）+ 切换项目直接开新面板；`pida` 安装方式改为「本地目录安装 + 包装脚本」，避免 `npm install -g` 带出第二个 `pi`。
- **v0.28**：连接数据库入口可见化、SQLite 文件连接与路径白名单授权、共享 DuckDB 扩展缓存。
- **v0.27**：远程表在工作台可见（数据页 / AI 上下文 / 版本号动态化）。
- **v0.26**：连接即建项目、项目清单治理。
- **v0.25**：上下文注入重构（九段类型 / 检查器 / 常驻条）。
- **v0.23**：工作台化（查询 Tab / 定时任务与告警管理面）、真实数据接入（多 Sheet/编码/多文件/zip·gz/JSON flatten）、Excel 多 Sheet 导出。

各版本执行规范与交付评审见 `../specs/` 与本目录 `v0.*-REVIEW-REPORT.md` / `v0.*-DELIVERY-REPORT.md`；跨版本欠账统一收录在 `../specs/BACKLOG.md`。

## Dashboard 信息架构（v0.17，v0.35 更新）

一级页按**任务流**分组，而不是按功能名堆 Tab（v0.34 起共 10 个一级页）：

| 一级页 | 内容 | 主要接口 |
|--------|------|----------|
| 对话 | 面板内与 Agent 对话（SSE 流式；工具/thinking 折叠、附件、写操作确认门） | `/api/chat/*` |
| 看板 | AI 提议后落盘的指标卡与图表卡 | `/api/dashboard/cards` |
| 地图 | 分析地图（v0.34）：节点 / 显式与建议边 / 聚焦路径 / 逐步回放 / 导出 | `/api/maps/*` |
| 概览 | 状态卡组（数据集/口径资产/产物/自动化）+ 待办提醒 + 最近查询 3 条 | `GET /api/overview` |
| 数据 | 主从布局：左表清单，右详情四子 Tab（预览 / 体检 / 表卡片 / 关系） | `/api/datasets*`、`/api/table-cards`、`/api/relations` |
| 知识 | 两子 Tab（v0.35）：**口径**（口径中心 + 下方三个默认收起的编辑区：字段字典 / 指标口径 / 已验证口径）、**AI 注入** | `/api/calibers*`、`/api/dictionaries*`、`/api/metrics`、`/api/verified-queries` |
| 产物 | 四子 Tab：报告 / 图表 / 本地副本 / 分析链 | `/api/reports`、`/api/charts`、`/api/materializations`、`/api/chains` |
| 查询 | 只读 SQL 编辑器（Ctrl/Cmd+Enter）、结果分页/复制/导出 CSV、存为已验证口径、固定到看板 | `POST /api/sql/run`、`POST /api/verified-queries`、`POST /api/dashboard/cards` |
| SQL 历史 | 全部查询记录（概览「最近查询」的完整版）：分页、按时间排序、按成功/失败筛选、点行看完整 SQL | `GET /api/sql-history` |
| 自动化 | 定时任务与告警管理：创建/编辑/暂停/恢复/立即运行/删除、告警事件历史 | `/api/scheduled-tasks*` |
| SQL 历史 | 查询记录与意图标注 | `/api/sql-history` |

设计取舍（v0.23 更新）：早期定位为「只读控制台 + 轻量编辑」，v0.23 起查询、已验证口径、定时任务/告警、看板卡片都可在面板内显式编辑；写入仍全部经写令牌 + 只读/单语句/路径安全链，落盘统一走 revisioned store（写前读盘 + revision 校验），前端与 Agent 共写同一 JSON 不会互相覆盖。物化副本仍只走对话工具。完整设计见 [`../pi-design/pi-dashboard-product-ia.md`](../pi-design/pi-dashboard-product-ia.md)。

`/api/overview` 单块失败降级为 `null` 不影响整体；`/api/scheduled-tasks` 额外读取 `scheduler/runs/{taskId}.json` 提供上次运行明细；告警任务还会读取 `alerts/state.json` 与 `alerts/events.jsonl`。

## 项目制（v0.18）

**一个项目 = 一个数据源**（一个 MySQL 库 / 一个 SQLite 文件 / 一批本地文件表）。侧栏顶部可切换项目，切换后整个界面（数据、知识、产物、自动化）都指向该项目目录下的资产。设计见 [`../specs/v0.18-EXECUTION_SPEC.md`](../specs/v0.18-EXECUTION_SPEC.md)。

| 组成 | 位置 |
|------|------|
| 项目注册表 | `~/.config/pi-data-agent/projects.json`（全局，跨项目共享） |
| 项目资产 | `<cwd>/.pi-data-agent/`（字典/指标/口径/报告/记忆/定时任务/DuckDB 全在此，天然隔离） |
| 数据源配置 | `<cwd>/.pi-data-agent/connection.json`（无密码） |
| 数据源密码 | `<cwd>/.pi-data-agent/connection.secret`（0600，永不进响应/工具参数/日志） |

**请求级作用域**：所有 `/api` 请求带 `X-Project-Id`，服务端解析为 `projectDir` + `engine`；未带则回落为 Pi 会话当前项目。

**engine 池与 DuckDB 锁**（实测约束：DuckDB 文件跨进程不可并发打开，`read_only` 同样被拒）：
- 活跃项目（Pi 会话所在）复用运行时 engine，不新建
- 其它项目用独立 engine 独占打开，同一时刻最多 1 个，空闲 10 分钟或切回活跃项目时释放
- 打开失败（被另一个 Pi 会话占用）→ 返回 `503 PROJECT_ENGINE_UNAVAILABLE`，页面顶部横幅说明原因；读 JSON 的能力（报告/字典/指标/口径/SQL 历史/定时任务）仍正常

**对话错位提示**：切换浏览项目不改变 Pi 会话所在项目，因此当两者不一致时侧栏常驻警示，明确告知「对话仍在 X」，避免误以为对话已切过去。

**密码落盘开关**：`PI_DATA_AGENT_STORE_DB_PASSWORD=off` 关闭落盘，退回「只存连接信息、密码每次输入」。


