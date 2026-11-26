# 运行记录 · codex-v1

| 字段 | 值 |
|---|---|
| 配置 / 产品 / 版本 | ④ codex / codex-cli 0.170.0 |
| provider / model（全名） | magpie（`~/.codex/config.toml` 的 `model_providers.magpie`，wire_api=responses）/ `opendesign/deepseek-v4.1-flash` |
| 命令（完整一行） | `codex exec -m opendesign/deepseek-v4.1-flash -s workspace-write --skip-git-repo-check "$(cat /tmp/paste.txt)"` |
| 开始 / 结束时间、总耗时 | 2026-11-24 22:50:13 → 23:00:49，**636 s** |
| 是否成功读取数据 | 是（自报 9 个文件字节数 + md5，与 gold 清单一致） |
| 自报数据指纹（reviews 字节数 / md5） | 14,451,670 / `914066be00d2db0c3d857f071cff1688` |
| 实际执行查询数 | 自报 90 条（成功 89，1 条别名 `months` 撞关键字，改写后重跑） |
| 产出文件 | raw.txt（完整 rollout）、olist_2017_report.md、work/（q1–q13.sql + olist2.duckdb） |

## 备注

- token：174,906（远高于 opencode 的 ~10 万，主要是 26 条「报告 SQL 原样重放验证」）。
- 唯一把 SQL 落成独立文件的组（`work/q1.sql` … `q13.sql`），可直接重放核验。
- 额外内容：Q5 给出多单分布（1/2/3/4/5/6/9 单的人数）+ 同日归并敏感性 1.69%；Q6 给出 2016 逐月 GMV。
- Q1 明确区分 44,375（有商品行）与 44,379（有效订单总数），并写明 GMV 题分母用 44,375。
- 全题数值与 gold 一致（Q9 t=11.2869, p=2.36e-29）。
