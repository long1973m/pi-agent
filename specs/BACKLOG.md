# BACKLOG — 跨版本统一欠账清单

> 建立于 v0.11（B-1 任务，来源：v0.11-EXECUTION_SPEC.md §11.2）。
> 规则：后续所有 Deferred / 推迟项只进本文件，不再散落到各版本 spec。
> 表格列：事项 | 来源版本 | 当前状态 | 备注

## 功能与产品

| 事项 | 来源版本 | 当前状态 | 备注 |
|------|----------|----------|------|
| 分析地图（钉节点 / 显式与建议边 / 聚焦回放 / 确定性导出） | v0.34（MP-0~MP-7） | **已交付（v0.34.0，待发布）** | 10 个一级 Tab 新增「地图」；存储 `src/maps/`（每图一文件，8MB / 200 节点 / 500 边 / 50 组），API `src/dashboard/routes/maps.ts`，前端 `map.js` + vendor Cytoscape/dagre；200 节点压测首屏约 0.22s、拖动/缩放 60fps、切 Tab 重建约 0.95s。发布门 6/7 通过，版本号/tag/publish 按约定留给主会话。验收清单：`specs/v0.34-ACCEPTANCE.md` |
| 地图自动播放：根节点本身是分叉点时启动不了 | v0.34 §14.1 | 已知限制（产品决策：接受，不改） | 只对单链路径有效；自动播放的价值是「顺序讲一遍」，第一步就猜分支不如手点。改动需默认选一条分支，属产品语义变化 |
| 导出 Markdown：节点标题的换行未压平，可伪造标题层级 | v0.34 MP-7 验收 | **已修复（主会话复核时，2026-11-27）** | `render-map.ts` 的节点标题与地图大标题现在都过 `oneLine`；对应测试从「固化缺陷」改为「守住修复」 |
| 深色主题下图节点缩略图硬编码白底 | v0.34 MP-7 验收 | 已知缺陷（未修，待 v0.35 处理） | `map.js` 生成缩略图时 `backgroundColor: "#ffffff"`，深色画布上呈白色方块；不影响数据与操作。改深色底需同步调 ECharts 图表配色，属独立视觉工程 |
| 浅色主题边线对比度不足（建议虚 2.81:1 / 实线 3.04:1） | v0.34 MP-7 验收 | **已修复（主会话复核时，2026-11-27）** | 调为实线 `#6f7c96`(4.20:1) / 虚线 `#7a889f`(3.59:1)，均过 3:1 且层级顺序不变 |
| 地图删除无回收站 | v0.34 §14 | 未开始 | 前端二次确认；`RevisionedStore` 的 `.bak` 只覆盖写坏、不覆盖删除 |
| 移动端地图布局 | v0.34 §14 | 不做 | 明确桌面优先；<1100px 只显示放大提示 |
| 聊天产物可见（图表/Markdown 表格/会话恢复/显式租约） | v0.23 W-3/W-4 | **已交付（2026-11-03）** | GFM 表格 + 代码块语言；工具图片进附件缓存并内联缩略图；`getBranch()` 回填历史；SSE 只注册不抢租约，新增「接管编辑」；断线状态可见。聊天前端仅语法/单测，未做浏览器视觉验收 |
| `pida` 独立入口 + 面板内对话（一步到位） | v0.19（用户定，2026-10-29） | **已交付（v0.19，2026-10-30）** | P1：`npx -p pi-data-agent-extension pida` 同进程建会话 + `setUIContext` 注入（`hasUI=true`）+ 统一 `startDashboardForProject()`，`/dashboard` 改调同一入口；Ctrl+C 走 `session_shutdown` 关 DuckDB 再 `server.close()`，锁不残留。P2：侧栏「对话」Tab（SSE + Last-Event-ID 续传，gap 回退快照）、流式问答、工具/thinking 折叠、图片附件（≤4 张，选择/拖拽/粘贴）、技能选择（默认本扩展 5 个，可切全部 48 个）、写操作确认门（允许/拒绝，超时 fail-closed）、中断按钮、多标签编辑租约（最新可写，其余只读）、受限 Markdown 渲染（先转义）。测试 69 文件 / 550 用例（549 passed / 1 skipped）。spec：v0.19-EXECUTION_SPEC.md |
| 连接后自动探索（关系图 + 判断看板） | v0.20（用户定，2026-10-31） | **已交付（v0.20，2026-10-31，待发布）** | 连接/加载数据后后台生成 `relations.json`（Mermaid ER，来源=探测/推断/确认，删除不回填）与 `dashboard.json`（AI 提议 → 只读/引用/维度指标/行数校验 → 落盘；被拒提议可见）；新增一级「看板」Tab 与数据页「关系」子 Tab；Mermaid + ECharts 作为 vendor 静态资源按需加载；`PI_DATA_AGENT_AUTO_EXPLORE=off` 可关自动触发。顺带修复 `callLLM` 对 baseUrl 已带 `/v1` 的 provider 会拼成 `/v1/v1` 的 404。测试 71 文件 / 579 用例（578 passed / 1 skipped）。spec：v0.20-EXECUTION_SPEC.md |
| 项目制（左侧切项目 + 项目基本情况 + 结构树） | 用户需求（2026-10-29） | **已交付（v0.18，2026-10-29）** | 一个项目 = 一个数据源；`~/.config/pi-data-agent/projects.json` 注册表 + 请求级 `X-Project-Id` 作用域 + engine 池（单槽/空闲关闭/锁冲突降级为元数据模式）；密码落盘 0600 可开关；spec：v0.18-EXECUTION_SPEC.md |
| Dashboard 内新建项目向导 | v0.18 §7 PJ-7 | 未开始 | 当前为「复制命令回终端建项目」的引导；完整向导依赖 Pi 侧目录切换 |
| 跨项目联合查询 | v0.18 §8 | 不做 | 一个项目 = 一个数据源，跨库分析不在定位内 |
| Dashboard 告警子 Tab（阈值 / 空结果 / 查询失败） | beacon 调研 §5 | **已交付（v0.22 R-6 + v0.23 W-5 API/UI + R-7，2026-11-03）** | `kind=alert`（threshold/abs_change_pct/empty/failure）+ 静默期/有效期/去重/自暂停；`/api/scheduled-tasks` CRUD/run/events + Dashboard「自动化 > 告警」管理面（事件历史/立即运行/暂停） |
| 字段语义角色 role（dimension/measure/time/entity-key） | beacon 调研 §6（P0） | **已交付（v0.22 R-1/R-2，2026-11-02）** | `src/dictionary/roles.ts` 统一推断；`ColumnSemantic.role/roleSource/roleConfidence`；字典 schemaVersion 2；`confirm_dictionary` 与 Dashboard PATCH 支持 role；用户值不被重新生成覆盖。回归 `v022-roles.test.ts` 8 条 |
| 归因模板（双因素拆解 / 维度贡献度 / LMDI） | beacon 调研 §3.1（P0） | **已交付（v0.22 R-3/R-4/R-5，2026-11-02）** | `attribution_dimension` / `attribution_two_factor` / `attribution_lmdi` 均进 `run_analysis_template`；golden 覆盖正负贡献、新/消失、ΔM=0、Top N+other、分母 0 fail-closed、LMDI 因子 ≤0 fail-closed；结果带 provenance。回归 `v022-attribution.test.ts` 12 条 |
| 异常哨兵（阈值/空结果/失败） | v0.22 R-6 | **已交付（后端 2026-11-02；Dashboard 2026-11-03）** | `kind=alert` + threshold/abs_change_pct/empty/failure；minInterval 去重、跨夜静默期、有效期、连续失败自暂停；state.json + events.jsonl；`schedule_report`/headless 可运行；假时钟回归 9 条；R-7 面板管理面已补 |
| 周期对比（环比/同比 + 部分期护栏） | v0.22 R-8 | **已交付（2026-11-02）** | `period_compare` 模板；等长上一窗口/去年同期；可选维度拆分；数据截止时给“当前期不完整”与可比口径；回归 6 条 |
| PostgreSQL / MySQL 连接 | v0.2 §1.3（v0.3 再推） | MySQL 阶段 1 代码已交付（v0.12）；**真机验收主要项已过（v0.14.2，2026-10-10）**，PG 未开始 | §12 真机清单：成功连接、COUNT 下推、写入拦截、DECIMAL 精度已验证（本机沙箱 MySQL 8.4.7，7/7 通过，见 v0.14-EXECUTION_SPEC §11 v0.14.2）；**仍挂起**：慢查询中断可靠性、字符集专项（中文/emoji 往返）、多字节 collation。阻塞点：PG 未接入 |
| 冷历史 embedding 召回 | v0.2 §1.3（v0.3 再推） | 未开始 | 查询记忆规模未到阈值；建议规模超千条后再评估 |
| 本地模型支持（Ollama） | 初版 EXECUTION_SPEC §推迟表（v0.3+） | 未开始 | LLM 调用已收敛到 llm/call-llm.ts，可在此层扩展 |
| ML Skill（细粒度拆分） | 初版 EXECUTION_SPEC §推迟表（v0.4+）；v0.2 拆为 statistical-analysis / database-analysis Skill | 未开始 | 依赖 Python 环境标准化（见 requirements 版本钉死冲突问题） |
| 交互式 HTML 图表 | v0.2 §1.3 | **ECharts 欠账已还（v0.15）** | CDN 硬编码已改 `echarts` 依赖 dist 内联进 HTML（离线自包含，`</script>` 转义防截断），见 v0.15-EXECUTION_SPEC §11 S2 |
| Query Recipe / 语义查询资产 | v0.7 §Deferred | **已交付（v0.15，verified-queries）** | 知识层 `verified-queries.json` + 命中复用 + ✅ 标注 + 漂移降级；与 query-memory 两层模型见 v0.15 spec D-1 |
| 从 SQL 历史自动晋升查询资产 | v0.7 §Deferred | **部分交付（v0.15）** | 纠错候选（corrected）自动入记忆层 + 晋升推荐清单 + `verify_query` 一键显式晋升；**刻意不做零确认自动晋升**（错误口径入库比不入库更危险，竞品同构人审入库） |
| 自动周期报告 | v0.7 §Deferred | **已交付（v0.15，schedule_report）** | headless `run-report.js` + cron 指引/确认门写入 + 静默期 + 连续失败自暂停 + 逐期行数对比；LLM 叙事走 env 凭证可选（PI_DATA_AGENT_LLM_*） |
| 多报告对比 | v0.6 §Deferred（v0.5 已提"真正的多会话实时对比"） | 部分（v0.15 定时报告逐期行数对比） | 真正的多会话对比仍需统一分析产物模型和差异算法 |
| PDF / Excel 导出 | v0.7（打印导出要求）；v0.11 §11.2 | **Excel 已交付（v0.15；v0.23 W-9 补 data/summary/chart data/provenance 多 Sheet）；PDF 推延** | PDF 需离线 headless HTML 渲染器（Chromium 系依赖），与"轻量本地工具"定位冲突；打印样式仍可用作人工出口。有真实需求时再评估轻量渲染方案 |
| 跨会话记忆共享 | v0.11 §11.2 | 部分（v0.15 开场摘要） | 新会话注入项目级 Top-5 已验证口径摘要与使用规则；更完整的共享语义待需求 |
| 默认口径与粒度治理 | v0.16（testset-01/02 失分面驱动） | **已交付（v0.16，DC-1/2/3/5）** | metrics.json `kind:"default-caliber"` 种子（granularity/分母/含退货）幂等入库 + query_data 📐 标注 + 粒度警示不拦截 + 澄清误拦豁免（明确度量词+明确对象）；验收门 testset-01 重跑待 pi 端点恢复 |
| 归因标注（因果结论无证据标「推测」） | v0.16 DC-4（P1） | 未开始 | testset-01 Q8/Q9 编造归因驱动；检测词表宁缺勿滥，先高精度因果连接词 |
| load_data xlsx 混合日期自动兜底 | v0.16 DC-6（P1） | 未开始 | read_options 日期逃生口自动化：读取失败自动按 VARCHAR 重试并注明 CAST 提示 |
| Dashboard 内直接执行任意 SQL | v0.6 §Deferred | **已交付（v0.23 W-1 + W-2，2026-11-03）** | `POST /api/sql/run`：写令牌 + 只读 + 单语句 + 超时 + 5000 行/字节上限 + provenance；查询 Tab（编辑器/分页/复制/导出 CSV/存口径/固定看板）已接上 |
| 真实数据接入补齐（多 Sheet/编码/多文件/zip/JSON） | v0.23 W-6~W-8 | **已交付（W-6/W-7/W-8，2026-11-03）** | 多 Sheet Excel、GB18030/UTF-8 BOM 编码、多文件/glob + append + 列漂移拒绝、zip/gz 解包（拒绝 `../`/zip64/加密，512MB 成员上限）、JSON flatten（一层对象 + 单层标量数组）均已交付；回归 `v023-ingest.test.ts` 19 条 |
| Agent 实时思考/工具调用流 | v0.6 §Deferred | 未开始 | 需要 Agent 进程通信或 WebSocket |
| 多用户、账号和远程访问 | v0.6 §Deferred | 未开始 | 当前定位为本地个人工具 |
| 修改 DuckDB 物理 Schema | v0.6 §Deferred | 未开始 | 当前只维护字典元数据 |
| 插件与主题系统 | v0.6 §Deferred | 未开始 | 当前阶段过度工程化 |
| Web UI / 独立客户端 | v0.3 §Deferred | 部分交付（Dashboard v0.17 完成信息架构产品化） | 六页任务流结构 + 只读聚合 API 已交付；独立客户端仍未开始，对话仍在 TUI |
| 多引擎 Polars | v0.3 §Deferred | 未开始 | DuckDB 足够支撑 |
| 完整 BI dashboard | v0.3 §Deferred | 未开始 | 超出 Agent MVP 边界 |
| 数据字典 LLM 全自动化 | v0.2 §1.3（v0.3 再推） | 部分（confirm-dictionary 手动确认流） | API 能力与隐私边界未完全确认；交互重做见下条 |
| 字典 AI 推断交互重做 | v0.10 §9 | 未开始 | 等用户补充"不好用"的具体表现后再动 |
| 表分类的自动聚类/层级目录 | v0.10 §9 | 未开始 | v0.10 先用 tags，表多了再演进 |
| 视觉整体翻新（卡片/留白/字号层级） | v0.10 §9 | 已交付（v0.14.3，2026-10-10） | 统一 `.panel` 容器、三级标题层级、按钮语义（主/次/幽灵/危险+分隔线）、模板化空态、自绘下拉与聚焦环、导航活跃态指示条、KPI 顶部语义色条；深浅双主题均验收 |
| Dashboard 图表中心 + 本地副本视图 | 用户口述（2026-10-10） | 已交付（v0.14.3） | 图表 tab 调已有 `/api/charts`（缩略图卡 / 数据集筛选 / 分页 / 大图预览 / 复制重跑）；本地副本 tab 新增 `materialization-store` + `GET /api/materializations`（行数漂移 / 体积变化 / 精度提示） |
| L2 即时注入（query_data 自动附卡片/指标） | v0.10 §9.1 | 已交付（v0.13 阶段一，2026-09-27） | 设计 §9.1 原样落地，内容三类：表卡片 / 指标口径 / uncertain 警示（历史样例撤除，L0 已覆盖）；spec：v0.13-EXECUTION_SPEC.md §3 |
| 远程表物化（materialize_remote_table） | 原 v0.13 spec（2026-09-01） | 已交付（v0.14.1，2026-10-10） | spec：v0.14-EXECUTION_SPEC.md；sqlite ATTACH 替身开发，不依赖真机 MySQL；六步流（校验→COUNT 熔断→确认门→tmp/rename 原子替换→字典→摘要），14 用例全绿 |
| MCP 服务暴露知识库 | v0.10 §9 | 未开始 | 仅当需要 pi 之外 Agent 共享时再做 |
| load_data 文件不存在误报为"非 Excel" | v0.13 S0 演练（F1，2026-09-27） | 已交付（v0.14.4，2026-10-11） | `loadFileIntoTable` 入口先 `existsSync` 拦截，返回「文件不存在: 路径」reason，不再走到 magic bytes 误报 |
| load_data 缺 read_csv_auto 参数透传 | v0.13 S0 演练（F2，2026-09-27） | 已交付（v0.14.4，2026-10-11） | 新增 `read_options`（header/dateformat/timestampformat/sample_size/ignore_errors/all_varchar/null_padding/delimiter/types），`buildDuckDBReadSql` 统一转义拼接，csv/tsv/Excel 临时 CSV 生效；混合日期逃生口就绪 |
| 打包为 Pi package（pi.dev 收录就绪） | 易用性清单（用户口述，2026-10-11） | 已交付（v0.14.4，2026-10-11） | package.json 补 `pi` manifest + `pi-package` keyword + `files` 白名单 + repository/description；Pi 核心包移入 peerDependencies（`*`）；`pi install ./` 本地冒烟通过；**已发布 npm**（账号 long1973m，registry.npmjs.org，latest=0.14.4，2026-10-11）→ pi.dev 自动收录；npm 建包时产生的 0.0.0-stage 占位桩因 bypass 令牌禁 unpublish 留存（无影响） |
| SQL Server 接入（mssql 社区扩展） | v0.12 调研（research/other-database-support-research.md §2） | 未开始 | 触发条件=真实需求。127★/活跃/MIT【GitHub API 2026-08-31】；secret type、超时默认值🔴待验证；注意 community 扩展与 DuckDB 版本配对风险 |
| MongoDB / ClickHouse 旁路物化 | v0.12 调研（同上 §2） | 未开始 | 无 DuckDB 扩展；走「导出→NDJSON→read_json_auto 落表」，复用文件导入管线，2–3 人天/个 |
| KingbaseES 兼容性验证 | v0.12 调研（同上 §2） | 未开始 | 国产化需求出现时验证：PG 协议兼容，理论上 postgres 扩展可直接 ATTACH，🔴待验证 |
| 达梦 DM8 接入 | v0.12 调研（同上 §2） | 未开始 | 无专属扩展；ODBC 路径需目标机装驱动，运维成本高，仅等合规类客户真需求 |

## 工程与技术债

| 事项 | 来源版本 | 当前状态 | 备注 |
|------|----------|----------|------|
| 持久化双写 / 跨项目数据污染 / 引擎池泄漏 | v0.21 P0-1/2/3 | **已修复（v0.21 M1，2026-11-01）** | 统一 `src/store/revisioned-store.ts`（schemaVersion + `.bak` + 损坏隔离 + 写前读盘）；字典/查询记忆保存时合并 Dashboard 编辑；datasets 缓存 key 带 projectId；删表/上传字典按请求作用域项目；`withProjectEngine()` 保证 release。回归 `v021-m1-persistence-isolation.test.ts` 17 条；当前 78 文件 / 689 passed。spec：v0.21-EXECUTION_SPEC.md |
| 资源上限 / 超时覆盖 / query_data 只读 | v0.21 P0-4/5/6 | **已修复（v0.21 M2，2026-11-01）** | 引擎 `memory_limit/threads/temp_directory`；query 默认 20 万行/256MB 上限并预读；用户小 LIMIT 不再触发全表 COUNT；xlsx 20 万行/100MB 硬上限；元数据读与 Dashboard 读路径带中断超时；`query_data` 强制只读、多语句拒绝；`autoConfirmWrite` 不豁免破坏性 SQL；`generate_report` 路径白名单；限流按端点分桶。回归 `v021-m2-resources-security.test.ts` 15 条；当前 78 文件 / 689 passed |
| Dashboard CSP 收紧（移除 `unsafe-inline`） | v0.21 M2 遗留 | 未开始 | 需把 `app.js` / `index.html` 约 110 处内联 `onclick` 重构为 `addEventListener`；当前已设置 `default-src 'self'` / `object-src 'none'` / `frame-ancestors 'none'` |
| Trust Pipeline Step 1（query_data + provenance） | v0.21 M3 | **已交付（2026-11-01）** | `src/trust/`（五级口径解析 + 5 类检查 + provenance 保留 1000 条）；`query_data` 输出 `🔍 provenance`；用户显式口径不再复用已验证 SQL；`PI_DATA_AGENT_TRUST_PIPELINE=off` 可降噪。回归 `v021-m3-trust-pipeline.test.ts` 17 条；78 文件 / 689 passed |
| Trust Pipeline Step 2（export/visualize） | v0.21 M3 | **已交付（2026-11-01）** | 导出/图表复用已验证口径并写 provenance；CSV/JSON sidecar、xlsx `_provenance` sheet；三出口数值/SQL/口径一致性回归 2 条；78 文件 / 689 passed |
| Trust Pipeline Step 3（template/report/schedule） | v0.21 M4 | **已交付（2026-11-01）** | 模板 provenance；报告证据门（逐条 SQL 溯源 + 覆盖 N/M + 会话报告面板）；定时任务口径快照与运行前漂移（撤销/停用/改 SQL/表结构变化默认失败）；回归 7 条；78 文件 / 689 passed |
| P0-7 测试隔离 / benchmark 回归门 | v0.21 M4 | **已交付（2026-11-02）** | setup 每文件临时 cwd/HOME + DuckDB 缓存链接（仓库零污染）；tasks.json 迁移 revisioned；SQL lexer 健壮性；`bench:regression` 16 条金标（数据缺失显式 skip，`BENCH_REQUIRED=1` 转失败）；回归 3 条；78 文件 / 689 passed |
| testset-01/02 agent 基线复测 | v0.21 M5 | **阻塞（2026-11-02）** | `pi -p` 端点 120s 无 assistant 返回；确定性金标门已通过；端点恢复后按 spec §8.3 复跑并记录模型/日期/端点 |
| `join_fanout` / `null_impact` 检查 | v0.21 Trust 遗留 | 未开始 | 可并入 v0.22；接口与 check id 已预留 |
| JSON → YAML 全量迁移 | v0.2 §1.3 | 未开始 | 用户价值低、迁移风险高，长期挂起 |
| 复杂 replay log | v0.2 §1.3 | 未开始 | 工程治理项，不影响核心体验 |
| requirements.txt 版本钉死冲突 | v0.11（T-1 实测发现） | 部分（已装最新兼容组合绕过） | 原钉死版本组合 pip 解析失败；v0.12 收口已移除 vitest 个人 venv 硬编码，测试改用调用方 PATH（本机 `/Users/mare/.openclaw/venvs/duckdb` 实测可用），正式发布前仍需固化版本矩阵 |
| config.ts DEFAULTS 路径固化 | v0.11（T-3 实测发现） | 已修复（v0.12 收口，2026-09-17） | 默认路径改为按最终 cwd 每次创建（`createDefaults`），`dbAllowedHosts` 数组独立拷贝；新增 `src/eval/config.test.ts` 22 用例回归，优先级 overrides > env > project > defaults |
| 测试夹具 iris.csv 路径脆弱 | v0.11（T-1 迁移实测） | 已缓解（fixtures 目录收口） | 迁移后 fixture 引用统一走 `src/eval/fixtures/`，如再出现路径问题优先检查 vitest root 配置 |
