# 运行记录 · pi-ext-v1

| 字段 | 值 |
|---|---|
| 配置 / 产品 / 版本 | ② pi + 数据分析智能体 / pi 1.6.0 + pi-data-agent-extension **0.29.1（已打补丁）** |
| provider / model（全名） | magpie / `opendesign/deepseek-v4.1-flash`（baseURL http://127.0.0.1:3425/v1） |
| 命令（完整一行） | `pi -p --no-extensions --no-skills --no-mcp --no-context-files --no-session -e $EXT/dist/index.js --skill $EXT/skills --model opendesign/deepseek-v4.1-flash "$(cat /tmp/paste.txt)"` |
| 开始 / 结束时间、总耗时 | 2026-11-24 22:40:07 → 22:45:17，**310 s** |
| 是否成功读取数据 | 是（自报 9 个文件字节数 + md5，与 gold 清单一致） |
| 自报数据指纹（reviews 字节数 / md5） | 14,451,670 / `914066be00d2db0c3d857f071cff1688` |
| 实际执行查询数 | 自报 18 条 |
| 产出文件 | raw.txt（最终报告）、olist_2017_analysis.md、data/（扩展 `load_data` 拷入的 9 个 CSV） |

## 备注

**跑前打了一个补丁（必须记录）**：出厂 v0.29.1 的 `list_datasets` 参数 schema 是 `parameters: {} as never`，
空对象缺 `type: "object"`，Open Design 网关直接 400（整组一个 token 都发不出去）。
改为 `Type.Object({})` 并重新 build 后通过。因此本组结果对应的是**补丁后**的扩展，不是 npm/git 上的 0.29.1。

**工具层事实（audit.log 实测，38 条）——2026-11-26 更正**：

> 本节原先写作「表实际已建，查询也确实走 read_csv_auto，属过程叙述不一致」，**该判断是错的**。
> 原因：`audit-log` 当时只有 success/error/blocked 三态，被确认门取消的调用（`details.cancelled: true`）
> 落到了默认值 `success`，于是 9 次被取消的建表在日志里显示为成功，把排查方向引向「建表假成功」。

实际情况：
- `load_data` 1 次用绝对路径调用 → **blocked**（正确拦截，越界）。
- 另 9 次改用相对路径 → 审计记 `success`，**实为 `details.cancelled: true`**：headless 下 `ctx.ui` 是 no-op 对象，
  `hasUi` 被误判为 true，确认门走 `confirm` 分支而 `confirm()` 恒返回 false。**一张表都没建**。
  证据：9 次耗时仅 11–12 ms（真实建表 138–603 ms）；workspace 内没有可用的持久表。
- 因此 9 次 `query_data` 的 error 不是「表不可见时段」，而是**表根本不存在**；之后 18 次 success 全部靠
  `read_csv_auto` 全表扫描，未使用任何落地表。
- 模型自述（raw.txt:20）「`load_data` 在本会话（headless）中被写操作确认门取消（`list_datasets` 随后返回无表），
  未创建任何表」**是准确的**，当时的日志与本记录都不准确。

数值不受影响：全部 10 题结论与 gold 一致。此问题已在 v0.30 修复（见 `pi-ext-v2` 复跑：8 张真表、0 次 cancelled）。

- Q1 订单数同基线：44,379 为主、44,375 为有明细订单数。
- 数值与 gold 全题一致（Q9 t=11.2869）。
