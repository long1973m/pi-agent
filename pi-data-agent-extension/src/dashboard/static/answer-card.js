/**
 * v0.31 AC-3 — 答案卡渲染
 *
 * 卡片由后端代码构造（口径 / 时间窗 / 样本量 / 确定性检查），这里只做展示：
 * 不推断、不补字段、不改数值。卡片里没有的字段就不显示。
 *
 * 与 markdown.js 同一约定：独立成文件，便于单测直接加载；所有文本先转义再进 HTML。
 */

(function () {
  "use strict";

  const KIND_LABELS = {
    user: "你指定的口径",
    verified: "已验证口径",
    default: "默认口径",
    dictionary: "字典口径",
    model: "模型口径",
  };

  const OUTLET_LABELS = {
    query_data: "数据查询",
    sql_runner: "SQL 运行器",
    visualize: "图表",
    export_result: "导出",
    run_analysis_template: "分析模板",
    schedule_report: "定时报表",
    generate_report: "报告",
  };

  const CHECK_LABELS = {
    granularity: "粒度",
    partial_period: "周期不完整",
    join_fanout: "关联放大",
    null_impact: "空值影响",
    filter_consistency: "筛选一致性",
    result_sanity: "结果合理性",
    verified_drift: "口径漂移",
  };

  function escapeHtml(str) {
    if (str === null || str === undefined) return "";
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  /** 数字按中文习惯加千分位；非数字原样转义输出 */
  function formatValue(value) {
    if (value === null || value === undefined) return "—";
    if (typeof value === "number" && Number.isFinite(value)) {
      const abs = Math.abs(value);
      if (Number.isInteger(value) && abs < 1e15) return value.toLocaleString("zh-CN");
      return value.toLocaleString("zh-CN", { maximumFractionDigits: 4 });
    }
    if (typeof value === "boolean") return value ? "是" : "否";
    return escapeHtml(value);
  }

  function formatTime(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    const pad = (n) => String(n).padStart(2, "0");
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function windowText(win) {
    if (!win) return "";
    const parts = [];
    if (win.start || win.end) {
      parts.push(`${win.start || "?"} ~ ${win.end || "?"}`);
    }
    if (win.column) parts.push(`字段 ${win.column}`);
    let text = parts.join(" · ");
    if (win.dataCutoff) {
      text += text ? ` · 数据截至 ${win.dataCutoff}` : `数据截至 ${win.dataCutoff}`;
    }
    if (win.partial) text += "（周期未走完）";
    return text;
  }

  function sourceText(sources) {
    if (!sources || sources.length === 0) return "";
    return sources
      .map((s) => (s.kind === "local" ? "本地 DuckDB" : `${s.kind === "mysql" ? "MySQL" : "SQLite"}:${s.label || "?"}`))
      .join(" / ");
  }

  function chip(label, value, cls) {
    return `<span class="ac-chip${cls ? ` ${cls}` : ""}"><span class="ac-chip-k">${escapeHtml(label)}</span><span class="ac-chip-v">${escapeHtml(value)}</span></span>`;
  }

  function checksBlock(checks) {
    if (!checks || checks.length === 0) return "";
    const problems = checks.filter((c) => c.status !== "pass");
    if (problems.length === 0) {
      return `<div class="ac-checks"><span class="ac-check ac-check-pass">确定性检查 ${checks.length} 项通过</span></div>`;
    }
    const items = problems
      .map((c) => {
        const label = CHECK_LABELS[c.id] || c.id;
        const cls = c.status === "fail" ? "ac-check-fail" : "ac-check-warn";
        return `<span class="ac-check ${cls}" title="${escapeHtml(c.message)}">${escapeHtml(label)}${c.status === "fail" ? "失败" : "提醒"}</span>`;
      })
      .join("");
    return `<div class="ac-checks">${items}</div>`;
  }

  function caveatsBlock(caveats) {
    if (!caveats || caveats.length === 0) return "";
    const items = caveats.map((text) => `<li>${escapeHtml(text)}</li>`).join("");
    return `<div class="ac-caveats"><span class="ac-caveats-title">需要注意</span><ul>${items}</ul></div>`;
  }

  function assumptionsBlock(assumptions) {
    if (!assumptions || assumptions.length === 0) return "";
    const items = assumptions.map((text) => `<li>${escapeHtml(text)}</li>`).join("");
    return `<details class="ac-details"><summary>前提假设（${assumptions.length}）</summary><ul class="ac-list">${items}</ul></details>`;
  }

  function previewBlock(card) {
    const rows = card.rows;
    const columns = card.columns;
    if (!rows || rows.length === 0) return "";

    const header = columns && columns.length > 0
      ? columns.map((c) => `<th>${escapeHtml(c.name)}</th>`).join("")
      : rows[0].map((_, index) => `<th>列 ${index + 1}</th>`).join("");
    const body = rows
      .map((row) => `<tr>${row.map((cell) => `<td>${formatValue(cell)}</td>`).join("")}</tr>`)
      .join("");

    const total = Number(card.rowCount || 0).toLocaleString("zh-CN");
    const shown = rows.length;
    const title = card.truncated || shown < (card.rowCount || 0)
      ? `结果预览（前 ${shown} 行，共 ${total} 行）`
      : `结果预览（${shown} 行）`;

    return `<details class="ac-details"><summary>${title}</summary>
      <div class="ac-table-wrap"><table class="ac-table"><thead><tr>${header}</tr></thead><tbody>${body}</tbody></table></div>
    </details>`;
  }

  function sqlBlock(card) {
    if (!card.sql) return "";
    return `<details class="ac-details"><summary>执行的 SQL</summary><pre class="ac-sql">${escapeHtml(card.sql)}</pre></details>`;
  }

  /**
   * 渲染一张卡。
   *
   * @param {object} card  后端 AnswerCard
   * @param {{ compact?: boolean, showSql?: boolean }} [options]
   *        compact: 挂在时间线里时不展开预览表与 SQL（默认 false）
   */
  function render(card, options) {
    if (!card || typeof card !== "object" || card.cardVersion !== 1) return "";
    const opts = options || {};
    const compact = opts.compact === true;

    const caliber = card.caliber || {};
    const kindLabel = KIND_LABELS[caliber.kind] || caliber.kind || "";
    const outletLabel = OUTLET_LABELS[card.outlet] || card.outlet || "";
    const isWeakCaliber = caliber.kind === "model" || caliber.kind === "dictionary";

    const head = `<div class="ac-head">
      ${outletLabel ? `<span class="ac-outlet">${escapeHtml(outletLabel)}</span>` : ""}
      <span class="ac-kind${isWeakCaliber ? " ac-kind-weak" : " ac-kind-strong"}" title="${escapeHtml(caliber.definition || "")}">${escapeHtml(kindLabel)}</span>
      ${caliber.name ? `<span class="ac-name">${escapeHtml(caliber.name)}</span>` : ""}
      ${caliber.granularity ? `<span class="ac-gran">${escapeHtml(caliber.granularity)}</span>` : ""}
      ${caliber.stale ? `<span class="ac-stale" title="已验证口径命中但表结构已变，未复用">口径已漂移</span>` : ""}
      <span class="ac-spacer"></span>
      ${compact ? "" : `<button type="button" class="ac-act" data-drill-card="${escapeHtml(card.id)}"${card.sql ? "" : " disabled"} title="${card.sql ? "基于这条 SQL 再切一刀" : "这张卡没有 SQL，无法下钻"}">下钻</button>`}
      ${compact ? "" : `<button type="button" class="ac-act" data-chain-card="${escapeHtml(card.id)}" title="把这一步连同卡片快照钉进分析链">入链</button>`}
      ${compact ? "" : `<button type="button" class="ac-act" data-pin-map="${escapeHtml(card.id)}" title="把这张卡片钉进分析地图">入图</button>`}
      ${card.markdown ? `<button type="button" class="ac-copy" data-copy-card="${escapeHtml(card.id)}" title="复制为 Markdown">复制</button>` : ""}
      <span class="ac-time">${escapeHtml(formatTime(card.createdAt))}</span>
    </div>`;

    const headline = card.headline
      ? `<div class="ac-headline">
          <span class="ac-headline-value">${formatValue(card.headline.value)}</span>
          ${card.headline.unit ? `<span class="ac-headline-unit">${escapeHtml(card.headline.unit)}</span>` : ""}
          <span class="ac-headline-label">${escapeHtml(card.headline.label || "")}</span>
        </div>`
      : "";

    const chips = [];
    const winText = windowText(card.window);
    if (winText) chips.push(chip("时间窗", winText));
    if (card.sample && Number.isFinite(card.sample.rowCount)) {
      chips.push(chip("样本量", `${Number(card.sample.rowCount).toLocaleString("zh-CN")} ${card.sample.unit || "行"}`));
    }
    const src = sourceText(card.dataSources);
    if (src) chips.push(chip("数据源", src));
    if (card.exclusions && card.exclusions.length > 0) {
      chips.push(chip("排除项", card.exclusions.join("; ")));
    }
    const meta = chips.length > 0 ? `<div class="ac-meta">${chips.join("")}</div>` : "";

    const details = compact
      ? ""
      : `${assumptionsBlock(card.assumptions)}${previewBlock(card)}${sqlBlock(card)}`;

    return `<div class="ac-card" data-card-id="${escapeHtml(card.id)}" data-outlet="${escapeHtml(card.outlet || "")}">
      ${head}
      ${headline}
      ${meta}
      ${checksBlock(card.checks)}
      ${caveatsBlock(card.caveats)}
      ${details}
      ${compact ? "" : `<div class="ac-panel" data-panel-for="${escapeHtml(card.id)}" hidden></div>`}
    </div>`;
  }

  /** 渲染一串卡（一轮里可能查了多次） */
  function renderAll(cards, options) {
    if (!Array.isArray(cards) || cards.length === 0) return "";
    return cards.map((card) => render(card, options)).filter(Boolean).join("");
  }

  window.AnswerCardView = { render, renderAll, escapeHtml };
})();
