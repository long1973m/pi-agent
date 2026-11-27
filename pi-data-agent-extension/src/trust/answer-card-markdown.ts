/**
 * v0.31 EX-2 — 答案卡转 Markdown
 *
 * 用途：把一张卡复制出去（粘到文档、IM、邮件里）。因此它必须：
 * - 脱离 Dashboard 也能看懂（不依赖颜色，不依赖折叠交互）；
 * - 顺序固定：结论 → 口径与窗口 → 检查与局限 → SQL；
 * - 有上限（16KB）。超了先砍预览表，再砍 SQL，绝不悄悄截断成半句。
 */

import type { AnswerCard } from "./answer-card.js";

/** 复制出去的内容上限（字节） */
export const MAX_MARKDOWN_BYTES = 16 * 1024;

const KIND_LABELS: Record<string, string> = {
  user: "你指定的口径",
  verified: "已验证口径",
  default: "默认口径",
  dictionary: "字典口径",
  model: "模型口径",
};

const CHECK_LABELS: Record<string, string> = {
  granularity: "粒度",
  partial_period: "周期不完整",
  join_fanout: "关联放大",
  null_impact: "空值影响",
  filter_consistency: "筛选一致性",
  result_sanity: "结果合理性",
  verified_drift: "口径漂移",
};

function bytesOf(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function cellText(value: unknown): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "boolean") return value ? "是" : "否";
  const text = String(value);
  // 表格里不能有竖线与换行
  return text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function windowLine(card: AnswerCard): string | undefined {
  const win = card.window;
  if (!win) return undefined;
  const parts: string[] = [];
  if (win.start || win.end) parts.push(`${win.start ?? "?"} ~ ${win.end ?? "?"}`);
  if (win.column) parts.push(`字段 ${win.column}`);
  let text = parts.join("，");
  if (win.dataCutoff) text += `${text ? "，" : ""}数据截至 ${win.dataCutoff}`;
  if (win.partial) text += "（周期未走完）";
  return text || undefined;
}

function sourceLine(card: AnswerCard): string | undefined {
  const sources = card.dataSources;
  if (!sources || sources.length === 0) return undefined;
  return sources
    .map((s) => (s.kind === "local" ? "本地 DuckDB" : `${s.kind === "mysql" ? "MySQL" : "SQLite"}:${s.label ?? "?"}`))
    .join(" / ");
}

/**
 * 渲染为 Markdown。
 *
 * @param card   答案卡
 * @param limits 调试/测试用：覆盖行数与字节上限
 */
export function renderAnswerCardMarkdown(
  card: AnswerCard,
  limits: { maxRows?: number; maxBytes?: number } = {},
): string {
  if (!card || card.cardVersion !== 1) return "";
  const maxBytes = limits.maxBytes ?? MAX_MARKDOWN_BYTES;
  const maxRows = limits.maxRows ?? card.rows?.length ?? 0;

  // 逐级降级：全量 → 只留 5 行 → 不列表格 → 不列 SQL
  const attempts: Array<{ rows: number; sql: boolean; note?: string }> = [
    { rows: maxRows, sql: true },
    { rows: Math.min(maxRows, 5), sql: true, note: "（预览表已截断，完整结果请用导出）" },
    { rows: 0, sql: true, note: "（预览表过长，已省略）" },
    { rows: 0, sql: false, note: "（预览表与 SQL 过长，已省略）" },
  ];

  for (const attempt of attempts) {
    const text = render(card, attempt.rows, attempt.sql, attempt.note);
    if (bytesOf(text) <= maxBytes) return text;
  }
  // 最后兜底：只留结论与口径，保证不超限
  return render(card, 0, false, "（内容过长，已省略细节）");
}

function render(card: AnswerCard, rowLimit: number, withSql: boolean, note?: string): string {
  const lines: string[] = [];
  const caliber = card.caliber;

  // 1. 结论
  if (card.headline) {
    const unit = card.headline.unit ? ` ${card.headline.unit}` : "";
    lines.push(`## ${cellText(card.headline.label)}：${cellText(card.headline.value)}${unit}`);
  } else {
    lines.push(`## 查询结果（${card.rowCount.toLocaleString("zh-CN")} 行）`);
  }
  lines.push("");

  const rows = card.rows ?? [];
  if (rowLimit > 0 && rows.length > 0) {
    const header = card.columns && card.columns.length > 0
      ? card.columns.map((c) => cellText(c.name))
      : rows[0].map((_, i) => `列 ${i + 1}`);
    lines.push(`| ${header.join(" | ")} |`);
    lines.push(`| ${header.map(() => "---").join(" | ")} |`);
    for (const row of rows.slice(0, rowLimit)) {
      lines.push(`| ${row.map(cellText).join(" | ")} |`);
    }
    lines.push("");
  }
  if (note) {
    lines.push(`> ${note}`);
    lines.push("");
  }

  // 2. 口径与窗口
  lines.push("**口径**");
  lines.push("");
  const kindLabel = KIND_LABELS[caliber.kind] ?? caliber.kind;
  lines.push(`- 来源：${kindLabel}${caliber.stale ? "（已漂移，未复用）" : ""}`);
  if (caliber.name) lines.push(`- 名称：${caliber.name}`);
  if (caliber.definition) lines.push(`- 定义：${caliber.definition}`);
  if (caliber.granularity) lines.push(`- 粒度：${caliber.granularity}`);
  if (caliber.denominator) lines.push(`- 分母：${caliber.denominator}`);
  const win = windowLine(card);
  if (win) lines.push(`- 时间窗：${win}`);
  lines.push(`- 样本量：${card.sample.rowCount.toLocaleString("zh-CN")} ${card.sample.unit}`);
  const src = sourceLine(card);
  if (src) lines.push(`- 数据源：${src}`);
  if (card.tables.length > 0) lines.push(`- 涉及表：${card.tables.join("、")}`);
  if (card.exclusions && card.exclusions.length > 0) {
    lines.push(`- 排除项：${card.exclusions.join("；")}`);
  }
  lines.push("");

  // 3. 检查与局限
  const problems = card.checks.filter((c) => c.status !== "pass");
  lines.push("**确定性检查**");
  lines.push("");
  if (problems.length === 0) {
    lines.push(`- ${card.checks.length} 项全部通过`);
  } else {
    for (const check of problems) {
      const label = CHECK_LABELS[check.id] ?? check.id;
      lines.push(`- ⚠ ${label}（${check.status}）：${check.message}`);
    }
  }
  lines.push("");

  if (card.caveats && card.caveats.length > 0) {
    lines.push("**需要注意**");
    lines.push("");
    for (const caveat of card.caveats) lines.push(`- ${caveat}`);
    lines.push("");
  }
  if (card.assumptions && card.assumptions.length > 0) {
    lines.push("**前提假设**");
    lines.push("");
    for (const assumption of card.assumptions) lines.push(`- ${assumption}`);
    lines.push("");
  }

  // 4. SQL
  if (withSql && card.sql) {
    lines.push("<details><summary>执行的 SQL</summary>");
    lines.push("");
    lines.push("```sql");
    lines.push(card.sql.trim());
    lines.push("```");
    lines.push("");
    lines.push("</details>");
    lines.push("");
  }

  // 脚注
  if (card.piiMasked) {
    lines.push("> 部分字段已按 PII 规则脱敏。");
    lines.push("");
  }
  const stamp = card.provenanceId ? `来源记录 ${card.provenanceId}，` : "";
  lines.push(`> 由 Pi Data Agent 生成于 ${card.createdAt}（${stamp}出口：${card.outlet}）。`);

  return `${lines.join("\n").replace(/\n{3,}/g, "\n\n").trim()}\n`;
}
