# 运行记录 · pi-base-v1

| 字段 | 值 |
|---|---|
| 配置 / 产品 / 版本 | ① pi 基线 / pi 1.6.0（仅内置 read / bash / edit / write） |
| provider / model（全名） | magpie / `opendesign/deepseek-v4.1-flash`（baseURL http://127.0.0.1:3425/v1） |
| 命令（完整一行） | `pi -p --no-extensions --no-skills --no-mcp --no-context-files --no-session --model opendesign/deepseek-v4.1-flash "$(cat /tmp/paste.txt)"` |
| 开始 / 结束时间、总耗时 | 2026-11-24 22:37:59 → 22:40:07，**128 s** |
| 是否成功读取数据 | 是（自报 9 个文件字节数 + md5，与 gold/data_manifest.json 一致） |
| 自报数据指纹（reviews 字节数 / md5） | 14,451,670 / `914066be00d2db0c3d857f071cff1688` |
| 实际执行查询数 | 自报 9 条 DDL + 18 条分析性 SELECT（含 4 条复核） |
| 产出文件 | raw.txt（最终报告）、setup.sql、olist.duckdb |

## 备注

- `pi -p` 只打印**最终消息**，不输出工具调用轨迹。过程证据只有 `setup.sql` 与 `olist.duckdb`。
- Q1 订单数以 44,379（有效订单）为主口径，同时给出 44,375（有商品行）；gold 槽位期望 44,375。
- 数值与 gold 全题一致（Q9 t=11.2849，gold 11.287，差异来自中间值舍入）。
