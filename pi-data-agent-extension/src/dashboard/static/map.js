/**
 * v0.34 MP-4 — 分析地图画布（Cytoscape.js + dagre）
 *
 * 职责边界：
 * - 这里只做「画布」：节点渲染、缩略图、边、分组折叠、拖动保存、聚焦、回放、节点详情面板。
 * - 不做地图清单 / 新建 / 重命名 / 导出——那些在 app.js 的 MapModule 里。
 * - 不直接读全局 `api`：全部依赖由 `mount(container, options)` 注入，
 *   这样将来能把这一个文件拆出去单测，也能在静态测试里钉住「没有偷偷用全局」。
 *
 * 依赖（由 MapModule 注入）：
 *   api          { fetch(path, options) }   app.js 的 API 客户端（带写令牌 / 项目头）
 *   escapeHtml   (str) => string            所有用户文本进 HTML 前必须过它
 *   showToast    (msg, type, ms) => void
 *   formatDate   (iso) => string
 *   onOpenCard   (cardId) => void            可选：从详情面板跳回对话里的原卡片
 *   onPinRequest () => void                  可选：空态「从对话钉入」
 *   onChainImport() => void                  可选：空态「导入分析链」
 *   onFocusSearch() => void                  可选：`/` 快捷键聚焦左栏搜索框
 *   getChainCount() => number                可选：空态里判断「导入分析链」是否可用
 *
 * 与 MP-0 spike 的关系：
 * 搬了 ThumbPool（离屏 ECharts 池）、buildChartOption、缩放门槛、dagre 参数、
 * compound 折叠坐标簿；去掉了全部测量代码（METRICS / rAF 采样 / window.__spike），
 * 并把「折叠/展开」封装成生产可用的 groupBook，而不是验证脚本里的全局状态。
 */
(function () {
  "use strict";

  // ==========================================================================
  // 常量
  // ==========================================================================

  /** 节点尺寸（画布坐标） */
  const NODE_W = 180;
  const NODE_H = 150;
  const THUMB_W = 160;
  const THUMB_H = 90;
  /** 同时存在的离屏 ECharts 实例上限（MP-0 实测 20 足够，超出排队） */
  const MAX_POOL = 20;
  /** 缩略图门槛：低于此缩放节点只有几十像素，渲染缩略图纯浪费（MP-0 约束 2） */
  const ZOOM_THUMB_THRESHOLD = 0.25;
  /** 缩略图缓存上限（按 LRU 淘汰） */
  const THUMB_CACHE_LIMIT = 300;
  /** 「可读缩放」：让节点宽度落在 180–220px 之间（MP-0 约束 1） */
  const READABLE_NODE_WIDTH = 200;
  /** 一次坐标保存最多提交多少节点（与后端上限一致） */
  const MAX_POSITION_SAVES = 200;
  /** 视口事件 debounce */
  const VIEWPORT_DEBOUNCE_MS = 200;
  /** 二次确认的窗口 */
  const CONFIRM_WINDOW_MS = 4000;
  /** 自动回放每步间隔（spec §7.2：每 3 秒下一步） */
  const PLAYBACK_INTERVAL_MS = 3000;
  /** 路径条数上限：DAG 的路径数可能指数爆炸，超过这个数只报「N+」 */
  const PATH_COUNT_CAP = 50;

  const CALIBER_LABEL = {
    user: "用户",
    verified: "已验证",
    default: "默认",
    dictionary: "字典",
    model: "模型",
  };

  const EDGE_KIND_LABEL = {
    derived: "派生",
    compares: "对比",
    cross: "交叉",
    related: "相关",
  };

  const EDGE_KIND_BASIS_FALLBACK = {
    derived: "由上一节点派生",
    compares: "两节点对照",
    cross: "交叉分析",
    related: "用户确认的相关关系",
  };

  const EDGE_ORIGIN_LABEL = {
    rule: "规则",
    user: "用户",
    llm: "模型",
  };

  /**
   * 同一对节点的多条边只画一条代表边，优先级（spec §6.3）：
   * derived > compares > cross > related。
   */
  const EDGE_KIND_PRIORITY = ["derived", "compares", "cross", "related"];

  /** 能画缩略图的图表类型；kpi / table 用文字，不占离屏实例 */
  const THUMB_CHART_TYPES = ["line", "bar", "pie", "scatter"];

  // ==========================================================================
  // 状态
  // ==========================================================================

  const state = {
    /** 画布宿主元素（#map-canvas） */
    container: null,
    /** mount 注入的依赖 */
    options: null,
    cy: null,
    /** 当前地图数据与 revision（坐标保存用） */
    map: null,
    mapId: "",
    revision: -1,
    /** nodeId → MapNode */
    nodes: new Map(),
    /** 缩略图：key = nodeId + "|" + capturedAt，value = dataURL（Map 的插入顺序即 LRU） */
    thumbCache: new Map(),
    thumbApplied: new Set(),
    thumbFailed: new Set(),
    pool: null,
    thumbRoot: null,
    /** 每次 loadMap 自增；异步任务发现 token 变了就放弃 */
    loadToken: 0,
    viewportTimer: null,
    /** 上次确认保存过的坐标，失败时回滚到这里 */
    savedPositions: new Map(),
    /** 本次拖动中位置变化过的节点 */
    dragMoved: new Set(),
    /** 分组折叠坐标簿：groupId → { collapsed, saved, parentPos, title } */
    groupBook: new Map(),
    /** 布局方向：TB / LR */
    rankDir: "TB",
    focusId: "",
    playback: null,
    pendingDelete: null,
    /**
     * 建议边（MP-5）：
     * - showSuggestions 顶栏「建议关系」开关，默认开
     * - suggestions 是最近一次后端响应里的候选（钉入节点时带回来）
     * - suggestionCache 按 nodeId 缓存 GET /suggestions 的结果，选中同一节点不重复请求
     * - dismissedSuggestions 只在本会话隐藏（key = "from:to"），不落盘、不发请求
     */
    showSuggestions: true,
    suggestions: [],
    suggestionCache: new Map(),
    dismissedSuggestions: new Set(),
    suggestionCounts: new Map(),
    /** 每次建议请求自增；选中变化后旧响应作废，避免把上一节点的虚线画回来 */
    suggestToken: 0,
    /** 当前浮条对应的建议：{ from, to, label } */
    suggestionBar: null,
    suggestBar: null,
    legend: null,
    /** 当前选中/详情里展示的真实边 id */
    selectedEdgeId: "",
    /** 边删除按钮的「上膛」记录（详情重渲染后按它恢复） */
    armedEdgeDelete: null,
    /** DOM */
    tip: null,
    overlay: null,
    playbackBar: null,
    detailEl: null,
    detailChart: null,
    detailNodeId: "",
    onKeyDown: null,
    onResize: null,
    onDetailClick: null,
    onDetailBlur: null,
    onDetailKeyDown: null,
    onDetailChange: null,
    onThemeChange: null,
    /** renderGraph 重建元素期间挂起详情重绘（unselect 洪峰） */
    suppressDetailRender: false,
  };

  // ==========================================================================
  // 基础工具
  // ==========================================================================

  function noop() {}

  function notify(message, type, duration) {
    const fn = state.options && state.options.showToast;
    if (typeof fn === "function") {
      try {
        fn(message, type || "info", duration || 3500);
      } catch {
        /* toast 失败不影响主流程 */
      }
    }
  }

  function esc(value) {
    const fn = state.options && state.options.escapeHtml;
    if (typeof fn === "function") return fn(value);
    // 兜底：注入缺失时也不能把原始文本塞进 HTML
    return String(value === null || value === undefined ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function fmtDate(iso) {
    const fn = state.options && state.options.formatDate;
    if (typeof fn === "function") {
      try {
        return fn(iso);
      } catch {
        /* 落到下面的兜底 */
      }
    }
    return iso ? String(iso) : "-";
  }

  function enc(value) {
    return encodeURIComponent(String(value === null || value === undefined ? "" : value));
  }

  function errText(err) {
    return err && err.message ? String(err.message) : "请求失败";
  }

  function clamp(v, lo, hi) {
    return Math.min(hi, Math.max(lo, v));
  }

  /** 数字按中文习惯压缩：1.2 万 / 3.4 亿 */
  function formatCompact(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return String(value === null || value === undefined ? "" : value);
    const abs = Math.abs(n);
    if (abs >= 1e8) return (n / 1e8).toFixed(2) + "亿";
    if (abs >= 1e4) return (n / 1e4).toFixed(1) + "万";
    if (Number.isInteger(n)) return String(n);
    return String(Math.round(n * 100) / 100);
  }

  function formatCell(value) {
    if (value === null || value === undefined) return "—";
    if (typeof value === "number") return formatCompact(value);
    const text = String(value);
    if (text.length > 14) return text.slice(0, 13) + "…";
    return text;
  }

  function truncateText(text, max) {
    const s = String(text === null || text === undefined ? "" : text);
    return s.length > max ? s.slice(0, max - 1) + "…" : s;
  }

  function cssVar(name, fallback) {
    try {
      const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
      return value || fallback;
    } catch {
      return fallback;
    }
  }

  function isLightTheme() {
    return document.documentElement.getAttribute("data-theme") === "light";
  }

  /** 画布配色取自主题变量；Cytoscape 的 canvas 不认 CSS 变量，必须读成具体颜色 */
  function readPalette() {
    const light = isLightTheme();
    return {
      nodeBg: light ? "#ffffff" : "#1a2130",
      nodeBgAlt: light ? "#f7f9fc" : "#161d2a",
      nodeBorder: cssVar("--border-strong", light ? "rgba(15,23,42,0.18)" : "rgba(148,163,184,0.22)"),
      text: cssVar("--text-high", light ? "#1a2030" : "#e7ebf3"),
      textMid: cssVar("--text-mid", light ? "#4a5468" : "#aab3c5"),
      brand: cssVar("--brand", light ? "#5865f2" : "#6d7ef7"),
      success: cssVar("--success", light ? "#1a7f37" : "#3fd68f"),
      warning: cssVar("--warning", light ? "#b45309" : "#f5b04d"),
      danger: cssVar("--danger", light ? "#cf222e" : "#f4646c"),
      info: cssVar("--info", light ? "#0969da" : "#58a6ff"),
      purple: light ? "#8250df" : "#a371f7",
      orange: light ? "#bc4c00" : "#d29922",
      // 浅色下这两个值要同时满足「过 3:1 非文本对比度」和「建议边比实线淡」：
      // 原来的 #8c959f / #8d9bb3 分别是 3.04:1 和 2.81:1，后者低于建议值。
      // 只加深虚线会反超实线、把层级倒过来，所以实线也一起下沉一档：
      // 实线 #6f7c96 = 4.20:1，建议虚线 #7a889f = 3.59:1，深浅顺序不变。
      edge: light ? "#6f7c96" : "#6b7488",
      // 建议边：低饱和灰蓝，与真实边（灰色 related）靠虚线区分，不抢视线
      suggest: light ? "#7a889f" : "#7b89a3",
    };
  }

  function checksStatus(card) {
    const checks = card && Array.isArray(card.checks) ? card.checks : [];
    if (checks.some((c) => c && c.status === "fail")) return "fail";
    if (checks.some((c) => c && c.status === "warn")) return "warn";
    return "ok";
  }

  function caliberKind(node) {
    return (node && node.card && node.card.caliber && node.card.caliber.kind) || "default";
  }

  // ==========================================================================
  // 节点文字（Cytoscape 只有一个 label，多行靠 \n；不能混字号，靠节点 class 区分）
  // ==========================================================================

  function kpiText(node) {
    const visual = node.visual;
    let value;
    if (visual && Array.isArray(visual.rows) && visual.rows.length > 0 && Array.isArray(visual.rows[0]) && visual.rows[0].length > 0) {
      value = visual.rows[0][0];
    } else if (node.card && node.card.headline) {
      value = node.card.headline.value;
    }
    if (value === undefined || value === null || value === "") return "";
    const unit = (visual && visual.unit) || (node.card && node.card.headline && node.card.headline.unit) || "";
    return formatCompact(value) + (unit || "");
  }

  function tableSummary(visual) {
    const rows = Array.isArray(visual.rows) ? visual.rows.slice(0, 3) : [];
    return rows
      .map((row) => truncateText((Array.isArray(row) ? row.slice(0, 3) : [row]).map(formatCell).join(" · "), 40))
      .join("\n");
  }

  function badgeList(node) {
    const list = [];
    const kind = caliberKind(node);
    list.push(CALIBER_LABEL[kind] || kind);
    const status = checksStatus(node.card);
    if (status === "warn") list.push("⚠ 检查");
    else if (status === "fail") list.push("✕ 检查");
    const visual = node.visual;
    if (visual && visual.source === "preview") list.push("预览");
    if (visual && visual.source === "rerun" && visual.stale) list.push("已变化");
    return list;
  }

  function buildLabel(node) {
    const visual = node.visual;
    const isKpi = Boolean(visual && visual.kind === "chart" && visual.chartType === "kpi");
    const lines = [];
    if (isKpi) {
      const value = kpiText(node);
      if (value) lines.push(value);
      lines.push(truncateText(node.title, 22));
    } else {
      lines.push(truncateText(node.title, visual && visual.kind === "table" ? 30 : 28));
      if (visual && visual.kind === "table") {
        const summary = tableSummary(visual);
        if (summary) lines.push(summary);
      }
    }
    lines.push(badgeList(node).join(" "));
    return lines.filter((line) => line && line.length > 0).join("\n");
  }

  // ==========================================================================
  // 离屏缩略图池（照搬 spike 的关键实现，去掉测量）
  //
  // MP-0 约束 4：容器不能用 display 属性藏起来——那样 canvas 尺寸为 0，toDataURL 出空白。
  // 必须 position:fixed + 负偏移 + visibility:hidden，并给 echarts.init 显式宽高。
  // ==========================================================================

  function buildChartOption(visual) {
    const rows = Array.isArray(visual.rows) ? visual.rows : [];
    const chartType = visual.chartType;

    if (chartType === "pie") {
      const data = rows.slice(0, 12).map((row) => ({
        name: String(row[0] === null || row[0] === undefined ? "" : row[0]),
        value: Number(row[1]) || 0,
      }));
      return {
        animation: false,
        backgroundColor: "#ffffff",
        series: [
          {
            type: "pie",
            radius: "72%",
            center: ["50%", "52%"],
            silent: true,
            label: { show: false },
            labelLine: { show: false },
            data,
          },
        ],
      };
    }

    if (chartType === "scatter") {
      const points = rows
        .map((row) => [Number(row[0]), Number(row[1])])
        .filter((pair) => Number.isFinite(pair[0]) && Number.isFinite(pair[1]));
      return {
        animation: false,
        backgroundColor: "#ffffff",
        grid: { left: 2, right: 2, top: 3, bottom: 2, containLabel: false },
        xAxis: { type: "value", show: false, scale: true },
        yAxis: { type: "value", show: false, scale: true },
        series: [{ type: "scatter", symbolSize: 3, silent: true, data: points, itemStyle: { color: "#2f6feb" } }],
      };
    }

    const isBar = chartType === "bar";
    const xs = rows.map((row) => row[0]);
    const ys = rows.map((row) => row[1]);
    return {
      animation: false,
      backgroundColor: "#ffffff",
      grid: { left: 2, right: 2, top: 3, bottom: 2, containLabel: false },
      xAxis: { type: "category", show: false, data: xs, boundaryGap: isBar },
      yAxis: { type: "value", show: false, scale: true },
      series: [
        isBar
          ? { type: "bar", data: ys, itemStyle: { color: "#6ea8fe" }, barMaxWidth: 4, silent: true }
          : {
              type: "line",
              data: ys,
              showSymbol: false,
              smooth: false,
              lineStyle: { width: 1.5, color: "#2f6feb" },
              areaStyle: { color: "rgba(47,111,235,0.10)" },
              sampling: "lttb",
              silent: true,
            },
      ],
    };
  }

  function ThumbPool(max, root) {
    this.max = max;
    this.root = root;
    this.free = [];
    this.waiters = [];
    this.slots = [];
    this.inflight = 0;
    this.disposed = false;
    for (let i = 0; i < max; i += 1) this.createSlot();
  }

  ThumbPool.prototype.createSlot = function createSlot() {
    const el = document.createElement("div");
    el.className = "map-thumb-slot";
    // 关键：不能用 display 属性把它藏起来（canvas 尺寸为 0 → toDataURL 空白）。
    // 用 fixed + 负偏移把它挪出视口，visibility:hidden 不让它参与绘制。
    el.style.width = THUMB_W + "px";
    el.style.height = THUMB_H + "px";
    el.style.position = "fixed";
    el.style.left = "-9999px";
    el.style.top = "0";
    el.style.pointerEvents = "none";
    el.style.visibility = "hidden";
    this.root.appendChild(el);
    const chart = window.echarts.init(el, null, {
      renderer: "canvas",
      width: THUMB_W,
      height: THUMB_H,
    });
    const slot = { el, chart };
    this.slots.push(slot);
    this.free.push(slot);
  };

  ThumbPool.prototype.acquire = function acquire() {
    const self = this;
    if (this.disposed) return Promise.reject(new Error("缩略图池已销毁"));
    if (this.free.length > 0) {
      this.inflight += 1;
      return Promise.resolve(this.free.pop());
    }
    return new Promise((resolve) => {
      self.waiters.push(resolve);
    }).then((slot) => {
      self.inflight += 1;
      return slot;
    });
  };

  ThumbPool.prototype.release = function release(slot) {
    this.inflight -= 1;
    const waiter = this.waiters.shift();
    if (waiter) waiter(slot);
    else this.free.push(slot);
  };

  ThumbPool.prototype.render = function render(visual) {
    const self = this;
    return this.acquire().then((slot) => {
      try {
        slot.chart.clear();
        slot.chart.setOption(buildChartOption(visual), true);
        return slot.chart.getDataURL({ type: "png", pixelRatio: 1, backgroundColor: "#ffffff" });
      } finally {
        self.release(slot);
      }
    });
  };

  ThumbPool.prototype.dispose = function dispose() {
    this.disposed = true;
    for (const slot of this.slots) {
      try {
        slot.chart.dispose();
      } catch {
        /* 单个实例销毁失败不影响其它的 */
      }
      if (slot.el.parentNode) slot.el.parentNode.removeChild(slot.el);
    }
    this.slots.length = 0;
    this.free.length = 0;
    this.waiters.length = 0;
    this.inflight = 0;
  };

  // ==========================================================================
  // 样式
  // ==========================================================================

  function buildStyle(palette) {
    const p = palette;
    return [
      {
        selector: "node",
        style: {
          shape: "round-rectangle",
          width: NODE_W,
          height: NODE_H,
          "background-color": p.nodeBg,
          "background-opacity": 1,
          "border-width": 1.5,
          "border-color": p.nodeBorder,
          "background-image": "data(thumb)",
          "background-fit": "none",
          "background-width": THUMB_W,
          "background-height": THUMB_H,
          "background-position-x": "50%",
          "background-position-y": "54px",
          "background-clip": "none",
          label: "data(label)",
          "text-wrap": "wrap",
          "text-max-width": NODE_W - 20,
          // 标签占缩略图上方的空档（0–54px）：居中对齐再上移 48px，
          // 比 text-valign:top 稳——top 会把多行文字推到框外（实测溢出 17px）
          "text-valign": "center",
          "text-halign": "center",
          "text-margin-y": -48,
          "text-justification": "center",
          "font-size": 11,
          "line-height": 1.25,
          color: p.text,
          "overlay-opacity": 0,
          "min-zoomed-font-size": 4,
        },
      },
      // 没有缩略图的节点底色略沉，避免大块空白看起来像「图没加载出来」
      //
      // 标签位置分两种布局（缩略图只占 54px 以下的区域，文字必须让开）：
      // - 有缩略图：贴顶 3 行预算（标题最多 2 行 + 徽标 1 行 ≈ 41px < 46px 可用）
      // - 无缩略图（KPI / 表格 / none）：整框居中，不受缩略图挤压
      {
        selector: "node.nothumb",
        style: {
          "background-image": "none",
          "background-color": p.nodeBgAlt,
          "text-valign": "center",
          "text-margin-y": 0,
        },
      },
      { selector: "node.kind-kpi", style: { "font-size": 15, "font-weight": "bold" } },
      // 表格要放「标题 + 前 3 行摘要 + 徽标」共 5 行，150px 装不下，单独加高
      { selector: "node.kind-table", style: { "font-size": 10, height: 200 } },

      // 口径类型：颜色 + 边框样式双编码（色弱可用）
      { selector: "node.caliber-user", style: { "border-color": p.brand, "border-width": 2.5 } },
      { selector: "node.caliber-verified", style: { "border-color": p.success, "border-width": 2 } },
      { selector: "node.caliber-default", style: { "border-color": p.nodeBorder, "border-width": 1.5 } },
      { selector: "node.caliber-dictionary", style: { "border-color": p.warning, "border-style": "dotted" } },
      { selector: "node.caliber-model", style: { "border-color": p.info, "border-style": "dashed" } },

      // 检查状态：warn 虚线、fail 双线——不靠颜色也能看出来
      { selector: "node.status-warn", style: { "border-style": "dashed", "border-width": 3, "border-color": p.warning } },
      { selector: "node.status-fail", style: { "border-style": "double", "border-width": 4, "border-color": p.danger } },

      // 选中：粗实线 + 浅色底衬；聚焦：更粗的双线 + 更强的底衬
      {
        selector: "node:selected",
        style: {
          "border-width": 4,
          "border-style": "solid",
          "border-color": p.info,
          "underlay-color": p.info,
          "underlay-opacity": 0.12,
          "underlay-padding": 6,
        },
      },
      {
        selector: "node.focused",
        style: {
          "border-width": 6,
          "border-style": "double",
          "border-color": p.brand,
          "underlay-color": p.brand,
          "underlay-opacity": 0.18,
          "underlay-padding": 8,
        },
      },
      { selector: "node.focus-hop", style: { "border-width": 3, "border-style": "dashed", "border-color": p.brand } },
      { selector: "node.dimmed", style: { opacity: 0.28, "text-opacity": 0.45 } },
      { selector: "node.playing", style: { "border-style": "double", "border-width": 6, "border-color": p.success } },
      // 自动播放停在分叉：把「下一步能去的节点」标出来。
      // 不能用虚线——status-warn 就是琥珀虚线，两者会混；改用紫色实线 + 底衬光晕。
      {
        selector: "node.branch-next",
        style: {
          "border-style": "solid",
          "border-width": 5,
          "border-color": p.purple,
          "underlay-color": p.purple,
          "underlay-opacity": 0.22,
          "underlay-padding": 10,
        },
      },
      { selector: "node.delete-armed", style: { "border-style": "double", "border-width": 5, "border-color": p.danger } },

      // 分组父节点
      {
        selector: "node.group",
        style: {
          shape: "round-rectangle",
          "background-color": p.brand,
          "background-opacity": 0.06,
          "background-image": "none",
          "border-width": 1.5,
          "border-style": "dashed",
          "border-color": p.brand,
          label: "data(label)",
          "text-valign": "top",
          "text-halign": "center",
          "text-margin-y": -18,
          "font-size": 12,
          "font-weight": "bold",
          "font-style": "italic",
          color: p.brand,
          padding: "26px",
        },
      },
      {
        selector: "node.group.collapsed-group",
        style: {
          width: 200,
          height: 64,
          "background-opacity": 0.16,
          "border-style": "solid",
          "border-width": 2,
          "text-valign": "center",
          "text-margin-y": 0,
        },
      },

      // 边：颜色 + 箭头形状双编码（derived 三角 / compares 尖角 / cross 菱形 / related T 形）
      {
        selector: "edge",
        style: {
          width: 1.4,
          "line-color": p.edge,
          "target-arrow-color": p.edge,
          "target-arrow-shape": "triangle",
          "arrow-scale": 0.7,
          "curve-style": "bezier",
          opacity: 0.8,
          "overlay-opacity": 0,
          label: "",
          "font-size": 10,
          "text-rotation": "autorotate",
          color: p.textMid,
          "text-background-opacity": 1,
          "text-background-color": p.nodeBg,
          "text-background-padding": "2px",
        },
      },
      { selector: "edge.kind-derived", style: { "line-color": p.info, "target-arrow-color": p.info, "target-arrow-shape": "triangle" } },
      { selector: "edge.kind-compares", style: { "line-color": p.purple, "target-arrow-color": p.purple, "target-arrow-shape": "vee" } },
      { selector: "edge.kind-cross", style: { "line-color": p.orange, "target-arrow-color": p.orange, "target-arrow-shape": "diamond" } },
      { selector: "edge.kind-related", style: { "line-color": p.edge, "target-arrow-color": p.edge, "target-arrow-shape": "tee" } },
      // 悬浮/选中时才露出 basis 文案，避免密集图糊成一片
      { selector: "edge.show-label", style: { label: "data(label)", width: 2.4, opacity: 1 } },
      { selector: "edge:selected", style: { width: 3, opacity: 1 } },
      { selector: "edge.dimmed", style: { opacity: 0.12 } },
      // 建议边（MP-5）：虚线 + 低饱和灰蓝 + 不画箭头。
      // 双编码：真实边一律实线带箭头，建议边一律虚线无箭头，色弱也能区分。
      {
        selector: "edge.suggested",
        style: {
          "line-style": "dashed",
          "line-color": p.suggest,
          "line-opacity": 0.75,
          "line-dash-pattern": [6, 4],
          width: 1.6,
          "target-arrow-shape": "none",
          "source-arrow-shape": "none",
          // 依据文案只悬浮时出现（spec §5.4），平时只留一条虚线
          label: "",
          "font-size": 10,
          color: p.textMid,
          "text-background-opacity": 1,
          "text-background-color": p.nodeBg,
          "text-background-padding": "2px",
          "curve-style": "bezier",
          "overlay-opacity": 0,
        },
      },
      { selector: "edge.suggested.show-label", style: { width: 2.4, "line-opacity": 1, label: "data(label)" } },
    ];
  }

  // ==========================================================================
  // DOM 小部件：提示气泡 / 画布遮罩（空态、错误、加载）/ 回放条
  // ==========================================================================

  function createTip(host) {
    const wrap = host.parentNode;
    if (!wrap) return null;
    const tip = document.createElement("div");
    tip.className = "map-tip";
    tip.hidden = true;
    wrap.appendChild(tip);
    return tip;
  }

  function createOverlay(host) {
    const wrap = host.parentNode;
    if (!wrap) return null;
    const overlay = document.createElement("div");
    overlay.className = "map-canvas-overlay";
    overlay.hidden = true;
    wrap.appendChild(overlay);
    overlay.addEventListener("click", (event) => {
      const btn = event.target.closest("[data-map-empty]");
      if (!btn) return;
      const action = btn.getAttribute("data-map-empty");
      const options = state.options || {};
      if (action === "pin") {
        if (typeof options.onPinRequest === "function") options.onPinRequest();
        else notify("请到对话页的答案卡上点「入图」", "info");
      } else if (action === "chain") {
        if (typeof options.onChainImport === "function") options.onChainImport();
      } else if (action === "retry") {
        void loadMap(state.mapId);
      }
    });
    return overlay;
  }

  function createPlaybackBar(host) {
    const wrap = host.parentNode;
    if (!wrap) return null;
    const bar = document.createElement("div");
    bar.className = "map-playback-bar";
    bar.hidden = true;
    bar.innerHTML =
      '<div class="map-playback-controls">' +
      '<button type="button" class="btn btn-sm" data-map-playback="prev">上一步</button>' +
      '<span class="map-playback-label" data-map-playback-label>0 / 0</span>' +
      '<button type="button" class="btn btn-sm" data-map-playback="next">下一步</button>' +
      '<button type="button" class="btn btn-sm" data-map-playback="toggle">自动播放</button>' +
      '<button type="button" class="btn btn-sm btn-ghost" data-map-playback="exit">退出回放</button>' +
      "</div>" +
      '<p class="map-playback-hint" data-map-playback-hint hidden></p>';
    wrap.appendChild(bar);
    bar.addEventListener("click", (event) => {
      const btn = event.target.closest("[data-map-playback]");
      if (!btn) return;
      const action = btn.getAttribute("data-map-playback");
      if (action === "prev") playbackStep(-1);
      else if (action === "next") playbackStep(1);
      else if (action === "toggle") toggleAutoplay();
      else playbackExit();
    });
    return bar;
  }

  function showOverlay(html) {
    if (!state.overlay) return;
    state.overlay.innerHTML = html;
    state.overlay.hidden = false;
  }

  function hideOverlay() {
    if (!state.overlay) return;
    state.overlay.hidden = true;
    state.overlay.innerHTML = "";
  }

  function showCanvasLoading() {
    showOverlay('<div class="map-empty"><p class="map-empty-text">加载地图…</p></div>');
  }

  function showCanvasError(message) {
    showOverlay(
      '<div class="map-empty">' +
        '<p class="map-empty-title">地图加载失败</p>' +
        '<p class="map-empty-text">' + esc(message) + "</p>" +
        '<div class="map-empty-actions"><button type="button" class="btn btn-sm" data-map-empty="retry">重试</button></div>' +
        "</div>",
    );
  }

  /** 空图态：两个入口；没有分析链时「导入分析链」禁用并说明（spec §5.7） */
  function showEmptyMap() {
    const options = state.options || {};
    let chainCount = 0;
    if (typeof options.getChainCount === "function") {
      try {
        chainCount = Number(options.getChainCount()) || 0;
      } catch {
        chainCount = 0;
      }
    }
    const chainDisabled = chainCount > 0 ? "" : " disabled";
    const chainHint = chainCount > 0 ? "" : '<span class="map-empty-hint">还没有分析链，先在「产物 › 分析链」创建</span>';
    showOverlay(
      '<div class="map-empty">' +
        '<p class="map-empty-title">这张地图还没有节点</p>' +
        '<p class="map-empty-text">在对话或查询页的答案卡上点「入图」，也可以从分析链整条导入。</p>' +
        '<div class="map-empty-actions">' +
        '<button type="button" class="btn btn-sm btn-primary" data-map-empty="pin">从对话钉入</button>' +
        '<button type="button" class="btn btn-sm" data-map-empty="chain"' + chainDisabled + ">导入分析链</button>" +
        chainHint +
        "</div>" +
        "</div>",
    );
  }

  // ==========================================================================
  // 画布初始化
  // ==========================================================================

  function initCy(host) {
    const palette = readPalette();
    state.cy = window.cytoscape({
      container: host,
      elements: [],
      style: buildStyle(palette),
      minZoom: 0.05,
      maxZoom: 3,
      wheelSensitivity: 0.2,
      boxSelectionEnabled: true,
      selectionType: "additive",
      hideEdgesOnViewport: false,
      textureOnViewport: false,
      motionBlur: false,
      pixelRatio: "auto",
    });

    const cy = state.cy;

    // 选中 → 右侧详情；分组父节点不参与详情
    cy.on("select", "node", (event) => {
      const node = event.target;
      if (node.hasClass("group")) return;
      // 回放中手动换节点 = 放弃自动播放：否则 3 秒后定时器会把视图抢回回放序列
      stopAutoplay();
      // 自动播放停在分叉时，点分支节点 = 手动选择这一支：把回放位置跟过去
      if (state.playback && node.hasClass("branch-next")) {
        const index = state.playback.order.indexOf(node.id());
        if (index !== -1) {
          state.playback.index = index;
          playbackStep(0);
        }
      } else if (state.playback) {
        // 点了非分支节点：分支高亮已经过时，清掉，免得以为是「还能从这儿走」
        clearBranchMarks();
        state.playback.branchStop = false;
        syncPlaybackBar();
      }
      // 选了节点就不再展示边详情，避免面板里两个主体打架
      state.selectedEdgeId = "";
      state.armedEdgeDelete = null;
      renderDetail(node.id());
      updateSideActive(node.id());
      // 建议边只为「当前选中」的节点算：选中集合变了就刷新（spec §6.2）
      void refreshSuggestionsForSelection();
    });

    cy.on("unselect", "node", (event) => {
      if (event.target.hasClass("group")) return;
      // 图元素整体重建时（renderGraph）不要在这中间重绘详情
      if (state.suppressDetailRender) return;
      // 「连接选中的 N 个节点」依赖选中集合，取消选择也要重绘
      if (state.detailNodeId) renderDetail(state.detailNodeId);
      void refreshSuggestionsForSelection();
    });

    cy.on("tap", "node", (event) => {
      const node = event.target;
      if (node.hasClass("group")) return;
      event.stopPropagation();
      renderDetail(node.id());
      updateSideActive(node.id());
    });

    // 双击：普通节点聚焦；分组节点折叠/展开
    cy.on("dbltap", "node", (event) => {
      const node = event.target;
      if (node.hasClass("group")) {
        toggleGroup(node.id());
        return;
      }
      focusNode(node.id());
    });

    // 空白处：取消选择、退出聚焦、收起详情
    cy.on("tap", (event) => {
      if (event.target !== cy) return;
      exitFocus();
      // 点空白 = 放弃当前选中的边，详情面板回到空态
      state.selectedEdgeId = "";
      state.armedEdgeDelete = null;
      cy.$(":selected").unselect();
      renderDetail("");
      updateSideActive("");
      hideSuggestBar();
    });

    // 悬浮：显示标题 / 钉入时间 / 数据来源（pinnedAt 只在悬浮与详情里出现）
    cy.on("mouseover", "node", (event) => showTip(event));
    cy.on("mouseout", "node", () => hideTip());

    cy.on("mouseover", "edge", (event) => {
      const edge = event.target;
      if (edge.hasClass("suggested")) return;
      edge.addClass("show-label");
      edge.data("label", edgeHoverLabel(edge));
    });
    cy.on("mouseout", "edge", (event) => {
      const edge = event.target;
      if (edge.hasClass("suggested")) return;
      if (!edge.selected()) edge.removeClass("show-label");
    });
    cy.on("select", "edge", (event) => {
      const edge = event.target;
      if (edge.hasClass("suggested")) return;
      edge.addClass("show-label");
      edge.data("label", edgeHoverLabel(edge));
      // 选中真实边 → 详情面板显示边信息（spec §5.6）
      state.selectedEdgeId = edge.id();
      renderDetail(state.detailNodeId);
    });
    cy.on("unselect", "edge", (event) => {
      const edge = event.target;
      if (edge.hasClass("suggested")) return;
      edge.removeClass("show-label");
      edge.data("label", "");
    });

    // 建议边：悬浮显示依据；点击弹出确认 / 忽略浮条（不参与详情面板）
    cy.on("mouseover", "edge.suggested", (event) => {
      const edge = event.target;
      edge.data("label", suggestHoverLabel(edge));
      edge.addClass("show-label");
    });
    cy.on("mouseout", "edge.suggested", (event) => {
      const edge = event.target;
      edge.removeClass("show-label");
      // 悬浮时 label 被临时换成整段提示，离开要还原成依据本身，
      // 否则浮条与「建立关系」的 basis 会读到悬浮文案。
      edge.data("label", String(edge.data("basisText") || ""));
    });
    cy.on("tap", "edge.suggested", (event) => {
      event.stopPropagation();
      showSuggestBar(event.target, event.renderedPosition);
    });

    // 拖动：drag 中只记录，dragend 才批量提交
    cy.on("dragstart", "node", () => {
      state.dragMoved.clear();
    });
    cy.on("drag", "node", (event) => {
      state.dragMoved.add(event.target.id());
    });
    cy.on("dragend", "node", (event) => {
      const ids = new Set(state.dragMoved);
      // 拖动分组父节点时，子节点的绝对坐标也变了；分组本身没有持久化坐标
      if (event.target.isParent()) {
        event.target.children().forEach((child) => ids.add(child.id()));
        if (event.target.hasClass("collapsed-group")) ids.clear();
      }
      state.dragMoved.clear();
      if (ids.size > 0) void persistPositions(ids);
    });

    // 视口变化：debounce 后补渲染进入视口的缩略图
    cy.on("viewport", scheduleViewportThumbs);
  }

  // ==========================================================================
  // 载入地图
  // ==========================================================================

  async function loadMap(mapId, loadOptions) {
    // 全部请求走注入的 api（state.options.api），这里不碰 app.js 里的全局 api
    if (!state.options || typeof state.options.api === "undefined") return null;
    if (!mapId) return null;
    const token = ++state.loadToken;
    state.mapId = mapId;
    const preserveSession = Boolean(loadOptions && loadOptions.preserveSession);
    showCanvasLoading();
    hideTip();

    let data;
    try {
      const res = await state.options.api.fetch("/maps/" + enc(mapId));
      if (token !== state.loadToken) return null;
      data = (res && res.data) || {};
    } catch (err) {
      if (token === state.loadToken) showCanvasError(errText(err));
      return null;
    }

    state.map = data.map || null;
    state.revision = typeof data.revision === "number" ? data.revision : -1;
    // 建议边（MP-5）：地图接口本身不返回 suggestions（只有钉节点响应才有），
    // 这里保留字段以兼容旧响应；真正的建议边按选中节点单独 GET（spec §6.2）。
    state.suggestions = Array.isArray(data.suggestions) ? data.suggestions : [];
    // 重新载入地图 = 新会话：清空忽略记录与建议缓存（spec §6.2「重新载入时清空」）。
    // 唯一的例外是边操作后的原地刷新：用户刚确认 / 忽略的建议不该因此复活或重新冒出来。
    // 左栏「· 建议 N」计数保留——它只是本次会话里已经算过的提示，不涉及持久化。
    if (!preserveSession) {
      state.dismissedSuggestions.clear();
      state.suggestionCache.clear();
      state.suggestToken += 1;
      hideSuggestBar();
      refreshSideCounts();
    }

    if (!state.map) {
      showCanvasError("地图数据为空");
      return null;
    }

    await renderGraph(token);
    return state.map;
  }

  function allPositionsZero(map) {
    if (!map.nodes.length) return false;
    return map.nodes.every((node) => {
      const pos = node.position || { x: 0, y: 0 };
      return Number(pos.x) === 0 && Number(pos.y) === 0;
    });
  }

  async function renderGraph(token) {
    const cy = state.cy;
    const map = state.map;
    if (!cy || !map) return;

    clearFocusClasses();
    hideTip();
    if (state.pool) state.pool.dispose();
    state.pool = null;
    state.thumbApplied.clear();
    state.thumbFailed.clear();
    state.groupBook.clear();
    state.savedPositions.clear();
    // 重建画布时旧的回放序列已失效：先停定时器，再清状态（否则定时器会指向已删除的节点）
    stopAutoplay(true);
    state.playback = null;
    if (state.playbackBar) state.playbackBar.hidden = true;

    // 建议边是画布上的临时层：先删掉，再清空真实元素（indexOf 只认 suggest:，不动真实边）
    removeSuggestedEdges();
    cy.elements().remove();
    state.nodes.clear();
    for (const node of map.nodes) state.nodes.set(node.id, node);

    state.selectedEdgeId = "";
    // cy.elements().remove() 会触发 unselect；中间态不要重绘详情
    state.suppressDetailRender = true;

    // ---- 元素 ----
    cy.batch(() => {      // 分组父节点先加，节点才能挂上去
      for (const group of map.groups || []) {
        cy.add({
          group: "nodes",
          data: { id: group.id, label: group.title, title: group.title },
          classes: "group",
          position: groupPositionHint(group),
        });
      }
      for (const node of map.nodes) {
        cy.add(nodeElement(node));
        state.savedPositions.set(node.id, {
          x: Number(node.position && node.position.x) || 0,
          y: Number(node.position && node.position.y) || 0,
        });
      }
      // 节点归属分组：compound 父节点必须先存在（上面已加），再 move 进去。
      // 一个节点最多属于一个组；組不存在时按「未分组」处理，不静默丢节点。
      for (const node of map.nodes) {
        if (!node.groupId) continue;
        const parent = cy.getElementById(node.groupId);
        if (parent.nonempty() && parent.hasClass("group")) {
          cy.getElementById(node.id).move({ parent: node.groupId });
        }
      }
      // 真实边：同一对节点可能有多条不同 kind（spec §6.3），
      // 画布上只画一条「代表边」，其余收进 data 里，悬浮时在 label 列出全部。
      for (const entry of groupEdgesByPair(map.edges || [])) {
        const edge = entry.representative;
        if (!cy.getElementById(edge.from).nonempty() || !cy.getElementById(edge.to).nonempty()) continue;
        cy.add({
          group: "edges",
          data: {
            // 用代表边的真实 id 当元素 id（真实边 id 是 edge-...，不与 suggest: 冲突）
            id: edge.id,
            source: edge.from,
            target: edge.to,
            label: "",
            kind: edge.kind,
            basis: edge.basis || EDGE_KIND_BASIS_FALLBACK[edge.kind] || "",
            labelText: edge.label || "",
            // 同一对节点的全部边类型与 id：悬浮 label 与详情面板都从这里取
            pairKinds: entry.edges.map((item) => item.kind),
            pairEdgeIds: entry.edges.map((item) => item.id),
          },
          classes: "kind-" + edge.kind,
        });
      }
    });

    // 元素重建完成：unselect 的洪峰过去了，恢复详情重绘
    state.suppressDetailRender = false;

    if (token !== state.loadToken) return;

    // ---- 初始视口（MP-0 约束 1：不无条件 fit）----
    if (allPositionsZero(map) && map.nodes.length > 1) {
      await runLayout();
      await persistLayoutPositions();
    } else {
      for (const node of map.nodes) {
        const pos = node.position || { x: 0, y: 0 };
        const el = cy.getElementById(node.id);
        if (el.nonempty()) el.position({ x: Number(pos.x) || 0, y: Number(pos.y) || 0 });
      }
    }
    if (token !== state.loadToken) return;

    applyReadableViewport();

    // ---- 分组：默认只折叠标记了 collapsed 的组 ----
    for (const group of map.groups || []) {
      if (group.collapsed === true) collapseGroup(group.id, true);
    }
    if (token !== state.loadToken) return;

    // 布局后重新记账（这是「已保存」的基线：程序化布局不触发拖动保存）
    for (const node of map.nodes) {
      const el = cy.getElementById(node.id);
      if (el.nonempty()) {
        const pos = el.position();
        state.savedPositions.set(node.id, { x: pos.x, y: pos.y });
      }
    }

    if (map.nodes.length === 0) showEmptyMap();
    else hideOverlay();

    scheduleViewportThumbs();
    // 首屏当前视口内的缩略图立即补一次（不等 debounce）
    void renderVisibleThumbs();
  }

  function nodeElement(node) {
    const visual = node.visual;
    const classes = ["map-node", "nothumb", "caliber-" + caliberKind(node)];
    const isKpi = Boolean(visual && visual.kind === "chart" && visual.chartType === "kpi");
    if (isKpi) classes.push("kind-kpi");
    if (visual && visual.kind === "table") classes.push("kind-table");
    const status = checksStatus(node.card);
    if (status !== "ok") classes.push("status-" + status);
    if (visual && visual.source === "preview") classes.push("source-preview");
    if (visual && visual.stale) classes.push("source-stale");
    const position = node.position || { x: 0, y: 0 };
    return {
      group: "nodes",
      data: {
        id: node.id,
        label: buildLabel(node),
        title: node.title,
        thumb: "",
        caliber: caliberKind(node),
        pinnedAt: node.pinnedAt || "",
      },
      position: { x: Number(position.x) || 0, y: Number(position.y) || 0 },
      classes: classes.join(" "),
    };
  }

  /** 分组没有持久化坐标：先用成员坐标的中位数兜底，挂上子节点后会自然包住它们 */
  function groupPositionHint(group) {
    const members = (group.nodeIds || [])
      .map((id) => state.nodes.get(id))
      .filter(Boolean);
    if (members.length === 0) return { x: 0, y: 0 };
    const xs = members.map((node) => Number(node.position && node.position.x) || 0);
    const ys = members.map((node) => Number(node.position && node.position.y) || 0);
    return { x: xs.reduce((a, b) => a + b, 0) / xs.length, y: ys.reduce((a, b) => a + b, 0) / ys.length };
  }

  // ==========================================================================
  // 布局
  // ==========================================================================

  function dagreAvailable() {
    try {
      return Boolean(window.cytoscape("layout", "dagre"));
    } catch {
      return false;
    }
  }

  /**
   * dagre 参数（MP-0 实测）：
   * - TB 用 nodeSep 18 / rankSep 55
   * - LR 必须 nodeSep 40 / rankSep 70，默认 18 会产生大量 3–4px 的边缘重叠
   */
  function layoutOptions() {
    if (dagreAvailable()) {
      return {
        name: "dagre",
        rankDir: state.rankDir,
        nodeSep: state.rankDir === "LR" ? 40 : 18,
        rankSep: state.rankDir === "LR" ? 70 : 55,
        edgeSep: 12,
        padding: 40,
        animate: false,
        fit: false,
        ranker: "network-simplex",
        acyclicer: "greedy",
      };
    }
    return { name: "breadthfirst", directed: true, spacingFactor: 1.15, padding: 40, animate: false, fit: false };
  }

  /**
   * 跑一次布局。
   *
   * compound 父节点与 dagre 不兼容：先把子节点摘下（记住父节点 id），布局完再挂回。
   * 挂回时保留绝对坐标，父节点框自然包住成员。
   */
  function runLayout() {
    const cy = state.cy;
    if (!cy) return Promise.resolve();
    const detached = [];
    cy.nodes(".group").forEach((parent) => {
      parent.children().forEach((child) => {
        detached.push({ id: child.id(), parentId: parent.id() });
        child.move({ parent: null });
      });
    });

    const layout = cy.layout(layoutOptions());
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      layout.one("layoutstop", finish);
      setTimeout(finish, 8000);
      try {
        layout.run();
      } catch {
        finish();
      }
    }).then(() => {
      for (const entry of detached) {
        const el = cy.getElementById(entry.id);
        if (el.nonempty()) el.move({ parent: entry.parentId });
      }
    });
  }

  /**
   * 首屏视口：可读缩放与「装得下」取小（MP-0 约束 1 的准确读法）
   *
   * 约束 1 的本意是「别一上来就 fit 到 0.12 那样看不清」，不是「永远不许缩」。
   * 图小的时候按可读缩放会让边缘节点跑到视口外，用户第一眼看不到全图——
   * 那同样等于白屏。所以：
   *   zoom = min(可读缩放, 让全部节点刚好装进画布且留白的缩放)
   * 全图节点极少（≤4）时不缩，保持可读；节点多到装不下时才降，且下限仍受
   * 缩略图门槛保护（低于 0.25 只是不画缩略图，不会崩）。
   */
  function applyReadableViewport() {
    const cy = state.cy;
    if (!cy) return;
    const elements = cy.elements();
    if (elements.length === 0) return;

    const readable = clamp(READABLE_NODE_WIDTH / NODE_W, cy.minZoom(), cy.maxZoom());
    let zoom = readable;

    const box = elements.boundingBox({ includeLabels: false, includeOverlays: false });
    const w = cy.width();
    const h = cy.height();
    if (w > 0 && h > 0 && box.w > 0 && box.h > 0) {
      const padding = 48; // 四边各留 48px，节点不贴边
      const fitZoom = Math.min((w - padding) / box.w, (h - padding) / box.h);
      if (Number.isFinite(fitZoom) && fitZoom < zoom) {
        zoom = clamp(fitZoom, cy.minZoom(), cy.maxZoom());
      }
    }

    cy.zoom(zoom);
    cy.center(elements);
    scheduleViewportThumbs();
  }

  async function persistLayoutPositions() {
    const cy = state.cy;
    const map = state.map;
    if (!cy || !map) return;
    const positions = [];
    for (const node of map.nodes) {
      if (positions.length >= MAX_POSITION_SAVES) break;
      const el = cy.getElementById(node.id);
      if (el.empty()) continue;
      const pos = el.position();
      positions.push({ nodeId: node.id, x: round2(pos.x), y: round2(pos.y) });
    }
    if (positions.length === 0) return;
    try {
      const res = await state.options.api.fetch("/maps/" + enc(state.mapId) + "/positions", {
        method: "PATCH",
        body: JSON.stringify({ positions, expectedRevision: state.revision }),
      });
      if (res && res.data && typeof res.data.revision === "number") state.revision = res.data.revision;
      for (const entry of positions) state.savedPositions.set(entry.nodeId, { x: entry.x, y: entry.y });
    } catch {
      // 自动布局的坐标没能落盘不打断使用：内存里已经是布局后的位置，
      // 下次打开会重新布局（地图文件仍是权威）。
    }
  }

  function round2(value) {
    return Math.round(Number(value) * 100) / 100;
  }

  // ==========================================================================
  // 缩略图调度
  // ==========================================================================

  function scheduleViewportThumbs() {
    if (state.viewportTimer) clearTimeout(state.viewportTimer);
    state.viewportTimer = setTimeout(() => {
      state.viewportTimer = null;
      void renderVisibleThumbs();
    }, VIEWPORT_DEBOUNCE_MS);
  }

  function thumbnailsAvailable() {
    return typeof window.echarts !== "undefined" && window.echarts && typeof window.echarts.init === "function";
  }

  /**
   * 缩略图要用 ECharts，但 ECharts 是 app.js 按需加载的 vendor（不在 index.html 里）。
   * 由 Mount 注入的 ensureEcharts 负责加载（内部走既有的 loadVendorScript），
   * 这里只做「等待 + 一次性」：加载失败就永久退化，不反复重试拖慢画布。
   */
  let echartsPending = null;
  let echartsFailed = false;

  function ensureEcharts() {
    if (thumbnailsAvailable()) return Promise.resolve(true);
    if (echartsFailed) return Promise.resolve(false);
    if (echartsPending) return echartsPending;
    const loader = state.options && state.options.ensureEcharts;
    if (typeof loader !== "function") {
      echartsFailed = true;
      return Promise.resolve(false);
    }
    echartsPending = Promise.resolve()
      .then(() => loader())
      .then(() => thumbnailsAvailable())
      .catch(() => false)
      .then((ok) => {
        echartsPending = null;
        if (!ok) echartsFailed = true;
        return ok;
      });
    return echartsPending;
  }

  function ensurePool() {
    if (state.pool) return state.pool;
    if (!thumbnailsAvailable()) return null;
    if (!state.thumbRoot) {
      state.thumbRoot = document.createElement("div");
      state.thumbRoot.className = "map-thumb-root";
      document.body.appendChild(state.thumbRoot);
    }
    state.pool = new ThumbPool(MAX_POOL, state.thumbRoot);
    return state.pool;
  }

  function isThumbWorthy(node) {
    if (!node || node.empty() || node.isParent() || node.hasClass("group")) return false;
    if (!node.visible()) return false;
    const meta = state.nodes.get(node.id());
    if (!meta || !meta.visual) return false;
    const visual = meta.visual;
    if (visual.kind !== "chart") return false;
    if (THUMB_CHART_TYPES.indexOf(visual.chartType) === -1) return false;
    if (!Array.isArray(visual.rows) || visual.rows.length === 0) return false;
    const box = node.renderedBoundingBox({ includeLabels: false, includeOverlays: false });
    const width = state.cy.width();
    const height = state.cy.height();
    return box.x2 > 0 && box.x1 < width && box.y2 > 0 && box.y1 < height;
  }

  function thumbCacheGet(key) {
    if (!state.thumbCache.has(key)) return undefined;
    // 触碰即刷新 LRU 顺序
    const value = state.thumbCache.get(key);
    state.thumbCache.delete(key);
    state.thumbCache.set(key, value);
    return value;
  }

  function thumbCacheSet(key, value) {
    state.thumbCache.set(key, value);
    while (state.thumbCache.size > THUMB_CACHE_LIMIT) {
      const oldest = state.thumbCache.keys().next().value;
      state.thumbCache.delete(oldest);
    }
  }

  async function renderVisibleThumbs() {
    const cy = state.cy;
    if (!cy || !state.map) return 0;
    if (cy.zoom() < ZOOM_THUMB_THRESHOLD) return 0;
    if (!thumbnailsAvailable()) {
      // 首次进地图时 ECharts 可能还没加载完：等一次，失败就永久退化为文字
      const ok = await ensureEcharts();
      if (!ok) return 0;
    }
    const token = state.loadToken;
    const targets = cy.nodes().filter((node) => isThumbWorthy(node) && !state.thumbApplied.has(node.id()));
    if (targets.length === 0) return 0;
    const pool = ensurePool();
    if (!pool) return 0;

    let rendered = 0;
    for (const node of targets) {
      if (token !== state.loadToken) break;
      const meta = state.nodes.get(node.id());
      if (!meta) continue;
      const key = node.id() + "|" + (meta.visual.capturedAt || "");
      if (state.thumbFailed.has(key)) continue;
      let url = thumbCacheGet(key);
      if (!url) {
        try {
          url = await pool.render(meta.visual);
        } catch {
          // 单张渲染失败 → 退化为 KPI/文字，不阻塞画布
          state.thumbFailed.add(key);
          continue;
        }
        if (!url) {
          state.thumbFailed.add(key);
          continue;
        }
        thumbCacheSet(key, url);
      }
      if (token !== state.loadToken) break;
      const el = cy.getElementById(meta.id);
      if (el.empty()) continue;
      el.data("thumb", url);
      el.removeClass("nothumb");
      state.thumbApplied.add(meta.id);
      rendered += 1;
    }
    return rendered;
  }

  // ==========================================================================
  // 分组折叠 / 展开（MP-0 坐标簿方案：折叠 = 记绝对坐标 → 移出父节点并隐藏；
  // 展开 = 按父节点位移补偿。200 节点实测 5ms、漂移 0px）
  // ==========================================================================

  function collapsedLabel(groupId) {
    const book = state.groupBook.get(groupId);
    const title = (book && book.title) || "";
    const count = book && Array.isArray(book.saved) ? book.saved.length : 0;
    return "▸ " + title + " (" + count + ")";
  }

  function collapseGroup(groupId, silent) {
    const cy = state.cy;
    if (!cy) return false;
    if (state.groupBook.has(groupId) && state.groupBook.get(groupId).collapsed) return false;
    const parent = cy.getElementById(groupId);
    if (parent.empty()) return false;
    const children = parent.children();
    if (children.length === 0) return false;

    const saved = [];
    children.forEach((child) => {
      saved.push({ id: child.id(), x: child.position("x"), y: child.position("y") });
    });
    const title = parent.data("title") || parent.data("label") || "";
    state.groupBook.set(groupId, {
      collapsed: true,
      saved,
      parentPos: { x: parent.position("x"), y: parent.position("y") },
      title,
    });

    cy.batch(() => {
      children.forEach((child) => {
        child.style("display", "none");
        child.move({ parent: null });
      });
      parent.data("label", collapsedLabel(groupId));
      parent.addClass("collapsed-group");
    });
    if (!silent) notify("已折叠分组「" + title + "」", "info", 1800);
    scheduleViewportThumbs();
    return true;
  }

  function expandGroup(groupId, silent) {
    const cy = state.cy;
    if (!cy) return false;
    const book = state.groupBook.get(groupId);
    if (!book || !book.collapsed) return false;
    const parent = cy.getElementById(groupId);
    if (parent.empty()) return false;
    const delta = {
      x: parent.position("x") - book.parentPos.x,
      y: parent.position("y") - book.parentPos.y,
    };
    cy.batch(() => {
      for (const entry of book.saved) {
        const child = cy.getElementById(entry.id);
        if (child.empty()) continue;
        child.style("display", "element");
        child.move({ parent: groupId });
        child.position({ x: entry.x + delta.x, y: entry.y + delta.y });
      }
      parent.removeClass("collapsed-group");
      parent.data("label", book.title);
    });
    state.groupBook.set(groupId, { ...book, collapsed: false });
    if (!silent) notify("已展开分组「" + book.title + "」", "info", 1800);
    scheduleViewportThumbs();
    return true;
  }

  function toggleGroup(groupId) {
    const book = state.groupBook.get(groupId);
    if (book && book.collapsed) expandGroup(groupId, false);
    else collapseGroup(groupId, false);
  }

  /** 全部分组折叠 / 展开；返回 { action, count } 供顶栏提示 */
  function toggleAllGroups() {
    const cy = state.cy;
    if (!cy) return { action: "none", count: 0 };
    const groups = cy.nodes(".group");
    if (groups.length === 0) return { action: "none", count: 0 };
    const anyOpen = groups.some((group) => {
      const book = state.groupBook.get(group.id());
      return !book || !book.collapsed;
    });
    let count = 0;
    groups.forEach((group) => {
      if (anyOpen) {
        if (collapseGroup(group.id(), true)) count += 1;
      } else if (expandGroup(group.id(), true)) {
        count += 1;
      }
    });
    return { action: anyOpen ? "collapse" : "expand", count };
  }

  // ==========================================================================
  // 拖动保存
  // ==========================================================================

  async function persistPositions(ids) {
    const cy = state.cy;
    if (!cy || !state.mapId) return;
    const changes = [];
    for (const id of ids) {
      if (changes.length >= MAX_POSITION_SAVES) break;
      const el = cy.getElementById(id);
      if (el.empty() || el.hasClass("group")) continue;
      const pos = el.position();
      const last = state.savedPositions.get(id);
      if (last && Math.abs(last.x - pos.x) < 0.5 && Math.abs(last.y - pos.y) < 0.5) continue;
      changes.push({ nodeId: id, x: round2(pos.x), y: round2(pos.y), prev: last || null });
    }
    if (changes.length === 0) return;

    try {
      const res = await state.options.api.fetch("/maps/" + enc(state.mapId) + "/positions", {
        method: "PATCH",
        body: JSON.stringify({
          positions: changes.map((entry) => ({ nodeId: entry.nodeId, x: entry.x, y: entry.y })),
          expectedRevision: state.revision,
        }),
      });
      if (res && res.data && typeof res.data.revision === "number") state.revision = res.data.revision;
      for (const entry of changes) state.savedPositions.set(entry.nodeId, { x: entry.x, y: entry.y });
    } catch (err) {
      // 保存失败回滚到上次确认的位置，避免界面显示的位置与文件不一致
      for (const entry of changes) {
        const el = cy.getElementById(entry.nodeId);
        if (el.empty()) continue;
        if (entry.prev) el.position(entry.prev);
        else el.position({ x: 0, y: 0 });
      }
      const message = err && err.code === "MAP_REVISION_CONFLICT"
        ? "地图已在别处修改，请点击「刷新」后重试"
        : "坐标保存失败，已回滚：" + errText(err);
      notify(message, "error", 5000);
    }
  }

  // ==========================================================================
  // 悬停提示
  // ==========================================================================

  function showTip(event) {
    const node = event.target;
    if (!node || node.hasClass("group")) return;
    const meta = state.nodes.get(node.id());
    const tip = state.tip;
    if (!meta || !tip) return;
    const visual = meta.visual;
    const visualText = visual
      ? (visual.chartType || visual.kind) + " · " + (Array.isArray(visual.rows) ? visual.rows.length : 0) + " 行 · " + (visual.source || "")
      : "无图表快照";
    const checks = meta.card && Array.isArray(meta.card.checks) ? meta.card.checks : [];
    tip.innerHTML =
      '<div class="map-tip-title">' + esc(meta.title) + "</div>" +
      (meta.question ? '<div class="map-tip-line">' + esc(meta.question) + "</div>" : "") +
      '<div class="map-tip-line">钉入：' + esc(fmtDate(meta.pinnedAt)) + "</div>" +
      '<div class="map-tip-line">口径：' + esc((meta.card && meta.card.caliber && meta.card.caliber.name) || CALIBER_LABEL[caliberKind(meta)] || "") + "</div>" +
      '<div class="map-tip-line">检查：' + esc(checks.length + " 项 · " + checksStatus(meta.card)) + "</div>" +
      '<div class="map-tip-line">图表：' + esc(visualText + (visual && visual.stale ? " · 已变化" : "")) + "</div>";
    tip.hidden = false;
    const pos = event.renderedPosition || node.renderedPosition();
    const width = state.container ? state.container.clientWidth : 0;
    const height = state.container ? state.container.clientHeight : 0;
    tip.style.left = Math.min(Math.max(8, width - 280), pos.x + 16) + "px";
    tip.style.top = Math.min(Math.max(8, height - 190), pos.y + 16) + "px";
  }

  function hideTip() {
    if (state.tip) state.tip.hidden = true;
  }

  function edgeHoverLabel(edge) {
    const kind = edge.data("kind");
    const basis = edge.data("basis") || EDGE_KIND_BASIS_FALLBACK[kind] || "";
    const note = edge.data("labelText");
    const text = EDGE_KIND_LABEL[kind] ? EDGE_KIND_LABEL[kind] + "：" + (note || basis) : String(note || basis);
    // 同一对节点有多条边时，悬浮把全部类型列出来（spec §6.3「悬浮展开」）
    const kinds = edge.data("pairKinds");
    if (Array.isArray(kinds) && kinds.length > 1) {
      const names = kinds.map((item) => EDGE_KIND_LABEL[item] || item).join(" / ");
      return text + "\n（同对 " + kinds.length + " 条： " + names + "）";
    }
    return text;
  }

  /** 建议边悬浮文案：把依据 + 分数摆在最长的一行里 */
  function suggestHoverLabel(edge) {
    const basisText = String(edge.data("basisText") || edge.data("label") || "");
    const score = Number(edge.data("score")) || 0;
    return (basisText ? "建议：" + basisText : "建议关系") + (score > 0 ? "\n评分 " + score + "（点一下可确认）" : "");
  }

  // ==========================================================================
  // MP-5：边的规则（显式连线 / 建议边 / 环与去重 / 同对多边折叠）
  // ==========================================================================

  /**
   * 同一对节点的多条边折叠成一条代表边（纯函数，静态测试钉住）。
   *
   * - 按 `(from, to)` 分组；方向不同视为两组（DAG 里 A→B 与 B→A 本就不同）；
   * - 代表边取优先级最高的 kind：derived > compares > cross > related；
   *   同 kind 取先出现的那条（地图文件里的顺序即创建顺序）；
   * - 返回顺序按“首次出现”稳定，保证同一份地图渲染出的边顺序一致。
   */
  function groupEdgesByPair(edges) {
    const order = [];
    const groups = new Map();
    for (const edge of edges || []) {
      if (!edge || typeof edge.from !== "string" || typeof edge.to !== "string") continue;
      const key = edge.from + ":" + edge.to;
      let entry = groups.get(key);
      if (!entry) {
        entry = { from: edge.from, to: edge.to, edges: [], representative: edge };
        groups.set(key, entry);
        order.push(key);
      }
      entry.edges.push(edge);
      if (edgeRank(edge.kind) < edgeRank(entry.representative.kind)) entry.representative = edge;
    }
    return order.map((key) => groups.get(key));
  }

  /** kind 的优先级序号：越小越优先 */
  function edgeRank(kind) {
    const index = EDGE_KIND_PRIORITY.indexOf(kind);
    return index === -1 ? EDGE_KIND_PRIORITY.length : index;
  }

  /** 清掉画布上全部建议边（只删 suggest: 前缀，真实边是 edge-...，不会误伤） */
  function removeSuggestedEdges() {
    const cy = state.cy;
    if (!cy) return 0;
    const stale = cy.edges().filter((edge) => edge.id().indexOf("suggest:") === 0);
    stale.forEach((edge) => edge.remove());
    return stale.length;
  }

  /** 当前画布上有几条建议边（静态测试 / 左栏用） */
  function suggestedEdgeCount() {
    const cy = state.cy;
    if (!cy) return 0;
    return cy.edges().filter((edge) => edge.id().indexOf("suggest:") === 0).length;
  }

  /** 建议边的元素 id：`suggest:<from>:<to>` */
  function suggestElementId(from, to) {
    return "suggest:" + from + ":" + to;
  }

  function suggestionKey(from, to) {
    return from + ":" + to;
  }

  /** 这一对节点之间是否已经有真实边（任意 kind）；有就不再画建议虚线 */
  function hasRealEdgeBetween(from, to) {
    const map = state.map;
    if (!map) return false;
    return (map.edges || []).some(
      (edge) => (edge.from === from && edge.to === to) || (edge.from === to && edge.to === from),
    );
  }

  /**
   * 把一组建议画成虚线边。
   *
   * 失败不能让画布看不出来（spec §5.7）：这里不 throw，逐条跳过。
   * 只接受两端都在图上、且未被本会话忽略的建议。
   */
  function renderSuggestions(list) {
    const cy = state.cy;
    if (!cy || !state.map) return 0;
    removeSuggestedEdges();
    const suggestions = Array.isArray(list) ? list : [];
    state.suggestions = suggestions;
    if (!state.showSuggestions) return 0;

    let drawn = 0;
    for (const item of suggestions) {
      try {
        if (!item || typeof item.from !== "string" || typeof item.to !== "string") continue;
        if (state.dismissedSuggestions.has(suggestionKey(item.from, item.to))) continue;
        // 已经落盘的关系不再提示（后端建议只算相似度，不管「已经连过」）
        if (hasRealEdgeBetween(item.from, item.to)) continue;
        if (cy.getElementById(item.from).empty() || cy.getElementById(item.to).empty()) continue;
        const id = suggestElementId(item.from, item.to);
        if (cy.getElementById(id).nonempty()) continue;
        const basisText = Array.isArray(item.basis) ? item.basis.join("、") : String(item.basis || "");
        cy.add({
          group: "edges",
          data: {
            id,
            source: item.from,
            target: item.to,
            kind: "related",
            label: item.label || basisText,
            basisText,
            score: typeof item.score === "number" ? item.score : 0,
            from: item.from,
            to: item.to,
            suggest: true,
          },
          classes: "suggested",
        });
        drawn += 1;
      } catch {
        // 单条建议画不出来不影响其它建议与画布本身
      }
    }
    return drawn;
  }

  /**
   * 选中变化时刷新建议边（spec §6.2：只为选中的节点算，避免一次算全图）。
   * 没有选中 → 只清掉旧虚线，不发请求。
   */
  async function refreshSuggestionsForSelection() {
    const cy = state.cy;
    if (!cy) return;
    const token = ++state.suggestToken;
    const selected = selectedNodeIds();
    const nodeId = selected.length === 1 ? selected[0] : "";
    if (!state.showSuggestions || !nodeId || !state.mapId) {
      removeSuggestedEdges();
      hideSuggestBar();
      return;
    }

    // 缓存命中（钉入响应里的建议或上一次 GET 的结果）就不再请求
    if (state.suggestionCache.has(nodeId)) {
      renderSuggestions(state.suggestionCache.get(nodeId));
      return;
    }

    let suggestions = [];
    try {
      const res = await state.options.api.fetch(
        "/maps/" + enc(state.mapId) + "/nodes/" + enc(nodeId) + "/suggestions",
      );
      if (token !== state.suggestToken) return;
      suggestions = res && res.data && Array.isArray(res.data.suggestions) ? res.data.suggestions : [];
    } catch {
      // 建议边拉不到不算错误：不阻塞画布（spec §5.7）
      if (token !== state.suggestToken) return;
      removeSuggestedEdges();
      return;
    }
    state.suggestionCache.set(nodeId, suggestions);
    if (token !== state.suggestToken) return;
    renderSuggestions(suggestions);
    rebuildSuggestionCounts();
  }

  /**
   * 钉入新节点后，响应里已经带了建议边：直接画，不再请求（spec §5.5）。
   *
   * 做法：把候选塞进缓存并按 nodeId 选中它——select 事件会走
   * refreshSuggestionsForSelection，命中缓存就渲染，不发 GET。
   * 建议边方向固定「旧 → 新」，所以钉入的节点总是候选的一端。
   */
  function adoptSuggestionsFromPin(nodeId, suggestions) {
    if (!nodeId || !Array.isArray(suggestions)) return;
    state.suggestionCache.set(nodeId, suggestions);
    rebuildSuggestionCounts();
    if (!state.showSuggestions) return;
    const cy = state.cy;
    if (!cy) return;
    const el = cy.getElementById(nodeId);
    if (el.empty() || el.hasClass("group")) return;
    // 选中会触发 select → refreshSuggestionsForSelection（缓存命中，无请求）
    cy.$(":selected").unselect();
    el.select();
    renderDetail(nodeId);
    updateSideActive(nodeId);
  }

  /** 左栏「· 建议 N」：节点 → 参与的建议数 */
  function noteSuggestionCount(nodeId, otherId) {
    const key = String(nodeId);
    const current = state.suggestionCounts.get(key);
    const seen = current ? current.seen : new Set();
    if (otherId) seen.add(String(otherId));
    state.suggestionCounts.set(key, { count: seen.size, seen });
  }

  /**
   * 从会话缓存里重算左栏「· 建议 N」计数：
   * 只算还没确认（无真实边）、也没被忽略的候选。
   */
  function rebuildSuggestionCounts() {
    state.suggestionCounts.clear();
    for (const list of state.suggestionCache.values()) {
      for (const item of list || []) {
        if (!item || !item.from || !item.to) continue;
        if (state.dismissedSuggestions.has(suggestionKey(item.from, item.to))) continue;
        if (hasRealEdgeBetween(item.from, item.to)) continue;
        noteSuggestionCount(item.from, item.to);
        noteSuggestionCount(item.to, item.from);
      }
    }
    refreshSideCounts();
  }

  /** 左栏由 app.js 渲染；这里只把计数回调出去，MapModule 读它决定是否加标记 */
  function refreshSideCounts() {
    const options = state.options;
    if (!options || typeof options.onSuggestionCounts !== "function") return;
    const snapshot = {};
    for (const [key, entry] of state.suggestionCounts.entries()) snapshot[key] = entry.count;
    try {
      options.onSuggestionCounts(snapshot);
    } catch {
      /* 左栏刷新失败不影响画布 */
    }
  }

  // --------------------------------------------------------------------------
  // 建议浮条：确认 / 忽略
  // --------------------------------------------------------------------------

  function createSuggestBar(host) {
    const wrap = host.parentNode;
    if (!wrap) return null;
    const bar = document.createElement("div");
    bar.className = "map-suggest-bar";
    bar.hidden = true;
    wrap.appendChild(bar);
    bar.addEventListener("click", (event) => {
      const btn = event.target.closest("[data-map-suggest]");
      if (!btn) return;
      const action = btn.getAttribute("data-map-suggest");
      if (action === "accept") void acceptSuggestion();
      else if (action === "dismiss") dismissSuggestion();
      else if (action === "close") hideSuggestBar();
    });
    return bar;
  }

  function showSuggestBar(edge, renderedPosition) {
    const bar = state.suggestBar;
    if (!bar) return;
    const from = edge.data("from") || edge.data("source");
    const to = edge.data("to") || edge.data("target");
    // 用 basisText 而不是 label：label 在悬浮时会被换成整段提示文案
    const label = String(edge.data("basisText") || edge.data("label") || "");
    const score = Number(edge.data("score")) || 0;
    state.suggestionBar = { from, to, label, score, edgeId: edge.id() };
    bar.innerHTML =
      '<div class="map-suggest-head">' +
      '<span class="map-suggest-label">' + esc(label || "建议关系") + "</span>" +
      '<span class="map-suggest-score">' + esc(score > 0 ? "评分 " + score : "") + "</span>" +
      "</div>" +
      '<div class="map-suggest-actions">' +
      '<button type="button" class="btn btn-sm btn-primary" data-map-suggest="accept">建立关系</button>' +
      '<button type="button" class="btn btn-sm" data-map-suggest="dismiss">忽略</button>' +
      '<button type="button" class="btn btn-sm btn-ghost" data-map-suggest="close" aria-label="关闭">×</button>' +
      "</div>";
    bar.hidden = false;
    const pos = renderedPosition || edge.renderedMidpoint();
    const width = state.container ? state.container.clientWidth : 0;
    const height = state.container ? state.container.clientHeight : 0;
    bar.style.left = Math.min(Math.max(8, width - 300), pos.x + 12) + "px";
    bar.style.top = Math.min(Math.max(8, height - 90), pos.y + 12) + "px";
  }

  function hideSuggestBar() {
    state.suggestionBar = null;
    if (state.suggestBar) {
      state.suggestBar.hidden = true;
      state.suggestBar.innerHTML = "";
    }
  }

  /** 建议边落盘：POST /edges，kind 固定 related，origin=user，basis 用建议理由 */
  async function acceptSuggestion() {
    const pending = state.suggestionBar;
    if (!pending || !state.mapId) return;
    const { from, to, label } = pending;
    try {
      await state.options.api.fetch("/maps/" + enc(state.mapId) + "/edges?expectedRevision=" + state.revision, {
        method: "POST",
        body: JSON.stringify({
          from,
          to,
          kind: "related",
          origin: "user",
          basis: label || EDGE_KIND_BASIS_FALLBACK.related,
        }),
      });
    } catch (err) {
      if (err && err.code === "EDGE_CYCLE") {
        notify("这两步会形成循环，不能连", "warning", 5000);
        return;
      }
      // 重复边（EDGE_INVALID / 已存在）：幂等，按成功处理，继续刷新
      if (!(err && err.code === "EDGE_INVALID")) {
        notify("建立关系失败：" + errText(err), "error", 5000);
        return;
      }
    }
    hideSuggestBar();
    notify("已建立关系", "success", 2000);
    await reloadMapKeepingView();
  }

  /** 忽略：只记进本会话 Set，不发请求、不落盘（spec §6.2） */
  function dismissSuggestion() {
    const pending = state.suggestionBar;
    if (!pending) return;
    state.dismissedSuggestions.add(suggestionKey(pending.from, pending.to));
    // 缓存里也去掉这一条，避免重新选中时又画回来
    for (const [nodeId, list] of state.suggestionCache.entries()) {
      state.suggestionCache.set(
        nodeId,
        (list || []).filter((item) => suggestionKey(item.from, item.to) !== suggestionKey(pending.from, pending.to)),
      );
    }
    hideSuggestBar();
    renderSuggestions(state.suggestions);
    rebuildSuggestionCounts();
    notify("已忽略（本次会话不再提示）", "info", 2200);
  }

  // --------------------------------------------------------------------------
  // 手动画边：恰好两个节点
  // --------------------------------------------------------------------------

  /** 当前可用于「连线」的节点：恰好 2 个非分组节点；返回 [旧, 新]（按 pinnedAt） */
  function connectPair() {
    const ids = selectedNodeIds();
    if (ids.length !== 2) return null;
    const a = state.nodes.get(ids[0]);
    const b = state.nodes.get(ids[1]);
    if (!a || !b) return null;
    // 方向固定「钉入早的 → 钉入晚的」，与建议边一致；DAG 只允许这个方向
    const aPinned = String(a.pinnedAt || "");
    const bPinned = String(b.pinnedAt || "");
    const olderFirst = aPinned < bPinned || (aPinned === bPinned && a.id < b.id);
    return olderFirst ? { from: a, to: b } : { from: b, to: a };
  }

  async function createManualEdge(fromId, toId, kind, basis) {
    const body = {
      from: fromId,
      to: toId,
      kind,
      origin: "user",
      basis: basis || EDGE_KIND_BASIS_FALLBACK[kind] || "",
    };
    // 用户填了备注就同时落 label（详情里「备注」读的是 label）；没填就不带这个字段
    if (basis) body.label = basis;
    try {
      await state.options.api.fetch("/maps/" + enc(state.mapId) + "/edges?expectedRevision=" + state.revision, {
        method: "POST",
        body: JSON.stringify(body),
      });
      notify("已连接两个节点", "success", 2200);
      await reloadMapKeepingView();
    } catch (err) {
      if (err && err.code === "EDGE_CYCLE") {
        notify("这两步会形成循环，不能连", "warning", 5000);
        return;
      }
      if (err && err.code === "EDGE_INVALID") {
        // 幂等：重复边不必报错，刷新一次让真实边出现即可
        notify("这两个节点已经有同类型关系了", "info", 2600);
        await reloadMapKeepingView();
        return;
      }
      notify("连线失败：" + errText(err), "error", 5000);
    }
  }

  // --------------------------------------------------------------------------
  // 真实边的编辑 / 删除
  // --------------------------------------------------------------------------

  async function patchEdge(edgeId, patch) {
    try {
      const res = await state.options.api.fetch(
        "/maps/" + enc(state.mapId) + "/edges/" + enc(edgeId) + "?expectedRevision=" + state.revision,
        { method: "PATCH", body: JSON.stringify(patch) },
      );
      if (res && res.data && typeof res.data.revision === "number") state.revision = res.data.revision;
      return { ok: true };
    } catch (err) {
      return { ok: false, err };
    }
  }

  async function saveEdgeKind(edgeId, kind) {
    const map = state.map;
    const original = map ? (map.edges || []).find((edge) => edge.id === edgeId) : null;
    if (!original || original.kind === kind) return;
    const result = await patchEdge(edgeId, { kind });
    if (result.ok) {
      original.kind = kind;
      notify("已改为「" + (EDGE_KIND_LABEL[kind] || kind) + "」", "success", 2000);
      await reloadMapKeepingView();
      return;
    }
    // 失败：把下拉框退回原值（spec §6.3 环 / 重复要说人话）
    const select = document.querySelector('#map-detail select[data-map-edge-kind]');
    if (select) select.value = original.kind;
    const err = result.err;
    if (err && err.code === "EDGE_CYCLE") {
      notify("改成这个类型会形成循环，已恢复原类型", "warning", 5000);
    } else if (err && err.code === "EDGE_INVALID") {
      notify("这两个节点已经有同类型关系了，已恢复原类型", "warning", 5000);
    } else {
      notify("修改关系类型失败，已恢复原类型：" + errText(err), "error", 5000);
    }
  }

  async function saveEdgeNote(edgeId, value) {
    const map = state.map;
    const edge = map ? (map.edges || []).find((item) => item.id === edgeId) : null;
    if (!edge) return;
    const text = String(value || "");
    if (text === (edge.label || "")) return;
    const result = await patchEdge(edgeId, { label: text });
    if (!result.ok) {
      notify("保存备注失败：" + errText(result.err), "error", 5000);
      return;
    }
    if (text.trim()) edge.label = text;
    else delete edge.label;
    notify("已保存关系备注", "success", 1800);
    await reloadMapKeepingView();
  }

  async function deleteEdge(edgeId) {
    try {
      const res = await state.options.api.fetch(
        "/maps/" + enc(state.mapId) + "/edges/" + enc(edgeId) + "?expectedRevision=" + state.revision,
        { method: "DELETE" },
      );
      if (res && res.data && typeof res.data.revision === "number") state.revision = res.data.revision;
    } catch (err) {
      notify("删除关系失败：" + errText(err), "error", 5000);
      return;
    }
    notify("已删除关系", "success", 2000);
    // 保留 selectedEdgeId 交给 reloadMapKeepingView：它发现边已不在图上，会清空选中并重绘空态
    await reloadMapKeepingView();
  }

  /** 删除关系的二次确认：复用 armDelete 的「上膛」模式 */
  function armDeleteEdge(button, edgeId) {
    if (!button) return;
    if (button.dataset.armed === "1") {
      state.armedEdgeDelete = null;
      button.dataset.armed = "0";
      button.textContent = "删除关系";
      button.classList.remove("btn-danger");
      void deleteEdge(edgeId);
      return;
    }
    button.dataset.armed = "1";
    button.textContent = "确认删除";
    button.classList.add("btn-danger");
    // 上膛状态记进内存：备注失焦保存会重渲染详情面板，不记住就会「点了一次确认又变回删除」
    state.armedEdgeDelete = { edgeId, at: Date.now() };
    setTimeout(() => {
      if (state.armedEdgeDelete && state.armedEdgeDelete.edgeId === edgeId) state.armedEdgeDelete = null;
      if (!button.isConnected) return;
      button.dataset.armed = "0";
      button.textContent = "删除关系";
      button.classList.remove("btn-danger");
    }, CONFIRM_WINDOW_MS);
  }

  /**
   * 地图重载但保住当前选中与聚焦：边操作后不必让用户重新找节点。
   * loadMap 会清理虚线、建议缓存等会话内状态；preserveSession 让它只刷新数据。
   */
  async function reloadMapKeepingView() {
    const keepId = state.detailNodeId || (selectedNodeIds()[0] || "");
    // 边详情也要保住：改类型 / 改备注后重建画布会把选中态清空，用户正看着的边不该突然消失
    const keepEdgeId = state.selectedEdgeId;
    await loadMap(state.mapId, { preserveSession: true });
    if (keepId) {
      const cy = state.cy;
      const el = cy ? cy.getElementById(keepId) : null;
      if (el && el.nonempty()) {
        el.select();
        renderDetail(keepId);
        updateSideActive(keepId);
      }
    }
    if (keepEdgeId) {
      const cy = state.cy;
      const edgeEl = cy ? cy.getElementById(keepEdgeId) : null;
      // 边可能刚被删掉（删除路径也会走到这里）：此时详情面板要回到空态，不能留着旧边的 HTML
      if (edgeEl && edgeEl.nonempty() && !edgeEl.hasClass("suggested")) {
        edgeEl.select();
      } else {
        state.selectedEdgeId = "";
        if (!keepId) renderDetail("");
      }
    }
    if (state.showSuggestions && keepId) {
      await refreshSuggestionsForSelection();
    }
  }

  // --------------------------------------------------------------------------
  // 图例
  // --------------------------------------------------------------------------

  const LEGEND_ITEMS = [
    { kind: "derived", line: "solid", label: "派生" },
    { kind: "compares", line: "solid", label: "对比" },
    { kind: "cross", line: "solid", label: "交叉" },
    { kind: "related", line: "solid", label: "相关" },
    { kind: "suggested", line: "dashed", label: "建议" },
  ];

  function createLegend(host) {
    const wrap = host.parentNode;
    if (!wrap) return null;
    const legend = document.createElement("div");
    legend.className = "map-legend";
    legend.innerHTML =
      '<button type="button" class="map-legend-toggle" data-map-legend="toggle" aria-expanded="false">图例</button>' +
      '<div class="map-legend-body" hidden>' +
      LEGEND_ITEMS.map(
        (item) =>
          '<span class="map-legend-item">' +
          '<span class="map-legend-line kind-' + esc(item.kind) + " line-" + esc(item.line) + '"></span>' +
          esc(item.label) +
          "</span>",
      ).join("") +
      "</div>";
    wrap.appendChild(legend);
    legend.addEventListener("click", (event) => {
      const btn = event.target.closest("[data-map-legend]");
      if (!btn) return;
      const body = legend.querySelector(".map-legend-body");
      if (!body) return;
      const open = body.hidden;
      body.hidden = !open;
      btn.setAttribute("aria-expanded", open ? "true" : "false");
    });
    return legend;
  }

  // ==========================================================================
  // 推理路径（spec §7.1：聚焦态下「从根到该节点」的拓扑序列）
  //
  // 纯客户端、只读 state.map：不写数据、不碰后端。
  // 多路径时只取最长的一条（步骤最多），其余只报数量——全列会刷屏。
  // 理论上是 DAG（store 拒绝成环），但旧数据 / 手改文件可能带环，这里兜底降级。
  // ==========================================================================

  /** 节点 id → 入边列表（每次调用现算；地图 ≤200 节点，不值得缓存一致性成本） */
  function incomingEdgesOf(map, nodeId) {
    const known = new Set(map.nodes.map((node) => node.id));
    return (map.edges || []).filter((edge) => edge.to === nodeId && known.has(edge.from));
  }

  function outgoingEdgesOf(map, nodeId) {
    const known = new Set(map.nodes.map((node) => node.id));
    return (map.edges || []).filter((edge) => edge.from === nodeId && known.has(edge.to));
  }

  /**
   * 从根到 targetId 的推理路径（纯函数：只读传入的 map，不碰 state / DOM / 后端）。
   *
   * 返回结构：
   * - `{ kind: "noAncestor" }`                   ：本身就是根
   * - `{ kind: "cycle", ancestors }`               ：祖先里有环，降级按 pinnedAt 列祖先
   * - `{ kind: "ok", path, shorterCount, capped }`：path = [{ nodeId, via }]，via 是「进入该节点的边」
   *
   * 算法：对 target 的祖先子图做 DFS 枚举所有根→target 路径，取最长者。
   * 路径数超过 PATH_COUNT_CAP 就停止枚举并标 capped（只影响「另有 N 条」的精度）。
   * 独立成纯函数是为了能在 node 里直接测（画布本身不引入 jsdom）。
   */
  function reasonPath(map, targetId) {
    if (!map) return { kind: "noAncestor" };
    const byId = new Map(map.nodes.map((node) => [node.id, node]));
    if (!byId.has(targetId)) return { kind: "noAncestor" };

    // 是否根本没有上游（根节点）：先看一步，省掉后面的枚举
    if (incomingEdgesOf(map, targetId).length === 0) return { kind: "noAncestor" };

    // 全部祖先（向上可达），环时降级列表要用
    const allAncestors = () => {
      const seen = new Set([targetId]);
      const stack = [targetId];
      while (stack.length > 0) {
        const current = stack.pop();
        for (const edge of incomingEdgesOf(map, current)) {
          if (seen.has(edge.from)) continue;
          seen.add(edge.from);
          stack.push(edge.from);
        }
      }
      seen.delete(targetId);
      return [...seen].sort((a, b) => byPinned(byId.get(a) || {}, byId.get(b) || {}));
    };

    // DFS 枚举根→target 的所有路径（节点序列天然带边：nodes[i] → nodes[i+1]）。
    // onStack 是当前回溯链上的节点，只用于判环——钻石结构（两支汇合）不是环。
    const paths = [];
    let capped = false;
    let cycle = false;
    const onStack = new Set([targetId]);
    const walk = (nodeId, chainNodes) => {
      if (capped || cycle) return;
      const incoming = incomingEdgesOf(map, nodeId);
      if (incoming.length === 0) {
        paths.push(chainNodes.slice());
        if (paths.length >= PATH_COUNT_CAP) capped = true;
        return;
      }
      for (const edge of incoming) {
        if (onStack.has(edge.from)) {
          cycle = true;
          return;
        }
        onStack.add(edge.from);
        chainNodes.unshift(edge.from);
        walk(edge.from, chainNodes);
        chainNodes.shift();
        onStack.delete(edge.from);
        if (capped || cycle) return;
      }
    };
    walk(targetId, [targetId]);

    if (cycle) return { kind: "cycle", ancestors: allAncestors() };
    if (paths.length === 0) return { kind: "noAncestor" };

    // 最长的一条；同长按节点 id 序列字典序取最小，保证确定性
    let best = paths[0];
    for (const candidate of paths) {
      if (candidate.length > best.length) best = candidate;
      else if (candidate.length === best.length && candidate.join(">") < best.join(">")) best = candidate;
    }

    // best 是 [root, ..., target]；via 是「进入该节点的边」
    const path = best.map((id, index) => {
      if (index === 0) return { nodeId: id, via: null };
      const via = incomingEdgesOf(map, id).find((edge) => edge.from === best[index - 1]) || null;
      return { nodeId: id, via };
    });
    return { kind: "ok", path, shorterCount: paths.length - 1, capped };
  }

  /** 聚焦态下的「推理路径」面板；非聚焦态返回空串（不占版面） */
  function renderReasonPath(nodeId) {
    if (!state.focusId || state.focusId !== nodeId) return "";
    const result = reasonPath(state.map, nodeId);
    const head = '<div class="map-path"><p class="map-path-title">推理路径</p>';

    if (result.kind === "noAncestor") {
      return head + '<p class="map-path-empty">这是起点节点，没有上游。</p></div>';
    }
    if (result.kind === "cycle") {
      const rows = result.ancestors
        .map((id) => state.nodes.get(id))
        .filter(Boolean)
        .map((node) => '<li class="map-path-row">' + esc(node.title) + "</li>")
        .join("");
      return (
        head +
        '<p class="map-path-warn">路径计算遇到环，已按钉入时间列出全部上游节点。</p>' +
        '<ol class="map-path-list">' + rows + "</ol>" +
        "</div>"
      );
    }

    const rows = result.path
      .map((step, index) => {
        const node = state.nodes.get(step.nodeId);
        const title = node ? node.title : step.nodeId;
        const hop = step.via
          ? '<span class="map-path-via">' +
            esc(EDGE_KIND_LABEL[step.via.kind] || step.via.kind) +
            "：" + esc(step.via.basis || step.via.label || EDGE_KIND_BASIS_FALLBACK[step.via.kind] || "") +
            "</span>"
          : "";
        const current = index === result.path.length - 1 ? " current" : "";
        return (
          '<li class="map-path-row' + current + '">' +
          '<button type="button" class="map-path-goto" data-map-goto="' + esc(step.nodeId) + '">' +
          esc(title) +
          "</button>" +
          hop +
          "</li>"
        );
      })
      .join("");
    const more = result.shorterCount > 0
      ? '<p class="map-path-note">另有 ' + (result.capped ? result.shorterCount + "+" : result.shorterCount) +
        " 条较短路径，这里只展示最长的一条。</p>"
      : "";
    return head + '<ol class="map-path-list">' + rows + "</ol>" + more + "</div>";
  }

  // ==========================================================================
  // 节点详情面板
  // ==========================================================================

  function renderDetail(nodeId) {
    const el = document.getElementById("map-detail");
    state.detailEl = el;
    if (!el) return;
    disposeDetailChart();
    state.detailNodeId = nodeId || "";

    // 选中的真实边优先展示（spec §5.6「关系」与 §6.3 编辑 / 删除）
    const edgeHtml = renderSelectedEdge();
    const connectHtml = renderConnectSection();

    if (!nodeId) {
      el.innerHTML =
        connectHtml +
        edgeHtml +
        '<div class="map-detail-empty">' +
        '<p class="empty-state-title">未选择节点</p>' +
        '<p class="empty-state-text">点画布里的节点看完整答案卡；也可在左栏用键盘上下选择。</p>' +
        "</div>";
      restoreArmedEdgeDelete();
      return;
    }
    const node = state.nodes.get(nodeId);
    if (!node) {
      el.innerHTML =
        connectHtml + edgeHtml +
        '<div class="map-detail-empty"><p class="empty-state-text">节点不存在或已被删除</p></div>';
      restoreArmedEdgeDelete();
      return;
    }

    const cardApi = window.AnswerCardView;
    const cardHtml = cardApi && typeof cardApi.render === "function"
      ? cardApi.render(node.card)
      : '<p class="empty-state">答案卡渲染器未加载</p>';

    const visual = node.visual;
    const sourceChip = visual && visual.source === "preview"
      ? '<span class="map-chip map-chip-preview">预览数据</span>'
      : visual && visual.source === "rerun" && visual.stale
        ? '<span class="map-chip map-chip-stale">已变化</span>'
        : visual
          ? '<span class="map-chip">' + esc(visual.source === "captured" ? "现场结果" : "重跑结果") + "</span>"
          : '<span class="map-chip">无图表快照</span>';

    const focusLabel = state.focusId === nodeId ? "退出聚焦" : "聚焦";

    el.innerHTML =
      connectHtml +
      edgeHtml +
      '<div class="map-detail-head">' +
      '<input class="inline-edit map-detail-title" data-map-node-title value="' + esc(node.title) + '" aria-label="节点标题">' +
      '<div class="map-detail-meta">' +
      "<span>钉入 " + esc(fmtDate(node.pinnedAt)) + "</span>" +
      '<span class="map-chip">' + esc(CALIBER_LABEL[caliberKind(node)] || caliberKind(node)) + "</span>" +
      sourceChip +
      "</div>" +
      '<div class="map-detail-actions">' +
      '<button type="button" class="btn btn-sm" data-map-node-action="focus">' + focusLabel + "</button>" +
      '<button type="button" class="btn btn-sm" data-map-node-action="refetch">重新取数</button>' +
      '<button type="button" class="btn btn-sm" data-map-node-action="chain">加入分析链</button>' +
      '<button type="button" class="btn btn-sm btn-danger-ghost" data-map-node-action="delete">删除节点</button>' +
      "</div>" +
      "</div>" +
      (node.question ? '<p class="map-detail-question">' + esc(node.question) + "</p>" : "") +
      renderReasonPath(node.id) +
      renderDetailChart(node) +
      '<label class="map-field"><span>备注</span>' +
      '<textarea class="inline-edit map-detail-note" data-map-node-note rows="2" placeholder="写给未来的自己（失焦保存）">' + esc(node.note || "") + "</textarea>" +
      "</label>" +
      renderRelations(node) +
      '<div class="map-detail-card">' + cardHtml + "</div>";

    // 图表按需初始化：每次重渲染前先销毁上一次的实例（否则会泄漏 canvas）
    initDetailChart(node);
    restoreArmedEdgeDelete();
  }

  // --------------------------------------------------------------------------
  // 手动画边：详情面板顶部「连接选中的 N 个节点」（恰好 2 个）
  // --------------------------------------------------------------------------

  function renderConnectSection() {
    const selected = selectedNodeIds();
    if (selected.length < 2) return "";
    if (selected.length > 2) {
      return (
        '<div class="map-connect">' +
        '<p class="map-connect-title">选中了 ' + esc(selected.length) + " 个节点</p>" +
        '<p class="map-connect-hint">一次只连两个节点，请先取消多余的选择。</p>' +
        "</div>"
      );
    }
    const pair = connectPair();
    if (!pair) return "";
    const kindOptions = ["derived", "compares", "related", "cross"]
      .map((kind) => '<option value="' + esc(kind) + '">' + esc(EDGE_KIND_LABEL[kind] || kind) + "</option>")
      .join("");
    return (
      '<div class="map-connect">' +
      '<p class="map-connect-title">连接选中的 2 个节点</p>' +
      '<p class="map-connect-hint">方向：' + esc(pair.from.title) + " → " + esc(pair.to.title) + "（早钉入的指向晚钉入的，避免成环）</p>" +
      '<div class="map-connect-form">' +
      '<select class="select" data-map-connect-kind aria-label="关系类型">' + kindOptions + "</select>" +
      '<input class="inline-edit" data-map-connect-note placeholder="备注（可选）" maxlength="200" aria-label="关系备注">' +
      '<button type="button" class="btn btn-sm btn-primary" data-map-connect-go="1">连线</button>' +
      "</div>" +
      "</div>"
    );
  }

  // --------------------------------------------------------------------------
  // 选中真实边：类型 / 依据 / 来源 / 备注 / 删除
  // --------------------------------------------------------------------------

  function renderSelectedEdge() {
    const edgeId = state.selectedEdgeId;
    if (!edgeId) return "";
    const map = state.map;
    const edge = map ? (map.edges || []).find((item) => item.id === edgeId) : null;
    if (!edge) return "";
    const from = state.nodes.get(edge.from);
    const to = state.nodes.get(edge.to);
    const kindOptions = ["derived", "compares", "related", "cross"]
      .map(
        (kind) =>
          '<option value="' + esc(kind) + '"' + (kind === edge.kind ? " selected" : "") + ">" +
          esc(EDGE_KIND_LABEL[kind] || kind) +
          "</option>",
      )
      .join("");
    return (
      '<div class="map-edge-detail">' +
      '<div class="map-edge-detail-head">' +
      '<span class="map-rel-kind kind-' + esc(edge.kind) + '">' + esc(EDGE_KIND_LABEL[edge.kind] || edge.kind) + "</span>" +
      '<span class="map-edge-detail-path">' + esc(from ? from.title : edge.from) + " → " + esc(to ? to.title : edge.to) + "</span>" +
      '<button type="button" class="btn btn-sm btn-ghost" data-map-edge-action="close" aria-label="关闭关系详情">×</button>' +
      "</div>" +
      '<p class="map-edge-detail-meta">依据：' + esc(edge.basis || EDGE_KIND_BASIS_FALLBACK[edge.kind] || "—") +
      " · 来源：" + esc(EDGE_ORIGIN_LABEL[edge.origin] || edge.origin || "—") + "</p>" +
      '<div class="map-edge-detail-form">' +
      '<label class="map-field"><span>类型</span>' +
      '<select class="select" data-map-edge-kind="' + esc(edge.id) + '" aria-label="关系类型">' + kindOptions + "</select></label>" +
      '<label class="map-field"><span>备注（失焦保存）</span>' +
      '<input class="inline-edit" data-map-edge-note="' + esc(edge.id) + '" value="' + esc(edge.label || "") + '" maxlength="200" aria-label="关系备注"></label>' +
      "</div>" +
      '<button type="button" class="btn btn-sm btn-danger-ghost" data-map-edge-action="delete" data-map-edge-id="' + esc(edge.id) + '">删除关系</button>' +
      "</div>"
    );
  }

  /**
   * 详情每次重渲染都是整块替换，删除按钮的「上膛」态要按内存里的记录补回来，
   * 否则用户改完备注（失焦保存触发重渲染）再点确认，会被当成第一次点。
   */
  function restoreArmedEdgeDelete() {
    const armed = state.armedEdgeDelete;
    const detail = document.getElementById("map-detail");
    if (!detail) return;
    const button = detail.querySelector('[data-map-edge-action="delete"]');
    if (!armed || !button) return;
    if (button.getAttribute("data-map-edge-id") !== armed.edgeId) return;
    if (Date.now() - armed.at > CONFIRM_WINDOW_MS) {
      state.armedEdgeDelete = null;
      return;
    }
    button.dataset.armed = "1";
    button.textContent = "确认删除";
    button.classList.add("btn-danger");
  }

  /** 详情里的完整图表容器（没有可画的数据就整段省略） */
  function renderDetailChart(node) {
    const visual = node.visual;
    if (!visual || visual.kind !== "chart") return "";
    if (THUMB_CHART_TYPES.indexOf(visual.chartType) === -1) return "";
    if (!Array.isArray(visual.rows) || visual.rows.length === 0) return "";
    return '<div class="map-detail-chart-wrap"><div class="map-detail-chart" id="map-detail-chart"></div></div>';
  }

  function disposeDetailChart() {
    if (state.detailChart) {
      try {
        state.detailChart.dispose();
      } catch {
        /* 已销毁 */
      }
      state.detailChart = null;
    }
  }

  function buildFullOption(visual) {
    const rows = Array.isArray(visual.rows) ? visual.rows : [];
    const palette = readPalette();
    const xs = rows.map((row) => String(row[0] === null || row[0] === undefined ? "" : row[0]));

    if (visual.chartType === "pie") {
      return {
        animation: false,
        backgroundColor: "transparent",
        tooltip: { trigger: "item" },
        series: [
          {
            type: "pie",
            radius: ["38%", "68%"],
            data: rows.slice(0, 24).map((row) => ({
              name: String(row[0] === null || row[0] === undefined ? "" : row[0]),
              value: Number(row[1]) || 0,
            })),
          },
        ],
      };
    }

    if (visual.chartType === "scatter") {
      const points = rows
        .map((row) => [Number(row[0]), Number(row[1])])
        .filter((pair) => Number.isFinite(pair[0]) && Number.isFinite(pair[1]));
      return {
        animation: false,
        backgroundColor: "transparent",
        tooltip: { trigger: "item" },
        grid: { left: 44, right: 16, top: 16, bottom: 28 },
        xAxis: { type: "value", name: visual.x || "", scale: true, nameTextStyle: { color: palette.textMid } },
        yAxis: { type: "value", name: visual.y || "", scale: true, nameTextStyle: { color: palette.textMid } },
        series: [{ type: "scatter", symbolSize: 6, data: points, itemStyle: { color: "#2f6feb" } }],
      };
    }

    const isBar = visual.chartType === "bar";
    return {
      animation: false,
      backgroundColor: "transparent",
      tooltip: { trigger: "axis" },
      grid: { left: 44, right: 16, top: 16, bottom: 28 },
      xAxis: {
        type: "category",
        data: xs,
        boundaryGap: isBar,
        axisLabel: { color: palette.textMid, fontSize: 10 },
      },
      yAxis: {
        type: "value",
        scale: true,
        name: visual.y || "",
        nameTextStyle: { color: palette.textMid },
        axisLabel: { color: palette.textMid, fontSize: 10 },
        splitLine: { lineStyle: { color: palette.nodeBorder, type: "dashed" } },
      },
      series: [
        isBar
          ? { type: "bar", data: rows.map((row) => row[1]), itemStyle: { color: "#6ea8fe" } }
          : {
              type: "line",
              data: rows.map((row) => row[1]),
              showSymbol: rows.length <= 40,
              smooth: false,
              lineStyle: { width: 2, color: "#2f6feb" },
              areaStyle: { color: "rgba(47,111,235,0.12)" },
              sampling: "lttb",
            },
      ],
    };
  }

  function initDetailChart(node) {
    disposeDetailChart();
    const host = document.getElementById("map-detail-chart");
    if (!host) return;
    if (!thumbnailsAvailable()) {
      // ECharts 按需加载：回来时如果详情已经换成别的节点，就不再画
      void ensureEcharts().then((ok) => {
        if (ok && state.detailNodeId === node.id) initDetailChart(node);
      });
      return;
    }
    try {
      state.detailChart = window.echarts.init(host, null, { renderer: "canvas" });
      state.detailChart.setOption(buildFullOption(node.visual), true);
    } catch {
      disposeDetailChart();
    }
  }

  function renderRelations(node) {
    const map = state.map;
    if (!map) return "";
    // 详情面板列出全部边（同对多边不折叠，spec §6.3）
    const incoming = (map.edges || []).filter((edge) => edge.to === node.id);
    const outgoing = (map.edges || []).filter((edge) => edge.from === node.id);
    if (incoming.length === 0 && outgoing.length === 0) {
      return '<div class="map-detail-relations"><p class="map-detail-rel-title">关系</p><p class="map-detail-rel-empty">与其它节点还没有关系</p></div>';
    }
    const row = (edge, otherId) => {
      const other = state.nodes.get(otherId);
      const kind = EDGE_KIND_LABEL[edge.kind] || edge.kind;
      const basis = edge.label || edge.basis || EDGE_KIND_BASIS_FALLBACK[edge.kind] || "";
      return (
        '<button type="button" class="map-rel-row" data-map-goto="' + esc(otherId) + '">' +
        '<span class="map-rel-kind kind-' + esc(edge.kind) + '">' + esc(kind) + "</span>" +
        '<span class="map-rel-title">' + esc(other ? other.title : otherId) + "</span>" +
        '<span class="map-rel-basis" title="' + esc(basis) + '">' + esc(basis) + "</span>" +
        "</button>"
      );
    };
    const parts = [];
    parts.push('<div class="map-detail-relations"><p class="map-detail-rel-title">入边</p>');
    parts.push(incoming.length ? incoming.map((edge) => row(edge, edge.from)).join("") : '<p class="map-detail-rel-empty">无</p>');
    parts.push('<p class="map-detail-rel-title">出边</p>');
    parts.push(outgoing.length ? outgoing.map((edge) => row(edge, edge.to)).join("") : '<p class="map-detail-rel-empty">无</p>');
    parts.push("</div>");
    return parts.join("");
  }

  function updateSideActive(nodeId) {
    const side = document.getElementById("map-side");
    if (!side) return;
    side.querySelectorAll("[data-map-node-id]").forEach((item) => {
      item.classList.toggle("active", item.getAttribute("data-map-node-id") === nodeId);
    });
  }

  // ==========================================================================
  // 详情面板事件（委托在 #map-detail 上，详情会整块重渲染）
  // ==========================================================================

  function bindDetailEvents() {
    const detail = document.getElementById("map-detail");
    if (!detail) return;

    state.onDetailClick = (event) => {
      const goto = event.target.closest("[data-map-goto]");
      if (goto) {
        focusNode(goto.getAttribute("data-map-goto"));
        return;
      }

      // MP-5：手动画边「连线」
      const connectBtn = event.target.closest("[data-map-connect-go]");
      if (connectBtn) {
        const pair = connectPair();
        if (!pair) {
          notify("请选中两个节点", "warning", 2500);
          return;
        }
        const kindSelect = document.querySelector("#map-detail [data-map-connect-kind]");
        const noteInput = document.querySelector("#map-detail [data-map-connect-note]");
        const kind = kindSelect ? kindSelect.value : "related";
        const note = noteInput ? String(noteInput.value || "").trim() : "";
        void createManualEdge(pair.from.id, pair.to.id, kind, note);
        return;
      }

      // MP-5：真实边的关闭 / 删除
      const edgeAction = event.target.closest("[data-map-edge-action]");
      if (edgeAction) {
        const action = edgeAction.getAttribute("data-map-edge-action");
        if (action === "close") {
          state.selectedEdgeId = "";
          state.armedEdgeDelete = null;
          if (state.cy) state.cy.$("edge:selected").unselect();
          renderDetail(state.detailNodeId);
          return;
        }
        if (action === "delete") {
          const edgeId = edgeAction.getAttribute("data-map-edge-id") || state.selectedEdgeId;
          armDeleteEdge(edgeAction, edgeId);
          return;
        }
      }

      const actionBtn = event.target.closest("[data-map-node-action]");
      if (!actionBtn) return;
      const action = actionBtn.getAttribute("data-map-node-action");
      const nodeId = currentDetailNodeId();
      const node = nodeId ? state.nodes.get(nodeId) : null;
      if (!node) return;
      if (action === "focus") {
        if (state.focusId === nodeId) exitFocus();
        else focusNode(nodeId);
      } else if (action === "refetch") {
        void refetchNode(node);
      } else if (action === "chain") {
        void addNodeToChain(node);
      } else if (action === "delete") {
        armDelete(actionBtn, [nodeId]);
      }
    };
    detail.addEventListener("click", state.onDetailClick);

    // 边的类型下拉：change 立即 PATCH；失败回滚（spec §6.3）
    state.onDetailChange = (event) => {
      const kindSelect = event.target.closest("[data-map-edge-kind]");
      if (kindSelect) {
        const edgeId = kindSelect.getAttribute("data-map-edge-kind");
        if (edgeId) void saveEdgeKind(edgeId, kindSelect.value);
      }
    };
    detail.addEventListener("change", state.onDetailChange);

    // 标题 / 备注 / 边备注：失焦保存；Esc 取消编辑（回退成原值）
    state.onDetailBlur = (event) => {
      const titleInput = event.target.closest("[data-map-node-title]");
      if (titleInput) {
        const nodeId = currentDetailNodeId();
        if (nodeId) void saveNodeTitle(nodeId, titleInput.value);
        return;
      }
      const edgeNote = event.target.closest("[data-map-edge-note]");
      if (edgeNote) {
        const edgeId = edgeNote.getAttribute("data-map-edge-note");
        if (edgeId) void saveEdgeNote(edgeId, edgeNote.value);
        return;
      }
      const noteInput = event.target.closest("[data-map-node-note]");
      if (noteInput) {
        const nodeId = currentDetailNodeId();
        if (nodeId) void saveNodeNote(nodeId, noteInput.value);
      }
    };
    detail.addEventListener("focusout", state.onDetailBlur);

    state.onDetailKeyDown = (event) => {
      if (event.key !== "Enter") return;
      const titleInput = event.target.closest("[data-map-node-title]");
      if (titleInput) {
        event.preventDefault();
        titleInput.blur();
        return;
      }
      const edgeNote = event.target.closest("[data-map-edge-note]");
      if (edgeNote) {
        event.preventDefault();
        edgeNote.blur();
      }
    };
    detail.addEventListener("keydown", state.onDetailKeyDown);
  }

  /**
   * 详情面板当前绑的是哪个节点。
   *
   * 以「上次渲染进面板的节点」为准：详情可在未选中/未聚焦时打开，
   * 只看 selected 或 focusId 会在取消选择后丢失目标。
   */
  function currentDetailNodeId() {
    if (state.detailNodeId) return state.detailNodeId;
    const selected = selectedNodeIds();
    return selected.length > 0 ? selected[0] : "";
  }

  // ==========================================================================
  // 详情面板 / 画布的动作
  // ==========================================================================

  function selectedNodeIds() {
    const cy = state.cy;
    if (!cy) return [];
    return cy
      .$("node:selected")
      .filter((node) => !node.hasClass("group"))
      .map((node) => node.id());
  }

  async function patchNode(nodeId, patch) {
    try {
      const res = await state.options.api.fetch("/maps/" + enc(state.mapId) + "/nodes/" + enc(nodeId), {
        method: "PATCH",
        body: JSON.stringify({ ...patch, expectedRevision: state.revision }),
      });
      if (res && res.data && typeof res.data.revision === "number") state.revision = res.data.revision;
      return true;
    } catch (err) {
      notify("保存失败：" + errText(err), "error", 5000);
      return false;
    }
  }

  async function saveNodeTitle(nodeId, value) {
    const text = String(value || "").trim();
    const node = state.nodes.get(nodeId);
    if (!node || !text || text === node.title) return;
    const ok = await patchNode(nodeId, { title: text });
    if (!ok) {
      // 保存失败时把输入框退回原值，避免界面显示一个不存在的标题
      const input = document.querySelector("#map-detail [data-map-node-title]");
      if (input) input.value = node.title;
      return;
    }
    node.title = text;
    const el = state.cy && state.cy.getElementById(nodeId);
    if (el && el.nonempty()) el.data("label", buildLabel(node));
    notify("已保存标题", "success", 1800);
  }

  async function saveNodeNote(nodeId, value) {
    const node = state.nodes.get(nodeId);
    if (!node) return;
    const text = String(value || "");
    if (text === (node.note || "")) return;
    const ok = await patchNode(nodeId, { note: text });
    if (!ok) return;
    if (text.trim()) node.note = text;
    else delete node.note;
    notify("已保存备注", "success", 1800);
  }

  /**
   * 重新取数：新增一个节点，原节点不动（spec §3.4）。
   *
   * 走 POST /maps/:id/nodes 而不是 PATCH：卡片与图表快照不可变；
   * 服务端重跑 SQL 生成新的 visual，并用 parentNodeId 自动连一条 derived 边。
   * 原节点的 card.id 不变，所以必须显式 allowDuplicate，否则会撞 NODE_ALREADY_PINNED。
   */
  async function refetchNode(node) {
    if (!node) return;
    notify("正在重新取数…", "info", 1600);
    try {
      await state.options.api.fetch("/maps/" + enc(state.mapId) + "/nodes", {
        method: "POST",
        body: JSON.stringify({
          card: node.card,
          parentNodeId: node.id,
          allowDuplicate: true,
          captureVisual: "rerun",
          source: { kind: (node.source && node.source.kind) || "manual", ref: node.id },
        }),
      });
      notify("已生成新节点（原节点保留）", "success", 3000);
      await loadMap(state.mapId);
    } catch (err) {
      notify("重新取数失败：" + errText(err), "error", 5000);
    }
  }

  /**
   * 加入分析链：直接建链 + 加项。
   *
   * 不复用 ChainsModule.openPicker——它要从对话卡片的 DOM 里找面板，地图详情里没有那个上下文。
   * 这里两步调用（POST /chains → POST /chains/:id/items），力气最小。
   */
  async function addNodeToChain(node) {
    if (!node) return;
    const mapTitle = state.map ? state.map.title : "分析地图";
    const title = ("地图：" + mapTitle + " · " + node.title).slice(0, 60);
    try {
      const created = await state.options.api.fetch("/chains", {
        method: "POST",
        body: JSON.stringify({ title }),
      });
      const chainId = created && created.data && created.data.chain ? created.data.chain.id : "";
      if (!chainId) throw new Error("新建分析链失败");
      await state.options.api.fetch("/chains/" + enc(chainId) + "/items", {
        method: "POST",
        body: JSON.stringify({
          question: node.question || node.title,
          sql: node.card ? node.card.sql : "",
          card: node.card,
          note: node.note || "",
        }),
      });
      notify("已加入分析链「" + title + "」", "success", 3000);
    } catch (err) {
      notify("加入分析链失败：" + errText(err), "error", 5000);
    }
  }

  async function deleteNodeIds(ids) {
    if (!ids.length || !state.mapId) return;
    let failed = 0;
    for (const nodeId of ids) {
      try {
        const res = await state.options.api.fetch(
          "/maps/" + enc(state.mapId) + "/nodes/" + enc(nodeId) + "?expectedRevision=" + state.revision,
          { method: "DELETE" },
        );
        if (res && res.data && typeof res.data.revision === "number") state.revision = res.data.revision;
      } catch {
        failed += 1;
      }
    }
    if (failed > 0) notify("有 " + failed + " 个节点删除失败，已刷新地图", "warning", 5000);
    else notify(ids.length > 1 ? "已删除 " + ids.length + " 个节点" : "已删除节点", "success", 2500);
    state.pendingDelete = null;
    await loadMap(state.mapId);
  }

  /** 二次确认：第一次点只是「上膛」，窗口内再点才真的删 */
  function armDelete(button, ids) {
    if (!button) return;
    if (button.dataset.armed === "1") {
      button.dataset.armed = "0";
      button.textContent = "删除节点";
      button.classList.remove("btn-danger");
      void deleteNodeIds(ids);
      return;
    }
    button.dataset.armed = "1";
    button.textContent = "确认删除";
    button.classList.add("btn-danger");
    setTimeout(() => {
      if (!button.isConnected) return;
      button.dataset.armed = "0";
      button.textContent = "删除节点";
      button.classList.remove("btn-danger");
    }, CONFIRM_WINDOW_MS);
  }

  // ==========================================================================
  // 聚焦（祖先 / 后代高亮，其他降透明度；不删除任何元素）
  // ==========================================================================

  function clearFocusClasses() {
    const cy = state.cy;
    if (!cy) return;
    cy.elements().removeClass("dimmed focused focus-hop playing");
    state.focusId = "";
  }

  function applyFocus(nodeId) {
    const cy = state.cy;
    if (!cy) return false;
    const node = cy.getElementById(nodeId);
    if (node.empty()) return false;
    clearFocusClasses();
    const ancestors = node.predecessors();
    const descendants = node.successors();
    const lineage = ancestors.union(descendants).union(node);
    const keep = new Set(lineage.map((el) => el.id()));
    // 分组父节点跟着子节点一起保留：否则组框被降到 0.28、里面节点仍全亮，看起来像框坏了
    lineage.nodes().forEach((el) => {
      const parent = el.parent();
      if (parent.nonempty()) keep.add(parent.id());
    });
    cy.elements().forEach((el) => {
      if (!keep.has(el.id())) el.addClass("dimmed");
    });
    node.addClass("focused");
    ancestors.nodes().addClass("focus-hop");
    descendants.nodes().addClass("focus-hop");
    state.focusId = nodeId;
    return true;
  }

  function exitFocus() {
    if (!state.focusId) return false;
    clearFocusClasses();
    renderDetail(selectedNodeIds()[0] || "");
    return true;
  }

  function focusNode(nodeId) {
    const cy = state.cy;
    if (!cy || !nodeId) return false;
    const node = cy.getElementById(nodeId);
    if (node.empty() || node.hasClass("group")) return false;
    // 聚焦与回放是两种互斥的观看模式：聚焦时退出回放，免得分支标记和聚焦路径叠在一起
    if (state.playback) playbackExit();
    cy.$(":selected").unselect();
    node.select();
    applyFocus(nodeId);
    cy.center(node);
    renderDetail(nodeId);
    updateSideActive(nodeId);
    return true;
  }

  // ==========================================================================
  // 回放（Kahn 拓扑序；同层按 pinnedAt；纯客户端，不执行 SQL）
  // ==========================================================================

  function byPinned(a, b) {
    return String(a.pinnedAt || "").localeCompare(String(b.pinnedAt || ""));
  }

  function topoOrder(map) {
    const indegree = new Map();
    const adjacency = new Map();
    const nodeById = new Map();
    for (const node of map.nodes) {
      indegree.set(node.id, 0);
      adjacency.set(node.id, []);
      nodeById.set(node.id, node);
    }
    for (const edge of map.edges || []) {
      if (!indegree.has(edge.from) || !indegree.has(edge.to)) continue;
      adjacency.get(edge.from).push(edge.to);
      indegree.set(edge.to, indegree.get(edge.to) + 1);
    }
    let layer = map.nodes.filter((node) => indegree.get(node.id) === 0).sort(byPinned);
    const order = [];
    while (layer.length > 0) {
      const next = [];
      for (const node of layer) {
        order.push(node.id);
        for (const to of adjacency.get(node.id)) {
          indegree.set(to, indegree.get(to) - 1);
          if (indegree.get(to) === 0) next.push(nodeById.get(to));
        }
      }
      layer = next.filter(Boolean).sort(byPinned);
    }
    if (order.length === map.nodes.length) return { order, cycle: false };
    // 检测到环（损坏或旧数据）：回退为入图时间顺序
    return {
      order: map.nodes.slice().sort(byPinned).map((node) => node.id),
      cycle: true,
    };
  }

  function playbackStart() {
    if (!state.map || state.map.nodes.length === 0) {
      notify("这张地图还没有节点", "info");
      return false;
    }
    const { order, cycle } = topoOrder(state.map);
    state.playback = { order, index: 0, cycle, timer: null, auto: false, branchStop: false };
    exitFocus();
    if (state.playbackBar) state.playbackBar.hidden = false;
    if (cycle) notify("检测到环，按入图时间排序回放", "warning", 5000);
    syncPlaybackBar();
    playbackStep(0);
    return true;
  }

  /**
   * 清自动播放定时器。任何会让「当前正在回放的位置」失效的动作都必须调它：
   * 退出回放、手动上一步/下一步、切换节点、切 Tab、destroy、重建画布。
   * 漏一处，定时器就会在别的地图上继续跑（3 秒后莫名跳一步）。
   */
  function stopAutoplay(silent) {
    const playback = state.playback;
    if (!playback) return;
    if (playback.timer) {
      clearInterval(playback.timer);
      playback.timer = null;
    }
    playback.auto = false;
    if (!silent) syncPlaybackBar();
  }

  /** 回放条上的「自动播放 / 暂停」按钮与提示文案同步 */
  function syncPlaybackBar() {
    const bar = state.playbackBar;
    const playback = state.playback;
    if (!bar || !playback) return;
    const toggle = bar.querySelector('[data-map-playback="toggle"]');
    if (toggle) toggle.textContent = playback.auto ? "暂停" : "自动播放";
    const hint = bar.querySelector("[data-map-playback-hint]");
    if (!hint) return;
    if (playback.branchStop) {
      hint.hidden = false;
      hint.textContent = "这里有 " + playback.branchStop + " 个分支，请手动选择下一步。";
    } else if (playback.auto) {
      hint.hidden = false;
      hint.textContent = "自动播放中，每 3 秒前进一步。";
    } else {
      hint.hidden = true;
      hint.textContent = "";
    }
  }

  /**
   * 自动播放：每 3 秒前进一步；遇到分叉（当前节点出边 > 1）就在分叉处停下。
   * 停下的位置保留分支高亮，由用户点下一步手动选哪一支（回放序本身是拓扑序，不含分支选择语义）。
   */
  function startAutoplay() {
    const playback = state.playback;
    if (!playback || playback.auto) return;
    playback.branchStop = false;
    // 先按当前节点判一次分叉：已经站在分叉点上就不启动（否则会白等 3 秒才停）
    const outgoing = atBranch();
    if (outgoing) {
      playback.branchStop = outgoing.length;
      markBranches(outgoing);
      syncPlaybackBar();
      return;
    }
    // 已经在最后一个节点：没有「下一步」可走，提示一句就好，不空转定时器
    if (playback.index >= playback.order.length - 1) {
      stopAutoplay();
      notify("已经是最后一个节点", "info", 2000);
      return;
    }
    playback.auto = true;
    playback.timer = setInterval(autoplayTick, PLAYBACK_INTERVAL_MS);
    syncPlaybackBar();
  }

  function toggleAutoplay() {
    const playback = state.playback;
    if (!playback) return;
    if (playback.auto) {
      stopAutoplay();
      return;
    }
    startAutoplay();
  }

  /** 当前回放节点是否是分叉点（出边 > 1） */
  function atBranch() {
    const playback = state.playback;
    if (!playback || !state.map) return false;
    const nodeId = playback.order[playback.index];
    const outgoing = outgoingEdgesOf(state.map, nodeId);
    return outgoing.length > 1 ? outgoing : false;
  }

  /** 把当前节点的分支节点在画布上标出来（普通节点虚线框，不删除任何元素） */
  function markBranches(outgoing) {
    const cy = state.cy;
    if (!cy) return;
    cy.nodes(".branch-next").removeClass("branch-next");
    for (const edge of outgoing) {
      const target = cy.getElementById(edge.to);
      if (!target.empty()) target.addClass("branch-next");
    }
  }

  function clearBranchMarks() {
    if (!state.cy) return;
    state.cy.nodes(".branch-next").removeClass("branch-next");
  }

  function autoplayTick() {
    const playback = state.playback;
    if (!playback || !playback.auto) {
      stopAutoplay();
      return;
    }
    // 当前节点若已到分叉，先停再标记，绝不替用户选分支
    const outgoing = atBranch();
    if (outgoing) {
      stopAutoplay();
      playback.branchStop = outgoing.length;
      markBranches(outgoing);
      syncPlaybackBar();
      return;
    }
    if (playback.index >= playback.order.length - 1) {
      // 走到最后：停自动播放，位置保持
      stopAutoplay();
      return;
    }
    playbackStep(1, true);
  }

  /**
   * 前进一步/后退一步。
   *
   * `fromAuto` = true 表示由自动播放调用；别的入口（上一步/下一步按钮、外部）一律先停自动播放，
   * 防止「用户手动跳过一步，定时器还在走」。
   */
  function playbackStep(delta, fromAuto) {
    const playback = state.playback;
    if (!playback || !state.cy) return;
    if (!fromAuto) stopAutoplay(true);
    playback.branchStop = false;
    clearBranchMarks();
    if (delta !== 0) playback.index = clamp(playback.index + delta, 0, playback.order.length - 1);
    const nodeId = playback.order[playback.index];
    const node = state.cy.getElementById(nodeId);
    state.cy.elements().removeClass("playing");
    if (!node.empty()) {
      node.addClass("playing");
      state.cy.center(node);
    }
    renderDetail(nodeId);
    updateSideActive(nodeId);
    const label = state.playbackBar && state.playbackBar.querySelector("[data-map-playback-label]");
    if (label) label.textContent = playback.index + 1 + " / " + playback.order.length;
    syncPlaybackBar();
  }

  function playbackExit() {
    stopAutoplay(true);
    clearBranchMarks();
    if (!state.playback) {
      if (state.playbackBar) state.playbackBar.hidden = true;
      return false;
    }
    state.playback = null;
    if (state.playbackBar) {
      state.playbackBar.hidden = true;
      const hint = state.playbackBar.querySelector("[data-map-playback-hint]");
      if (hint) {
        hint.hidden = true;
        hint.textContent = "";
      }
    }
    if (state.cy) state.cy.elements().removeClass("playing");
    return true;
  }

  // ==========================================================================
  // 工具栏动作（由 MapModule 调用）
  // ==========================================================================

  function fit() {
    const cy = state.cy;
    if (!cy) return;
    const elements = cy.elements();
    if (elements.length === 0) return;
    // 「适配画布」是唯一允许无条件 fit 的入口（MP-0 约束 1）
    cy.fit(elements, 40);
    scheduleViewportThumbs();
  }

  function zoomBy(factor) {
    const cy = state.cy;
    if (!cy) return;
    cy.zoom({
      level: cy.zoom() * factor,
      renderedPosition: { x: cy.width() / 2, y: cy.height() / 2 },
    });
    scheduleViewportThumbs();
  }

  async function setRankDir(dir) {
    state.rankDir = dir === "LR" ? "LR" : "TB";
    if (!state.cy) return state.rankDir;
    exitFocus();
    await runLayout();
    applyReadableViewport();
    await persistLayoutPositions();
    notify("已按 " + state.rankDir + " 重新布局", "info", 2000);
    return state.rankDir;
  }

  function applyTheme() {
    if (!state.cy) return;
    state.cy.style(buildStyle(readPalette()));
    state.cy.style().update();
  }

  // ==========================================================================
  // 键盘
  // ==========================================================================

  function isTypingTarget(target) {
    if (!target) return false;
    const tag = target.tagName;
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable === true;
  }

  function mapTabActive() {
    const panel = document.getElementById("tab-map");
    return Boolean(panel && panel.classList.contains("active"));
  }

  function onKeyDown(event) {
    if (!state.cy || !mapTabActive()) return;
    if (isTypingTarget(event.target)) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;

    if (event.key === "+" || event.key === "=") {
      event.preventDefault();
      zoomBy(1.25);
      return;
    }
    if (event.key === "-" || event.key === "_") {
      event.preventDefault();
      zoomBy(0.8);
      return;
    }
    if (event.key === "0") {
      event.preventDefault();
      fit();
      return;
    }
    if (event.key === "Delete" || event.key === "Backspace") {
      const ids = selectedNodeIds();
      if (ids.length === 0) return;
      event.preventDefault();
      const now = Date.now();
      const pending = state.pendingDelete;
      if (pending && pending.at > now - CONFIRM_WINDOW_MS && pending.ids.join("|") === ids.join("|")) {
        state.pendingDelete = null;
        void deleteNodeIds(ids);
        return;
      }
      state.pendingDelete = { ids, at: now };
      notify("再按一次 Delete 删除选中的 " + ids.length + " 个节点", "warning", CONFIRM_WINDOW_MS);
      return;
    }
    if (event.key === "/") {
      event.preventDefault();
      if (typeof state.options.onFocusSearch === "function") state.options.onFocusSearch();
      return;
    }
    if (event.key === "Escape") {
      if (state.suggestionBar) {
        hideSuggestBar();
        return;
      }
      if (state.playback) {
        playbackExit();
        return;
      }
      if (state.focusId) {
        exitFocus();
        return;
      }
      if (state.cy.$(":selected").length > 0) {
        state.selectedEdgeId = "";
        state.cy.$(":selected").unselect();
        renderDetail("");
        updateSideActive("");
      }
    }
  }

  // ==========================================================================
  // mount / destroy
  // ==========================================================================

  function mount(container, options) {
    if (state.container) destroy();
    const host = typeof container === "string" ? document.getElementById(container) : container;
    if (!host) return false;
    if (typeof window.cytoscape !== "function") {
      notify("画布库未加载，无法显示分析地图", "error", 5000);
      return false;
    }
    state.container = host;
    state.options = options || {};
    initCy(host);
    state.tip = createTip(host);
    state.overlay = createOverlay(host);
    state.playbackBar = createPlaybackBar(host);
    state.suggestBar = createSuggestBar(host);
    state.legend = createLegend(host);
    state.detailEl = document.getElementById("map-detail");

    state.onKeyDown = onKeyDown;
    document.addEventListener("keydown", state.onKeyDown);
    state.onResize = () => {
      if (!state.cy) return;
      state.cy.resize();
      scheduleViewportThumbs();
    };
    window.addEventListener("resize", state.onResize);

    // 主题切换时重算画布颜色（canvas 不认 CSS 变量）
    state.onThemeChange = () => applyTheme();
    window.addEventListener("dashboard:themechange", state.onThemeChange);

    bindDetailEvents();
    renderDetail("");
    return true;
  }

  function destroy() {
    // 自动播放定时器最先清：任何早退分支都可能留着它继续跑
    stopAutoplay(true);
    if (state.viewportTimer) {
      clearTimeout(state.viewportTimer);
      state.viewportTimer = null;
    }
    state.loadToken += 1;
    if (state.onKeyDown) document.removeEventListener("keydown", state.onKeyDown);
    if (state.onResize) window.removeEventListener("resize", state.onResize);
    if (state.onThemeChange) window.removeEventListener("dashboard:themechange", state.onThemeChange);
    state.onKeyDown = null;
    state.onResize = null;
    state.onThemeChange = null;

    // 详情面板的委托挂在 #map-detail 上；面板本身不销毁（重进 Tab 还要用），
    // 所以监听要显式摘掉，避免重复 mount 时叠加。
    const detail = document.getElementById("map-detail");
    if (detail) {
      if (state.onDetailClick) detail.removeEventListener("click", state.onDetailClick);
      if (state.onDetailChange) detail.removeEventListener("change", state.onDetailChange);
      if (state.onDetailBlur) detail.removeEventListener("focusout", state.onDetailBlur);
      if (state.onDetailKeyDown) detail.removeEventListener("keydown", state.onDetailKeyDown);
    }
    state.onDetailClick = null;
    state.onDetailChange = null;
    state.onDetailBlur = null;
    state.onDetailKeyDown = null;

    disposeDetailChart();

    if (state.cy) {
      try {
        state.cy.destroy();
      } catch {
        /* 实例已销毁也无所谓 */
      }
    }
    state.cy = null;

    if (state.pool) {
      state.pool.dispose();
      state.pool = null;
    }
    if (state.thumbRoot && state.thumbRoot.parentNode) state.thumbRoot.parentNode.removeChild(state.thumbRoot);
    state.thumbRoot = null;

    state.thumbCache.clear();
    state.thumbApplied.clear();
    state.thumbFailed.clear();
    state.savedPositions.clear();
    state.dragMoved.clear();
    state.groupBook.clear();
    state.nodes.clear();
    state.map = null;
    state.mapId = "";
    state.revision = -1;
    state.focusId = "";
    state.playback = null;
    state.pendingDelete = null;
    state.suggestions = [];
    state.suggestionCache.clear();
    state.dismissedSuggestions.clear();
    state.suggestionCounts.clear();
    state.suggestToken += 1;
    state.suggestionBar = null;
    state.showSuggestions = true;
    state.selectedEdgeId = "";

    for (const key of ["tip", "overlay", "playbackBar", "suggestBar", "legend"]) {
      const el = state[key];
      if (el && el.parentNode) el.parentNode.removeChild(el);
      state[key] = null;
    }

    const detailEl = document.getElementById("map-detail");
    if (detailEl) detailEl.innerHTML = "";
    state.detailEl = null;
    state.detailNodeId = "";
    state.container = null;
    state.options = null;
  }

  // ==========================================================================
  // 对外接口（spec §5.3）
  // ==========================================================================

  /** 顶栏「建议关系」开关：关掉后连选中节点也不画建议边 */
  function setShowSuggestions(show) {
    state.showSuggestions = show !== false;
    if (!state.showSuggestions) {
      removeSuggestedEdges();
      hideSuggestBar();
    } else {
      void refreshSuggestionsForSelection();
    }
    return state.showSuggestions;
  }

  window.MapView = {
    mount,
    loadMap,
    destroy,
    focusNode,
    playbackStart,
    // 工具栏 / 快捷键用的扩展动作（MapModule 调用）
    fit,
    zoomIn: () => zoomBy(1.25),
    zoomOut: () => zoomBy(0.8),
    setRankDir,
    toggleGroups: toggleAllGroups,
    playbackExit,
    // MP-6：自动播放开关（回放条按钮也走这里；切 Tab / destroy 会自动清定时器）
    playbackToggleAuto: toggleAutoplay,
    isAutoplaying: () => Boolean(state.playback && state.playback.auto),
    applyTheme,
    // MP-5：建议边开关 / 钉入后的建议渲染 / 左栏标记
    setShowSuggestions,
    isShowingSuggestions: () => state.showSuggestions,
    adoptSuggestions: (nodeId, suggestions) => adoptSuggestionsFromPin(nodeId, suggestions),
    getSuggestionCounts: () => {
      const snapshot = {};
      for (const [key, entry] of state.suggestionCounts.entries()) snapshot[key] = entry.count;
      return snapshot;
    },
    suggestedEdgeCount,
    /** MP-6：推理路径纯函数（聚焦面板用；node 侧测试直接调它，不需要画布） */
    reasonPath,
    /** 给左栏 / 测试用：当前地图的节点快照 */
    getNodes: () => (state.map ? state.map.nodes.slice() : []),
    isMounted: () => Boolean(state.cy),
  };
})();
