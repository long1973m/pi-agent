# Pi Data Agent — 项目地图

> 生成：2026-11-19（v0.23）｜更新：2026-11-28（v0.35 工作树）｜依据 commit `056bb7f`｜工作树干净（`reports/` 为运行时产物，未入库）

## 1. 它是什么

Pi 的一个数据分析扩展，外加一个本地网页工作台：取数、查数、画图、出报告，数据不出本机。

比喻：给 Pi 配了一间本地数据科室——DuckDB 是化验室，数据字典是病历，报告和看板是出院小结。它不做通用 BI、多人协作、云端分析，也不做跨数据源 join（一个项目=一个数据源）。

## 2. 一张图

```mermaid
flowchart TB
  subgraph H[入口]
    T[Pi 终端 TUI]
    P[pida 本地面板]
    D[TUI /dashboard]
    C[cron run-report.js]
  end
  subgraph I[接口]
    TL[19 个工具]
    SK[5 个技能]
    CTX[上下文装配 L0/L2 + P-10 分析上下文]
  end
  subgraph G[治理]
    TR[口径解析<br/>用户 > 已验证 > 默认 > 字典 > 模型]
    CK[确定性检查<br/>粒度 / 部分期 / 结果]
    SEC[安全<br/>只读 / 白名单 / 确认门]
    PV[provenance]
    AC[答案卡<br/>代码生成，模型不改]
  end
  subgraph E[执行]
    DB[DuckDB session.duckdb]
    MY[MySQL 只读 ATTACH]
    SQ[SQLite ATTACH]
    PY[Python 图表]
  end
  subgraph A[项目资产 .pi-data-agent]
    K[字典 / 指标 / 已验证口径<br/>查询记忆 / 表卡片]
    X[关系 / 看板]
    CH[分析链 chains/]
    R[报告 / 定时任务 / 告警]
    AU[审计 / provenance]
  end
  subgraph O[交付]
    CHAT[对话 SSE + 答案卡]
    DASH[10 个一级页 + 口径中心 / 分析地图]
    HTML[HTML 报告]
    XL[Excel / CSV]
    SNAP[图表下载 / 看板快照]
  end
  T --> TL
  P --> CHAT
  D --> DASH
  C --> R
  TL --> TR --> SEC --> DB
  TR --> K
  CK --> PV --> AU
  DB --> AC --> CHAT
  DB --> O
  MY --> DB
  SQ --> DB
  PY --> O
  K --> CTX --> TL
  R --> HTML
  AC --> SNAP
```

怎么读：所有入口最后都落到同一排工具与同一条治理通道；左侧资产被治理层读取，右侧是出口。**答案卡是 v0.31–v0.33 新增的那道闸**——查询结果先变成卡片（口径/时间窗/样本/检查/数据源），再由卡片喂给对话、报告、快照。项目注册表决定"在哪个项目里"，引擎池决定"哪个 DuckDB 活着"。

## 3. 怎么用起来

```bash
# 1) 装进 Pi（二选一）
pi install npm:pi-data-agent-extension
pi install /path/to/pi-data-agent-extension

# 2) 给 pida 一个 PATH 入口（pi install 不放 bin）
printf '#!/bin/sh\nexec "$HOME/.pi/agent/npm/node_modules/.bin/pida" "$@"\n' \
  > ~/.local/bin/pida && chmod +x ~/.local/bin/pida

# 3) 日常打开本地面板
pida

# 开发态
cd pi-data-agent-extension && npm install && npm run build
pi -e ./dist/index.js
```

- **不要** `npm install -g` 或 `npx -p`：`pida` 依赖 Pi 运行时，会起不来或带出第二个 `pi`。
- 输入：CSV/Excel 拖进对话，或说「加载 xx.csv 看看」；网页端也可上传。
- 输出：预览、图表、报告、Excel，落在项目目录 `.pi-data-agent/output/` 与 `reports/`。
- 绘图需 Python：`pip install -r pi-data-agent-extension/requirements.txt`。
- 配置优先级：环境变量 > 项目 `.pi-data-agent/config.json` > 默认值。

## 4. 关键角色

扩展不是"另一个 AI"，它把 19 个工具交给 Pi 的模型。模型点菜，工具代码干活。

| 名字 | 干什么（人话） | 在哪 | 类比 |
|------|----------------|------|------|
| 入口 + 19 个工具 | 开机、注册工具、把表清单和口径交给模型 | `src/index.ts`、`src/tools/` | 店长和岗位 |
| 上下文装配 | 每次提问前拼 L0 表地图与 L2 字典/口径附注 | `src/prompt/` | 简报员 |
| 可信口径管道 | 选口径、做确定性检查、记来源 | `src/trust/` | 质检员 + 账本 |
| 安全层 | 只读、路径白名单、写操作确认门 | `src/security.ts` | 门卫 |
| 引擎与连接 | 本地 DuckDB；MySQL/SQLite 只读 ATTACH；限流限内存 | `src/engine/` | 仓库 |
| 项目与工作台 | 项目注册表、引擎池、面板与对话 | `src/dashboard/`、`src/bin/pida.ts` | 前台 + 档案室 |

## 5. 一件事怎么走完

以「上个月复购率是多少？」为例：

1. 浏览器或终端发问 → `dashboard/chat/service.ts` 或 Pi SDK → 同一会话里继续。
2. 装配上下文：表地图 + 字典/口径附注 + 待确认问题 → `src/prompt/assemble.ts` → 模型知道有什么，不必猜。
3. 模型生成 SQL 调 `query_data`，必须带 `sql` + `user_intent` → `src/tools/query-data.ts` → 留下原始问题，后面能追溯。
4. 口径解析：用户 > 已验证 > 默认 > 字典 > 模型 → `src/trust/resolve.ts` → 同一问题不因换一轮而变数。
5. 安全链：SQL 分类、只读强制、路径白名单 → `src/security.ts` → 模型不能顺手改库。
6. DuckDB 执行：限行数/内存/超时，可中断 → `src/engine/duckdb.ts` → 防止一次查询拖垮机器。
7. 确定性检查（粒度、部分期、结果 sanity）+ provenance 记账 → `src/trust/` → 数字由代码校验。
8. 生成答案卡：口径/时间窗/样本量/检查项/数据源/SQL 由代码算出 → `src/trust/answer-card.ts` → 模型改不了，界面强制展示。
9. 卡片进对话：工具 `details.answerCard` → `ChatService`（`chat/service.ts` 读 `details`，不是只读 `content`）→ SSE 推给 `answer-card.js` → 正文之外仍能看到可信信息。
10. 继续分析：上下文条记住时间窗/口径 → 下钻(`src/analysis/drill.ts`)把上一轮结果整个包成子查询再切一刀 → 满意就固定进链(`src/chains/chain-store.ts`)，草稿由模板拼装。

另一条主线：cron 调 `dist/scheduler/run-report.js --all` → 直接开 DuckDB → 跑任务 → 写 `reports/sched-*.html` 或告警事件 → 关库。

## 6. 你上次停在哪

版本表（近四版）：

| 版本 | 状态 | 一句话 |
|------|------|--------|
| `0.32.0` | 已发布 | 分析上下文 / 下钻 / 分析链 |
| `0.33.0` | 已发布 | 图表下载 / 看板快照 / 口径中心与影响面回放 |
| `0.34.0` | **已提交 + 已 tag + 已发布 npm** | 分析地图：钉节点、显式/建议边、聚焦路径、逐步回放、确定性 Markdown 导出；200 节点压测通过 |
| `0.35.0（工作树）` | 5 个 commit 未发布 | 表卡片写入通道 `update_table_card` + Dashboard 三页去重 + 会话报告改为按需生成 |

证据：

- 最新提交 `056bb7f fix(prompt)`；`main` 领先 `origin/main` 5 个 commit，未推送。**v0.34.0 已提交（`0218afe` / `23da205` / `8e04f1c`）、已打 tag（指向 `23da205`）、npm latest 已是 `0.34.0`**——此前这里写的「未 commit、未 tag、未 publish」已过时，2026-11-28 核对修正。v0.35 的 5 个 commit 仍未推送、未打 tag、未 publish。
- git tag 有 `v0.19.1` / `v0.20.0` / `v0.23.0` / `v0.33.0` / `v0.34.0`；v0.24–v0.32 没有 tag，版本记录在 commit 与 npm。
- 答案卡 spec 的版本号改过两次：`v0.24`（草案）→ `v0.30`（重写）→ `v0.31`（v0.30 被 headless 修复占用）；实际按 0.31 / 0.32 / 0.33 三版交付。
- 文档记录测试：**143 文件 / 1549 用例（1548 passed + 1 skipped）**，2026-11-28 v0.35 改完后实测；v0.34 交付时是 139 文件 / 1519 用例。`bench:regression` 16/16。
- **v0.35（工作树，5 个 commit，未发布）**：
  1. `c0bc359` 项目名悬浮提示 + 删侧栏常驻「连接数据库」按钮 + 删「远程连接：未启用」标签
  2. `3218696` 表卡片写入通道 `update_table_card`（19 个工具）+ Dashboard 恢复「AI 起草」。此前 `get_table_card` 只读、18 个工具里没有任何写 `table-cards.json` 的通道，Agent 无法写卡片；两条红线：状态恒为 `ai-drafted`、已确认卡片需显式 `overwrite_confirmed` 才可覆盖且覆盖后降级
  3. `1bcfb53` 概览去重（删 6 个资产 chip，最近查询压到 3 条）+ 数据页「列统计」并入「体检」子 Tab
  4. `91c710d` 知识页子 Tab 5 → 2（口径 / AI 注入），原三个子 Tab 降级为口径页下方默认收起的编辑区；`?sub=metrics|verified|dictionary` 深链别名映射到「口径」
  5. `056bb7f` 会话报告改为按需生成：P-09 原文「proactively call generate_session_report」导致每轮分析后自动写 HTML + 弹浏览器，改为「只有用户明确要求才调」
- **v0.34.0 已交付并发布**：分析地图——一级 Tab「地图」（第 10 个），把答案卡钉成节点（对话 / 查询页 / 分析链三入口，下钻自动连父节点），显式边 + 建议边（虚线、评分 ≥3、确认才落盘），聚焦推理路径、逐步回放、确定性 Markdown 导出。存储 `src/maps/`（每图独立文件，8MB / 200 节点 / 500 边 / 50 组上限），API `src/dashboard/routes/maps.ts`，前端 `src/dashboard/static/map.js` + vendor cytoscape/dagre。已知限制：① 根节点即分叉时自动播放启动不了（产品决策接受）；② 深色主题节点缩略图硬编码白底。
- **v0.32.0 已交付**：分析上下文（CT-1，P-10 注入 + 上下文条）、下钻（CT-2，六个动作 + fail-closed 结构护栏）、分析链（CT-3，快照不可变 + 确定性草稿），前端入口在答案卡（下钻 / 入链）与产物页「分析链」子 Tab。
- **v0.33.0 已交付并推送**：EX-1 图表下载（共用抽取规则 + 路径锁死 + 格式诚实）、EX-3 看板快照（自包含单文件 HTML + 每卡 provenance 脚注）、KC-1 口径中心（四类聚合 + best-effort 命中统计）、KC-2 影响面与回放（五态对拍、只读零写入）、KC-3 知识页「口径」子 Tab。
- **v0.33 浏览器验收（2026-11-27）已跑通**：真实 DuckDB 项目里图表 PNG/SVG 下载、看板快照离线打开（深浅色两套配色、零外链）、口径中心列表与详情抽屉回放（一致 / 已变化两态）均实测通过。验收查出并已修 3 个真 bug：① 口径页行点击无反应（`CalibersModule` 未挂 window）；② 顺带发现「已验证口径」页停用/删除按钮同类失效（`VerifiedQueriesModule` 未挂 window）；③ 快照 toast 的「打开快照」链接拼成 `/api/api/...`。

| 下一步 | 改哪里 | 风险 |
|--------|--------|------|
| **发布 0.35.0**：先推到 origin（本机 github.com 的 HTTPS 与 22 不通，走 `ssh.github.com:443`）→ 改版本号 → `npm run check` / `test` / `build` → `bench:regression` 16/16 → tag → `npm publish --registry https://registry.npmjs.org`（先经用户确认） | `package.json`、git tag | 低 |
| 决定 `reports/` 去向：当前是未跟踪的运行时产物（session HTML + index + manifest），`.gitignore` 未覆盖。三选一：加 ignore / 删 / 入库（不建议） | `.gitignore` | 低 |
| **交叉分析（MP-8）**：多选节点 → 上下文打包（预算裁剪）→ 确定性冲突检测（block/warn）→ 单条只读 SQL → 结果节点 + provenance；单作业并发/超时/安全拒绝 | 新增 `src/maps/cross-context.ts`、`basis.ts`、`cross.ts`；`routes/maps.ts` 加作业接口 | 中（安全链 + 口径冲突是主要风险） |
| **分组（MP-9）**：一层分组 / 折叠 / 整体提问；嵌套明确拒绝 | `src/maps/` + `map.js` | 中 |
| 修 v0.34 遗留：深色主题缩略图硬编码白底（需同步调 ECharts 配色） | `src/dashboard/static/map.js` | 低 |
| 挂账缺口：定时报告不进报告库、网页上传半旁路 | `report-index.ts:403`、`routes/upload.ts` | 低 |
| 补 git tag：v0.24–v0.32 缺 tag | git tag | 低（需先说一声） |

## 7. 不用管 + 坑

不用管：

- `node_modules/`、`dist/`：依赖与构建产物，可重装重编。
- `.pi-data-agent/`、`uploads/`：运行时数据与上传原件，不要手改。
- `.screenshots/`、`vitest.config.ts.timestamp-*.mjs`：验收截图与测试临时文件。
- `benchmarks/*/data/`：公开数据集，按需下载；`specs/` 历史文档只在追溯时看。

坑：

1. **安装别走 npm 全局**。现象：`pida` 报缺 Pi 运行时，或系统多出第二个 `pi`。原因：Pi 运行时是 optional peer。避开：用 `pi install` + 包装脚本。
2. **DuckDB 单写者，一个项目别开两个入口**。现象：后开的面板只能看元数据或写入失败；cron 与 `pida` 同库也可能抢锁。原因：文件库只允许一个写者。避开：同一项目同一时间只开一个入口。
3. **版本号不按功能顺序**。现象：按 v0.30 找答案卡找不到，翻 `specs/v0.30` 也不存在。原因：v0.30 被 headless 修复占用，答案卡实际在 v0.31–v0.33；spec 文件也已改名为 `v0.31-EXECUTION_SPEC.md`。避开：按 commit message 或 `src/trust/answer-card.ts` 找功能。
