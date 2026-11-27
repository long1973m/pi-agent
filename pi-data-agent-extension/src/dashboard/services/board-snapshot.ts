/**
 * v0.33 EX-3 — 看板快照（单文件 HTML）
 *
 * 目标：把「此刻的看板」变成一张能发给人的静态页。
 * - 数据在生成时执行一次，之后与库无关
 * - ECharts 内联，无 CDN、无外链；深浅色跟随系统
 * - 每张卡带 provenance 脚注（卡片 ID / 更新时间 / SQL 摘要）
 *
 * 边界：只做展示，不回写看板、不改卡片、不触发重新生成。
 */

import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CardData } from "../../exploration/types.js";
import type { DashboardCard } from "../../exploration/types.js";

/** 上限（spec 5.3） */
export const SNAPSHOT_MAX_CARDS = 8;
export const SNAPSHOT_MAX_BYTES = 8 * 1024 * 1024;

export class SnapshotError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "SnapshotError";
    this.code = code;
  }
}

export interface SnapshotCardInput {
  card: DashboardCard;
  data?: CardData;
  error?: string;
}

export interface SnapshotInput {
  projectName: string;
  generatedAt: Date;
  cards: SnapshotCardInput[];
  /** static/vendor/echarts.min.js 的内容；没有图表卡时可为空 */
  echartsJs: string;
}

type Theme = "light" | "dark";

const CHART_TYPES = new Set(["line", "bar", "pie", "scatter"]);

function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatValue(value: unknown, unit?: string): string {
  if (value === null || value === undefined || value === "") return "—";
  const num = Number(value);
  if (Number.isFinite(num)) {
    const formatted = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 }).format(num);
    return unit ? `${formatted} ${unit}` : formatted;
  }
  return String(value);
}

function numeric(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function columnIndex(columns: string[], name: string | undefined, fallback: number): number {
  if (!name) return fallback;
  const wanted = String(name).toLowerCase();
  const found = columns.findIndex((column) => column.toLowerCase() === wanted);
  return found >= 0 ? found : -1;
}

function themeColors(theme: Theme): { text: string; axis: string; split: string } {
  return theme === "dark"
    ? { text: "#aab3c5", axis: "rgba(170, 179, 197, 0.35)", split: "rgba(148, 163, 184, 0.12)" }
    : { text: "#5b6475", axis: "rgba(91, 100, 117, 0.35)", split: "rgba(148, 163, 184, 0.22)" };
}

/**
 * 与前端 BoardsModule.chartOption 同构。
 * 两处各写一份的代价，换的是「快照不依赖 DOM 也不需要跑前端代码」；
 * 一旦前端改图形约定，这里要同步（有测试钉住基本形状）。
 */
function chartOption(card: DashboardCard, data: CardData, theme: Theme): Record<string, unknown> | null {
  const colors = themeColors(theme);
  const xIndex = columnIndex(data.columns, card.x, 0);
  const yIndex = columnIndex(data.columns, card.y, 1);

  if (card.type === "scatter") {
    if (xIndex < 0 || yIndex < 0) return null;
    const points = data.rows
      .map((row) => [numeric(row[xIndex]), numeric(row[yIndex])])
      .filter((pair): pair is [number, number] => pair[0] !== null && pair[1] !== null);
    return {
      backgroundColor: "transparent",
      textStyle: { color: colors.text },
      grid: { left: 48, right: 20, top: 24, bottom: 36 },
      tooltip: { trigger: "item" },
      xAxis: { type: "value", axisLine: { lineStyle: { color: colors.axis } }, splitLine: { lineStyle: { color: colors.split } } },
      yAxis: { type: "value", axisLine: { lineStyle: { color: colors.axis } }, splitLine: { lineStyle: { color: colors.split } } },
      series: [{ type: "scatter", symbolSize: 8, data: points }],
    };
  }

  if (xIndex < 0 || yIndex < 0) return null;
  const categories = data.rows.map((row) => String(row[xIndex] ?? ""));
  const values = data.rows.map((row) => numeric(row[yIndex]) ?? 0);

  if (card.type === "pie") {
    return {
      backgroundColor: "transparent",
      textStyle: { color: colors.text },
      tooltip: { trigger: "item", formatter: "{b}: {c} ({d}%)" },
      series: [{
        type: "pie",
        radius: ["38%", "68%"],
        label: { color: colors.text },
        data: categories.map((name, index) => ({ name, value: values[index] })),
      }],
    };
  }

  const option: Record<string, unknown> = {
    backgroundColor: "transparent",
    textStyle: { color: colors.text },
    grid: { left: 52, right: 20, top: 24, bottom: 48 },
    tooltip: { trigger: "axis" },
    xAxis: {
      type: "category",
      data: categories,
      axisLine: { lineStyle: { color: colors.axis } },
      axisLabel: { color: colors.text, interval: "auto" },
    },
    yAxis: {
      type: "value",
      axisLine: { lineStyle: { color: colors.axis } },
      splitLine: { lineStyle: { color: colors.split } },
      axisLabel: { color: colors.text },
    },
  };
  option.series = card.type === "line"
    ? [{ type: "line", smooth: true, showSymbol: false, areaStyle: { opacity: 0.12 }, data: values }]
    : [{ type: "bar", data: values, barMaxWidth: 28 }];
  return option;
}

function kpiValue(card: DashboardCard, data: CardData): string {
  if (!data.rows || data.rows.length === 0) return "—";
  const index = card.y
    ? data.columns.findIndex((column) => column.toLowerCase() === card.y!.toLowerCase())
    : 0;
  return formatValue(data.rows[0][index >= 0 ? index : 0], card.unit);
}

function tableHtml(card: DashboardCard, data: CardData): string {
  const rows = data.rows.slice(0, 50).map((row) =>
    `<tr>${data.columns.map((_, index) => `<td>${escapeHtml(formatValue(row[index]))}</td>`).join("")}</tr>`
  ).join("");
  return `<div class="table-wrap"><table>
    <thead><tr>${data.columns.map((column) => `<th>${escapeHtml(column)}</th>`).join("")}</tr></thead>
    <tbody>${rows}</tbody></table></div>
    ${data.truncated ? `<p class="note">结果已截断，仅导出前 ${data.rows.length} 行。</p>` : ""}`;
}

function cardBody(card: DashboardCard, input: SnapshotCardInput): string {
  if (input.error) return `<p class="empty">该卡片导出失败：${escapeHtml(input.error)}</p>`;
  const data = input.data;
  if (!data) return `<p class="empty">无数据</p>`;
  if (data.empty) return `<p class="empty">数据不足</p>`;

  if (card.type === "kpi") return `<div class="kpi">${escapeHtml(kpiValue(card, data))}</div>`;
  if (card.type === "table") return tableHtml(card, data);
  return `<div class="chart" id="chart-${escapeHtml(card.id)}"></div>`;
}

function cardFootnote(card: DashboardCard): string {
  const sql = String(card.sql || "").replace(/\s+/g, " ").trim();
  const brief = sql.length > 160 ? `${sql.slice(0, 160)}…` : sql;
  return `<p class="footnote">卡片 <code>${escapeHtml(card.id)}</code> · 更新于 ${escapeHtml(card.updatedAt || "—")}` +
    `${brief ? ` · SQL：<code>${escapeHtml(brief)}</code>` : ""}</p>`;
}

/** 把 JSON 安全地塞进 <script> 标签 */
function safeJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029")
}

/**
 * 生成单文件快照 HTML。
 * 无外链：不引字体、不引脚本、不引图片；ECharts 从传入的源码内联。
 */
export function renderBoardSnapshot(input: SnapshotInput): string {
  if (input.cards.length > SNAPSHOT_MAX_CARDS) {
    throw new SnapshotError(
      "SNAPSHOT_TOO_MANY_CARDS",
      `看板有 ${input.cards.length} 张卡片，超过快照上限 ${SNAPSHOT_MAX_CARDS} 张；请先精简看板`,
    );
  }

  const chartsPayload: Record<Theme, Record<string, unknown>> = { light: {}, dark: {} };
  let chartCount = 0;

  for (const item of input.cards) {
    if (!item.data || item.data.empty || item.error) continue;
    if (!CHART_TYPES.has(item.card.type)) continue;
    const light = chartOption(item.card, item.data, "light");
    const dark = chartOption(item.card, item.data, "dark");
    if (!light || !dark) continue; // 维度/指标列对不上：卡片正文会显示占位
    chartsPayload.light[item.card.id] = light;
    chartsPayload.dark[item.card.id] = dark;
    chartCount++;
  }

  if (chartCount > 0 && !input.echartsJs.trim()) {
    throw new SnapshotError(
      "ECHARTS_MISSING",
      "找不到 ECharts 资源（static/vendor/echarts.min.js），无法生成含图表的快照；请先执行 npm run build",
    );
  }

  const time = input.generatedAt.toLocaleString("zh-CN", { hour12: false });
  const cardsHtml = input.cards.map((item) => `
      <section class="card">
        <div class="card-head">
          <h2>${escapeHtml(item.card.title)}</h2>
          <span class="tag">${escapeHtml(item.card.type)}</span>
        </div>
        ${cardBody(item.card, item)}
        ${item.card.rationale ? `<p class="rationale">${escapeHtml(item.card.rationale)}</p>` : ""}
        ${cardFootnote(item.card)}
      </section>`).join("");

  // ECharts 源码里可能含 http(s) 字样（许可证、SVG 命名空间），但它不自带外链加载；
  // 防「提前闭合 script」只需处理 "</script"。
  const echartsInline = chartCount > 0
    ? `<script>${input.echartsJs.replace(/<\/script/gi, "<\\/script")}</script>`
    : "";

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="Pi Data Agent">
<title>${escapeHtml(input.projectName)} · 看板快照 · ${escapeHtml(time)}</title>
<style>
  :root {
    color-scheme: light dark;
    --bg: #f6f7f9; --fg: #1a1f2b; --muted: #5b6475;
    --card: #ffffff; --border: #e3e6ec; --tag: #eef0f5;
  }
  @media (prefers-color-scheme: dark) {
    :root { --bg: #12151c; --fg: #e6e9ef; --muted: #aab3c5; --card: #1a1e27; --border: #2a303c; --tag: #232936; }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 24px;
    background: var(--bg); color: var(--fg);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    font-size: 14px; line-height: 1.5;
  }
  header { max-width: 1180px; margin: 0 auto 20px; }
  header h1 { margin: 0 0 6px; font-size: 20px; font-weight: 650; }
  .meta { color: var(--muted); font-size: 12px; }
  .snapshot-note {
    margin-top: 10px; padding: 8px 12px; border: 1px dashed var(--border);
    border-radius: 8px; color: var(--muted); font-size: 12px;
  }
  main { max-width: 1180px; margin: 0 auto; display: grid; gap: 14px; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 14px 16px; }
  .card-head { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; }
  .card-head h2 { margin: 0; font-size: 14px; font-weight: 600; }
  .tag { margin-left: auto; padding: 1px 8px; border-radius: 999px; background: var(--tag); color: var(--muted); font-size: 11px; }
  .kpi { font-size: 30px; font-weight: 650; letter-spacing: -0.01em; }
  .chart { width: 100%; height: 260px; }
  .table-wrap { max-height: 320px; overflow: auto; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; }
  th, td { padding: 5px 8px; border-bottom: 1px solid var(--border); text-align: left; white-space: nowrap; }
  th { color: var(--muted); font-weight: 500; }
  .rationale { margin: 8px 0 0; color: var(--muted); font-size: 12px; }
  .footnote { margin: 10px 0 0; color: var(--muted); font-size: 11px; word-break: break-all; }
  .footnote code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 10px; }
  .empty { color: var(--muted); }
  .note { color: var(--muted); font-size: 11px; }
  footer { max-width: 1180px; margin: 20px auto 0; color: var(--muted); font-size: 11px; }
</style>
</head>
<body>
<header>
  <h1>${escapeHtml(input.projectName)} · 看板快照</h1>
  <div class="meta">生成时间 ${escapeHtml(time)} · 共 ${input.cards.length} 张卡片 · ${chartCount} 张图表</div>
  <div class="snapshot-note">静态快照，数据为生成时刻的结果；之后的数据变化不会反映在这里。</div>
</header>
<main>${cardsHtml}
</main>
<footer>由 Pi Data Agent 生成 · 口径沿用看板卡片定义 · 本文件不依赖网络，可离线打开</footer>
${echartsInline}
${chartCount > 0 ? `<script>${renderChartScript(chartsPayload)}</script>` : ""}
</body>
</html>`;
}

function renderChartScript(payload: Record<Theme, Record<string, unknown>>): string {
  return `(function () {
  var options = ${safeJson(payload)};
  var media = window.matchMedia("(prefers-color-scheme: dark)");
  var instances = [];
  function draw() {
    instances.forEach(function (chart) { try { chart.dispose(); } catch (e) {} });
    instances = [];
    var theme = media.matches ? "dark" : "light";
    Object.keys(options[theme]).forEach(function (id) {
      var el = document.getElementById("chart-" + id);
      if (!el || !window.echarts) return;
      var chart = window.echarts.init(el);
      chart.setOption(options[theme][id]);
      instances.push(chart);
    });
  }
  draw();
  if (media.addEventListener) media.addEventListener("change", draw);
  window.addEventListener("resize", function () {
    instances.forEach(function (chart) { try { chart.resize(); } catch (e) {} });
  });
})();`;
}

export interface SavedSnapshot {
  id: string;
  /** 相对项目目录的路径，给前端提示用 */
  relativePath: string;
  absolutePath: string;
  bytes: number;
}

function timestampForId(now: Date): string {
  const pad = (n: number, width = 2) => String(n).padStart(width, "0");
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

/** 落盘到 <projectDir>/reports/board-snapshots/，返回可回取的 id */
export function saveBoardSnapshot(projectDir: string, html: string, now = new Date()): SavedSnapshot {
  const bytes = Buffer.byteLength(html, "utf-8");
  if (bytes > SNAPSHOT_MAX_BYTES) {
    throw new SnapshotError(
      "SNAPSHOT_TOO_LARGE",
      `快照 ${(bytes / 1024 / 1024).toFixed(1)}MB，超过上限 ${SNAPSHOT_MAX_BYTES / 1024 / 1024}MB；请减少卡片或表格行数`,
    );
  }

  const id = `board-${timestampForId(now)}-${randomBytes(3).toString("hex")}`;
  const dir = join(projectDir, "reports", "board-snapshots");
  mkdirSync(dir, { recursive: true });
  const absolutePath = join(dir, `${id}.html`);
  writeFileSync(absolutePath, html, "utf-8");

  return {
    id,
    relativePath: join("reports", "board-snapshots", `${id}.html`),
    absolutePath,
    bytes,
  };
}
