# Pi Data Agent — 项目地图

> 生成：2026-11-19（v0.23）｜更新：2026-11-27（v0.33.0）｜依据 v0.32 收尾提交 `d95b9d6` + v0.33 未提交工作树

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
    TL[18 个工具]
    SK[5 个技能]
    CTX[上下文装配 L0/L2]
  end
  subgraph G[治理]
    TR[口径解析<br/>用户 > 已验证 > 默认 > 字典 > 模型]
    CK[确定性检查<br/>粒度 / 部分期 / 结果]
    SEC[安全<br/>只读 / 白名单 / 确认门]
    PV[provenance]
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
    R[报告 / 定时任务 / 告警]
    AU[审计 / provenance]
  end
  subgraph O[交付]
    CHAT[对话 SSE]
    DASH[8 个页面]
    HTML[HTML 报告]
    XL[Excel / CSV]
  end
  T --> TL
  P --> CHAT
  D --> DASH
  C --> R
  TL --> TR --> SEC --> DB
  TR --> K
  CK --> PV --> AU
  DB --> O
  MY --> DB
  SQ --> DB
  PY --> O
  K --> CTX --> TL
  R --> HTML
```

怎么读：所有入口最后都落到同一排工具与同一条治理通道；左侧资产被治理层读取，右侧是出口。项目注册表决定"在哪个项目里"，引擎池决定"哪个 DuckDB 活着"。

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

扩展不是"另一个 AI"，它把 18 个工具交给 Pi 的模型。模型点菜，工具代码干活。

| 名字 | 干什么（人话） | 在哪 | 类比 |
|------|----------------|------|------|
| 入口 + 18 个工具 | 开机、注册工具、把表清单和口径交给模型 | `src/index.ts`、`src/tools/` | 店长和岗位 |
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
8. 结果经工具 details 回传，对话走 SSE 渲染表格/图表/警告 → `dashboard/routes/chat.ts`、`app.js` → 模型只解释，不重算。

另一条主线：cron 调 `dist/scheduler/run-report.js --all` → 直接开 DuckDB → 跑任务 → 写 `reports/sched-*.html` 或告警事件 → 关库。

## 6. 你上次停在哪

证据：

- 最新提交：v0.32 收尾提交（前端下钻/入链 + 分析链清单 + 版本 0.32.0）。v0.33 的改动尚在工作树（未提交）。
- git tag 只到 `v0.23.0`；v0.25–v0.33 没有补 tag，版本记录在 commit 与 npm。
- 文档记录测试：131 文件 / 1292 用例（1291 passed + 1 skipped，2026-11-27 v0.33 浏览器验收后复测），`bench:regression` 16/16。
- **v0.32.0 已交付**：分析上下文（CT-1，P-10 注入 + 上下文条）、下钻（CT-2，六个动作 + fail-closed 结构护栏）、分析链（CT-3，快照不可变 + 确定性草稿），前端入口在答案卡（下钻 / 入链）与产物页「分析链」子 Tab。
- **v0.33.0 已交付（未提交）**：EX-1 图表下载（共用抽取规则 + 路径锁死 + 格式诚实）、EX-3 看板快照（自包含单文件 HTML + 每卡 provenance 脚注）、KC-1 口径中心（四类聚合 + best-effort 命中统计）、KC-2 影响面与回放（五态对拍、只读零写入）、KC-3 知识页「口径」子 Tab。
- **v0.33 浏览器验收（2026-11-27）已跑通**：真实 DuckDB 项目里图表 PNG/SVG 下载、看板快照离线打开（深浅色两套配色、零外链）、口径中心列表与详情抽屉回放（一致 / 已变化两态）均实测通过。验收查出并已修 3 个真 bug：① 口径页行点击无反应（`CalibersModule` 未挂 window）；② 顺带发现「已验证口径」页停用/删除按钮同类失效（`VerifiedQueriesModule` 未挂 window）；③ 快照 toast 的「打开快照」链接拼成 `/api/api/...`。

| 下一步 | 改哪里 | 风险 |
|--------|--------|------|
| 先跑 `npm run bench:regression`，再在浏览器里过一遍下钻 / 入链 / 草稿三条路径 | 无代码改动 | 低 |
| 修已知缺口：定时报告不进报告库、网页上传半旁路 | `report-index.ts`、`routes/upload.ts` | 低 |
| v0.33 收尾：确认后提交（不经审批不 push、不打 tag、不发 npm） | git | 低 |
| 补 git tag：当前只到 `v0.23.0`，v0.25–v0.33 缺 tag | git tag | 低（需先说一声） |

## 7. 不用管 + 坑

不用管：

- `node_modules/`、`dist/`：依赖与构建产物，可重装重编。
- `.pi-data-agent/`、`uploads/`：运行时数据与上传原件，不要手改。
- `.screenshots/`、`vitest.config.ts.timestamp-*.mjs`：验收截图与测试临时文件。
- `benchmarks/*/data/`：公开数据集，按需下载；`specs/` 历史文档只在追溯时看。

坑：

1. **安装别走 npm 全局**。现象：`pida` 报缺 Pi 运行时，或系统多出第二个 `pi`。原因：Pi 运行时是 optional peer。避开：用 `pi install` + 包装脚本。
2. **DuckDB 单写者，一个项目别开两个入口**。现象：后开的面板只能看元数据或写入失败；cron 与 `pida` 同库也可能抢锁。原因：文件库只允许一个写者。避开：同一项目同一时间只开一个入口。
3. **v0.24 是"幽灵版本"**。现象：以为已经有答案卡/分析链。原因：spec 写了但没实现。避开：看 `src` 是否有 `answerCard`，不要按 spec 描述产品。
