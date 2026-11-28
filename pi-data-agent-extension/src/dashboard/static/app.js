/**
 * Pi Data Agent Dashboard — 前端完整应用
 *
 * v0.17 信息架构（按任务流分组，详见 pi-design/pi-dashboard-product-ia.md）：
 *   概览     项目级状态快照 + 待办提醒 + 最近动态
 *   数据     数据集主从浏览（左清单 / 右详情：预览 · 体检（含列统计） · 表卡片 · 关系）
 *   知识     口径与语义资产（口径中心 · AI 注入；编辑区折叠在口径页下方）
 *   产物     交付物（报告 · 图表 · 本地副本）
 *   自动化   定时任务（只读）· 告警（规划）
 *   SQL 历史 查询记录
 *
 * 模块结构：
 * 1. Core: API 客户端、工具函数、编辑守卫（EditGuard，未保存更改保护）
 * 2. 一级 Tab 导航 + 二级子 Tab 导航
 * 3. 概览模块（GET /api/overview）
 * 4. 数据工作台（DatasetsModule 主从 + TableCardsModule）
 * 5. 知识（CalibersModule 口径中心 + 三个折叠编辑区/ KnowledgeSections）
 * 6. 产物（ReportsModule / ChartsModule / MaterializationsModule）
 * 7. 自动化（AutomationModule，GET /api/scheduled-tasks）
 * 8. SQL 历史模块
 *
 * v0.10.1 变更：
 * - 上传 bug 三处修复（后端 70mb 专用解析器 + 前端 413/令牌错误映射理顺）
 * - 数据 + 语义 → 一个工作台 Tab；上传改弹窗
 * - AI 推断/AI 起草前端入口撤除（后端 draft API 保留，get_table_card 骨架卡兜底不变）
 * - 表卡片/指标定义/字段字典统一查看/编辑两态
 *
 * v0.14 变更：新增图表 / 本地副本 Tab；富空态升级；区块统一 .panel 容器
 *
 * v0.17 变更：
 * - 5 Tab → 6 Tab，按任务流重组（概览 / 数据 / 知识 / 产物 / 自动化 / SQL 历史）
 * - 数据 Tab 改主从布局：左侧表清单，右侧详情三子 Tab
 * - 新增概览页与自动化页；指标定义与已验证口径从数据 Tab 迁入知识 Tab
 *
 * v0.19 变更（P2）：
 * - 侧栏新增「对话」Tab（仅 `npx pida` 启动的面板可用），7 Tab：对话 / 概览 / 数据 / 知识 / 产物 / 自动化 / SQL 历史
 * - 对话 = SSE 事件流 + 消息流（工具调用与 thinking 折叠）+ 附件（选择/拖拽/粘贴）+ 技能选择 + 写操作确认门
 * - 模型输出先 escapeHtml 再走受限 Markdown（renderMarkdownSafe），不执行模型提供的 HTML
 */

(function () {
  "use strict";

  // ========================================================================
  // Core: Config & API Client
  // ========================================================================

  const API_BASE = "/api";
  let writeToken = "";
  /**
   * v0.18: 当前浏览的项目 id（空串 = 跟随 Pi 会话当前项目）。
   * 所有请求经 api.fetch 自动带 X-Project-Id；后端据此解析 projectDir 与 engine。
   */
  let currentProjectId = "";

  /** 解析 fetch 响应为 JSON（失败时返回空对象，与原 api.fetch 行为一致） */
  async function parseJson(res) {
    try {
      return await res.json();
    } catch {
      return {};
    }
  }

  /**
   * 把非 2xx 响应转成 Error（携带 code/status）。
   * v0.10.1 错误映射理顺：
   * - 只有响应 code 确为 INVALID_WRITE_TOKEN 且刷新令牌重试后仍失效时，才用令牌恢复文案
   * - 413（body 超限）→ 人话文案"文件超过大小限制（最大 50MB）"
   * - 其余错误一律如实展示服务端 message 或状态码
   */
  function toApiError(data, res, tokenStillInvalid) {
    let message;
    if (tokenStillInvalid) {
      message = "操作失败，已尝试自动恢复令牌。请刷新页面重试；若仍失败，在终端重新执行 /dashboard";
    } else if (res.status === 413) {
      message = "文件超过大小限制（最大 50MB）";
    } else {
      message = data.error?.message || `请求失败 (${res.status})`;
    }
    const err = new Error(message);
    err.code = data.error?.code;
    err.status = res.status;
    // v0.26: 表单要按 error.code 分支，还要读 allowedHosts / residualPath 这类
    // 结构化字段，所以把原始响应挂上（不是每个调用方都需要，但只此一份不加成本）
    err.data = data;
    return err;
  }

  /**
   * 写请求自愈重试：服务端令牌与本地不一致（如 pi 重启后令牌文件被重建）时，
   * 重新拉取 /api/config 刷新 writeToken 并重试一次原请求。
   * 只重试一次，防止无限循环；仍失败则抛出带恢复指引的错误。
   */
  async function retryWithFreshToken(path, options) {
    try {
      const cfgRes = await fetch(`${API_BASE}/config`);
      const cfg = await parseJson(cfgRes);
      if (cfg?.data?.writeToken) {
        writeToken = cfg.data.writeToken;
      }
    } catch { /* 刷新失败则用现有令牌重试，按原错误路径抛出 */ }

    const headers = { "Content-Type": "application/json", ...(options.headers || {}), "X-Write-Token": writeToken };
    const res = await fetch(`${API_BASE}${path}`, { ...options, method: options.method || "GET", headers });
    const data = await parseJson(res);
    if (!res.ok) {
      throw toApiError(data, res, data.error?.code === "INVALID_WRITE_TOKEN");
    }
    return data;
  }

  const api = {
    async fetch(path, options = {}) {
      const url = `${API_BASE}${path}`;
      const headers = { "Content-Type": "application/json", ...(options.headers || {}) };
      // v0.18: 所有请求带上当前浏览的项目；服务端据此解析 projectDir / engine。
      // 未选项目时不带 header，后端回落为「Pi 会话当前项目」。
      if (currentProjectId) headers["X-Project-Id"] = currentProjectId;
      const method = (options.method || "GET").toUpperCase();
      const writeMethods = ["POST", "PATCH", "DELETE", "PUT"];
      const isWrite = writeMethods.includes(method);
      if (isWrite && writeToken) {
        headers["X-Write-Token"] = writeToken;
      }
      const res = await fetch(url, { ...options, method: options.method || "GET", headers });
      const data = await parseJson(res);
      if (!res.ok) {
        // 自愈：写请求因令牌失效被拒时，刷新令牌并重试一次
        if (isWrite && data.error?.code === "INVALID_WRITE_TOKEN") {
          return retryWithFreshToken(path, options);
        }
        // v0.18: 项目 engine 不可用 → 顶部横幅说明原因（不阻断读 JSON 的页面）
        if (data.error?.code === "PROJECT_ENGINE_UNAVAILABLE") {
          ProjectsModule.showDegraded(data.error.message || "该项目数据库暂不可用");
        }
        throw toApiError(data, res, false);
      }
      return data;
    },
  };

  function escapeHtml(str) {
    if (!str) return "";
    return String(str).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  /** 下载文件名消毒：去掉路径分隔符与控制字符；空格转连字符 */
  function safeFileName(parts, fallback = "download") {
    const base = parts
      .filter(Boolean)
      .join("-")
      .replace(/[\\/:*?"<>|%\u0000-\u001f\u007f]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 80)
      .replace(/ /g, "-");
    return base || fallback;
  }

  /** v0.33 EX-1：带项目头取二进制并触发保存（GET 不需要写令牌） */
  async function downloadApiFile(path, fallbackName) {
    const headers = {};
    if (currentProjectId) headers["X-Project-Id"] = currentProjectId;
    const res = await fetch(`${API_BASE}${path}`, { headers });
    if (!res.ok) {
      let msg = `下载失败（HTTP ${res.status}）`;
      try {
        const data = await res.json();
        if (data && data.error && data.error.message) msg = data.error.message;
      } catch { /* 非 JSON 错误体，用默认文案 */ }
      throw new Error(msg);
    }
    const blob = await res.blob();
    // 服务端给了 filename* 就用它，否则用调用方兜底名
    const disposition = res.headers.get("Content-Disposition") || "";
    const match = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
    const name = match ? decodeURIComponent(match[1]) : fallbackName;

    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  // 把任意字符串安全地嵌进内联 onclick 的 JS 字面量：
  // JSON.stringify 负责加引号和转义反斜杠/引号，escapeHtml 负责属性层的 & 和 "
  const jsArg = (v) => escapeHtml(JSON.stringify(String(v ?? "")));

  function formatDate(iso) {
    if (!iso) return "-";
    try {
      return new Date(iso).toLocaleString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
    } catch { return iso; }
  }

  function showLoading(containerId) {
    const el = document.getElementById(containerId);
    if (!el) return;
    const isReportList = containerId === "analysis-list" || containerId === "session-list";
    const isTable = containerId === "dataset-preview" || containerId === "dataset-stats";
    if (isReportList) {
      el.innerHTML = `<div class="skeleton">${[1,2,3].map(() => '<div class="skeleton-card"><div class="skeleton-line title"></div><div class="skeleton-line long"></div><div class="skeleton-line medium"></div></div>').join("")}</div>`;
    } else if (isTable) {
      el.innerHTML = `<div class="skeleton">${[1,2,3,4,5].map(() => '<div class="skeleton-row"><div class="skeleton-line short"></div><div class="skeleton-line long"></div><div class="skeleton-line medium"></div></div>').join("")}</div>`;
    } else {
      el.innerHTML = `<div class="skeleton">${[1,2,3,4].map(() => '<div class="skeleton-card"><div class="skeleton-line title"></div><div class="skeleton-line long"></div><div class="skeleton-line medium"></div><div class="skeleton-line short"></div></div>').join("")}</div>`;
    }
  }

  function showError(containerId, msg) {
    const el = document.getElementById(containerId);
    if (el) el.innerHTML = `<p class="empty-state">${escapeHtml(msg)}</p>`;
  }

  // ========================================================================
  // v0.11 P2: 富空态（内联 SVG 图标 + 一句话 + 可选行动按钮）
  // 图标为 Lucide 风格线性 SVG（24px / stroke=currentColor，颜色由 CSS --text-low 控制）
  // ========================================================================

  const EMPTY_STATE_ICONS = {
    database: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14a9 3 0 0 0 18 0V5"/><path d="M3 12a9 3 0 0 0 18 0"/></svg>',
    "file-text": '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/></svg>',
    history: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l4 2"/></svg>',
    "bar-chart": '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 3v18h18"/><path d="M18 17V9"/><path d="M13 17V5"/><path d="M8 17v-3"/></svg>',
    layers: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z"/><path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65"/><path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65"/></svg>',
    // v0.17: 概览 / 自动化 页新增两个图标
    clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/></svg>',
    bell: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/></svg>',
  };

  /** 富空态：文案沿用既有提示语；actionHtml 为可选行动按钮（无则省略） */
  function buildEmptyStateHtml(iconKey, messageHtml, actionHtml = "") {
    return `
      <div class="empty-state-rich">
        <span class="empty-state-icon">${EMPTY_STATE_ICONS[iconKey] || ""}</span>
        <p class="empty-state-text">${messageHtml}</p>
        ${actionHtml}
      </div>
    `;
  }

  /**
   * 模板化富空态（v0.14）：图标 + 标题 + 1-2 句说明 + 一个 CTA。
   * 垂直居中、上下留白用 --space-8；actionHtml 省略时只渲染引导文案。
   */
  function buildGuideEmptyStateHtml(iconKey, title, desc, actionHtml = "") {
    return `
      <div class="empty-state-rich">
        <span class="empty-state-icon">${EMPTY_STATE_ICONS[iconKey] || ""}</span>
        <p class="empty-state-title">${escapeHtml(title)}</p>
        <p class="empty-state-text">${desc}</p>
        ${actionHtml ? `<div class="empty-state-actions">${actionHtml}</div>` : ""}
      </div>
    `;
  }

  // ========================================================================
  // Toast 通知系统
  // ========================================================================

  const TOAST_ICONS = {
    success: "✓",
    error: "✕",
    warning: "⚠",
    info: "ℹ",
  };

  function showToast(message, type = "info", duration = 3500) {
    const container = document.getElementById("toast-container");
    if (!container) return;
    const toast = document.createElement("div");
    toast.className = `toast toast-${type}`;
    toast.innerHTML = `
      <span class="toast-icon">${TOAST_ICONS[type] || TOAST_ICONS.info}</span>
      <div class="toast-body">${escapeHtml(message)}</div>
      <button class="toast-close">×</button>
    `;
    const close = () => {
      toast.classList.add("fade-out");
      setTimeout(() => toast.remove(), 200);
    };
    toast.querySelector(".toast-close").addEventListener("click", close);
    container.appendChild(toast);
    if (duration > 0) setTimeout(close, duration);
  }

  function showConfirm(message, options = {}) {
    return new Promise((resolve) => {
      const { title = "确认操作", confirmText = "确认", cancelText = "取消", detail = "" } = options;
      const overlay = document.createElement("div");
      overlay.className = "modal-overlay";
      overlay.innerHTML = `
        <div class="modal-dialog">
          <div class="modal-header"><h3>${escapeHtml(title)}</h3></div>
          <div class="modal-body">${escapeHtml(message)}${detail ? `<pre>${escapeHtml(detail)}</pre>` : ""}</div>
          <div class="modal-footer">
            <button class="btn btn-sm" data-action="cancel">${escapeHtml(cancelText)}</button>
            <button class="btn btn-sm btn-primary" data-action="confirm">${escapeHtml(confirmText)}</button>
          </div>
        </div>
      `;
      overlay.addEventListener("click", (e) => {
        const action = e.target.dataset.action;
        if (action === "confirm") { overlay.remove(); resolve(true); }
        else if (action === "cancel" || e.target === overlay) { overlay.remove(); resolve(false); }
      });
      document.addEventListener("keydown", function escHandler(e) {
        if (e.key === "Escape") { overlay.remove(); resolve(false); document.removeEventListener("keydown", escHandler); }
      });
      document.body.appendChild(overlay);
    });
  }

  function showPrompt(message, defaultValue = "") {
    return new Promise((resolve) => {
      const overlay = document.createElement("div");
      overlay.className = "modal-overlay";
      overlay.innerHTML = `
        <div class="modal-dialog">
          <div class="modal-header"><h3>输入</h3></div>
          <div class="modal-body">${escapeHtml(message)}<input class="modal-input" type="text" value="${escapeHtml(defaultValue)}" /></div>
          <div class="modal-footer">
            <button class="btn btn-sm" data-action="cancel">取消</button>
            <button class="btn btn-sm btn-primary" data-action="confirm">确认</button>
          </div>
        </div>
      `;
      const input = overlay.querySelector(".modal-input");
      input.focus();
      input.select();
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") { const v = input.value.trim(); overlay.remove(); resolve(v); }
      });
      overlay.addEventListener("click", (e) => {
        const action = e.target.dataset.action;
        if (action === "confirm") { const v = input.value.trim(); overlay.remove(); resolve(v); }
        else if (action === "cancel" || e.target === overlay) { overlay.remove(); resolve(null); }
      });
      document.addEventListener("keydown", function escHandler(e) {
        if (e.key === "Escape") { overlay.remove(); resolve(null); document.removeEventListener("keydown", escHandler); }
      });
      document.body.appendChild(overlay);
    });
  }

  function copyToClipboard(text) {
    if (navigator.clipboard) {
      navigator.clipboard.writeText(text).then(() => showToast("已复制到剪贴板", "success", 2000));
    } else {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand("copy"); showToast("已复制到剪贴板", "success", 2000); } catch { showToast("复制失败", "error", 2000); }
      ta.remove();
    }
  }

  // ========================================================================
  // 编辑守卫（v0.10.1：查看/编辑两态的未保存更改保护）
  // 切表 / 关闭上传弹窗前调用 confirmDiscard()，有未保存更改时先 confirm
  // ========================================================================

  const EditGuard = {
    dirtyKeys: new Set(),

    mark(key) { this.dirtyKeys.add(key); },
    unmark(key) { this.dirtyKeys.delete(key); },
    has(key) { return this.dirtyKeys.has(key); },
    isDirty() { return this.dirtyKeys.size > 0; },
    clearAll() { this.dirtyKeys.clear(); },

    /** 有未保存更改时弹确认框。返回 true = 继续离开（丢弃更改），false = 留下 */
    async confirmDiscard(message) {
      if (!this.isDirty()) return true;
      const msg = message || "当前有未保存的修改，离开将丢失这些更改。确定继续？";
      const ok = await showConfirm(msg, { title: "未保存的修改", confirmText: "放弃修改", cancelText: "留在编辑" });
      if (ok) this.clearAll();
      return ok;
    },
  };

  const STATUS_LABELS = {
    "ai-guessed": "AI 推断",
    "user-confirmed": "已确认",
    "user-corrected": "已修正",
    uncertain: "不确定",
  };

  // ========================================================================
  // Tab Navigation（v0.17：6 Tab — 概览 / 数据 / 知识 / 产物 / 自动化 / SQL 历史）
  // ========================================================================

  const navItems = document.querySelectorAll(".nav-item");
  const panels = document.querySelectorAll(".tab-panel");
  const tabInitialized = {};

  // v0.17: last-tab key 升级为 v4；v1~v3 旧 key 读到即丢弃（不迁移不报错）
  const LAST_TAB_KEY = "dashboard-last-tab-v4";
  const LEGACY_LAST_TAB_KEYS = ["dashboard-last-tab", "dashboard-last-tab-v2", "dashboard-last-tab-v3"];
  // 顺序与侧栏 nav 一致，Alt+1~0 对应（v0.34 起 10 个：Alt+0 是第 10 项 SQL 历史）
  const VALID_TABS = ["chat", "board", "map", "overview", "data", "query", "knowledge", "assets", "automation", "sql-history"];

  // 二级子 Tab 状态（一级 Tab → 当前子 Tab）
  const activeSubTabs = {
    data: "preview",
    knowledge: "calibers",
    assets: "reports",
    automation: "schedules",
  };

  // v0.35: 知识页子 Tab 由 5 个并成 2 个（口径 / AI 注入）。旧 id 到新子 Tab 的别名映射：
  // 旧深链 ?sub=dictionary|metrics|verified 和 prompt catalog 的 editRoute（P-04/P-06/P-07）
  // 仍按原样跳转，这里统一落到「口径」，并展开对应的编辑折叠区。
  const KNOWLEDGE_SUBTAB_ALIASES = {
    calibers: "calibers",
    dictionary: "calibers",
    metrics: "calibers",
    verified: "calibers",
  };
  const KNOWLEDGE_SECTION_ALIASES = {
    dictionary: "dictionary",
    metrics: "metrics",
    verified: "verified",
  };

  // 注意：不在这里恢复上次 tab，因为此时模块还未定义，会触发 ReferenceError
  // 改为在 init() 完成后延迟恢复

  navItems.forEach((item) => {
    item.addEventListener("click", () => switchTab(item.dataset.tab));
  });

  /**
   * v0.25: 可选第二参 subId，用于深链（如「去编辑」跳到 知识 > 指标口径）。
   * 不传时行为与旧版完全一致。
   */
  function switchTab(tabId, subId) {
    navItems.forEach((n) => n.classList.toggle("active", n.dataset.tab === tabId));
    panels.forEach((p) => p.classList.toggle("active", p.id === `tab-${tabId}`));
    if (VALID_TABS.includes(tabId)) {
      localStorage.setItem(LAST_TAB_KEY, tabId);
    }

    // v0.17: 切 Tab 重置滚动位置——否则矮视口下会继承上一页的偏移，
    // 把新页面标题顶出视口（.content 是滚动容器，不是 window）
    const content = document.querySelector(".content");
    if (content) content.scrollTop = 0;

    // 懒加载
    if (!tabInitialized[tabId]) {
      tabInitialized[tabId] = true;
      loadTab(tabId);
    } else if (tabId === "map") {
      // v0.34 MP-4：离开地图 Tab 时画布被销毁，回来要重新挂载并加载当前地图
      MapModule.load();
    }

    // v0.34 MP-4：离开地图 Tab 时销毁画布与缩略图池（视图切换不占内存与帧）
    if (tabId !== "map" && tabInitialized.map && window.MapView && MapModule.mounted) {
      window.MapView.destroy();
      MapModule.mounted = false;
    }

    // v0.25: 深链子 Tab（等懒加载完成后再切，子面板的数据钩子由 switchSubTab 触发）
    if (subId) switchSubTab(tabId, subId);

    // v0.25: 进入对话页时刷新一次常驻条（快照可能在上次离开后才产生）
    if (tabId === "chat" && window.ContextModule) ContextModule.refreshStrip();
  }

  /** 按 Tab 加载对应模块（首次进入或强制刷新时调用） */
  function loadTab(tabId) {
    switch (tabId) {
      case "chat": ChatModule.init(); break;
      case "board": BoardsModule.load(); break;
      case "map": MapModule.load(); break;
      case "overview": OverviewModule.load(); break;
      case "data": loadWorkbench(); break;
      case "query": QueryModule.init(); break;
      case "knowledge": loadKnowledge(); break;
      case "assets": loadAssets(); break;
      case "automation": AutomationModule.load(); break;
      case "sql-history": SqlHistoryModule.load(); break;
    }
  }

  /**
   * 二级子 Tab 切换：容器 id 约定为 `{tabId}-sub-{subId}`，
   * 按钮约定为 `#{tabId}-subtabs .subtab[data-subtab]`。
   */
  function switchSubTab(tabId, subId) {
    // v0.35: 知识页旧子 Tab 别名（dictionary / metrics / verified）先归一到「口径」，
    // 再按原名展开对应的编辑折叠区，旧深链因此保持可用。
    let sectionToOpen = "";
    if (tabId === "knowledge" && KNOWLEDGE_SUBTAB_ALIASES[subId]) {
      sectionToOpen = KNOWLEDGE_SECTION_ALIASES[subId] || "";
      subId = KNOWLEDGE_SUBTAB_ALIASES[subId];
    }

    const bar = document.getElementById(`${tabId}-subtabs`);
    if (bar) {
      bar.querySelectorAll(".subtab").forEach((b) => {
        b.classList.toggle("active", b.dataset.subtab === subId);
      });
    }
    activeSubTabs[tabId] = subId;

    document.querySelectorAll(`[id^="${tabId}-sub-"]`).forEach((p) => {
      p.classList.toggle("active", p.id === `${tabId}-sub-${subId}`);
    });

    // 子 Tab 有独立数据源时按需加载（报告/图表/本地副本 各自一个接口）
    if (tabId === "data" && subId === "relations") {
      RelationsModule.load();
    } else if (tabId === "assets") {
      if (subId === "reports") ReportsModule.load();
      else if (subId === "charts") ChartsModule.load();
      else if (subId === "materializations") MaterializationsModule.load();
      else if (subId === "chains") ChainsModule.load();
    } else if (tabId === "automation" && subId === "alerts") {
      AutomationModule.renderAlerts();
    } else if (tabId === "knowledge" && subId === "context") {
      ContextModule.renderPage();
    } else if (tabId === "knowledge" && subId === "calibers") {
      CalibersModule.load();
    }

    // 旧深链落到「口径」时把对应编辑区展开（不重建内容，未保存的编辑不受影响）
    if (sectionToOpen) KnowledgeSections.expand(sectionToOpen);
  }

  /**
   * v0.10.2: 数据工作台统一表选择——DatasetsModule 的左侧清单是唯一入口，
   * 右侧预览/体检/表卡片全部跟随它。首次加载时先确定全局表，再让各分区初始化。
   */
  async function loadWorkbench() {
    await DatasetsModule.load();
    const target = DatasetsModule.currentTableName;
    TableCardsModule.load(target);
  }

  /**
   * 知识 Tab：字典跟随全局选表；指标 / 已验证口径 / 口径中心在进页面时一并加载。
   * v0.35: 三个编辑区不再是独立子 Tab，所以不再有「切到子 Tab 才懒加载」的分支；
   * switchSubTab 的 calibers 分支仍会再刷一次口径中心（刷新按钮走这里重新拉全部）。
   */
  function loadKnowledge() {
    DictionariesModule.load(DatasetsModule.currentTableName);
    MetricsModule.load();
    VerifiedQueriesModule.load();
    // v0.33 KC-3: 口径中心与前面几个模块同源，进页面就拉一次（切子 Tab 时也会刷新）
    CalibersModule.load();
  }

  /** 产物 Tab：默认子 Tab 为报告，其余在切换时加载 */
  function loadAssets() {
    const sub = activeSubTabs.assets || "reports";
    if (sub === "reports") ReportsModule.load();
    else if (sub === "charts") ChartsModule.load();
    else if (sub === "materializations") MaterializationsModule.load();
    else if (sub === "chains") ChainsModule.load();
  }

  // ========================================================================
  // Module: 概览（v0.17，GET /api/overview 一次聚合）
  // ========================================================================

  const ATTENTION_LABELS = {
    dictionary: "口径",
    "stale-schema": "环境",
    scheduler: "自动化",
    materialization: "副本",
    drift: "副本",
  };

  const OverviewModule = {
    data: null,
    /** v0.18: 当前项目基本情况（GET /api/projects/:id） */
    projectInfo: null,

    async load() {
      const container = document.getElementById("overview-content");
      if (!container) return;

      try {
        const res = await api.fetch("/overview");
        this.data = res.data;
        // v0.18: 当前项目基本情况（路径/数据源/体积/连接状态）
        try {
          const cur = ProjectsModule.current();
          this.projectInfo = cur
            ? (await api.fetch(`/projects/${cur.id}`)).data
            : null;
        } catch {
          this.projectInfo = null;
        }
        this.render();
      } catch (err) {
        showError("overview-content", `概览加载失败: ${err.message}`);
      }
    },

    /** v0.18: 项目基本情况卡——项目制下这是"我打开的是哪个库"的第一答案 */
    renderProjectCard() {
      const info = this.projectInfo;
      if (!info) return "";
      const kindLabel = PROJECT_KIND_LABELS[info.kind] || info.kind;
      const src = info.source
        ? (info.source.host
          ? `${info.source.host}:${info.source.port || 3306}/${info.source.database || ""}`
          : (info.source.filePath || "本地文件"))
        : "本地文件 / 未连接远程";

      const size = info.dbSizeBytes === null || info.dbSizeBytes === undefined
        ? "—"
        : `${(info.dbSizeBytes / 1024 / 1024).toFixed(1)} MB`;

      const connState = info.engineAvailable
        ? '<span class="tag status-user-confirmed">数据可读</span>'
        : `<span class="tag status-uncertain" title="${escapeHtml(info.degradedMessage || "")}">仅元数据</span>`;

      return `
        <section class="panel">
          <div class="semantics-section-title">当前项目</div>
          <div class="project-info-grid">
            <div class="project-info-item">
              <span class="project-info-label">项目名</span>
              <span class="project-info-value">${escapeHtml(info.name)}</span>
            </div>
            <div class="project-info-item">
              <span class="project-info-label">数据源</span>
              <span class="project-info-value"><span class="project-kind-badge kind-${info.kind}">${escapeHtml(kindLabel)}</span> <span class="num">${escapeHtml(src)}</span></span>
            </div>
            <div class="project-info-item">
              <span class="project-info-label">状态</span>
              <span class="project-info-value">${connState}</span>
            </div>
            <div class="project-info-item">
              <span class="project-info-label">数据表</span>
              <span class="project-info-value num">${info.tableCount === null ? "—" : `${info.tableCount} 张`}</span>
            </div>
            <div class="project-info-item">
              <span class="project-info-label">数据库体积</span>
              <span class="project-info-value num">${size}</span>
            </div>
            <div class="project-info-item project-info-wide">
              <span class="project-info-label">项目目录</span>
              <span class="project-info-value num project-info-path">${escapeHtml(info.cwd)}</span>
            </div>
          </div>
        </section>
      `;
    },

    render() {
      const container = document.getElementById("overview-content");
      const d = this.data;
      if (!container || !d) return;

      const stampEl = document.getElementById("overview-generated-at");
      if (stampEl) stampEl.textContent = d.generatedAt ? `更新于 ${formatDate(d.generatedAt)}` : "";

      const datasets = d.datasets || [];
      // v0.27：远程表 rowCount 为 null（懒统计），求和时跳过；全为 null 时显示「未知」
      const knownRows = datasets.filter((t) => typeof t.rowCount === "number" && t.rowCount > 0);
      const totalRows = knownRows.reduce((s, t) => s + t.rowCount, 0);
      const rowsUnknown = datasets.some((t) => t.rowCount == null) && knownRows.length === 0;
      const kn = d.knowledge || {};
      const dicts = kn.dictionaries;
      const metrics = kn.metrics;
      const verified = kn.verified;
      const assets = d.assets || {};
      const reports = assets.reports;
      const charts = assets.charts;
      const scheduled = (d.automation || {}).scheduled;

      // 全新项目：不展示四张 0 值卡，改为三步引导
      const isEmptyProject =
        datasets.length === 0 &&
        (!metrics || metrics.active === 0) &&
        (!reports || reports.total === 0) &&
        (!scheduled || scheduled.total === 0);

      if (isEmptyProject) {
        container.innerHTML = `
          <section class="panel">
            ${buildGuideEmptyStateHtml(
              "database",
              "这个项目还没有数据",
              "三步开始：连接数据库或上传一份 CSV/Excel → 在「知识」里确认字段含义 → 回到对话窗口提问。",
              '<button class="btn btn-sm btn-primary" onclick="ProjectsModule.openConnectTab()">＋ 连接数据库</button>' +
              '<button class="btn btn-sm" onclick="Dashboard.openUploadModal()">＋ 上传数据</button>'
            )}
          </section>
          <section class="panel">
            <div class="semantics-section-title">能力速览</div>
            <div class="overview-steps">
              <div class="overview-step"><span class="overview-step-num">1</span><div><strong>数据</strong><p>本地 DuckDB 建表，不出机器；也支持 MySQL 只读与本地 SQLite。</p></div></div>
              <div class="overview-step"><span class="overview-step-num">2</span><div><strong>知识</strong><p>字段字典、指标口径、已验证口径三层沉淀，口径确认一次全局沿用。</p></div></div>
              <div class="overview-step"><span class="overview-step-num">3</span><div><strong>产物</strong><p>报告 / 图表 / 本地副本统一归档，每份结论带 SQL 与证据链。</p></div></div>
              <div class="overview-step"><span class="overview-step-num">4</span><div><strong>自动化</strong><p>定时任务按 cron 周期跑数出报告，连续失败自动暂停。</p></div></div>
            </div>
          </section>
          <div id="overview-context-card"></div>
        `;
        // v0.25: 空项目也给 AI 注入入口（未提问时显示「提问后显示」）
        void ContextModule.renderOverviewCard();
        return;
      }

      const cards = [
        {
          key: "datasets",
          theme: "brand",
          label: "数据集",
          value: datasets.length,
          unit: "张表",
          sub: totalRows > 0
            ? `共 ${totalRows.toLocaleString()} 行`
            : rowsUnknown
              ? "远程表行数未知"
              : (d.env.engine === "ready" ? "暂无行数信息" : "引擎未就绪"),
          tab: "data",
        },
        {
          key: "knowledge",
          theme: (dicts && dicts.pendingColumns > 0) ? "warning" : "success",
          label: "口径资产",
          value: (metrics ? metrics.active : 0) + (verified ? verified.total : 0),
          unit: "条",
          sub: dicts
            ? (dicts.pendingColumns > 0
              ? `${dicts.pendingColumns} 个字段待确认`
              : `${dicts.tables} 张表字段已确认`)
            : "字典不可用",
          tab: "knowledge",
        },
        {
          key: "assets",
          theme: "info",
          label: "产物",
          value: (reports ? reports.total : 0) + (charts ? charts.total : 0),
          unit: "份",
          sub: reports && reports.latestAt
            ? `最近 ${formatDate(reports.latestAt)}`
            : "尚无产出",
          tab: "assets",
        },
        {
          key: "automation",
          theme: (scheduled && scheduled.failing.length > 0) ? "danger" : "neutral",
          label: "自动化",
          value: scheduled ? scheduled.enabled : 0,
          unit: "个启用",
          sub: scheduled
            ? (scheduled.failing.length > 0
              ? `${scheduled.failing.length} 个任务异常`
              : `共 ${scheduled.total} 个任务`)
            : "暂无任务",
          tab: "automation",
        },
      ];

      const cardsHtml = cards.map((c) => `
        <button class="stat-card stat-theme-${c.theme}" onclick="Dashboard.switchTab('${c.tab}')">
          <span class="stat-label">${escapeHtml(c.label)}</span>
          <span class="stat-value num">${Number(c.value).toLocaleString()}<span class="stat-unit">${escapeHtml(c.unit)}</span></span>
          <span class="stat-sub">${escapeHtml(c.sub)}</span>
        </button>
      `).join("");

      const attention = d.attention || [];
      const attentionHtml = attention.length === 0
        ? `<p class="empty-state">没有需要处理的事项。</p>`
        : attention.map((a) => `
          <button class="attention-row attention-${a.severity}" onclick="Dashboard.switchTab('${a.targetTab}')">
            <span class="attention-kind">${escapeHtml(ATTENTION_LABELS[a.kind] || a.kind)}</span>
            <span class="attention-body">
              <span class="attention-title">${escapeHtml(a.title)}</span>
              <span class="attention-detail">${escapeHtml(a.detail)}</span>
            </span>
            <span class="attention-arrow" aria-hidden="true">→</span>
          </button>
        `).join("");

      const recent = d.recentQueries || [];
      // v0.35：概览只留最近 3 条，其余去「SQL 历史」看——同一屏里重复列全部历史是噪音
      const recentShown = recent.slice(0, 3);
      const recentHtml = recent.length === 0
        ? `<p class="empty-state">还没有查询记录。在对话窗口提一个问题就会记在这里。</p>`
        : recentShown.map((q) => `
          <div class="recent-row">
            <span class="recent-status ${q.success ? "ok" : "fail"}" title="${q.success ? "查询成功" : "查询失败"}"></span>
            <span class="recent-intent">${escapeHtml(q.intent || "（无意图描述）")}</span>
            <span class="recent-sql num" title="${escapeHtml(q.sql)}">${escapeHtml(truncate(q.sql, 60))}</span>
            <span class="recent-time num">${formatDate(q.timestamp)}</span>
          </div>
        `).join("") + `
          <button class="btn btn-sm btn-ghost recent-more" onclick="Dashboard.switchTab('sql-history')">
            查看全部 SQL 历史 →
          </button>
        `;

      container.innerHTML = `
        ${this.renderProjectCard()}

        <div class="stat-grid">${cardsHtml}</div>

        <div id="overview-context-card"></div>

        <section class="panel">
          <div class="semantics-section-title">待处理
            ${attention.length > 0 ? `<span class="count-badge">${attention.length}</span>` : ""}
          </div>
          ${attentionHtml}
        </section>

        <section class="panel">
          <div class="semantics-section-title">最近查询</div>
          ${recentHtml}
        </section>
      `;
      // v0.25: 概览入口卡（数据来自 /api/context/*，不新增 overview 后端字段）
      void ContextModule.renderOverviewCard();
    },
  };

  /** 截断长文本，保留尾部提示 */
  function truncate(text, max) {
    const s = String(text ?? "");
    return s.length > max ? `${s.slice(0, max)}…` : s;
  }

  // ========================================================================
  // ========================================================================
  // Module: 自动化（v0.23 W-5 UI / R-7：定时任务与告警 CRUD）
  // GET/POST/PATCH/DELETE /api/scheduled-tasks + run/pause/resume/events
  // ========================================================================

  const TASK_STATE_BADGES = {
    enabled: { label: "启用", cls: "status-user-confirmed" },
    paused: { label: "已暂停", cls: "status-ai-guessed" },
    failed: { label: "自暂停", cls: "status-uncertain" },
  };

  const ALERT_TYPE_LABELS = {
    threshold: "阈值",
    empty: "空结果（数据断流）",
    failure: "执行失败",
  };

  const COMPARATOR_LABELS = {
    gt: ">",
    gte: "≥",
    lt: "<",
    lte: "≤",
    abs_change_pct: "变化超过 %",
  };

  const AutomationModule = {
    tasks: [],
    alertEvents: new Map(),
    editingId: null,
    formVisible: false,
    running: new Set(),

    async load() {
      const panel = document.getElementById("scheduled-tasks-panel");
      if (!panel) return;
      showLoading("scheduled-tasks-panel");

      try {
        const res = await api.fetch("/scheduled-tasks");
        this.tasks = res.data?.tasks || [];
        await this.loadEvents();
        this.render();
        this.renderAlerts();
      } catch (err) {
        showError("scheduled-tasks-panel", `加载失败: ${err.message}`);
      }
    },

    async loadEvents() {
      this.alertEvents = new Map();
      const alerts = this.tasks.filter((task) => task.kind === "alert");
      await Promise.all(alerts.map(async (task) => {
        try {
          const res = await api.fetch(`/scheduled-tasks/${encodeURIComponent(task.id)}/events?limit=20`);
          this.alertEvents.set(task.id, res.data?.events || []);
        } catch {
          this.alertEvents.set(task.id, []);
        }
      }));
    },

    render() {
      const panel = document.getElementById("scheduled-tasks-panel");
      if (!panel) return;

      const intro = `<div class="auto-toolbar">
        <p class="panel-note">定时任务与告警由本页管理（也可在对话里用 <code>schedule_report</code> 创建）。运行依赖系统 crontab 或 headless 入口。</p>
        <button class="btn btn-primary btn-sm" type="button" onclick="AutomationModule.openForm()">新建任务</button>
      </div>`;

      const form = this.formVisible ? this.renderForm() : "";

      if (this.tasks.length === 0) {
        panel.innerHTML = intro + form + buildGuideEmptyStateHtml(
          "clock",
          "暂无定时任务",
          "创建一个每日报告，或一个阈值告警来盯住关键指标。也可以直接在对话里说「每天早上 9 点把 GMV 和订单量跑一份报告」。",
          ""
        );
        return;
      }

      const enabled = this.tasks.filter((t) => t.enabled).length;
      const cards = this.tasks.map((t) => this.renderCard(t)).join("");
      panel.innerHTML = `${intro}${form}
        <div class="charts-toolbar">
          <span class="charts-count">共 <span class="num">${this.tasks.length}</span> 个任务 · 启用 <span class="num">${enabled}</span></span>
        </div>
        <div class="task-list">${cards}</div>`;
    },

    renderCard(t) {
      const state = !t.enabled
        ? (t.consecutiveFailures >= t.maxConsecutiveFailures ? "failed" : "paused")
        : "enabled";
      const badge = TASK_STATE_BADGES[state];
      const kindLabel = t.kind === "alert" ? "告警" : "报告";

      // 告警不写 scheduler/runs，最近一次检查时间在 alerts/state.json 里
      const alertLastChecked = t.kind === "alert" ? t.alertState?.lastRunAt : undefined;
      const lastRunLine = t.lastRun
        ? `${formatDate(t.lastRun.ranAt)} · ${t.lastRun.queries.filter((q) => q.ok).length}/${t.lastRun.queries.length} 条查询成功`
        : (t.lastRunAt
          ? `${formatDate(t.lastRunAt)}（无运行明细）`
          : (alertLastChecked ? `最近检查 ${formatDate(alertLastChecked)}` : "尚未运行"));

      const errLine = t.lastError
        ? `<div class="task-error">${escapeHtml(t.lastError)}</div>`
        : "";

      const queryRows = (t.queries || []).map((q) => `
        <div class="task-query-row auto-query-row">
          <span class="task-query-title">${escapeHtml(q.title)}</span>
          <code class="task-query-sql" title="${escapeHtml(q.sql)}">${escapeHtml(q.sql.length > 120 ? `${q.sql.slice(0, 120)}…` : q.sql)}</code>
        </div>
      `).join("");

      const lastRunQueries = (t.lastRun?.queries || []).map((q) => `
        <div class="task-query-row">
          <span class="recent-status ${q.ok ? "ok" : "fail"}"></span>
          <span class="task-query-title">${escapeHtml(q.title)}</span>
          <span class="num task-query-rows">${q.ok ? `${Number(q.rowCount || 0).toLocaleString()} 行` : escapeHtml(q.error || "失败")}</span>
        </div>
      `).join("");

      const alertBlock = t.kind === "alert" ? this.renderAlertSummary(t) : "";

      const isRunning = this.running.has(t.id);
      return `
        <div class="card task-card" data-task-id="${escapeHtml(t.id)}">
          <div class="task-head">
            <div class="task-head-main">
              <span class="card-title" style="margin:0">${escapeHtml(t.name)}</span>
              <span class="tag ${badge.cls}">${badge.label}</span>
              <span class="tag task-kind-badge">${kindLabel}</span>
            </div>
            <span class="task-cron num" title="cron 表达式">${escapeHtml(t.cron)}</span>
          </div>
          <div class="task-meta">
            <span>${escapeHtml(String(t.queryCount))} 条查询</span>
            <span class="task-meta-sep" aria-hidden="true">·</span>
            <span>上次运行：${escapeHtml(lastRunLine)}</span>
            ${t.consecutiveFailures > 0 ? `<span class="task-meta-sep" aria-hidden="true">·</span><span class="task-fail-count">连续失败 ${t.consecutiveFailures}/${t.maxConsecutiveFailures}</span>` : ""}
          </div>
          ${t.note ? `<div class="task-note">口径：${escapeHtml(t.note)}</div>` : ""}
          ${errLine}
          ${alertBlock}
          ${queryRows ? `<div class="task-queries">${queryRows}</div>` : ""}
          ${lastRunQueries ? `<div class="task-queries task-last-run">${lastRunQueries}</div>` : ""}
          <div class="task-foot auto-actions">
            <div class="task-actions">
              <button class="btn btn-sm" type="button" ${isRunning ? "disabled" : ""} onclick="AutomationModule.runTask('${escapeHtml(t.id)}')">${isRunning ? "运行中…" : "立即运行"}</button>
              <button class="btn btn-sm btn-ghost" type="button" onclick="AutomationModule.toggleTask('${escapeHtml(t.id)}', ${t.enabled ? "false" : "true"})">${t.enabled ? "暂停" : "恢复"}</button>
              <button class="btn btn-sm btn-ghost" type="button" onclick="AutomationModule.editTask('${escapeHtml(t.id)}')">编辑</button>
              <button class="btn btn-sm btn-ghost btn-danger-ghost" type="button" onclick="AutomationModule.deleteTask('${escapeHtml(t.id)}')">删除</button>
            </div>
            ${t.lastReportPath ? `<span class="task-report-path num" title="${escapeHtml(t.lastReportPath)}">产物：${escapeHtml(basenameLike(t.lastReportPath))}</span>` : ""}
          </div>
        </div>`;
    },

    renderAlertSummary(t) {
      const alert = t.alert || {};
      const parts = [`类型：${ALERT_TYPE_LABELS[alert.type] || alert.type || "未配置"}`];
      if (alert.type === "threshold") {
        parts.push(`条件：${COMPARATOR_LABELS[alert.comparator] || alert.comparator || "?"} ${alert.threshold}`);
      }
      parts.push(`最小间隔：${t.minIntervalMinutes || alert.minIntervalMinutes || 10} 分钟`);
      if (alert.muteWindows?.length) parts.push(`静默期 ${alert.muteWindows.length} 段`);

      const state = t.alertState || {};
      const stateLine = [
        state.lastValue !== undefined && state.lastValue !== null ? `最近值 ${state.lastValue}` : "",
        state.lastFiredAt ? `上次触发 ${formatDate(state.lastFiredAt)}` : "尚未触发",
        state.lastRunAt ? `最近检查 ${formatDate(state.lastRunAt)}` : "",
      ].filter(Boolean).join(" · ");

      const events = (this.alertEvents.get(t.id) || []).slice(0, 5);
      const eventRows = events.map((event) => `
        <div class="alert-event-row">
          <span class="num alert-event-time">${escapeHtml(formatDate(event.firedAt))}</span>
          <span class="alert-event-msg">${escapeHtml(event.message || "")}</span>
          ${event.suppressed ? `<span class="tag status-ai-guessed">已抑制 ${escapeHtml(event.suppressed)}</span>` : ""}
        </div>
      `).join("");

      return `<div class="task-alert">
        <div class="task-alert-config">${parts.map((part) => `<span>${escapeHtml(part)}</span>`).join('<span class="task-meta-sep">·</span>')}</div>
        <div class="task-alert-state">${escapeHtml(stateLine || "尚未检查")}</div>
        ${eventRows ? `<div class="alert-events">${eventRows}</div>` : ""}
      </div>`;
    },

    renderForm() {
      const editing = this.editingId
        ? this.tasks.find((task) => task.id === this.editingId)
        : null;
      const kind = editing?.kind || "report";
      const alert = editing?.alert || {};
      const queries = editing?.queries?.length ? editing.queries : [{ title: "", sql: "" }];
      return `<div class="card auto-form" id="auto-form">
        <div class="auto-form-head">
          <span class="card-title" style="margin:0">${editing ? "编辑任务" : "新建任务"}</span>
        </div>
        <div class="auto-form-grid">
          <label class="auto-field">名称
            <input class="inline-edit" id="auto-name" maxlength="80" placeholder="每日销售报告" value="${escapeHtml(editing?.name || "")}">
          </label>
          <label class="auto-field">cron（5 段）
            <input class="inline-edit num" id="auto-cron" placeholder="0 9 * * *" value="${escapeHtml(editing?.cron || "")}">
          </label>
          <label class="auto-field">类型
            <select class="inline-edit" id="auto-kind" onchange="AutomationModule.onKindChange()">
              <option value="report" ${kind === "report" ? "selected" : ""}>定时报告</option>
              <option value="alert" ${kind === "alert" ? "selected" : ""}>异常告警</option>
            </select>
          </label>
          <label class="auto-field">口径备注
            <input class="inline-edit" id="auto-note" placeholder="如：GMV 不含退款" value="${escapeHtml(editing?.note || "")}">
          </label>
        </div>

        <div class="auto-section">
          <div class="auto-section-head">
            <span>查询（SQL 必须只读）</span>
            <button class="btn btn-sm btn-ghost" type="button" id="auto-add-query" onclick="AutomationModule.addQueryRow()">添加查询</button>
          </div>
          <div id="auto-queries">${queries.map((q) => this.renderQueryRow(q)).join("")}</div>
          <p class="panel-note">告警任务只允许 1 条查询；报告可配置 1~10 条。</p>
        </div>

        <div class="auto-section" id="auto-alert-section" style="display:${kind === "alert" ? "block" : "none"}">
          <div class="auto-section-head"><span>告警条件</span></div>
          <div class="auto-form-grid">
            <label class="auto-field">检测类型
              <select class="inline-edit" id="auto-alert-type" onchange="AutomationModule.onAlertTypeChange()">
                <option value="threshold" ${alert.type === "threshold" || !alert.type ? "selected" : ""}>阈值</option>
                <option value="empty" ${alert.type === "empty" ? "selected" : ""}>空结果</option>
                <option value="failure" ${alert.type === "failure" ? "selected" : ""}>执行失败</option>
              </select>
            </label>
            <label class="auto-field" id="auto-comparator-field">比较
              <select class="inline-edit" id="auto-alert-comparator">
                ${Object.entries(COMPARATOR_LABELS).map(([value, label]) => `<option value="${value}" ${alert.comparator === value || (!alert.comparator && value === "gt") ? "selected" : ""}>${escapeHtml(label)}</option>`).join("")}
              </select>
            </label>
            <label class="auto-field" id="auto-threshold-field">阈值
              <input class="inline-edit num" id="auto-alert-threshold" type="number" step="any" value="${alert.threshold ?? ""}">
            </label>
            <label class="auto-field">最小间隔（分钟）
              <input class="inline-edit num" id="auto-alert-interval" type="number" min="1" value="${alert.minIntervalMinutes ?? editing?.minIntervalMinutes ?? 10}">
            </label>
          </div>
          <p class="panel-note">静默期与生效窗口需要更细配置时，用对话里的 <code>schedule_report</code>（alert 参数）创建。</p>
        </div>

        <div class="auto-form-foot">
          <button class="btn btn-primary btn-sm" type="button" onclick="AutomationModule.submitForm()">${editing ? "保存" : "创建"}</button>
          <button class="btn btn-sm btn-ghost" type="button" onclick="AutomationModule.closeForm()">取消</button>
        </div>
      </div>`;
    },

    renderQueryRow(q = { title: "", sql: "" }) {
      return `<div class="query-row">
        <div class="query-row-head">
          <input class="inline-edit" data-field="title" placeholder="查询标题" maxlength="80" value="${escapeHtml(q.title || "")}">
          <button class="btn btn-sm btn-ghost" type="button" onclick="AutomationModule.removeQueryRow(this)">移除</button>
        </div>
        <textarea class="inline-edit auto-sql" data-field="sql" rows="3" spellcheck="false" placeholder="SELECT ...">${escapeHtml(q.sql || "")}</textarea>
      </div>`;
    },

    openForm() {
      this.editingId = null;
      this.formVisible = true;
      this.render();
    },

    editTask(id) {
      this.editingId = id;
      this.formVisible = true;
      this.render();
      document.getElementById("auto-form")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    },

    closeForm() {
      this.editingId = null;
      this.formVisible = false;
      this.render();
    },

    onKindChange() {
      const kind = document.getElementById("auto-kind")?.value;
      const section = document.getElementById("auto-alert-section");
      if (section) section.style.display = kind === "alert" ? "block" : "none";
      if (kind === "alert") {
        // 告警只允许 1 条查询
        const rows = document.querySelectorAll("#auto-queries .query-row");
        rows.forEach((row, index) => { if (index > 0) row.remove(); });
      }
      this.onAlertTypeChange();
    },

    onAlertTypeChange() {
      const type = document.getElementById("auto-alert-type")?.value;
      const showThreshold = type === "threshold";
      const comparator = document.getElementById("auto-comparator-field");
      const threshold = document.getElementById("auto-threshold-field");
      if (comparator) comparator.style.display = showThreshold ? "" : "none";
      if (threshold) threshold.style.display = showThreshold ? "" : "none";
    },

    addQueryRow() {
      const container = document.getElementById("auto-queries");
      if (!container) return;
      const kind = document.getElementById("auto-kind")?.value;
      if (kind === "alert") {
        showToast("告警任务只允许 1 条查询", "info");
        return;
      }
      if (container.querySelectorAll(".query-row").length >= 10) {
        showToast("最多 10 条查询", "info");
        return;
      }
      container.insertAdjacentHTML("beforeend", this.renderQueryRow());
    },

    removeQueryRow(button) {
      const row = button.closest(".query-row");
      const container = document.getElementById("auto-queries");
      if (!row || !container) return;
      if (container.querySelectorAll(".query-row").length <= 1) {
        showToast("至少保留 1 条查询", "info");
        return;
      }
      row.remove();
    },

    collectForm() {
      const name = document.getElementById("auto-name")?.value.trim() || "";
      const cron = document.getElementById("auto-cron")?.value.trim() || "";
      const kind = document.getElementById("auto-kind")?.value || "report";
      const note = document.getElementById("auto-note")?.value.trim() || "";
      const queries = Array.from(document.querySelectorAll("#auto-queries .query-row"))
        .map((row) => ({
          title: row.querySelector('[data-field="title"]')?.value.trim() || "",
          sql: row.querySelector('[data-field="sql"]')?.value.trim() || "",
        }))
        .filter((q) => q.title || q.sql);

      const body = { name, cron, kind, note, queries };
      if (kind === "alert") {
        const type = document.getElementById("auto-alert-type")?.value || "threshold";
        const alert = { type };
        if (type === "threshold") {
          alert.comparator = document.getElementById("auto-alert-comparator")?.value || "gt";
          alert.threshold = Number(document.getElementById("auto-alert-threshold")?.value);
        }
        const interval = Number(document.getElementById("auto-alert-interval")?.value);
        if (Number.isFinite(interval) && interval > 0) alert.minIntervalMinutes = interval;
        body.alert = alert;
      }
      return body;
    },

    async submitForm() {
      const body = this.collectForm();
      if (!body.name) { showToast("请填写名称", "error"); return; }
      if (!body.cron) { showToast("请填写 cron", "error"); return; }
      if (body.queries.length === 0) { showToast("至少需要 1 条查询", "error"); return; }
      if (body.kind === "alert") {
        if (body.queries.length !== 1) { showToast("告警任务只允许 1 条查询", "error"); return; }
        if (body.alert.type === "threshold" && !Number.isFinite(body.alert.threshold)) {
          showToast("阈值告警需要填写数值阈值", "error");
          return;
        }
      }

      const editingId = this.editingId;
      try {
        if (editingId) {
          await api.fetch(`/scheduled-tasks/${encodeURIComponent(editingId)}`, {
            method: "PATCH",
            body: JSON.stringify(body),
          });
          showToast("任务已更新", "success");
        } else {
          await api.fetch("/scheduled-tasks", {
            method: "POST",
            body: JSON.stringify(body),
          });
          showToast("任务已创建", "success");
        }
        this.formVisible = false;
        this.editingId = null;
        await this.load();
      } catch (err) {
        showToast(err.message, "error", 5000);
      }
    },

    async toggleTask(id, enable) {
      try {
        await api.fetch(`/scheduled-tasks/${encodeURIComponent(id)}/${enable ? "resume" : "pause"}`, {
          method: "POST",
        });
        showToast(enable ? "任务已恢复" : "任务已暂停", "success");
        await this.load();
      } catch (err) {
        showToast(err.message, "error");
      }
    },

    async runTask(id) {
      if (this.running.has(id)) return;
      this.running.add(id);
      this.render();
      try {
        const res = await api.fetch(`/scheduled-tasks/${encodeURIComponent(id)}/run`, { method: "POST" });
        const data = res.data || {};
        if (data.kind === "alert") {
          const parts = [data.ok ? "检查完成" : "检查失败"];
          if (data.fired) parts.push("已触发");
          else if (data.suppressed) parts.push(`已抑制（${data.suppressed}）`);
          else parts.push("未触发");
          if (data.value !== undefined && data.value !== null) parts.push(`值 ${data.value}`);
          if (data.error) parts.push(data.error);
          showToast(parts.join(" · "), data.ok ? "success" : "error", 6000);
        } else {
          showToast(
            data.ok ? "运行完成" : `运行失败：${data.error || "未知错误"}`,
            data.ok ? "success" : "error",
            6000,
          );
        }
      } catch (err) {
        showToast(err.message, "error", 6000);
      } finally {
        this.running.delete(id);
        await this.load();
      }
    },

    async deleteTask(id) {
      const task = this.tasks.find((item) => item.id === id);
      const confirmed = await showConfirm(`将删除任务「${task?.name || id}」，该操作不可撤销。`, {
        title: "删除任务",
        confirmText: "删除",
        detail: "已生成的历史报告文件不会被删除。",
      });
      if (!confirmed) return;
      try {
        await api.fetch(`/scheduled-tasks/${encodeURIComponent(id)}`, { method: "DELETE" });
        showToast("任务已删除", "success");
        await this.load();
      } catch (err) {
        showToast(err.message, "error");
      }
    },

    /** 告警子 Tab（v0.22 R-7）：只显示 kind=alert 的任务 + 最近事件 */
    renderAlerts() {
      const panel = document.getElementById("alerts-panel");
      if (!panel) return;
      const alerts = this.tasks.filter((task) => task.kind === "alert");
      if (alerts.length === 0) {
        panel.innerHTML = buildGuideEmptyStateHtml(
          "bell",
          "暂无告警任务",
          "在「定时任务」里新建一个类型为「异常告警」的任务：指标阈值越界、查询返回空结果（数据断流）或 SQL 执行失败时记录事件。",
          '<button class="btn btn-sm" onclick="Dashboard.switchSubTab(\'automation\',\'schedules\');AutomationModule.openForm()">新建告警</button>'
        );
        return;
      }
      const cards = alerts.map((task) => this.renderCard(task)).join("");
      panel.innerHTML = `<p class="panel-note">告警事件保存在 <code>alerts/events.jsonl</code>；触发与否取决于最小间隔、静默期与有效期设置。</p>
        <div class="task-list">${cards}</div>`;
    },

    copyToolHint() {
      copyToClipboard("schedule_report");
    },
  };

  window.AutomationModule = AutomationModule;

  /** 从路径取文件名（用于展示产物名，不暴露完整本地路径） */
  function basenameLike(p) {
    const parts = String(p ?? "").split(/[\\/]/);
    return parts[parts.length - 1] || String(p ?? "");
  }

  // ========================================================================
  // Module: 项目切换器（v0.18，GET /api/projects）
  // ========================================================================

  const PROJECT_KIND_LABELS = {
    mysql: "MySQL",
    sqlite: "SQLite",
    local: "本地文件",
  };

  const ProjectsModule = {
    projects: [],
    activeProjectId: "",
    /** Pi 会话当前项目 id（对话所在项目，用于错位提示） */
    sessionProjectId: "",
    /** 被列表过滤掉的死条目数（v0.26：来自 GET /api/projects 的 deadCount） */
    deadCount: 0,
    /** 项目菜单搜索词（纯前端过滤，不请求后端） */
    filter: "",
    /** 打开项目弹窗的 tab（v0.26 P1-5 加入；v0.29 起 folder 也是常规入口） */
    createTab: "connect",

    async load() {
      try {
        const res = await api.fetch("/projects");
        this.projects = res.data?.projects || [];
        this.sessionProjectId = res.data?.activeProjectId || "";
        this.deadCount = res.data?.deadCount || 0;

        // 恢复上次浏览项目（localStorage），非法则回落到会话项目
        const saved = localStorage.getItem("dashboard-project-id") || "";
        const exists = this.projects.some((p) => p.id === saved);
        currentProjectId = exists ? saved : this.sessionProjectId;

        this.render();
      } catch (err) {
        const nameEl = document.getElementById("project-current-name");
        if (nameEl) {
          nameEl.textContent = "项目加载失败";
          // 重载失败时别留着上一次成功加载的项目名 tooltip
          nameEl.removeAttribute("title");
        }
        console.warn("[Projects] load failed:", err.message);
      }
    },

    /** 当前浏览项目对象 */
    current() {
      return this.projects.find((p) => p.id === currentProjectId) || null;
    },

    /** 按搜索词过滤（名称 / 路径 / 主机）；空词返回全部 */
    filtered() {
      const q = this.filter.trim().toLowerCase();
      if (!q) return this.projects;
      return this.projects.filter((p) => {
        const src = p.source || {};
        const hay = [p.name, p.cwd, src.host, src.database, src.filePath]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        return hay.includes(q);
      });
    },

    onSearch(value) {
      this.filter = String(value || "");
      this.render();
    },

    render() {
      const cur = this.current();
      const nameEl = document.getElementById("project-current-name");
      const kindEl = document.getElementById("project-current-kind");
      if (nameEl) {
        nameEl.textContent = cur ? cur.name : "未选择项目";
        // 侧栏仅 220px，长项目名会被 CSS 截断——用原生 title 补全（附带数据源摘要）
        if (cur) {
          const curSrc = cur.source
            ? (cur.source.host ? `${cur.source.host}/${cur.source.database || ""}` : (cur.source.filePath || ""))
            : cur.cwd;
          nameEl.title = curSrc ? `${cur.name} — ${curSrc}` : cur.name;
        } else {
          nameEl.removeAttribute("title");
        }
      }
      if (kindEl) {
        kindEl.textContent = cur ? (PROJECT_KIND_LABELS[cur.kind] || cur.kind) : "";
        kindEl.className = `project-kind-badge kind-${cur ? cur.kind : "local"}`;
      }

      this.renderMismatch();
      this.renderSearch();
      this.renderPruneButton();

      const list = document.getElementById("project-menu-list");
      if (!list) return;

      const items = this.filtered();
      list.innerHTML = items.map((p) => {
        const isCurrent = p.id === currentProjectId;
        const isSession = p.id === this.sessionProjectId;
        const src = p.source
          ? (p.source.host ? `${p.source.host}/${p.source.database || ""}` : (p.source.filePath || ""))
          : p.cwd;
        return `
          <li class="project-menu-row" data-project-name="${escapeHtml(p.name)}">
            <button class="project-menu-item ${isCurrent ? "active" : ""}" role="option"
                    aria-selected="${isCurrent}" onclick="ProjectsModule.select('${p.id}')">
              <span class="project-menu-item-main">
                <span class="project-menu-item-name" title="${escapeHtml(p.name)}">${escapeHtml(p.name)}</span>
                <span class="project-menu-item-src num" title="${escapeHtml(src || "")}">${escapeHtml(src || "")}</span>
              </span>
              <span class="project-menu-item-tags">
                <span class="project-kind-badge kind-${p.kind}">${escapeHtml(PROJECT_KIND_LABELS[p.kind] || p.kind)}</span>
                ${isSession ? '<span class="tag status-user-confirmed">对话中</span>' : ""}
              </span>
            </button>
            ${isSession ? "" : `<button class="project-menu-open" title="在这个项目里打开面板（可继续对话）"
                     aria-label="在项目 ${escapeHtml(p.name)} 里打开"
                     onclick="event.stopPropagation(); ProjectsModule.openInProject('${p.id}', this)">打开</button>`}
            ${p.isActive ? "" : `<button class="project-menu-remove" title="从列表移除（不删数据）"
                     aria-label="移除项目 ${escapeHtml(p.name)}"
                     onclick="event.stopPropagation(); ProjectsModule.removeFromRow(this, '${p.id}')">移除</button>`}
          </li>`;
      }).join("") || `<li><p class="empty-state" style="padding:16px">${this.filter ? "没有匹配的项目" : "暂无项目"}</p></li>`;
    },

    /** 项目多于 8 个时才出现搜索框（少的时候搜索是噪音） */
    renderSearch() {
      const input = document.getElementById("project-menu-search");
      if (!input) return;
      const need = this.projects.length > 8;
      input.hidden = !need;
      if (!need && this.filter) {
        this.filter = "";
        input.value = "";
      }
      // 值由用户输入驱动，这里只保证切换项目/重新加载后不丢
      if (need && input.value !== this.filter) input.value = this.filter;
    },

    /** 有死条目才显示清理按钮，文案带数量 */
    renderPruneButton() {
      const btn = document.getElementById("project-prune-btn");
      if (!btn) return;
      btn.hidden = !(this.deadCount > 0);
      btn.textContent = `清理失效项目（${this.deadCount}）`;
    },

    /** 浏览项目 ≠ 对话项目时给出错位提示（spec §6.2） */
    renderMismatch() {
      const el = document.getElementById("project-mismatch");
      if (!el) return;
      const cur = this.current();
      const session = this.projects.find((p) => p.id === this.sessionProjectId);
      if (!cur || !session || cur.id === session.id) {
        el.hidden = true;
        el.innerHTML = "";
        return;
      }
      el.hidden = false;
      el.innerHTML = `
        <strong>正在浏览「${escapeHtml(cur.name)}」</strong>
        <span>对话仍在「${escapeHtml(session.name)}」。要在这个项目里继续对话，点项目菜单里的「打开」，会为它另起一个面板。</span>
      `;
    },

    toggleMenu() {
      const menu = document.getElementById("project-menu");
      const btn = document.getElementById("project-current-btn");
      if (!menu) return;
      const next = menu.hidden;
      menu.hidden = !next;
      if (btn) btn.setAttribute("aria-expanded", String(next));
      if (next) {
        const search = document.getElementById("project-menu-search");
        if (search && !search.hidden) search.focus();
      }
    },

    closeMenu() {
      const menu = document.getElementById("project-menu");
      const btn = document.getElementById("project-current-btn");
      if (menu) menu.hidden = true;
      if (btn) btn.setAttribute("aria-expanded", "false");
    },

    /**
     * 切换浏览项目：更新 header → 清理前端缓存 → 重载当前 Tab。
     *
     * 注意不改变 Pi 会话所在项目——写操作（字典确认、表卡片等）仍作用于对话项目，
     * 因此这里只做浏览态切换 + 错位提示（spec §9 红线 5）。
     */
    /** 切换到某个项目。切换后保留当前可见 Tab，不强制跳回「概览」。 */
    async select(projectId) {
      if (projectId === currentProjectId) {
        this.closeMenu();
        return;
      }
      currentProjectId = projectId;
      localStorage.setItem("dashboard-project-id", projectId);

      // 清理跨项目的模块缓存，避免看到上一个项目的数据
      DatasetsModule.currentTableName = null;
      DatasetsModule.currentProfile = null;
      DatasetsModule.currentMeta = null;
      DatasetsModule.lastDatasets = null;
      window._tableCardsCache = null;
      window._metricsCache = null;
      ChartsModule.page = 1;
      ChartsModule.dataset = "";
      // 看板/关系图也有自己的 loaded/data 缓存，不清会直接早退并继续展示旧项目内容
      if (BoardsModule.pollTimer) {
        clearInterval(BoardsModule.pollTimer);
        BoardsModule.pollTimer = null;
      }
      BoardsModule.loaded = false;
      BoardsModule.data = null;
      BoardsModule.status = null;
      BoardsModule.cardData = new Map();
      RelationsModule.loaded = false;
      RelationsModule.data = null;
      // v0.33 KC-3: 口径中心是跨项目的视图，切项目必须清缓存并关掉抽屉
      CalibersModule.items = [];
      CalibersModule.impact = [];
      CalibersModule.selected = new Set();
      CalibersModule.replayResults = [];
      if (CalibersModule.activeId) CalibersModule.closeDetail();
      TabCardsReset();

      this.render();
      this.closeMenu();
      this.clearDegraded();

      // 重载当前可见 Tab（保留用户正在看的位置）
      const active = document.querySelector(".nav-item.active")?.dataset.tab || "overview";
      tabInitialized[active] = false;
      loadTab(active);
      // 侧栏连接指示器跟随项目
      ConnectionsModule.refresh();
      showToast(`已切换到「${this.current()?.name || projectId}」`, "success");
    },

    /**
     * 行内「移除」按钮的入口：项目名从 DOM 的 data-project-name 取。
     *
     * 不把名字拼进内联 onclick 的字符串字面量——名字里带引号时会被 HTML
     * 实体解码回引号，直接把 JS 字符串截断（也等于给了注入点）。
     */
    removeFromRow(btn, projectId) {
      const name = btn.closest(".project-menu-row")?.dataset.projectName || projectId;
      return this.remove(projectId, name);
    },

    /**
     * 从列表移除一个项目（v0.26 P0-3）。
     *
     * 只删注册记录，不碰任何数据文件——确认框里必须把这点说清楚，
     * 否则「移除」听起来像「删除」。
     */
    async remove(projectId, name) {
      const ok = await showConfirm(
        `从列表移除「${name}」？\n\n只移除这条记录，不会删除任何数据文件。目录和数据库都还在，可以重新注册。`,
        { title: "移除项目", confirmText: "移除" }
      );
      if (!ok) return;
      const wasCurrent = projectId === currentProjectId;
      try {
        await api.fetch(`/projects/${encodeURIComponent(projectId)}`, { method: "DELETE" });
        // 被移除的可能正是当前浏览项目，回落到会话项目
        if (wasCurrent) {
          currentProjectId = this.sessionProjectId;
          localStorage.removeItem("dashboard-project-id");
        }
        await this.load();
        // load() 只重渲染项目菜单，主区域还停在刚删掉的项目上——
        // 重新加载当前可见 Tab，让它跟着菜单回落到会话项目
        if (wasCurrent) {
          const active = document.querySelector(".nav-item.active")?.dataset.tab || "overview";
          tabInitialized[active] = false;
          loadTab(active);
        }
        showToast(`已移除「${name}」`, "success");
      } catch (err) {
        showToast(`移除失败：${err.message}`, "error");
      }
    },

    /** 清理目录已消失的历史条目（v0.26 P0-3） */
    async pruneDead() {
      const count = this.deadCount;
      this.closeMenu();
      if (!count) return;
      const ok = await showConfirm(
        `发现 ${count} 个项目的数据目录已经不存在。\n\n清理会从列表移除这些记录，并先备份一份 projects.json（保留最近 3 份）。\n不会删除任何数据文件。`,
        { title: "清理失效项目", confirmText: `清理 ${count} 条` }
      );
      if (!ok) return;
      try {
        const res = await api.fetch("/projects/prune", { method: "POST" });
        const removed = res.data?.removed ?? 0;
        await this.load();
        showToast(`已清理 ${removed} 条失效项目`, "success");
      } catch (err) {
        showToast(`清理失败：${err.message}`, "error");
      }
    },

    /**
     * 「连接数据库」弹窗（v0.26 P1-5 / v0.28 方言选择）。
     *
     * 两个入口：
     * A. 连接数据库（默认）——选 MySQL / SQLite 文件 → POST /api/connections → 后端建目录、连库、注册
     * B. 新建空项目——保留终端说明（P2 再做目录选择器）
     *
     * 密码红线：不放 localStorage / sessionStorage / URL；提交失败后清空密码框。
     */
    /**
     * v0.29：在另一个项目里打开面板。
     *
     * 面板的对话绑定在启动时的项目上，「切换浏览」只换得到数据、换不到对话。
     * 所以这里请服务端为该项目起一个独立面板进程（先放掉它持有的 DuckDB 句柄），
     * 拿到地址后直接跳过去。等它起来可能要十几秒（要加载扩展 + 打开 DuckDB）。
     *
     * 放在 openCreateDialog 之前（而不是错误渲染函数附近）：`connection-form-ui`
     * 的静态检查把 openCreateDialog ~ openRegisterHint 之间当作「表单块」，
     * 这块里不该出现 location 赋值。
     */
    async openInProject(projectId, btn) {
      const p = this.projects.find((x) => x.id === projectId);
      this.closeMenu();
      if (!p) return;

      if (btn) { btn.disabled = true; btn.textContent = "启动中…"; }
      showToast(`正在「${p.name}」里启动面板，首次启动需要十几秒…`, "info");

      try {
        const res = await api.fetch(`/projects/${encodeURIComponent(projectId)}/launch`, {
          method: "POST",
          body: JSON.stringify({}),
        });
        const url = res.data?.url;
        if (!url) throw new Error("服务端没有返回地址");
        window.location.href = url;
      } catch (err) {
        if (btn) { btn.disabled = false; btn.textContent = "打开"; }
        showToast(err.message || "打开项目失败", "error");
        // 失败原因往往需要用户看到完整命令，直接摊在弹窗里
        showConfirm(err.message || "打开项目失败", {
          title: "无法在这个项目里打开面板",
          confirmText: "知道了",
          cancelText: "",
          detail: "可以在终端里手动执行：pida --cwd \"" + (p.cwd || "") + "\"",
        });
      }
    },

    openCreateDialog(initialTab = "connect") {
      this.closeMenu();
      if (document.querySelector(".modal-overlay.project-create-overlay")) return; // 防重复打开

      const overlay = document.createElement("div");
      overlay.className = "modal-overlay project-create-overlay";
      overlay.innerHTML = `
        <div class="modal-dialog project-create-dialog">
          <div class="modal-header"><h3>连接数据库</h3></div>
          <div class="project-create-tabs">
            <button type="button" class="project-create-tab active" data-tab="connect">连接数据库</button>
            <button type="button" class="project-create-tab" data-tab="folder">本地文件夹</button>
            <button type="button" class="project-create-tab" data-tab="empty">新建空项目</button>
          </div>
          <form class="project-create-form" data-pane="connect" autocomplete="off">
            <div class="project-create-type" role="radiogroup" aria-label="数据库类型">
              <button type="button" class="project-create-type-btn active" data-dialect="mysql">MySQL</button>
              <button type="button" class="project-create-type-btn" data-dialect="sqlite">SQLite 文件</button>
            </div>

            <!-- MySQL 表单（v0.26 原样） -->
            <div class="project-create-fields" data-dialect-pane="mysql">
              <label class="field"><span>项目名称 <em>必填</em></span>
                <input class="modal-input" name="name" type="text" placeholder="例如：订单库" required></label>
              <div class="field-row">
                <label class="field field-grow"><span>主机 <em>必填</em></span>
                  <input class="modal-input" name="host" type="text" placeholder="10.0.0.5" required></label>
                <label class="field field-port"><span>端口</span>
                  <input class="modal-input" name="port" type="number" min="1" max="65535" value="3306"></label>
              </div>
              <div class="field-row">
                <label class="field field-grow"><span>用户名 <em>必填</em></span>
                  <input class="modal-input" name="user" type="text" placeholder="readonly" required></label>
                <label class="field field-grow"><span>密码 <em>必填</em></span>
                  <input class="modal-input" name="password" type="password" autocomplete="off" required></label>
              </div>
              <div class="field-row">
                <label class="field field-grow"><span>数据库名 <em>必填</em></span>
                  <input class="modal-input" name="database" type="text" placeholder="shop" required></label>
                <label class="field field-grow"><span>schema 别名</span>
                  <input class="modal-input" name="alias" type="text" placeholder="缺省用数据库名"></label>
              </div>
              <p class="project-create-hint" id="project-create-alias-hint">别名会作为表名前缀，例如 <code>shop.orders</code>。留空则自动生成。</p>
              <label class="field-check" id="project-create-allow">
                <input type="checkbox" name="allowHost" checked>
                <span>允许该主机（仅对本项目生效）</span>
              </label>
              <p class="project-create-hint">密码只用于本次连接；是否落盘由 PI_DATA_AGENT_STORE_DB_PASSWORD 控制。</p>
            </div>

            <!-- SQLite 表单（v0.28）：只读挂载本地文件，无凭据 -->
            <div class="project-create-fields" data-dialect-pane="sqlite" hidden>
              <label class="field"><span>项目名称 <em>必填</em></span>
                <input class="modal-input" name="name" type="text" placeholder="例如：本地订单库" required></label>
              <label class="field"><span>数据库文件路径 <em>必填</em></span>
                <input class="modal-input" name="filePath" type="text" placeholder="/Users/xxx/data.db" required></label>
              <label class="field"><span>schema 别名</span>
                <input class="modal-input" name="alias" type="text" placeholder="缺省用文件名"></label>
              <p class="project-create-hint" id="project-create-alias-hint-sqlite">别名会作为表名前缀，例如 <code>data.users</code>。留空则用文件名。</p>
              <p class="project-create-hint">文件以 READ_ONLY 挂载，不会改动原文件。路径须在 allowedPaths 白名单内。</p>
            </div>

            <div class="project-create-error" hidden></div>
            <div class="modal-footer">
              <button type="button" class="btn btn-sm" data-action="cancel">取消</button>
              <button type="submit" class="btn btn-sm btn-primary" data-action="submit">连接并建项目</button>
            </div>
          </form>
          <div class="project-create-empty" data-pane="folder" hidden>
            <div class="modal-body">
              <p>把一个已有的文件夹登记成项目。文件夹里的 CSV / Excel / Parquet 都能直接用，数据留在原地不动。</p>
              <form class="project-folder-form" autocomplete="off">
                <label class="field"><span>项目名称 <em>必填</em></span>
                  <input class="modal-input" name="name" type="text" placeholder="例如：2026 年度报销分析" required></label>
                <label class="field"><span>文件夹路径 <em>必填</em></span>
                  <input class="modal-input" name="folderPath" type="text" placeholder="/Users/xxx/我的数据"></label>
                <p class="project-create-hint">会在该文件夹下建一个 <code>.pi-data-agent</code> 目录存放分析产物，不会改动或删除你原有的文件。</p>
                <div class="project-create-error" hidden></div>
                <div class="modal-footer">
                  <button type="button" class="btn btn-sm" data-action="cancel">取消</button>
                  <button type="submit" class="btn btn-sm btn-primary" data-folder-submit>添加项目</button>
                </div>
              </form>
            </div>
          </div>
          <div class="project-create-empty" data-pane="empty" hidden>
            <div class="modal-body">
              <p>新建空项目需要先准备一个目录，然后在终端里操作：</p>
              <pre>mkdir -p ~/work/my-project &amp;&amp; cd ~/work/my-project
pi
# 加载 data.csv / 说「连接 MySQL …」
/dashboard</pre>
              <p class="project-create-hint">项目 = 一个数据源。一个 MySQL 库、一个 SQLite 文件、或一批本地文件表各成一个项目。</p>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn btn-sm" data-action="cancel">关闭</button>
              <button type="button" class="btn btn-sm btn-primary" data-action="copy">复制命令</button>
            </div>
          </div>
        </div>
      `;
      document.body.appendChild(overlay);

      // 统一关闭入口：取消 / 点遮罩 / Esc / 提交成功都必须走这里。
      // 只在 Esc 分支 removeEventListener 会留下监听器，每次打开弹窗都累积一个。
      const closeOverlay = () => {
        document.removeEventListener("keydown", escHandler);
        overlay.remove();
      };
      const escHandler = (e) => {
        if (e.key === "Escape" && overlay.isConnected) closeOverlay();
      };
      document.addEventListener("keydown", escHandler);

      const form = overlay.querySelector("form");
      const errBox = overlay.querySelector(".project-create-error");
      const submitBtn = overlay.querySelector('[data-action="submit"]');

      // v0.28：数据库类型切换（MySQL / SQLite 文件）。
      // 非当前方言的字段必须 disabled——否则隐藏字段仍参与 required 校验，
      // 用 SQLite 表单时会被 MySQL 的主机/密码卡住。
      let currentDialect = "mysql";
      const dialectPanes = {};
      overlay.querySelectorAll("[data-dialect-pane]").forEach((p) => {
        dialectPanes[p.dataset.dialectPane] = p;
      });
      const setDialect = (dialect) => {
        currentDialect = dialect;
        overlay.querySelectorAll(".project-create-type-btn").forEach((b) => {
          b.classList.toggle("active", b.dataset.dialect === dialect);
        });
        for (const [d, pane] of Object.entries(dialectPanes)) {
          const on = d === dialect;
          pane.hidden = !on;
          pane.querySelectorAll("input").forEach((input) => { input.disabled = !on; });
        }
      };
      setDialect("mysql");

      // 别名预填（v0.27 P3-3）：只在用户没手动改过别名时跟随库名 / 文件名（dirty 标记）
      const slugifyAlias = (v) => {
        const s = String(v || "").replace(/[^A-Za-z0-9_]/g, "_").replace(/^_+|_+$/g, "");
        if (!s) return "";
        return /^[0-9]/.test(s) ? `db_${s}` : s;
      };
      const aliasFromPath = (p) => {
        const base = String(p || "").split(/[\\/]/).pop() || "";
        return slugifyAlias(base.replace(/\.[^.]+$/, ""));
      };
      const setupAliasPrefill = (dbInput, aliasInput, derive) => {
        if (!dbInput || !aliasInput) return;
        let aliasDirty = aliasInput.value.trim() !== "";
        aliasInput.addEventListener("input", () => { aliasDirty = aliasInput.value.trim() !== ""; });
        dbInput.addEventListener("input", () => {
          if (!aliasDirty) aliasInput.value = derive(dbInput.value);
        });
      };
      const mysqlPane = dialectPanes.mysql;
      const sqlitePane = dialectPanes.sqlite;
      setupAliasPrefill(
        mysqlPane.querySelector('input[name="database"]'),
        mysqlPane.querySelector('input[name="alias"]'),
        slugifyAlias,
      );
      setupAliasPrefill(
        sqlitePane.querySelector('input[name="filePath"]'),
        sqlitePane.querySelector('input[name="alias"]'),
        aliasFromPath,
      );

      // tab 切换
      overlay.addEventListener("click", (e) => {
        const typeBtn = e.target.closest?.(".project-create-type-btn");
        if (typeBtn) {
          setDialect(typeBtn.dataset.dialect);
          return;
        }
        const tab = e.target.closest?.(".project-create-tab");
        if (tab) {
          overlay.querySelectorAll(".project-create-tab").forEach((b) => b.classList.toggle("active", b === tab));
          overlay.querySelectorAll("[data-pane]").forEach((p) => {
            p.hidden = p.dataset.pane !== tab.dataset.tab;
          });
          return;
        }
        const action = e.target.closest?.("[data-action]")?.dataset.action;
        if (action === "cancel" || e.target === overlay) {
          closeOverlay();
        } else if (action === "copy") {
          copyToClipboard("mkdir -p ~/work/my-project && cd ~/work/my-project && pi");
        }
      });

      // 非默认 tab（调用方指定时）：模拟一次点击，复用同一套显隐逻辑
      if (initialTab && initialTab !== "connect") {
        overlay.querySelector(`.project-create-tab[data-tab="${initialTab}"]`)?.click();
      }

      // ---- v0.29：本地文件夹项目 -------------------------------------------
      const folderForm = overlay.querySelector(".project-folder-form");
      if (folderForm) {
        const folderErr = folderForm.querySelector(".project-create-error");
        const folderSubmit = folderForm.querySelector("[data-folder-submit]");

        /** 真正提交一次；成功/失败都交给调用方处理 */
        const postFolder = async (payload) => {
          const res = await api.fetch("/connections", { method: "POST", body: JSON.stringify(payload) });
          const d = res.data || {};
          closeOverlay();
          await this.load();
          if (d.project?.id) await this.select(d.project.id);
          showToast(`已添加项目「${payload.name}」`, "success");
          for (const w of d.warnings || []) showToast(w, "info");
        };

        folderForm.addEventListener("submit", async (e) => {
          e.preventDefault();
          if (folderSubmit.disabled) return;
          folderErr.hidden = true;
          folderErr.textContent = "";

          const fd = new FormData(folderForm);
          const body = {
            name: String(fd.get("name") || "").trim(),
            folderPath: String(fd.get("folderPath") || "").trim(),
            dialect: "folder",
          };

          folderSubmit.disabled = true;
          const originalText = folderSubmit.textContent;
          folderSubmit.textContent = "添加中…";

          try {
            await postFolder(body);
          } catch (err) {
            // 与 SQLite 同一条出路：用户亲手填的路径 = 一次显式同意
            if (err.code === "PATH_NOT_ALLOWED") {
              const rejected = err.data?.error?.details?.folderPath || body.folderPath;
              this.renderAllowFolderPrompt(folderErr, rejected, async () => {
                folderSubmit.disabled = true;
                folderSubmit.textContent = "授权中…";
                try {
                  await api.fetch("/connections/folder/allow-path", {
                    method: "POST",
                    body: JSON.stringify({ folderPath: rejected }),
                  });
                  folderSubmit.textContent = "添加中…";
                  await postFolder(body);
                } catch (allowErr) {
                  this.renderCreateError(folderErr, allowErr);
                  folderSubmit.disabled = false;
                  folderSubmit.textContent = originalText;
                }
              });
              folderSubmit.disabled = false;
              folderSubmit.textContent = originalText;
              return;
            }
            this.renderCreateError(folderErr, err);
            folderSubmit.disabled = false;
            folderSubmit.textContent = originalText;
          }
        });
      }

      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        if (submitBtn.disabled) return; // 防重复提交
        errBox.hidden = true;
        errBox.textContent = "";
        overlay.querySelector("#project-create-allow").classList.remove("field-invalid");

        const fd = new FormData(form);
        const body = currentDialect === "sqlite"
          ? {
              name: String(fd.get("name") || "").trim(),
              filePath: String(fd.get("filePath") || "").trim(),
              alias: String(fd.get("alias") || "").trim() || undefined,
              dialect: "sqlite",
            }
          : {
              name: String(fd.get("name") || "").trim(),
              host: String(fd.get("host") || "").trim(),
              port: Number(fd.get("port") || 3306),
              user: String(fd.get("user") || "").trim(),
              password: String(fd.get("password") || ""),
              database: String(fd.get("database") || "").trim(),
              alias: String(fd.get("alias") || "").trim() || undefined,
              allowHost: fd.get("allowHost") === "on",
              dialect: "mysql",
            };

        submitBtn.disabled = true;
        const originalText = submitBtn.textContent;
        submitBtn.textContent = "连接中…";

        /** 真正提交一次；成功/失败都交给调用方处理 */
        const postOnce = async (payload) => {
          const res = await api.fetch("/connections", { method: "POST", body: JSON.stringify(payload) });
          const d = res.data || {};
          closeOverlay();
          await this.load();
          if (d.project?.id) await this.select(d.project.id);
          const n = d.tables?.length ?? 0;
          showToast(`已连接「${payload.name}」，共 ${n} 张表`, "success");
          for (const w of d.warnings || []) showToast(w, "info");
        };

        try {
          await postOnce(body);
        } catch (err) {
          // v0.28 任务 2：白名单拒绝时给出路——用户亲手填了路径就是一次显式同意，
          // 点按钮 → 写进全局 allowedPaths → 自动重试，不必让用户再点一次提交。
          if (err.code === "PATH_NOT_ALLOWED" && currentDialect === "sqlite") {
            const rejected = err.data?.error?.details?.filePath || body.filePath;
            this.renderAllowPathPrompt(errBox, rejected, async () => {
              submitBtn.disabled = true;
              submitBtn.textContent = "授权中…";
              try {
                await api.fetch("/connections/sqlite/allow-path", {
                  method: "POST",
                  body: JSON.stringify({ filePath: rejected }),
                });
                submitBtn.textContent = "连接中…";
                await postOnce(body);
              } catch (allowErr) {
                this.renderCreateError(errBox, allowErr);
                submitBtn.disabled = false;
                submitBtn.textContent = originalText;
              }
            });
            submitBtn.disabled = false;
            submitBtn.textContent = originalText;
            return;
          }
          this.renderCreateError(errBox, err);
          submitBtn.disabled = false;
          submitBtn.textContent = originalText;
          // 密码框清空：失败原因常是密码错，留着原文只会让人误以为是别的问题
          const pwd = form.querySelector('input[name="password"]');
          if (pwd) pwd.value = "";
        }
      });
    },

    /** 空状态 CTA 入口：打开弹窗并停在「连接数据库」tab（v0.28） */
    openConnectTab() {
      this.openCreateDialog("connect");
    },

    /** 建项目失败的分支文案（spec §5.5：按 error.code） */
    renderCreateError(box, err) {
      const code = err.code || "";
      // 统一响应结构：error.details；旧服务端把 details 摊平在 error 顶层，保留回落
      const errData = err.data?.error?.details || err.data?.error || {};
      let text = err.message || "建项目失败";
      if (code === "HOST_NOT_ALLOWED") {
        const allow = document.getElementById("project-create-allow");
        if (allow) allow.classList.add("field-invalid");
        const hosts = Array.isArray(errData.allowedHosts) && errData.allowedHosts.length
          ? `当前白名单：${errData.allowedHosts.join("、")}`
          : "当前白名单为空（拒绝一切远程连接）";
        text = `该主机不在白名单内。勾选「允许该主机」后重试，或先修改配置。${hosts}`;
      } else if (code === "CONNECT_FAILED") {
        text = `${err.message}\n字段已保留，请检查后重试（密码已清空）。`;
      } else if (code === "EXTENSION_UNAVAILABLE") {
        const ext = /sqlite/i.test(err.message || "") ? "sqlite" : "mysql";
        text = `首次连接需要联网安装 ${ext} 扩展。离线环境请按提示预置扩展后重试。`;
      } else if (code === "SQLITE_FILE_NOT_FOUND") {
        const p = errData.filePath ? `\n找不到：${errData.filePath}` : "";
        text = `数据库文件不存在，请检查路径是否正确（要写到文件名，例如 /Users/xxx/data.db）。${p}`;
      } else if (code === "PATH_NOT_ALLOWED") {
        const allow = Array.isArray(errData.allowedPaths) && errData.allowedPaths.length
          ? `当前白名单：${errData.allowedPaths.join("、")}`
          : "当前白名单为空（拒绝一切本地文件）";
        text = `该文件不在允许访问的目录内。把文件放到白名单目录下，或修改配置的 allowedPaths。${allow}`;
      } else if (code === "FOLDER_NOT_FOUND") {
        const p = errData.folderPath ? `\n找不到：${errData.folderPath}` : "";
        text = `文件夹不存在，请检查路径是否正确。${p}`;
      } else if (code === "PROJECT_DIR_MISSING") {
        text = `项目目录已不存在，无法打开：${errData.cwd || ""}。可以从列表移除这条记录。`;
      } else if (code === "LAUNCH_TIMEOUT") {
        text = `面板启动超时。${err.message}`;
      } else if (code === "LAUNCH_FAILED") {
        text = `面板启动失败。${err.message}`;
      } else if (code === "PROVISION_FAILED" && errData.residualPath) {
        text = `${err.message}\n残留目录：${errData.residualPath}`;
      }
      box.textContent = text;
      box.hidden = false;
    },

    /**
     * v0.28 任务 2：白名单拒绝给出路。
     *
     * 展示被拒路径 + 一个「允许读取此文件并重试」按钮；点下去调用
     * POST /connections/sqlite/allow-path，成功后由 onAllow 重新提交表单。
     * 用 DOM 节点拼装（不用 innerHTML），路径里的特殊字符不会被当成标签。
     */
    renderAllowPathPrompt(box, filePath, onAllow) {
      box.textContent = "";
      box.hidden = false;

      const p = document.createElement("p");
      p.className = "project-create-error-text";
      p.textContent = `该文件不在允许访问的目录内：${filePath || "（未提供路径）"}`;
      box.appendChild(p);

      const note = document.createElement("p");
      note.className = "project-create-hint";
      note.textContent = "允许后，这个项目里的分析功能可以只读访问该文件；不会改动原文件。";
      box.appendChild(note);

      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn btn-sm btn-primary";
      btn.textContent = "允许读取此文件并重试";
      btn.addEventListener("click", () => {
        btn.disabled = true;
        btn.textContent = "授权中…";
        onAllow();
      });
      box.appendChild(btn);
    },

    /**
     * v0.29：「本地文件夹」被白名单拒绝时的出路。
     *
     * 与文件版的关键区别：目录条目在 isPathAllowed 里代表「该目录及其子目录」，
     * 授权面比单文件大得多，所以文案必须说清这一点，不能照抄文件版的措辞。
     */
    renderAllowFolderPrompt(box, folderPath, onAllow) {
      box.textContent = "";
      box.hidden = false;

      const p = document.createElement("p");
      p.className = "project-create-error-text";
      p.textContent = `该文件夹不在允许访问的范围内：${folderPath || "（未提供路径）"}`;
      box.appendChild(p);

      const note = document.createElement("p");
      note.className = "project-create-hint";
      note.textContent =
        "允许后，这个文件夹及其子目录会对所有项目开放读权限（仅读，不改动文件）。";
      box.appendChild(note);

      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn btn-sm btn-primary";
      btn.textContent = "允许访问此文件夹并重试";
      btn.addEventListener("click", () => {
        btn.disabled = true;
        btn.textContent = "授权中…";
        onAllow();
      });
      box.appendChild(btn);
    },

    openRegisterHint() {
      this.closeMenu();
      showConfirm(
        "可以在这里直接添加项目，不必回终端。",
        {
          title: "如何新建项目",
          confirmText: "打开表单",
          cancelText: "关闭",
          detail: [
            "「连接数据库」：填 MySQL 信息或选一个 SQLite 文件，连上即建项目。",
            "「本地文件夹」：把一个已有文件夹登记成项目，里面的 CSV / Excel 直接用。",
            "「新建空项目」：先在终端建目录，再启动面板。",
            "",
            "项目 = 一个数据源。一个 MySQL 库、一个 SQLite 文件、或一个数据文件夹各成一个项目。",
          ].join("\n"),
        }
      ).then((ok) => { if (ok) this.openCreateDialog("folder"); });
    },

    /** 显示 engine 降级横幅（PROJECT_ENGINE_UNAVAILABLE 时由 api 层调用） */
    showDegraded(message) {
      const el = document.getElementById("degraded-banner");
      if (!el) return;
      el.hidden = false;
      el.innerHTML = `<span class="degraded-icon" aria-hidden="true">⚠</span><span>${escapeHtml(message)}</span>`;
    },

    clearDegraded() {
      const el = document.getElementById("degraded-banner");
      if (!el) return;
      el.hidden = true;
      el.innerHTML = "";
    },
  };

  /** 切项目时重置各 Tab 的懒加载标记（保留函数声明便于阅读） */
  function TabCardsReset() {
    Object.keys(tabInitialized).forEach((k) => { tabInitialized[k] = false; });
  }

  // ========================================================================
  // Module: 报告中心
  // ========================================================================

  const ReportsModule = {
    currentQuery: "",

    async load() {
      const analysisList = document.getElementById("analysis-list");
      const sessionList = document.getElementById("session-list");
      if (analysisList) analysisList.innerHTML = '<div class="loading">加载中...</div>';
      if (sessionList) sessionList.innerHTML = '<div class="loading">加载中...</div>';

      // 同步搜索框值（骨架保留在 DOM 中）
      const searchInput = document.getElementById("report-search");
      if (searchInput) searchInput.value = this.currentQuery;

      try {
        const queryStr = this.currentQuery ? `&query=${encodeURIComponent(this.currentQuery)}` : "";
        const res = await api.fetch(`/reports?page=1&size=100${queryStr}`);
        const { items } = res.data;

        // 按类型分组
        const analysisItems = items.filter(r => r.type === "analysis");
        const sessionItems = items.filter(r => r.type !== "analysis");

        // 更新计数
        const analysisCount = document.getElementById("analysis-count");
        const sessionCount = document.getElementById("session-count");
        if (analysisCount) analysisCount.textContent = analysisItems.length;
        if (sessionCount) sessionCount.textContent = sessionItems.length;

        // 填充左侧：正式分析报告
        if (analysisItems.length === 0) {
          // v0.14: 模板化富空态（图标 + 标题 + 说明 + CTA），CTA 展开下方过程记录
          analysisList.innerHTML = buildGuideEmptyStateHtml(
            "file-text",
            "暂无正式分析报告",
            "在终端完成分析后执行 <code>/report</code>，即可生成带图表的正式报告。",
            '<button class="btn btn-sm" onclick="ReportsModule.toggleSessionRecords()">查看分析过程记录</button>'
          );
        } else {
          analysisList.innerHTML = analysisItems.map((r) => {
            const modeTag = r.reportMode
              ? `<span class="tag" style="background:var(--brand-subtle);color:var(--accent2)">${escapeHtml(r.reportMode)}</span>`
              : "";
            const coverageBar = r.evidenceCoverage !== undefined
              ? `<div style="margin-top:6px"><div style="display:flex;justify-content:space-between;font-size:11px;color:var(--muted)"><span>证据覆盖率</span><span>${(r.evidenceCoverage * 100).toFixed(0)}%</span></div><div style="height:4px;background:var(--surface2);border-radius:2px;margin-top:2px"><div style="height:100%;width:${r.evidenceCoverage * 100}%;background:${r.evidenceCoverage >= 1 ? 'var(--accent)' : 'var(--warning)'};border-radius:2px"></div></div></div>`
              : "";
            const chartsHtml = r.charts && r.charts.length > 0 ? `
              <div style="display:flex;gap:6px;margin:8px 0;flex-wrap:wrap">
                ${r.charts.slice(0, 3).map((c, i) => {
                  if (c.thumbnailUrl) {
                    return `
                      <div style="width:80px;height:60px;border-radius:6px;overflow:hidden;background:var(--surface2);flex-shrink:0">
                        <img src="${c.thumbnailUrl}" style="width:100%;height:100%;object-fit:cover" alt="图表${i+1}" />
                      </div>
                    `;
                  }
                  return `
                    <div style="width:80px;height:60px;background:var(--surface2);border-radius:6px;display:flex;align-items:center;justify-content:center;font-size:10px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:4px" title="${escapeHtml(c.title || '图表')}">
                      📊 ${escapeHtml(c.title || `图表${i+1}`)}
                    </div>
                  `;
                }).join("")}
                ${r.charts.length > 3 ? `<div style="width:80px;height:60px;background:var(--surface);border-radius:6px;display:flex;align-items:center;justify-content:center;font-size:12px;color:var(--muted);border:1px dashed var(--border);flex-shrink:0">+${r.charts.length - 3}</div>` : ""}
              </div>
            ` : "";

            return `
              <div class="card card-analysis">
                <div style="display:flex;gap:8px;align-items:center;margin-bottom:4px">
                  ${modeTag}
                </div>
                <div class="card-title">${escapeHtml(r.title)}</div>
                <div class="card-subtitle">${escapeHtml(r.summary)}</div>
                ${chartsHtml}
                ${coverageBar}
                <div class="card-meta">
                  <span style="font-size:12px;color:var(--muted)">${formatDate(r.createdAt)}</span>
                  ${(r.datasets || []).map((d) => `<span class="tag tag-dataset">${escapeHtml(d)}</span>`).join("")}
                </div>
                <div style="margin-top:8px;display:flex;gap:6px;align-items:center;flex-wrap:wrap">
                  <button class="btn btn-sm" style="font-size:11px;padding:2px 8px" onclick="event.stopPropagation();ReportsModule.openReport('${escapeHtml(r.id)}')">打开</button>
                  <button class="btn btn-sm" style="font-size:11px;padding:2px 8px" onclick="event.stopPropagation();ReportsModule.printReport('${escapeHtml(r.id)}')">打印</button>
                  ${r.sourceSessionId ? `<button class="btn btn-sm" style="font-size:11px;padding:2px 8px" onclick="event.stopPropagation();ReportsModule.openSessionReport('${escapeHtml(r.sourceSessionId)}')">查看过程</button>` : ""}
                </div>
                ${r.sourceSessionId ? `
                  <div style="margin-top:4px;font-size:11px;color:var(--muted)">
                    来源: <a href="#" onclick="event.preventDefault();event.stopPropagation();ReportsModule.openSessionReport('${escapeHtml(r.sourceSessionId)}')" style="color:var(--accent2)">分析过程记录</a>
                  </div>
                ` : ""}
              </div>
            `;
          }).join("");
        }

        // 填充底部折叠分组：分析过程记录（v0.10 A-1：降级为折叠区，数据不丢）
        if (sessionItems.length === 0) {
          // v0.11 P2: 富空态（沿用原提示文案，无应用内行动入口故不带按钮）
          sessionList.innerHTML = buildEmptyStateHtml("history", "暂无分析过程记录。在 TUI 中执行查询和可视化后，记录将在此显示");
        } else {
          sessionList.innerHTML = sessionItems.map((r) => {
            const chartCountHtml = r.charts && r.charts.length > 0 ? `<span style="font-size:11px;color:var(--muted)">${r.charts.length} 张图表</span>` : "";
            return `
              <div class="session-row" style="cursor:pointer" onclick="ReportsModule.openReport('${escapeHtml(r.id)}')">
                <div style="flex:1;min-width:0;overflow:hidden">
                  <div style="font-size:13px;font-weight:500;white-space:nowrap;text-overflow:ellipsis;overflow:hidden">${escapeHtml(r.title)}</div>
                </div>
                <div style="display:flex;align-items:center;gap:12px;flex-shrink:0">
                  <span style="font-size:11px;color:var(--muted)">${formatDate(r.createdAt)}</span>
                  ${(r.datasets || []).map((d) => `<span class="tag tag-dataset" style="font-size:10px">${escapeHtml(d)}</span>`).join("")}
                  ${chartCountHtml}
                </div>
              </div>
            `;
          }).join("");
        }
      } catch (err) {
        const msg = `加载失败: ${err.message}`;
        if (analysisList) analysisList.innerHTML = `<p class="empty-state">${escapeHtml(msg)}</p>`;
        if (sessionList) sessionList.innerHTML = `<p class="empty-state">${escapeHtml(msg)}</p>`;
      }
    },

    search() {
      const input = document.getElementById("report-search");
      this.currentQuery = input ? input.value.trim() : "";
      this.load();
    },

    bindSearchEvents() {
      const searchInput = document.getElementById("report-search");
      if (searchInput) {
        searchInput.addEventListener("keydown", (e) => {
          if (e.key === "Enter") ReportsModule.search();
        });
      }
    },
    openReport(reportId) {
      // 使用 CSS class 而非 inline style，支持动画和键盘关闭
      const existing = document.getElementById("report-modal");
      if (existing) existing.remove();
      const modal = document.createElement("div");
      modal.id = "report-modal";
      modal.className = "report-modal";
      modal.innerHTML = `
        <div class="report-modal-inner">
          <div class="report-modal-header">
            <span>报告预览</span>
            <button class="btn btn-sm" id="report-modal-close">关闭</button>
          </div>
          <iframe id="report-iframe" class="report-modal-iframe" sandbox="allow-same-origin" srcdoc=""></iframe>
        </div>`;
      modal.querySelector("#report-modal-close").addEventListener("click", () => modal.remove());
      modal.addEventListener("click", (e) => { if (e.target === modal) modal.remove(); });
      const escHandler = (e) => { if (e.key === "Escape") { modal.remove(); document.removeEventListener("keydown", escHandler); } };
      document.addEventListener("keydown", escHandler);
      document.body.appendChild(modal);

      // 加载报告内容
      api.fetch(`/reports/${reportId}/content`).then((res) => {
        const iframe = document.getElementById("report-iframe");
        if (iframe) iframe.srcdoc = res.data.content;
      }).catch((err) => {
        modal.innerHTML = `<p style="color:var(--danger);padding:20px">加载失败: ${escapeHtml(err.message)}</p>`;
      });
    },

    printReport(reportId) {
      // 在新窗口打开报告并触发打印
      api.fetch(`/reports/${reportId}/content`).then((res) => {
        const printWindow = window.open("", "_blank");
        if (printWindow) {
          printWindow.document.write(res.data.content);
          printWindow.document.close();
          setTimeout(() => printWindow.print(), 500);
        }
      }).catch((err) => showToast(`加载失败: ${err.message}`, "error"));
    },

    openSessionReport(sessionId) {
      // 打开 session report（如果存在）
      // sessionId 可能是 sourceSessionId，对应的 report id 可能不同
      // 简化实现：调用 API 获取该 session 的报告列表
      api.fetch(`/reports?query=${encodeURIComponent(sessionId)}`).then((res) => {
        const items = res.data.items;
        if (items.length > 0) {
          this.openReport(items[0].id);
        } else {
          showToast("未找到对应的分析过程记录", "warning");
        }
      }).catch((err) => showToast(`查找失败: ${err.message}`, "error"));
    },

    /**
     * v0.10 A-1: 展开/收起底部"分析过程记录"折叠分组。
     * 生成正式报告的入口在 Dashboard 已移除（原为固定 501 的死端按钮），
     * 提示文案见 index.html 折叠组头部：在终端完成分析后执行 /report 生成。
     */
    toggleSessionRecords() {
      const list = document.getElementById("session-list");
      const arrow = document.getElementById("session-records-arrow");
      if (!list) return;
      const expanded = list.style.display !== "none";
      list.style.display = expanded ? "none" : "";
      if (arrow) {
        arrow.classList.toggle("expanded", !expanded);
        arrow.textContent = expanded ? "▸" : "▾";
      }
    },
  };

  // ========================================================================
  // Module: 上传弹窗（v0.10.1：上传改为模态弹窗，由数据 Tab 右上角 [＋] 打开）
  //   - 拖拽/选文件 + 支持格式与 50MB 上限说明
  //   - 成功：关弹窗 → 定位新表 → 下半区预览 + 体检卡 + 建议问句
  //   - 失败：弹窗内展示人话错误（413 已在 toApiError 映射）
  // ========================================================================

  const UPLOAD_ALLOWED_EXTENSIONS = [".csv", ".tsv", ".json", ".jsonl", ".ndjson", ".parquet", ".pq", ".xlsx", ".xls"];
  const UPLOAD_MAX_SIZE = 50 * 1024 * 1024;

  const UploadModule = {
    dragCounter: 0,
    uploading: false,

    openModal() {
      if (document.getElementById("upload-modal-overlay")) return;
      const overlay = document.createElement("div");
      overlay.className = "modal-overlay";
      overlay.id = "upload-modal-overlay";
      overlay.innerHTML = `
        <div class="modal-dialog upload-modal-dialog">
          <div class="modal-header">
            <h3>上传数据</h3>
            <button class="upload-modal-close" data-action="close" title="关闭">×</button>
          </div>
          <div class="modal-body">
            <div class="upload-area" id="upload-dropzone">
              <div class="upload-icon">📁</div>
              <div class="upload-text">拖拽文件到此处，或</div>
              <button class="btn btn-primary" id="upload-select-btn">选择文件</button>
              <input type="file" id="upload-input" accept="${UPLOAD_ALLOWED_EXTENSIONS.join(",")}" style="display:none" />
              <div class="upload-hint">支持 CSV / TSV / JSON / JSONL / Parquet / Excel，单文件最大 50MB<br />上传后自动建表并定位到下方预览</div>
            </div>
            <div id="upload-status"></div>
          </div>
        </div>
      `;
      document.body.appendChild(overlay);

      const dropzone = overlay.querySelector("#upload-dropzone");
      const input = overlay.querySelector("#upload-input");
      overlay.querySelector("#upload-select-btn").addEventListener("click", () => input.click());
      input.addEventListener("change", (e) => {
        const file = e.target.files?.[0];
        if (file) this.uploadFile(file);
        input.value = "";
      });

      ["dragenter", "dragover"].forEach((evt) => {
        dropzone.addEventListener(evt, (e) => {
          e.preventDefault();
          this.dragCounter++;
          dropzone.classList.add("drag-over");
        });
      });
      dropzone.addEventListener("dragleave", (e) => {
        e.preventDefault();
        this.dragCounter--;
        if (this.dragCounter <= 0) {
          dropzone.classList.remove("drag-over");
          this.dragCounter = 0;
        }
      });
      dropzone.addEventListener("drop", (e) => {
        e.preventDefault();
        this.dragCounter = 0;
        dropzone.classList.remove("drag-over");
        const file = e.dataTransfer?.files?.[0];
        if (file) this.uploadFile(file);
      });

      // 关闭途径：× 按钮 / 点击遮罩 / Esc——统一走 requestClose（未保存更改先 confirm）
      overlay.addEventListener("click", (e) => {
        const action = e.target.dataset?.action;
        if (action === "close") { this.requestClose(); return; }
        if (e.target === overlay) this.requestClose();
      });
      this._escHandler = (e) => {
        if (e.key === "Escape") { e.stopPropagation(); this.requestClose(); }
      };
      document.addEventListener("keydown", this._escHandler, true);
    },

    /** 关闭请求：上传中不可关；有未保存修改时先 confirm */
    async requestClose() {
      if (this.uploading) {
        showToast("正在上传，请稍候…", "warning");
        return;
      }
      const ok = await EditGuard.confirmDiscard("当前有未保存的修改尚未保存。确定关闭上传窗口？");
      if (!ok) return;
      this.closeModal(true);
    },

    closeModal(force) {
      if (!force && this.uploading) {
        showToast("正在上传，请稍候…", "warning");
        return;
      }
      const overlay = document.getElementById("upload-modal-overlay");
      if (overlay) overlay.remove();
      if (this._escHandler) {
        document.removeEventListener("keydown", this._escHandler, true);
        this._escHandler = null;
      }
      this.setStatus("");
    },

    /** 弹窗内状态区（成功提示/人话错误），不依赖 toast */
    setStatus(type, msg) {
      const el = document.getElementById("upload-status");
      if (!el) return;
      el.innerHTML = msg ? `<div class="upload-error-box ${type}">${escapeHtml(msg)}</div>` : "";
    },

    async uploadFile(file) {
      if (this.uploading) return;
      if (file.size > UPLOAD_MAX_SIZE) {
        this.setStatus("error", `文件过大 (${(file.size / (1024 * 1024)).toFixed(1)}MB)，最大支持 50MB`);
        return;
      }

      const ext = file.name.substring(file.name.lastIndexOf(".")).toLowerCase();
      if (!UPLOAD_ALLOWED_EXTENSIONS.includes(ext)) {
        this.setStatus("error", `不支持的文件格式: ${ext}。支持 ${UPLOAD_ALLOWED_EXTENSIONS.join(" / ")}`);
        return;
      }

      this.uploading = true;
      this.setStatus("info", `正在上传并加载 ${escapeHtml(file.name)}（${(file.size / (1024 * 1024)).toFixed(1)}MB）…`);

      try {
        const base64 = await this.fileToBase64(file);
        const res = await api.fetch("/upload", {
          method: "POST",
          body: JSON.stringify({
            filename: file.name,
            content: base64,
            format: ext.slice(1),
          }),
        });

        if (res.data) {
          const loaded = res.data.loaded;
          if (loaded && loaded.ok) {
            // v0.10.1: 成功 → 关弹窗 → 定位新表 → 下半区预览 + 体检卡 + 建议问句
            this.closeModal(true);
            Dashboard.showToast(`已加载为表 \`${loaded.tableName}\`（${loaded.rowCount} 行 ${loaded.columnCount} 列）`, "success", 5000);
            await Dashboard.showUploadedTable(loaded);
          } else if (loaded && !loaded.ok) {
            this.setStatus("warning", `上传成功，但自动建表未完成：${loaded.reason}`);
          } else {
            this.closeModal(true);
            Dashboard.showToast(`上传成功: ${res.data.originalName} (${res.data.sizeFormatted})`, "success");
          }
        } else {
          this.setStatus("error", "上传响应为空，请重试");
        }
      } catch (err) {
        // err.message 已经是 toApiError 映射后的人话（如 413 → 文件超过大小限制）
        this.setStatus("error", `上传失败：${err.message}`);
      } finally {
        this.uploading = false;
      }
    },

    fileToBase64(file) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          const result = String(reader.result);
          const commaIdx = result.indexOf(",");
          resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
        };
        reader.onerror = () => reject(new Error("文件读取失败"));
        reader.readAsDataURL(file);
      });
    },
  };

  // ========================================================================
  // Module: 知识页编辑折叠区（v0.35）
  //   口径中心是只读审计视图；字段字典 / 指标口径 / 已验证口径三个编辑区
  //   挂在它下方，默认收起。折叠只切 display，不重建容器内容——
  //   因此 EditGuard 的未保存修改不会因为展开/收起或子 Tab 切换而丢失。
  // ========================================================================

  const KnowledgeSections = {
    /** 展开状态必须跨重渲染保留（口径中心刷新只替换自己的容器） */
    expanded: { dictionary: false, metrics: false, verified: false },

    isExpanded(id) {
      return !!this.expanded[id];
    },

    apply(id) {
      const body = document.getElementById(`knowledge-section-${id}`);
      const arrow = document.getElementById(`knowledge-section-${id}-arrow`);
      const open = this.isExpanded(id);
      if (body) body.style.display = open ? "" : "none";
      if (arrow) {
        arrow.classList.toggle("expanded", open);
        arrow.textContent = open ? "▾" : "▸";
      }
    },

    /** 用户点标题栏：纯开关，不弹确认（内容不重建，未保存的编辑仍在） */
    toggle(id) {
      if (!(id in this.expanded)) return;
      this.expanded[id] = !this.expanded[id];
      this.apply(id);
    },

    /** 深链 / 抽屉跳转：展开并滚到该区（幂等，已展开也滚动） */
    expand(id) {
      if (!(id in this.expanded)) return;
      this.expanded[id] = true;
      this.apply(id);
      const body = document.getElementById(`knowledge-section-${id}`);
      // 滚整个折叠分组（含标题栏），只滚内容会把标题顶出视口
      const target = (body && body.closest(".reports-collapsed-group")) || body;
      if (target && target.scrollIntoView) target.scrollIntoView({ block: "start" });
    },

    collapse(id) {
      if (!(id in this.expanded)) return;
      this.expanded[id] = false;
      this.apply(id);
    },
  };

  // ========================================================================
  // Module: 数据字典
  // ========================================================================

  const DictionariesModule = {
    currentTable: null,
    currentRevision: -1,
    currentStatusFilter: "", // "", "pending", "high", "low", "uncertain", "user-corrected"
    lastEntry: null, // 缓存用于前端筛选
    /** v0.10.1: 当前处于编辑态的字段（null = 全部查看态） */
    editingCol: null,

    /**
     * v0.10.2: 加载字段字典分区（不再有自己的表下拉——跟随全局选中表）。
     * @param targetTable 全局选中的表；为空时回退到字典列表第一个
     */
    async load(targetTable) {
      showLoading("dictionaries-content");
      try {
        const res = await api.fetch("/dictionaries");
        const { tables, revision } = res.data;
        this.currentRevision = revision;

        if (tables.length === 0) {
          document.getElementById("dictionaries-content").innerHTML = '<p class="empty-state">暂无数据字典。请先在 TUI 中加载数据集。</p>';
          return;
        }

        const html = `
          <div style="display:flex;gap:8px;margin-bottom:16px;flex-wrap:wrap;align-items:center">
            <button class="btn btn-sm" onclick="DictionariesModule.batchConfirmHighConfidence()">确认高置信度</button>
            <button class="btn btn-sm" onclick="DictionariesModule.exportMarkdown()">导出 Markdown</button>
            <span id="dict-save-status" class="save-status"></span>
          </div>
          <div id="dict-table-content"></div>
        `;

        document.getElementById("dictionaries-content").innerHTML = html;

        // 目标表：全局选中表优先；不在字典列表中时仍尝试加载（后端会返回可用错误）
        const tableName = (targetTable && tables.some((t) => t.name === targetTable))
          ? targetTable
          : (targetTable || tables[0].name);
        await this.loadTable(tableName);
      } catch (err) {
        showError("dictionaries-content", `加载失败: ${err.message}`);
      }
    },

    /** v0.10.2: 全局切表联动入口（EditGuard 检查由选择器统一处理） */
    async setTable(tableName) {
      this.editingCol = null;
      EditGuard.unmark("dict");
      await this.loadTable(tableName);
    },

    async loadTable(tableName) {
      this.currentTable = tableName;
      showLoading("dict-table-content");
      try {
        const res = await api.fetch(`/dictionaries/${encodeURIComponent(tableName)}`);
        const { entry, revision } = res.data;
        this.currentRevision = revision;
        this.lastEntry = entry; // 缓存用于前端筛选
        this.renderTable();
      } catch (err) {
        showError("dict-table-content", `加载表失败: ${err.message}`);
      }
    },

    /**
     * v0.10.1: 从缓存的 lastEntry 渲染字段字典表格。
     * editingCol 为 null 时全部行是查看态（只读文本 + [修改]）；
     * 编辑态行显示输入框 + [保存] [取消]。
     */
    renderTable() {
      const entry = this.lastEntry;
      const tableName = this.currentTable;
      const container = document.getElementById("dict-table-content");
      if (!container) return;

      if (!entry || entry.columns.length === 0) {
        container.innerHTML = `<p class="empty-state">表 "${escapeHtml(tableName)}" 无字段信息</p>`;
        return;
      }

      const statusTagClass = { "ai-guessed": "status-ai-guessed", "user-confirmed": "status-user-confirmed", "user-corrected": "status-user-corrected", uncertain: "status-uncertain" };
      const isEditing = (colName) => this.editingCol === colName;

      const html = `
          <div class="filter-tabs" style="display:flex;gap:4px;margin-bottom:12px;flex-wrap:wrap">
            <button class="filter-tab ${!this.currentStatusFilter ? 'active' : ''}" onclick="DictionariesModule.filterStatus('')">全部</button>
            <button class="filter-tab ${this.currentStatusFilter === 'pending' ? 'active' : ''}" onclick="DictionariesModule.filterStatus('pending')">待确认</button>
            <button class="filter-tab ${this.currentStatusFilter === 'high' ? 'active' : ''}" onclick="DictionariesModule.filterStatus('high')">高置信度</button>
            <button class="filter-tab ${this.currentStatusFilter === 'low' ? 'active' : ''}" onclick="DictionariesModule.filterStatus('low')">低置信度</button>
            <button class="filter-tab ${this.currentStatusFilter === 'uncertain' ? 'active' : ''}" onclick="DictionariesModule.filterStatus('uncertain')">不确定</button>
            <button class="filter-tab ${this.currentStatusFilter === 'user-corrected' ? 'active' : ''}" onclick="DictionariesModule.filterStatus('user-corrected')">用户已修正</button>
          </div>
          <div class="table-container">
            <table class="data-table">
              <thead>
                <tr>
                  <th style="width:30px"><input type="checkbox" id="dict-select-all" /></th>
                  <th>字段名</th>
                  <th style="width:80px">类型</th>
                  <th style="width:92px">状态</th>
                  <th>业务含义</th>
                  <th style="width:160px">备注</th>
                  <th style="width:100px">AI 建议</th>
                  <th style="width:120px"></th>
                </tr>
              </thead>
              <tbody>
                ${entry.columns.map((col) => {
                  const hasSuggestion = col.suggestion && Object.keys(col.suggestion).length > 0;
                  const confLevel = col.suggestion?.confidenceLevel || "";
                  const confLabel = confLevel === "high" ? "高" : confLevel === "medium" ? "中" : confLevel === "low" ? "低" : "";
                  const confClass = confLevel === "high" ? "confidence-high" : confLevel === "medium" ? "confidence-medium" : confLevel === "low" ? "confidence-low" : "";
                  const editing = isEditing(col.name);
                  const meaningText = col.userMeaning || col.inferredMeaning || "-";
                  const notesText = col.notes || "-";

                  return `
                  <tr data-column="${escapeHtml(col.name)}">
                    <td><input type="checkbox" class="dict-col-check" value="${escapeHtml(col.name)}" ${col.status === "uncertain" ? "" : "checked"} /></td>
                    <td style="font-family:var(--font-mono);font-size:12px;color:var(--accent2)">${escapeHtml(col.name)}</td>
                    <td style="font-size:11px;color:var(--muted)">${escapeHtml(col.type)}</td>
                    <td>
                      ${editing
                        ? `<select class="select dict-status-select" data-col="${escapeHtml(col.name)}" style="font-size:11px;padding:2px 4px">
                            ${Object.entries(STATUS_LABELS).map(([k, v]) =>
                              `<option value="${k}" ${col.status === k ? "selected" : ""}>${v}</option>`
                            ).join("")}
                          </select>`
                        : `<span class="tag ${statusTagClass[col.status] || ""}" title="状态：${STATUS_LABELS[col.status] || col.status}">${STATUS_LABELS[col.status] || col.status}</span>`}
                    </td>
                    <td>
                      ${editing
                        ? `<input class="inline-edit dict-edit-meaning" data-col="${escapeHtml(col.name)}" value="${escapeHtml(col.userMeaning ?? col.inferredMeaning ?? "")}" placeholder="业务含义（留空清除）" style="width:100%" />`
                        : `<span class="ve-value ${meaningText === "-" ? "ve-placeholder" : ""}">${escapeHtml(meaningText)}</span>`}
                    </td>
                    <td>
                      ${editing
                        ? `<input class="inline-edit dict-edit-notes" data-col="${escapeHtml(col.name)}" value="${escapeHtml(col.notes || "")}" placeholder="备注" style="width:100%" />`
                        : `<span class="ve-value ${notesText === "-" ? "ve-placeholder" : ""}">${escapeHtml(notesText)}</span>`}
                    </td>
                    <td>
                      ${hasSuggestion ? `
                        <div style="display:flex;flex-direction:column;gap:2px">
                          <div style="display:flex;gap:4px;align-items:center">
                            ${confLabel ? `<span class="tag ${confClass}">${confLabel}</span>` : ""}
                            <span style="font-size:11px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:80px" title="${escapeHtml(col.suggestion.meaning || "")}">${escapeHtml(col.suggestion.meaning || "")}</span>
                            <button class="btn btn-sm" style="font-size:10px;padding:1px 4px" onclick="event.stopPropagation();DictionariesModule.toggleEvidence(${jsArg(col.name)})">详情</button>
                          </div>
                          <div id="evidence-detail-${escapeHtml(col.name)}" style="display:none;font-size:10px;color:var(--muted);padding:4px;background:var(--surface2);border-radius:4px;margin-top:2px">
                            ${col.suggestion.evidence && col.suggestion.evidence.length > 0 ? `
                              <div style="margin-bottom:4px">
                                <strong>推断依据:</strong>
                                <ul style="margin:2px 0 0 12px;padding:0">
                                  ${col.suggestion.evidence.map((e) => `<li>${escapeHtml(e)}</li>`).join("")}
                                </ul>
                              </div>
                            ` : ""}
                            ${col.suggestion.uncertainties && col.suggestion.uncertainties.length > 0 ? `
                              <div>
                                <strong style="color:var(--warning)">不确定点:</strong>
                                <ul style="margin:2px 0 0 12px;padding:0">
                                  ${col.suggestion.uncertainties.map((u) => `<li>${escapeHtml(u)}</li>`).join("")}
                                </ul>
                              </div>
                            ` : ""}
                          </div>
                        </div>
                      ` : `<span style="font-size:11px;color:var(--muted)">-</span>`}
                    </td>
                    <td>
                      <div style="display:flex;gap:4px;flex-wrap:wrap">
                        ${hasSuggestion ? `
                          <button class="btn btn-sm" style="font-size:11px;padding:1px 6px" onclick="event.stopPropagation();DictionariesModule.reviewColumn(${jsArg(col.name)},'confirm')">确认</button>
                          <button class="btn btn-sm" style="font-size:11px;padding:1px 6px" onclick="event.stopPropagation();DictionariesModule.reviewColumn(${jsArg(col.name)},'correct')">修正</button>
                          <button class="btn btn-sm" style="font-size:11px;padding:1px 6px" onclick="event.stopPropagation();DictionariesModule.reviewColumn(${jsArg(col.name)},'uncertain')">不确定</button>
                        ` : ""}
                        ${editing
                          ? `<button class="btn btn-sm" style="font-size:11px;padding:1px 6px" onclick="DictionariesModule.saveColumn(${jsArg(col.name)})">保存</button>
                             <button class="btn btn-sm" style="font-size:11px;padding:1px 6px" onclick="DictionariesModule.cancelRowEdit()">取消</button>`
                          : `<button class="btn btn-sm" style="font-size:11px;padding:1px 6px" onclick="DictionariesModule.startEdit(${jsArg(col.name)})">修改</button>`}
                      </div>
                    </td>
                  </tr>
                `;
                }).join("")}
              </tbody>
            </table>
          </div>
          <div style="margin-top:12px;display:flex;gap:8px;align-items:center;flex-wrap:wrap">
            <button class="btn btn-sm" onclick="DictionariesModule.batchConfirm()">确认选中字段</button>
            <span style="font-size:12px;color:var(--muted)">勾选要确认的字段（uncertain 默认不勾选）</span>
          </div>
      `;

      container.innerHTML = html;

      // 绑定编辑态输入 → 标记未保存更改
      container.querySelectorAll(".dict-edit-meaning, .dict-edit-notes, .dict-status-select").forEach((el) => {
        el.addEventListener("input", () => EditGuard.mark("dict"));
        el.addEventListener("change", () => EditGuard.mark("dict"));
      });
    },

    /** v0.10.1: 进入某字段的编辑态（同表其他行回查看态；有未保存修改先确认） */
    async startEdit(colName) {
      if (this.editingCol === colName) return;
      if (this.editingCol && EditGuard.has("dict")) {
        const ok = await EditGuard.confirmDiscard("切换到其他字段将丢失未保存的修改，确定继续？");
        if (!ok) return;
      }
      this.editingCol = colName;
      EditGuard.unmark("dict");
      this.renderTable();
      const input = document.querySelector(`.dict-edit-meaning[data-col="${colName}"]`);
      if (input) { input.focus(); input.select(); }
    },

    /** v0.10.1: 取消编辑，回到查看态（丢弃未保存修改） */
    cancelRowEdit() {
      this.editingCol = null;
      EditGuard.unmark("dict");
      this.renderTable();
    },

    async saveColumn(colName) {
      const row = document.querySelector(`tr[data-column="${colName}"]`);
      if (!row) return;

      const meaningInput = row.querySelector(".dict-edit-meaning");
      const notesInput = row.querySelector(".dict-edit-notes");
      const statusSelect = row.querySelector(".dict-status-select");

      const updates = { expectedRevision: this.currentRevision };
      if (meaningInput) updates.userMeaning = meaningInput.value;
      if (notesInput) updates.notes = notesInput.value;
      if (statusSelect) updates.status = statusSelect.value;

      const status = document.getElementById("dict-save-status");
      status.textContent = "保存中...";
      status.className = "save-status saving";

      try {
        const res = await api.fetch(`/dictionaries/${encodeURIComponent(this.currentTable)}/${encodeURIComponent(colName)}`, {
          method: "PATCH",
          body: JSON.stringify(updates),
        });
        this.currentRevision = res.data.revision;
        status.textContent = "已保存";
        status.className = "save-status saved";
        setTimeout(() => { status.textContent = ""; }, 2000);
        // v0.10.1: 保存成功 → 回查看态并刷新
        this.editingCol = null;
        EditGuard.unmark("dict");
        await this.loadTable(this.currentTable);
      } catch (err) {
        if (err.code === "REVISION_CONFLICT") {
          status.textContent = "版本冲突，请刷新";
          status.className = "save-status conflict";
        } else {
          status.textContent = `保存失败: ${err.message}`;
          status.className = "save-status error";
        }
      }
    },

    async batchConfirm() {
      const checks = document.querySelectorAll(".dict-col-check:checked");
      const columns = Array.from(checks).map((c) => c.value);
      if (columns.length === 0) { showToast("请先勾选要确认的字段", "warning"); return; }
      const ok = await showConfirm(`确认 ${columns.length} 个字段？`, { title: "批量确认" });
      if (!ok) return;

      const status = document.getElementById("dict-save-status");
      status.textContent = "保存中...";
      status.className = "save-status saving";

      try {
        const res = await api.fetch(`/dictionaries/${encodeURIComponent(this.currentTable)}`, {
          method: "PATCH",
          body: JSON.stringify({ operation: "confirm-selected", columns, expectedRevision: this.currentRevision }),
        });
        this.currentRevision = res.data.revision;
        status.textContent = "已保存";
        status.className = "save-status saved";
        setTimeout(() => { status.textContent = ""; }, 2000);
        // v0.10.1: 批量操作后回查看态
        this.editingCol = null;
        EditGuard.unmark("dict");
        await this.loadTable(this.currentTable);
      } catch (err) {
        status.textContent = err.code === "REVISION_CONFLICT" ? "版本冲突" : `失败: ${err.message}`;
        status.className = "save-status error";
      }
    },

    // v0.10.1: AI 推断入口已撤除（runInference 移除）；后端 /infer 路由保留但前端不再触发

    async reviewColumn(colName, action) {
      const body = { action, expectedRevision: this.currentRevision };
      if (action === "correct") {
        const newMeaning = await showPrompt("输入修正后的含义：");
        if (!newMeaning) return;
        body.description = newMeaning;
      }
      try {
        const res = await api.fetch(`/dictionaries/${encodeURIComponent(this.currentTable)}/${encodeURIComponent(colName)}/review`, {
          method: "PATCH",
          body: JSON.stringify(body),
        });
        this.currentRevision = res.data.revision;
        await this.loadTable(this.currentTable);
      } catch (err) {
        showToast(`审核失败: ${err.message}`, "error");
      }
    },

    async batchConfirmHighConfidence() {
      const ok = await showConfirm("批量确认所有高/中置信度的 AI 推断？", { title: "批量确认" });
      if (!ok) return;
      const status = document.getElementById("dict-save-status");
      status.textContent = "提交中...";
      status.className = "save-status saving";
      try {
        const res = await api.fetch(`/dictionaries/${encodeURIComponent(this.currentTable)}`, {
          method: "PATCH",
          body: JSON.stringify({ operation: "batch-confirm-high-confidence", expectedRevision: this.currentRevision }),
        });
        this.currentRevision = res.data.revision;
        status.textContent = `已确认 ${res.data.confirmed} 个字段`;
        status.className = "save-status saved";
        setTimeout(() => { status.textContent = ""; }, 3000);
        this.editingCol = null;
        EditGuard.unmark("dict");
        await this.loadTable(this.currentTable);
      } catch (err) {
        status.textContent = err.code === "REVISION_CONFLICT" ? "版本冲突" : `失败: ${err.message}`;
        status.className = "save-status error";
      }
    },

    async exportMarkdown() {
      try {
        const res = await fetch(`/api/dictionaries/${encodeURIComponent(this.currentTable)}/export?format=markdown`, { headers: { "Accept": "text/markdown" } });
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `${this.currentTable}-dictionary.md`;
        a.click();
        URL.revokeObjectURL(url);
      } catch (err) {
        showToast(`导出失败: ${err.message}`, "error");
      }
    },

    toggleEvidence(colName) {
      const el = document.getElementById(`evidence-detail-${colName}`);
      if (el) {
        el.style.display = el.style.display === "none" ? "block" : "none";
      }
    },

    filterStatus(status) {
      this.currentStatusFilter = status;
      // 不重新请求 API，只前端过滤
      this.applyStatusFilter();
    },

    applyStatusFilter() {
      const rows = document.querySelectorAll("#dict-table-content tbody tr");
      rows.forEach((row) => {
        if (!this.currentStatusFilter) {
          row.style.display = "";
          return;
        }
        const colName = row.dataset.column;
        // 从缓存的 entry 中查找
        if (!this.lastEntry) { row.style.display = ""; return; }
        const col = this.lastEntry.columns.find((c) => c.name === colName);
        if (!col) { row.style.display = "none"; return; }

        let show = false;
        switch (this.currentStatusFilter) {
          case "pending":
            // 待确认 = 有 suggestion 且 status 为 ai-guessed
            show = col.status === "ai-guessed" && col.suggestion;
            break;
          case "high":
            show = col.suggestion?.confidenceLevel === "high";
            break;
          case "low":
            show = col.suggestion?.confidenceLevel === "low" || col.suggestion?.confidenceLevel === "medium";
            break;
          case "uncertain":
            show = col.status === "uncertain";
            break;
          case "user-corrected":
            show = col.status === "user-corrected" || col.status === "user-confirmed";
            break;
        }
        row.style.display = show ? "" : "none";
      });
    },
  };

  // ========================================================================
  // Module: 表卡片（v0.10 A-3 / v0.10.1 两态化：查看态只读 + [AI 起草][修改]，编辑态输入框 + [保存][取消][确认]）
  //   v0.35: 查看态恢复 [AI 起草]（调后端 draft API）；空卡片文案引导手动填写
  // ========================================================================

  const TABLE_CARD_STATUS_LABELS = {
    "ai-drafted": "AI 起草",
    "user-confirmed": "已确认",
  };

  const TableCardsModule = {
    currentTable: null,
    currentRevision: -1,
    /** v0.10.1: 当前渲染模式（view=查看态 / edit=编辑态），切表时回 view */
    mode: "view",
    /** tableName -> card（与数据 Tab 的摘要行共享 window._tableCardsCache） */
    cardsCache: {},

    /**
     * v0.10.2: 加载表卡片分区（不再有自己的表下拉——跟随全局选中表）。
     * @param targetTable 全局选中的表；为空时回退到"数据集 ∪ 已有卡片"的第一个
     */
    async load(targetTable) {
      showLoading("table-cards-content");
      try {
        const res = await api.fetch("/table-cards");
        const { cards, revision } = res.data;
        this.currentRevision = revision;
        this.cardsCache = {};
        (cards || []).forEach((c) => { this.cardsCache[c.tableName] = c; });
        window._tableCardsCache = this.cardsCache;

        // 表清单 = 已加载数据集 ∪ 已有卡片的表
        let datasetNames = [];
        try {
          const dsRes = await api.fetch("/datasets");
          datasetNames = (dsRes.data || []).map((d) => d.name);
        } catch { /* 引擎不可用时仍可编辑已有卡片 */ }
        const tableNames = [...new Set([...datasetNames, ...Object.keys(this.cardsCache)])];

        if (tableNames.length === 0) {
          // v0.11 P2: 富空态（沿用原提示文案 + 上传行动按钮）
          // v0.28：与数据页同一口径——「上传数据」之外也给连接数据库入口
          document.getElementById("table-cards-content").innerHTML = buildEmptyStateHtml(
            "database",
            "暂无数据集。连接 MySQL / SQLite 数据库，或通过右上角「＋ 上传数据」加载本地文件，即可创建表卡片。",
            '<button class="btn btn-sm" onclick="ProjectsModule.openConnectTab()">＋ 连接数据库</button>' +
            '<button class="btn btn-sm" onclick="Dashboard.openUploadModal()">＋ 上传数据</button>'
          );
          return;
        }

        const html = `
          <div style="display:flex;gap:8px;margin-bottom:12px;flex-wrap:wrap">
            <span id="tc-save-status" class="save-status"></span>
          </div>
          <div id="tc-editor"></div>
        `;
        document.getElementById("table-cards-content").innerHTML = html;

        // 目标表：全局选中表优先；不在清单中时也照常渲染（显示"暂无卡片"引导手动填写）
        const tableName = (targetTable && tableNames.includes(targetTable))
          ? targetTable
          : (targetTable || tableNames[0]);
        this.renderEditor(tableName);
      } catch (err) {
        showError("table-cards-content", `加载失败: ${err.message}`);
      }
    },

    /** v0.10.2: 全局切表联动入口（EditGuard 检查由选择器统一处理） */
    setTable(tableName) {
      this.mode = "view";
      EditGuard.unmark("tc");
      this.renderEditor(tableName);
    },

    /** 渲染单表卡片（mode=view 查看态只读 + [修改]；mode=edit 编辑态输入框 + [保存][取消][确认]） */
    renderEditor(tableName) {
      this.currentTable = tableName;
      const card = this.cardsCache[tableName] || null;
      const editorEl = document.getElementById("tc-editor");
      if (!editorEl) return;

      const statusKey = card ? (card.stale ? "stale" : card.status) : "none";
      const badge = statusKey === "none"
        ? '<span class="tag">暂无卡片</span>'
        : statusKey === "stale"
          ? '<span class="tag status-uncertain">已过期</span>'
          : `<span class="tag ${card.status === "user-confirmed" ? "status-user-confirmed" : "status-ai-guessed"}">${TABLE_CARD_STATUS_LABELS[card.status] || card.status}</span>`;

      const headerHtml = `
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
          <div style="display:flex;gap:8px;align-items:center">
            <span class="card-title" style="margin:0">${escapeHtml(tableName)}</span>
            ${badge}
            ${card ? `<span style="font-size:11px;color:var(--muted)">更新于 ${formatDate(card.updatedAt)}</span>` : ""}
          </div>
          <div style="display:flex;gap:6px">
            ${this.mode === "edit"
              ? `<button class="btn btn-sm" onclick="TableCardsModule.cancelEdit()">取消</button>
                 <button class="btn btn-sm" onclick="TableCardsModule.save(false)">保存</button>
                 <button class="btn btn-sm" onclick="TableCardsModule.confirmCard()">确认</button>`
              // v0.14: 每屏最多一个实心主按钮（页头「＋ 上传数据」），卡内操作降为次要
              : `<button class="btn btn-sm" onclick="TableCardsModule.draft()">AI 起草</button>
                 <button class="btn btn-sm" onclick="TableCardsModule.startEdit()">修改</button>`}
          </div>
        </div>
      `;

      if (this.mode !== "edit") {
        // ===== 查看态：只读文本 =====
        const listHtml = (label, items) => (items.length > 0
          ? `<div><label style="font-size:12px;color:var(--muted)">${label}</label><div class="ve-value">${items.map((s) => escapeHtml(String(s))).join("<br>")}</div></div>`
          : "");
        const tags = card?.tags || [];
        editorEl.innerHTML = `
        <div class="card">
          ${headerHtml}
          ${statusKey === "none" ? `
            <p class="empty-state" style="text-align:left;margin:8px 0;font-size:12px">暂无表卡片。点击「修改」手动填写：一句话说清这张表是什么、适合什么、不含什么、什么时候来找它——Agent 写 SQL 前会通过 get_table_card 读取。</p>
          ` : ""}
          ${card && card.stale ? '<p class="empty-state" style="text-align:left;margin:8px 0;font-size:12px;color:var(--warning)">表结构已变化，卡片可能过期。点击「修改」核对后重新确认。</p>' : ""}
          <div style="display:flex;flex-direction:column;gap:10px;margin-top:8px">
            <div>
              <label style="font-size:12px;color:var(--muted)">一句话 summary</label>
              <div class="ve-value ${!card?.summary ? "ve-placeholder" : ""}">${card?.summary ? escapeHtml(card.summary) : "（待填写）"}</div>
            </div>
            ${listHtml("适合什么", card?.suitableFor || [])}
            ${listHtml("边界 / 已知坑", card?.boundaries || [])}
            ${listHtml("什么时候需要找它", card?.whenToUse || [])}
            ${tags.length > 0 ? `<div><label style="font-size:12px;color:var(--muted)">分类标签</label><div>${tags.map((t) => `<span class="tag tag-dataset">${escapeHtml(t)}</span>`).join(" ")}</div></div>` : ""}
          </div>
        </div>
      `;
        return;
      }

      // ===== 编辑态：输入框 + [取消][保存][确认] =====
      const val = (v) => Array.isArray(v) ? v.join("\n") : (v || "");
      editorEl.innerHTML = `
        <div class="card">
          ${headerHtml}
          <p class="empty-state" style="text-align:left;margin:8px 0;font-size:12px">一句话说清这张表是什么、适合什么、不含什么、什么时候来找它。Agent 写 SQL 前可通过 get_table_card 读取。</p>
          <div style="display:flex;flex-direction:column;gap:10px;margin-top:8px">
            <div>
              <label style="font-size:12px;color:var(--muted)">一句话 summary *</label>
              <textarea class="inline-edit" id="tc-summary" rows="2" placeholder="例：支付订单明细表，一行一笔已支付订单">${card ? escapeHtml(card.summary || "") : ""}</textarea>
            </div>
            <div>
              <label style="font-size:12px;color:var(--muted)">适合什么（每行一条）</label>
              <textarea class="inline-edit" id="tc-suitable" rows="2" placeholder="例：订单量/GMV 趋势分析">${card ? escapeHtml(val(card.suitableFor)) : ""}</textarea>
            </div>
            <div>
              <label style="font-size:12px;color:var(--muted)">边界 / 已知坑（每行一条）</label>
              <textarea class="inline-edit" id="tc-boundaries" rows="2" placeholder="例：只含 2025 年以后数据；不含已取消订单">${card ? escapeHtml(val(card.boundaries)) : ""}</textarea>
            </div>
            <div>
              <label style="font-size:12px;color:var(--muted)">什么时候需要找它（每行一条）</label>
              <textarea class="inline-edit" id="tc-when" rows="2" placeholder="例：用户问销售额/复购率时">${card ? escapeHtml(val(card.whenToUse)) : ""}</textarea>
            </div>
            <div>
              <label style="font-size:12px;color:var(--muted)">分类标签（逗号分隔，导航分组用）</label>
              <input class="inline-edit" id="tc-tags" value="${card ? escapeHtml((card.tags || []).join(", ")) : ""}" placeholder="例：订单, 交易" />
            </div>
          </div>
        </div>
      `;

      // 编辑态输入 → 标记未保存更改
      ["tc-summary", "tc-suitable", "tc-boundaries", "tc-when", "tc-tags"].forEach((id) => {
        const el = document.getElementById(id);
        if (el) el.addEventListener("input", () => EditGuard.mark("tc"));
      });
    },

    /** v0.10.1: 进入编辑态 */
    startEdit() {
      this.mode = "edit";
      EditGuard.unmark("tc");
      this.renderEditor(this.currentTable);
    },

    /** v0.10.1: 取消编辑，回查看态 */
    cancelEdit() {
      this.mode = "view";
      EditGuard.unmark("tc");
      this.renderEditor(this.currentTable);
    },

    /** 收集编辑器字段为 PUT body */
    collectFields() {
      const splitLines = (id) => document.getElementById(id).value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      return {
        summary: document.getElementById("tc-summary").value.trim(),
        suitableFor: splitLines("tc-suitable"),
        boundaries: splitLines("tc-boundaries"),
        whenToUse: splitLines("tc-when"),
        tags: document.getElementById("tc-tags").value.split(/[,，、]/).map((s) => s.trim()).filter(Boolean),
      };
    },

    async save(confirm, statusElOverride) {
      if (!this.currentTable) return;
      if (!confirm && !this.collectFields().summary) {
        showToast("summary 不能为空", "warning");
        return;
      }
      const status = statusElOverride || document.getElementById("tc-save-status");
      status.textContent = "保存中...";
      status.className = "save-status saving";
      try {
        const body = this.collectFields();
        if (confirm) body.status = "user-confirmed";
        const res = await api.fetch(`/table-cards/${encodeURIComponent(this.currentTable)}`, {
          method: "PUT",
          body: JSON.stringify({ ...body, expectedRevision: this.currentRevision }),
        });
        this.currentRevision = res.data.revision ?? this.currentRevision;
        if (res.data.card) this.cardsCache[this.currentTable] = res.data.card;
        window._tableCardsCache = this.cardsCache;
        status.textContent = confirm ? "已确认" : "已保存";
        status.className = "save-status saved";
        setTimeout(() => { status.textContent = ""; }, 2000);
        // v0.10.1: 保存/确认成功 → 回查看态
        this.mode = "view";
        EditGuard.unmark("tc");
        this.renderEditor(this.currentTable);
      } catch (err) {
        status.textContent = err.code === "REVISION_CONFLICT" ? "版本冲突，请刷新" : `失败: ${err.message}`;
        status.className = "save-status error";
      }
    },

    async confirmCard() {
      if (!this.collectFields().summary) {
        showToast("请先填写 summary 再确认", "warning");
        return;
      }
      await this.save(true);
    },

    // v0.35: AI 起草入口恢复（后端 POST /api/table-cards/:table/draft）；
    // 起草结果整卡替换、状态回 ai-drafted，需用户核对后确认
    async draft() {
      if (!this.currentTable) return;
      const status = document.getElementById("tc-save-status");
      if (status) {
        status.textContent = "AI 起草中…";
        status.className = "save-status saving";
      }
      try {
        const res = await api.fetch(`/table-cards/${encodeURIComponent(this.currentTable)}/draft`, {
          method: "POST",
          body: JSON.stringify({}),
        });
        this.currentRevision = res.data.revision ?? this.currentRevision;
        if (res.data.card) {
          this.cardsCache[this.currentTable] = res.data.card;
          window._tableCardsCache = this.cardsCache;
        }
        this.renderEditor(this.currentTable);
        showToast("已起草，请核对后确认", "success");
      } catch (err) {
        let msg;
        if (err.code === "LLM_UNAVAILABLE") msg = "未配置 AI 模型，无法起草，请手动填写";
        else if (err.code === "PROJECT_ENGINE_UNAVAILABLE") msg = "数据库暂不可用，无法起草";
        else if (err.code === "TABLE_NOT_FOUND") msg = "表不存在";
        else msg = `起草失败: ${err.message}`;
        if (status) {
          status.textContent = msg;
          status.className = "save-status error";
        }
        showToast(msg, "warning");
      }
    },
  };

  /**
   * v0.10 A-3: 数据 Tab 表预览头部的卡片 summary 一行。
   * 优先读 window._tableCardsCache（语义 Tab 刷新过）；缓存缺失时拉一次全量卡片。
   * 无卡片显示占位提示。
   */
  async function renderDatasetCardSummary(tableName) {
    const container = document.getElementById("dataset-card-summary");
    if (!container) return;
    try {
      if (!window._tableCardsCache) {
        const res = await api.fetch("/table-cards");
        window._tableCardsCache = {};
        ((res.data && res.data.cards) || []).forEach((c) => { window._tableCardsCache[c.tableName] = c; });
      }
      const card = window._tableCardsCache[tableName];
      if (card && card.summary) {
        const staleTag = card.stale ? ' <span class="tag status-uncertain">已过期</span>' : "";
        const badge = card.status === "user-confirmed"
          ? '<span class="tag status-user-confirmed">已确认</span>'
          : '<span class="tag status-ai-guessed">AI 起草</span>';
        container.innerHTML = `
          <div class="profile-line" style="margin-bottom:8px">
            <span class="profile-icon">🗂️</span><span class="profile-label">表卡片</span>
            <span>${badge}${staleTag} ${escapeHtml(card.summary)}</span>
          </div>`;
      } else {
        // v0.17: 表卡片已是独立子 Tab，预览区不再重复营销占位行
        container.innerHTML = "";
      }
    } catch { /* 卡片摘要失败不影响预览 */ }
  }

  // ========================================================================
  // 数据体检卡（v0.10 A-2：消费上传响应 loaded.dataProfile 结构化字段）
  // ========================================================================

  /**
   * 渲染数据体检卡 HTML。
   * v0.11 P2: 「行×列 / 缺失列 / 时间跨度 / 疑似主键」重排为一行 KPI stat tile
   * （mono 大字号数字 + 小标签，细节信息移入 title 悬浮提示）；
   * 维度线索保留为下方明细行；建议问句渲染为 chip 列表（每条带「复制」按钮，
   * 复制走 copyToClipboard，自带 toast 提示）。profile 缺失时调用方直接不渲染卡片。
   */
  function buildProfileCardHtml(profile) {
    const fmtPct = (v) => `${Number(v).toFixed(1)}%`;

    // 缺失列数 = 需关注 + 严重；无缺失时显示 0
    const missingCount = (profile.missingColumns?.length || 0) + (profile.severeMissingColumns?.length || 0);
    // 悬浮提示保留原有明细（严重 >80% / 需关注 >30%），避免信息丢失
    const missingBits = [];
    if (profile.severeMissingColumns && profile.severeMissingColumns.length > 0) {
      missingBits.push(`严重：${profile.severeMissingColumns.map((c) => `${c.name} ${fmtPct(c.nullPercentage)}`).join("、")}`);
    }
    if (profile.missingColumns && profile.missingColumns.length > 0) {
      missingBits.push(`需关注：${profile.missingColumns.map((c) => `${c.name} ${fmtPct(c.nullPercentage)}`).join("、")}`);
    }
    const missingTitle = missingBits.length > 0 ? ` title="${escapeHtml(missingBits.join("｜"))}"` : "";

    // 时间跨度只取 min~max 的日期部分（YYYY-MM-DD）
    // v0.14: 修掉「时间跨度 · 时间跨度」重复文案；缺失时用占位符 + 无时间列
    const timeSpan = profile.timeSpan || null;
    const spanValue = timeSpan ? `${toDatePart(timeSpan.min)} ~ ${toDatePart(timeSpan.max)}` : "—";
    const spanLabel = timeSpan ? `时间跨度 · ${escapeHtml(timeSpan.column)}` : "无时间列";

    // 疑似主键重复：KPI 显示命中列数，明细进悬浮提示
    const pkSuspicion = profile.primaryKeySuspicion || [];
    const pkTitle = pkSuspicion.length > 0
      ? ` title="${escapeHtml(pkSuspicion.map((p) => `${p.column}（${p.duplicateCount} 个重复值）`).join("、"))}"`
      : "";

    // v0.14: 轻量 stat tile（透明底 + 顶部 3px 语义色），数字 mono + tabular-nums
    const kpiRowHtml = `
      <div class="kpi-row">
        <div class="kpi-tile kpi-accent-brand">
          <span class="kpi-value">${Number(profile.rowCount || 0).toLocaleString()}</span>
          <span class="kpi-label">行 × ${Number(profile.columnCount || 0).toLocaleString()} 列</span>
        </div>
        <div class="kpi-tile kpi-accent-warning"${missingTitle}>
          <span class="kpi-value">${missingCount}</span>
          <span class="kpi-label">缺失列${missingCount === 0 ? "（无缺失）" : ""}</span>
        </div>
        <div class="kpi-tile kpi-accent-info">
          <span class="kpi-value kpi-value-range">${spanValue}</span>
          <span class="kpi-label">${spanLabel}</span>
        </div>
        <div class="kpi-tile kpi-accent-danger"${pkTitle}>
          <span class="kpi-value">${pkSuspicion.length}</span>
          <span class="kpi-label">疑似主键重复</span>
        </div>
      </div>
    `;

    // 候选维度 / 恒定列（保留原明细行，不属于本次 KPI 化范围）
    const dimBits = [];
    if (profile.lowCardinalityColumns && profile.lowCardinalityColumns.length > 0) {
      dimBits.push(`候选维度：${profile.lowCardinalityColumns.slice(0, 5).map((c) => `${escapeHtml(c.name)}(${c.approxUnique})`).join("、")}`);
    }
    if (profile.constantColumns && profile.constantColumns.length > 0) {
      dimBits.push(`恒定列（无区分度）：${profile.constantColumns.slice(0, 5).map(escapeHtml).join("、")}`);
    }
    const dimsHtml = dimBits.length > 0
      ? `<div class="profile-line"><span class="profile-icon">🧩</span><span class="profile-label">维度线索</span><span>${dimBits.join("｜")}</span></div>`
      : "";
    const dimsSection = dimsHtml ? `<div class="profile-sections">${dimsHtml}</div>` : "";

    // 建议问句：chip 列表，每条带「复制」按钮（复制后 toast 提示）
    const questions = profile.suggestedQuestions || [];
    const questionsHtml = questions.length > 0 ? `
      <div class="profile-questions">
        <div class="profile-questions-title">💡 建议问句</div>
        <div class="profile-question-chips">
          ${questions.map((q) => `
            <span class="question-chip">
              <span class="question-chip-text">${escapeHtml(q)}</span>
              <button type="button" class="btn btn-sm chip-copy-btn" onclick="Dashboard.copyQuestion(this, ${JSON.stringify(q).replace(/"/g, "&quot;")})">复制</button>
            </span>
          `).join("")}
        </div>
      </div>
    ` : "";

    return `
      <div class="profile-card">
        <div class="profile-card-header">
          <span class="profile-card-title">${escapeHtml(profile.tableName)}${profile.degraded ? "（大表，仅基础体检）" : ""}</span>
          <button class="btn btn-sm btn-ghost" onclick="DatasetsModule.loadStats()" style="margin-left:auto" title="按需计算：可能全表扫描或抽样">计算列统计</button>
        </div>
        ${kpiRowHtml}
        ${dimsSection}
        ${questionsHtml}
      </div>
    `;
  }

  /** v0.11: 取 ISO 字符串的日期部分（YYYY-MM-DD）；非标准格式原样返回 */
  function toDatePart(v) {
    const s = String(v ?? "");
    return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : s;
  }

  // ========================================================================
  // Module: 数据预览（v0.10.1：工作台上半区 = 表选择器；下半区 = 前 50 行预览 + 体检卡，
  //          预览容器静态位于 index.html 的 data-preview-section）
  // ========================================================================

  const DatasetsModule = {
    /** showTable 请求展示的表（下次 load 时优先选中，消费后清空） */
    requestedTable: null,
    /** 当前表的数据体检卡（上传响应注入；仅在该表预览时显示） */
    currentProfile: null,
    /** 当前选中的表名（切表取消时用于回退 select 值） */
    currentTableName: null,
    /** v0.35: `#dataset-stats` 里当前展示的统计属于哪张表（防跨表残留） */
    statsTable: null,
    /** 当前选中表的数据集条目（v0.27：远程表要拿 catalog/schema 透传给接口） */
    currentMeta: null,

    /**
     * v0.27：把 dataset 条目的远程身份转成查询参数。
     *
     * 远程表在 URL 路径里仍然只是裸表名（安全边界 `/^[\w-]+$/` 不放宽），
     * catalog/schema 一律走查询参数，服务端再用 listAttachedTables() 白名单校验。
     */
    queryOf(dataset) {
      if (!dataset || !dataset.remote || !dataset.catalog) return "";
      const q = new URLSearchParams({ catalog: dataset.catalog });
      if (dataset.schema) q.set("schema", dataset.schema);
      return `?${q.toString()}`;
    },

    /** 表名 → 数据集条目（找不到时按裸名当本地表处理） */
    metaOf(tableName) {
      if (this.currentMeta && this.currentMeta.name === tableName) return this.currentMeta;
      return (this.lastDatasets || []).find((d) => d.name === tableName) || null;
    },

    /**
     * 接口路径里的表名 + 查询参数（v0.27）
     *
     * 展示名是 `alias.table`，但路径参数只接受 `^[\w-]+$`（D-5 的安全边界），
     * 所以远程表要拆成「裸表名进路径 + catalog/schema 进查询参数」。
     */
    tableRef(tableName) {
      const meta = this.metaOf(tableName);
      const bare = meta?.remote ? String(meta.name).split(".").pop() : tableName;
      return { bare, q: this.queryOf(meta) };
    },

    async load() {
      showLoading("datasets-content");
      try {
        const res = await api.fetch("/datasets");
        const datasets = res.data;
        // 缓存列表，删除确认弹窗用它展示表规模
        this.lastDatasets = datasets;

        if (datasets.length === 0) {
          // v0.17: 主从布局——左侧空态也用富空态，右侧提示先选表
          // v0.28：连接数据库与上传数据并列——只写「上传」会让人以为远程库连不上
          document.getElementById("datasets-content").innerHTML = buildGuideEmptyStateHtml(
            "database",
            "暂无数据集",
            "连接 MySQL / SQLite 数据库，或点击「＋ 上传数据」加载本地文件。",
            '<button class="btn btn-sm btn-primary" onclick="ProjectsModule.openConnectTab()">＋ 连接数据库</button>' +
            '<button class="btn btn-sm" onclick="Dashboard.openUploadModal()">＋ 上传数据</button>'
          );
          document.getElementById("dataset-preview").innerHTML =
            '<p class="empty-state">上传或加载数据后，此处显示前 50 行预览。</p>';
          const profileEl = document.getElementById("dataset-profile");
          if (profileEl) profileEl.innerHTML = '<p class="empty-state">暂无体检数据</p>';
          this.clearStats();
          this.renderDetailHead(null);
          this.currentTableName = null;
          this.currentMeta = null;
          return;
        }

        const lastDataset = localStorage.getItem("dashboard-last-dataset");
        const selected = [this.requestedTable, lastDataset, datasets[0].name]
          .find((name) => name && datasets.some((d) => d.name === name));

        this.currentTableName = selected;
        this.currentMeta = datasets.find((d) => d.name === selected) || null;
        this.renderList(datasets, selected);
        this.renderDetailHead(this.currentMeta);

        const rowsSelect = document.getElementById("dataset-rows");
        const rows = rowsSelect ? rowsSelect.value : 50;

        await this.loadPreview(selected, rows);
        // v0.10.2: 体检卡常驻化——上传联动注入的画像直接用，否则走接口拉取
        if (this.currentProfile && this.currentProfile.tableName === selected) {
          this.renderProfileCard(selected);
        } else {
          this.fetchProfile(selected);
        }
      } catch (err) {
        showError("datasets-content", `加载失败: ${err.message}`);
      }
    },

    /** v0.17: 左侧表清单（选中态即全局选表）；v0.18: 按 schema 分组（本地 / 远程库） */
    renderList(datasets, selected) {
      const container = document.getElementById("datasets-content");
      if (!container) return;
      container.innerHTML = `
        <div class="master-head">
          <span class="master-title">数据集</span>
          <span class="count-badge">${datasets.length}</span>
        </div>
        <ul class="master-list" role="listbox" aria-label="数据集清单">
          ${datasets.map((d) => `
            <li>
              <button class="master-item ${d.name === selected ? "active" : ""}"
                      role="option" aria-selected="${d.name === selected}"
                      data-table="${escapeHtml(d.name)}"
                      onclick="DatasetsModule.onPick(this.dataset.table)">
                <span class="master-item-name ${d.remote ? "master-item-name--qualified" : ""}" title="${escapeHtml(d.name)}">${escapeHtml(d.name)}${d.remote ? ' <span class="project-kind-badge kind-mysql">远程</span>' : ""}</span>
                <span class="master-item-meta num">${d.rowCount == null ? "—" : (d.rowCount >= 0 ? Number(d.rowCount).toLocaleString() : "?")} × ${d.columnCount >= 0 ? d.columnCount : "?"}</span>
              </button>
            </li>
          `).join("")}
        </ul>
        <div class="master-foot">
          <button class="btn btn-sm btn-ghost" onclick="DatasetsModule.showStructure()">查看数据库结构</button>
        </div>
      `;
    },

    /**
     * v0.18: 数据库结构树（含 ATTACH 进来的远程库 schema）。
     *
     * 主页清单只列 main schema 的表（与 query_data 的可查范围一致）；
     * 结构树额外展开各远程 alias，回答"这个项目的库里到底有什么"。
     */
    async showStructure() {
      const cur = ProjectsModule.current();
      if (!cur) return;
      const panel = document.getElementById("data-sub-preview");
      const preview = document.getElementById("dataset-preview");
      if (!preview) return;
      // 切到预览子 Tab 展示结构树
      switchSubTab("data", "preview");
      showLoading("dataset-preview");

      try {
        const res = await api.fetch(`/projects/${cur.id}/structure`);
        const schemas = res.data?.schemas || [];

        if (schemas.length === 0) {
          preview.innerHTML = '<p class="empty-state">该项目还没有任何表。</p>';
          return;
        }

        preview.innerHTML = schemas.map((s) => `
          <div class="structure-schema">
            <div class="structure-schema-head">
              <span class="structure-schema-name num">${escapeHtml(s.schema)}</span>
              <span class="project-kind-badge kind-${s.kind === "local" ? "local" : "mysql"}">${s.kind === "local" ? "本地" : "远程"}</span>
              <span class="structure-schema-count num">${s.tables.length} 张表</span>
            </div>
            <table class="data-table structure-table">
              <thead><tr><th>表名</th><th style="width:100px">行数</th><th style="width:70px">列数</th><th>字段</th></tr></thead>
              <tbody>
                ${s.tables.map((t) => `
                  <tr>
                    <td class="num">${escapeHtml(t.name)}</td>
                    <td class="num">${t.rowCount >= 0 ? Number(t.rowCount).toLocaleString() : "—"}</td>
                    <td class="num">${t.columnCount >= 0 ? t.columnCount : "—"}</td>
                    <td class="structure-cols">${t.columns.slice(0, 8).map((c) => escapeHtml(c.name)).join("、")}${t.columns.length > 8 ? ` 等 ${t.columns.length} 列` : ""}</td>
                  </tr>
                `).join("")}
              </tbody>
            </table>
          </div>
        `).join("");
        if (panel) panel.scrollIntoView({ behavior: "smooth", block: "nearest" });
      } catch (err) {
        showError("dataset-preview", `结构加载失败: ${err.message}`);
      }
    },

    /** v0.17: 右侧详情头部（表名 + 规模 + 操作区） */
    renderDetailHead(meta) {
      const titleEl = document.getElementById("dataset-detail-title");
      const subEl = document.getElementById("dataset-detail-sub");
      const actionsEl = document.getElementById("dataset-detail-actions");
      if (titleEl) titleEl.textContent = meta ? meta.name : "未选择数据集";
      if (subEl) {
        // v0.27：远程表行数懒统计（null），显示 `—` 而不是 0
        subEl.textContent = meta
          ? `${meta.rowCount == null ? "—" : (meta.rowCount >= 0 ? Number(meta.rowCount).toLocaleString() : "?")} 行 × ${meta.columnCount >= 0 ? meta.columnCount : "?"} 列`
          : "";
      }
      if (actionsEl) {
        // 远程表只读：删除按钮不渲染，改为一枚只读徽标（D-6，不给可删的错觉）
        actionsEl.innerHTML = meta ? `
          <label class="header-field-label" for="dataset-rows">预览行数</label>
          <select class="select" id="dataset-rows" onchange="DatasetsModule.onRowsChange(this.value)">
            <option value="10">10</option>
            <option value="50" selected>50</option>
            <option value="100">100</option>
            <option value="200">200</option>
          </select>
          ${meta.remote
            ? '<span class="tag" style="background:var(--info-subtle);color:var(--info)" title="连接为 READ_ONLY，远程库表不能在本地删除">只读 · 远程库</span>'
            : '<button class="btn btn-sm btn-danger" onclick="DatasetsModule.deleteCurrent()" title="从 DuckDB 中永久删除该表">删除表</button>'}
        ` : "";
      }
    },

    /** 左侧点击切表（走全局入口，含 EditGuard） */
    async onPick(tableName) {
      if (tableName === this.currentTableName) return;
      const ok = await Dashboard.selectTable(tableName);
      if (ok) {
        this.currentMeta = (this.lastDatasets || []).find((d) => d.name === tableName) || null;
        this.renderList(this.lastDatasets || [], tableName);
        this.renderDetailHead(this.currentMeta);
      }
    },

    onRowsChange(rows) {
      if (this.currentTableName) this.loadPreview(this.currentTableName, rows);
    },

    /**
     * 删除当前选中的表（v0.12；v0.27 远程表 fail-closed）
     *
     * DROP TABLE 不可逆，故前端走 showConfirm 强确认，后端另要求 body.confirm === 表名，
     * 双重防误触。删表只作用于 DuckDB main schema（外部 ATTACH 库不在可选列表里），
     * 源文件与 SQL 历史保留。
     *
     * v0.27：远程表在详情头部就不渲染删除按钮，这里再加一道——按钮之外的入口
     * （控制台、脚本）也不能把远程表当本地表删。
     *
     * 删除后联动：清 localStorage 选中态 → 重载列表 → 跟随到剩余首表
     * （表卡片/字段字典分区同步切过去，避免仍指向已删表）。
     */
    async deleteCurrent() {
      const table = this.currentTableName;
      if (!table) {
        showToast("请先选择要删除的数据表", "warning");
        return;
      }

      if (this.metaOf(table)?.remote) {
        showToast("远程库表只读，不能删除", "warning");
        return;
      }

      // 有未保存的字典/卡片编辑时，删表会让这些编辑失去目标——复用既有丢弃语义
      if (!(await EditGuard.confirmDiscard("删除表将丢失未保存的修改，确定继续？"))) return;

      const meta = (this.lastDatasets || []).find((d) => d.name === table);
      const sizeHint = meta
        ? `${meta.rowCount == null ? "行数未知（远程表）" : meta.rowCount + " 行"} × ${meta.columnCount} 列`
        : "规模未知";

      const ok = await showConfirm(
        `确定要永久删除数据表「${table}」吗？`,
        {
          title: "删除数据表",
          confirmText: "永久删除",
          cancelText: "取消",
          detail: [
            `规模：${sizeHint}`,
            "",
            "此操作不可撤销，表将从 DuckDB 中彻底移除。",
            "同时清理：查询缓存、表卡片、数据字典条目。",
            "上传的源数据文件不会被删除。",
          ].join("\n"),
        }
      );
      if (!ok) return;

      try {
        await api.fetch(`/datasets/${encodeURIComponent(table)}`, {
          method: "DELETE",
          body: JSON.stringify({ confirm: table }),
        });

        // 清掉指向已删表的选中态，否则下次进入会选中一张不存在的表
        if (localStorage.getItem("dashboard-last-dataset") === table) {
          localStorage.removeItem("dashboard-last-dataset");
        }
        this.currentProfile = null;
        this.currentTableName = null;

        showToast(`已删除表「${table}」`, "success");
        await this.load();

        // load() 已选好剩余首表并写入 currentTableName，据此刷新右侧详情
        const next = this.currentTableName;
        if (next) {
          TableCardsModule.setTable(next);
          DictionariesModule.setTable(next);
        }
      } catch (err) {
        showToast(`删除失败: ${err.message}`, "error");
      }
    },

    /**
     * v0.10 A-2: 上传成功后由 Dashboard.showUploadedTable 调用——
     * 刷新数据集列表并定位到刚上传的表，附带体检卡（若有）。
     */
    async showTable(tableName, dataProfile) {
      this.requestedTable = tableName;
      this.currentProfile = dataProfile || null;
      try {
        await this.load();
      } finally {
        this.requestedTable = null;
      }
    },

    /** v0.35: 列统计按表按需计算，结果不能跨表残留——切表/空态统一走这里清空 */
    clearStats() {
      const el = document.getElementById("dataset-stats");
      if (el) el.innerHTML = "";
      this.statsTable = null;
    },

    /** 渲染/清除体检卡（仅在 currentProfile 属于当前表时显示） */
    renderProfileCard(tableName) {
      const container = document.getElementById("dataset-profile");
      if (!container) return;
      const profile = this.currentProfile;
      if (!profile || profile.tableName !== tableName) {
        container.innerHTML = "";
        // 列统计属于具体某张表：体检卡没了，旧表的统计也必须一起清掉
        this.clearStats();
        return;
      }
      // 换表后重新渲染体检卡：上一张表的列统计不能留在下面
      if (this.statsTable && this.statsTable !== tableName) this.clearStats();
      container.innerHTML = buildProfileCardHtml(profile);
    },

    /**
     * v0.10.2: 体检卡常驻化——从接口拉取任意选中表的画像。
     * 上传联动场景优先用 loaded.dataProfile 直接渲染，不走这里。
     */
    async fetchProfile(tableName) {
      const container = document.getElementById("dataset-profile");
      if (!container) return;
      container.innerHTML = '<p class="empty-state">体检数据加载中…</p>';
      this.clearStats();
      const q = this.queryOf(this.metaOf(tableName));
      const { bare } = this.tableRef(tableName);
      try {
        const res = await api.fetch(`/datasets/${encodeURIComponent(bare)}/profile${q}`);
        this.currentProfile = res.data.profile;
        this.renderProfileCard(tableName);
      } catch {
        container.innerHTML = '<p class="empty-state">暂无体检数据</p>';
      }
    },

    async loadPreview(tableName, rows) {
      showLoading("dataset-preview");
      // v0.10 A-3: 预览头部显示表卡片 summary 一行（无卡片显示占位提示）
      renderDatasetCardSummary(tableName);
      const { bare, q } = this.tableRef(tableName);
      const sep = q ? "&" : "?";
      try {
        const res = await api.fetch(`/datasets/${encodeURIComponent(bare)}/preview${q}${sep}rows=${rows}`);
        const { columns, rows: data, totalRowCount, returnedRows, calculationMode } = res.data;

        const modeTag = calculationMode === "full" ? "" : `<span class="tag" style="background:var(--warning-subtle);color:var(--warning);margin-left:4px">${calculationMode}</span>`;

        const html = `
          <div style="color:var(--muted);font-size:12px;margin-bottom:8px">
            ${returnedRows} 行 / ${totalRowCount < 0 ? "总数未知" : `${totalRowCount} 行`}${modeTag}
          </div>
          <div class="table-container">
            <table class="data-table">
              <thead><tr>${columns.map((c) => `<th>${escapeHtml(c.name)}<br><span style="font-weight:400;opacity:0.7;font-size:10px">${escapeHtml(c.type)}</span></th>`).join("")}</tr></thead>
              <tbody>${data.map((row) => `<tr>${row.map((v) => `<td>${escapeHtml(String(v ?? "NULL"))}</td>`).join("")}</tr>`).join("")}</tbody>
            </table>
          </div>
        `;

        document.getElementById("dataset-preview").innerHTML = html;
      } catch (err) {
        showError("dataset-preview", `预览失败: ${err.message}`);
      }
    },

    async loadStats() {
      const tableName = this.currentTableName;
      if (!tableName) return;
      showLoading("dataset-stats");
      const { bare, q } = this.tableRef(tableName);
      const sep = q ? "&" : "?";
      try {
        const res = await api.fetch(`/datasets/${encodeURIComponent(bare)}/stats${q}${sep}mode=auto`);
        // 请求返回时若已切表，丢弃这次结果（否则旧表统计会写到新表下面）
        if (this.currentTableName !== tableName) return;
        const { stats, calculationMode, timedOut } = res.data;

        const modeLabel = calculationMode === "full" ? "全量" : calculationMode === "approximate" ? "近似" : "抽样";

        const html = `
          <h3 style="font-size:14px;margin-bottom:8px">列统计 <span class="tag" style="background:var(--warning-subtle);color:var(--warning)">${modeLabel}${timedOut ? " (超时降级)" : ""}</span></h3>
          <div class="table-container">
            <table class="data-table">
              <thead><tr>
                <th>字段</th><th>类型</th><th>空值率</th><th>唯一值</th><th>最小值</th><th>最大值</th><th>均值</th>
              </tr></thead>
              <tbody>${stats.map((s) => `
                <tr>
                  <td style="font-family:var(--font-mono);font-size:12px">${escapeHtml(s.name)}</td>
                  <td style="font-size:11px;color:var(--muted)">${escapeHtml(s.type)}</td>
                  <td>${(s.nullRatio * 100).toFixed(1)}%</td>
                  <td>${s.uniqueCount < 0 ? "-" : s.uniqueCount}</td>
                  <td>${s.min !== undefined ? escapeHtml(String(s.min)) : "-"}</td>
                  <td>${s.max !== undefined ? escapeHtml(String(s.max)) : "-"}</td>
                  <td>${s.avg !== undefined ? s.avg.toFixed(2) : "-"}</td>
                </tr>
              `).join("")}</tbody>
            </table>
          </div>
        `;

        document.getElementById("dataset-stats").innerHTML = html;
        this.statsTable = tableName;
      } catch (err) {
        if (this.currentTableName !== tableName) return;
        showError("dataset-stats", `统计失败: ${err.message}`);
      }
    },
  };

  // ========================================================================
  // Module: SQL 历史
  // ========================================================================

  const SqlHistoryModule = {
    currentSort: "recent",
    currentStatus: "",
    lastEntries: null,
    currentRevision: 0,

    async load() {
      showLoading("sql-history-panel");
      try {
        const res = await api.fetch(`/sql-history?page=1&size=50&sort=${this.currentSort}&status=${this.currentStatus}`);
        const { items, total } = res.data;
        this.currentRevision = res.revision ?? 0;
        this.lastEntries = items;

        if (items.length === 0) {
          // v0.11 P2: 富空态（沿用原提示文案，无应用内行动入口故不带按钮）
          document.getElementById("sql-history-panel").innerHTML = buildEmptyStateHtml("history", "暂无 SQL 查询记录。在 TUI 中执行查询后，记录将在此显示。");
          return;
        }

        const html = `
          <div style="display:flex;gap:8px;margin-bottom:16px;align-items:center;flex-wrap:wrap">
            <button class="btn btn-sm ${this.currentSort === 'recent' ? 'btn-selected' : ''}" onclick="SqlHistoryModule.setSort('recent')">最近使用</button>
            <button class="btn btn-sm ${this.currentSort === 'useCount' ? 'btn-selected' : ''}" onclick="SqlHistoryModule.setSort('useCount')">使用频率</button>
            <span style="color:var(--border)">|</span>
            <button class="btn btn-sm ${this.currentStatus === '' ? 'btn-selected' : ''}" onclick="SqlHistoryModule.setStatus('')">全部</button>
            <button class="btn btn-sm ${this.currentStatus === 'active' ? 'btn-selected' : ''}" onclick="SqlHistoryModule.setStatus('active')">成功</button>
            <button class="btn btn-sm ${this.currentStatus === 'outdated' ? 'btn-selected' : ''}" onclick="SqlHistoryModule.setStatus('outdated')">过时</button>
            <button class="btn btn-sm ${this.currentStatus === 'failed' ? 'btn-selected' : ''}" onclick="SqlHistoryModule.setStatus('failed')">失败</button>
            <button class="btn btn-sm ${this.currentStatus === 'archived' ? 'btn-selected' : ''}" onclick="SqlHistoryModule.setStatus('archived')">已归档</button>
            <span style="color:var(--muted);font-size:12px">${total} 条记录</span>
          </div>
          ${items.map((item) => `
            <div class="card" data-entry-id="${escapeHtml(item.id)}">
              <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px">
                <div style="flex:1;min-width:0">
                  <div class="card-title">${item.pinned ? '<span title="已固定到长期记忆">📌 </span>' : ""}${escapeHtml(item.naturalLanguageQuery)}</div>
                </div>
                <div style="display:flex;gap:4px;flex-shrink:0">
                  <button class="btn btn-sm" style="font-size:11px" title="${item.pinned ? "取消固定（恢复参与容量淘汰）" : "固定到长期记忆：不参与淘汰，并注入 Agent 导航"}" onclick="SqlHistoryModule.togglePin('${escapeHtml(item.id)}', ${!item.pinned})">${item.pinned ? "取消固定" : "固定"}</button>
                  <button class="btn btn-sm" style="font-size:11px" onclick="SqlHistoryModule.showEditForm('${escapeHtml(item.id)}')">编辑</button>
                </div>
              </div>
              <div class="card-meta">
                <span class="tag ${item.status === 'active' ? 'status-user-confirmed' : item.status === 'failed' ? 'status-uncertain' : 'status-ai-guessed'}">${item.status === "active" ? "成功" : item.status === "failed" ? "失败" : "过时"}</span>
                ${item.pinned ? '<span class="tag status-user-confirmed">📌 已固定</span>' : ""}
                <span style="font-size:11px;color:var(--muted)" title="自动统计的执行次数（与固定相互独立）">执行 ${item.useCount} 次</span>
                <span style="font-size:11px;color:var(--muted)">${formatDate(item.timestamp)}</span>
              </div>
              <div class="sql-code-wrapper">
                <!-- v0.11 P2: 顶部标签条（左 mono「SQL」+ 右「复制」按钮）；复制走全局事件委托 -->
                <div class="sql-code-bar">
                  <span class="sql-code-tag">SQL</span>
                  <button type="button" class="sql-copy-btn" data-sql-copy>复制</button>
                </div>
                <div class="sql-code collapsed" onclick="this.classList.toggle('collapsed')">${escapeHtml(item.sql)}</div>
              </div>
            </div>
          `).join("")}`;

        document.getElementById("sql-history-panel").innerHTML = html;
      } catch (err) {
        showError("sql-history-panel", `加载失败: ${err.message}`);
      }
    },

    async setSort(sort) {
      this.currentSort = sort;
      await this.load();
    },

    /**
     * v0.10 A-5: 固定/取消固定。走 PATCH /api/sql-history/:entryId 的 pinned 字段，
     * AtomicStore 乐观锁；useCount（自动统计）与 pinned（手动固定）相互独立。
     */
    async togglePin(entryId, pinned) {
      try {
        await api.fetch(`/sql-history/${encodeURIComponent(entryId)}`, {
          method: "PATCH",
          body: JSON.stringify({ pinned, expectedRevision: this.currentRevision }),
        });
        showToast(pinned ? "已固定：不参与容量淘汰，并注入 Agent 导航" : "已取消固定", "success");
        await this.load();
      } catch (err) {
        if (err.status === 409) {
          showToast("数据已被修改（revision 冲突），已刷新，请重试", "warning");
          await this.load();
        } else {
          showToast(`操作失败: ${err.message}`, "error");
        }
      }
    },

    async setStatus(status) {
      this.currentStatus = status;
      await this.load();
    },

    showEditForm(entryId) {
      const entry = this.lastEntries?.find(e => e.id === entryId);
      if (!entry) return;

      const row = document.querySelector(`[data-entry-id="${entryId}"]`);
      if (!row) return;

      // 如果已有编辑面板，先移除
      if (row.nextElementSibling?.classList.contains("edit-panel")) {
        row.nextElementSibling.remove();
        return;
      }

      const panel = document.createElement("div");
      panel.className = "edit-panel";
      panel.innerHTML = `
        <div class="card" style="margin:4px 0;padding:12px">
          <div style="display:flex;flex-direction:column;gap:8px">
            <label style="font-size:12px;color:var(--muted)">自然语言问题</label>
            <input class="inline-edit" id="edit-intent-${entryId}" value="${escapeHtml(entry.naturalLanguageQuery)}" />
            <label style="font-size:12px;color:var(--muted)">备注</label>
            <textarea class="inline-edit" id="edit-notes-${entryId}" rows="2" style="resize:vertical">${escapeHtml(entry.notes || "")}</textarea>
            <label style="font-size:12px;color:var(--muted)">状态</label>
            <select class="inline-edit" id="edit-status-${entryId}">
              <option value="active" ${entry.status === 'active' ? 'selected' : ''}>active</option>
              <option value="outdated" ${entry.status === 'outdated' ? 'selected' : ''}>outdated</option>
              <option value="archived" ${entry.status === 'archived' ? 'selected' : ''}>archived</option>
              <option value="failed" ${entry.status === 'failed' ? 'selected' : ''}>failed</option>
            </select>
            <div style="display:flex;gap:8px">
              <button class="btn btn-sm btn-primary" onclick="SqlHistoryModule.saveEdit('${escapeHtml(entryId)}')">保存</button>
              <button class="btn btn-sm" onclick="SqlHistoryModule.cancelEdit('${escapeHtml(entryId)}')">取消</button>
            </div>
            <span id="edit-msg-${entryId}" class="save-status"></span>
          </div>
        </div>
      `;
      row.after(panel);
    },

    async saveEdit(entryId) {
      const userIntent = document.getElementById(`edit-intent-${entryId}`).value.trim();
      const notes = document.getElementById(`edit-notes-${entryId}`).value.trim();
      const status = document.getElementById(`edit-status-${entryId}`).value;
      const msgEl = document.getElementById(`edit-msg-${entryId}`);

      msgEl.textContent = "保存中...";
      msgEl.className = "save-status saving";

      try {
        await api.fetch(`/sql-history/${encodeURIComponent(entryId)}`, {
          method: "PATCH",
          body: JSON.stringify({ userIntent, notes, status, expectedRevision: this.currentRevision }),
        });
        msgEl.textContent = "已保存";
        msgEl.className = "save-status saved";
        this.cancelEdit(entryId);
        setTimeout(() => this.load(), 500);
      } catch (err) {
        if (err.status === 409) {
          msgEl.innerHTML = `数据已被修改（revision 冲突）。<a href="#" onclick="event.preventDefault();SqlHistoryModule.load();SqlHistoryModule.showEditForm('${entryId}')" style="color:var(--accent2)">刷新后重试</a>`;
        } else {
          msgEl.textContent = `保存失败: ${err.message}`;
        }
        msgEl.className = "save-status error";
      }
    },

    cancelEdit(entryId) {
      const row = document.querySelector(`[data-entry-id="${entryId}"]`);
      if (row?.nextElementSibling?.classList.contains("edit-panel")) {
        row.nextElementSibling.remove();
      }
    },
  };

  // ========================================================================
  // Module: 指标定义（v0.10 A-6：口径管理升级为可维护的指标定义手册）
  //   name + definition 必填；datasets 多选已加载表（get_table_card 关联键）；
  //   notes 选填；旧 caliber 数据降级为只读"历史口径"折叠区
  // ========================================================================

  const MetricsModule = {
    currentRevision: -1,
    metrics: [],
    legacy: [],
    datasets: [],
    /** v0.10.1: 当前处于编辑态的指标 id（null = 全部查看态） */
    editingMetricId: null,

    async load() {
      showLoading("metrics-content");
      try {
        const res = await api.fetch("/metrics");
        const { metrics, legacy, revision } = res.data;
        this.metrics = metrics || [];
        this.legacy = legacy || [];
        this.currentRevision = revision;

        // 已加载数据集（datasets 多选用）；失败不阻塞主列表
        try {
          const dsRes = await api.fetch("/datasets");
          this.datasets = dsRes.data || [];
        } catch { this.datasets = []; }

        window._metricsCache = this.metrics;

        if (this.metrics.length === 0 && this.legacy.length === 0) {
          document.getElementById("metrics-content").innerHTML = `
            <p class="empty-state">暂无指标定义。定义常用指标的计算规则（如 GMV = 已支付订单金额求和），Agent 写 SQL 时会自动遵守。</p>
            <div style="text-align:center;margin-top:16px">
              <button class="btn" onclick="MetricsModule.showCreateForm()">新建指标</button>
            </div>
            <div id="metrics-form-area" style="margin-top:16px"></div>`;
          return;
        }

        const html = `
          <div style="display:flex;gap:8px;margin-bottom:16px;align-items:center">
            <span style="color:var(--muted);font-size:12px">${this.metrics.length} 条指标定义${this.legacy.length > 0 ? `，另有 ${this.legacy.length} 条历史口径` : ""}</span>
            <button class="btn btn-sm" onclick="MetricsModule.showCreateForm()">新建指标</button>
            <span id="metrics-save-status" class="save-status"></span>
          </div>
          <div id="metrics-list">
            ${this.metrics.length === 0
              ? '<p class="empty-state">暂无指标定义，点击「新建指标」创建。</p>'
              : this.metrics.map((m) => this.renderMetricCard(m)).join("")}
          </div>

          ${this.legacy.length > 0 ? `
          <div class="reports-collapsed-group" style="margin-top:20px">
            <button type="button" class="reports-collapsed-toggle" onclick="MetricsModule.toggleLegacy()">
              <span class="reports-collapsed-arrow" id="legacy-caliber-arrow">▸</span>
              历史口径（只读归档）<span class="count-badge">${this.legacy.length}</span>
              <span class="report-generate-hint">旧版反问确认结论，仅供追溯；如需沿用请新建同义指标</span>
            </button>
            <div id="legacy-caliber-list" style="display:none;margin-top:8px">
              ${this.legacy.map((c) => `
                <div class="card">
                  <div class="card-title" style="font-size:13px">${escapeHtml(c.question)}</div>
                  <div style="margin-top:2px;color:var(--ink);font-size:12px">${escapeHtml(c.definition)}</div>
                  <div class="card-meta">
                    <span class="tag status-ai-guessed">历史口径</span>
                    ${c.appliedAssumption ? `<span style="font-size:11px;color:var(--muted)">前提: ${escapeHtml(c.appliedAssumption)}</span>` : ""}
                    <span style="font-size:11px;color:var(--muted)">${formatDate(c.updatedAt)}</span>
                  </div>
                </div>
              `).join("")}
            </div>
          </div>` : ""}

          <div id="metrics-form-area" style="margin-top:16px"></div>`;

        document.getElementById("metrics-content").innerHTML = html;
      } catch (err) {
        showError("metrics-content", `加载失败: ${err.message}`);
      }
    },

    toggleLegacy() {
      const list = document.getElementById("legacy-caliber-list");
      const arrow = document.getElementById("legacy-caliber-arrow");
      if (!list) return;
      const expanded = list.style.display !== "none";
      list.style.display = expanded ? "none" : "";
      if (arrow) {
        arrow.classList.toggle("expanded", !expanded);
        arrow.textContent = expanded ? "▸" : "▾";
      }
    },

    /** datasets 多选复选框组（已加载的数据集；关联后 get_table_card 会拼入相关口径） */
    renderDatasetChecks(prefix, selected = []) {
      if (this.datasets.length === 0) {
        return '<span style="font-size:12px;color:var(--muted)">当前无已加载数据集，可稍后在编辑中补充关联</span>';
      }
      return `<div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:4px">
        ${this.datasets.map((d) => `
          <label style="font-size:12px;display:flex;gap:4px;align-items:center;cursor:pointer">
            <input type="checkbox" class="${prefix}-ds-check" value="${escapeHtml(d.name)}" ${selected.includes(d.name) ? "checked" : ""} />
            ${escapeHtml(d.name)}
          </label>
        `).join("")}
      </div>`;
    },

    collectDatasetChecks(prefix) {
      return Array.from(document.querySelectorAll(`.${prefix}-ds-check:checked`)).map((c) => c.value);
    },

    showCreateForm() {
      const area = document.getElementById("metrics-form-area");
      if (!area) return;
      area.innerHTML = `
        <div class="card">
          <div class="card-title">新建指标</div>
          <div style="margin-top:8px;display:flex;flex-direction:column;gap:8px">
            <input class="inline-edit" id="metric-new-name" placeholder="指标名称 *（例：GMV）" />
            <textarea class="inline-edit" id="metric-new-definition" placeholder="计算规则 *（例：SUM(amount)，仅统计 status='paid' 的订单）" rows="3" style="resize:vertical"></textarea>
            <div>
              <label style="font-size:12px;color:var(--muted)">关联数据集（选填；用于 get_table_card 按表关联注入）</label>
              ${this.renderDatasetChecks("metric-new")}
            </div>
            <textarea class="inline-edit" id="metric-new-notes" placeholder="备注（选填）" rows="1" style="resize:vertical"></textarea>
            <div style="display:flex;gap:8px">
              <button class="btn btn-sm" onclick="MetricsModule.createMetric()">保存</button>
              <button class="btn btn-sm" onclick="document.getElementById('metrics-form-area').innerHTML=''">取消</button>
            </div>
            <span id="metric-form-status" class="save-status"></span>
          </div>
        </div>`;
      document.getElementById("metric-new-name").focus();
    },

    /**
     * v0.10.1: 指标卡查看/编辑两态。
     * 查看态 = 只读文本 + [修改] [删除]；编辑态 = 卡片内表单 + [保存] [取消]。
     */
    renderMetricCard(m) {
      const editing = this.editingMetricId === m.id;

      if (!editing) {
        return `
          <div class="card" id="metric-${escapeHtml(m.id)}">
            <div style="display:flex;justify-content:space-between;align-items:flex-start">
              <div style="min-width:0">
                <div class="card-title">${escapeHtml(m.name)}</div>
                <div style="margin-top:4px;color:var(--ink);font-size:13px">${escapeHtml(m.definition)}</div>
                ${m.notes ? `<div style="margin-top:2px;font-size:12px;color:var(--muted)">备注: ${escapeHtml(m.notes)}</div>` : ""}
                ${m.datasets && m.datasets.length > 0 ? `<div style="margin-top:4px">${m.datasets.map((d) => `<span class="tag tag-dataset">${escapeHtml(d)}</span>`).join("")}</div>` : ""}
              </div>
              <div style="display:flex;gap:4px;flex-shrink:0">
                <button class="btn btn-sm" onclick="MetricsModule.showEditForm('${escapeHtml(m.id)}')">修改</button>
                <button class="btn btn-sm btn-danger" onclick="MetricsModule.remove('${escapeHtml(m.id)}')">删除</button>
              </div>
            </div>
            <div class="card-meta">
              <span class="tag ${m.status === 'user-confirmed' ? 'status-user-confirmed' : 'status-ai-guessed'}">${m.status === "user-confirmed" ? "已确认" : "已替代"}</span>
              <span style="font-size:11px;color:var(--muted)">注入 Agent：是</span>
              <span style="font-size:11px;color:var(--muted)">${formatDate(m.updatedAt)}</span>
            </div>
          </div>
        `;
      }

      return `
        <div class="card metric-card-editing" id="metric-${escapeHtml(m.id)}">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
            <div class="card-title">编辑指标</div>
            <span id="metric-form-status" class="save-status"></span>
          </div>
          <div style="display:flex;flex-direction:column;gap:8px">
            <input class="inline-edit" id="metric-edit-name" value="${escapeHtml(m.name)}" oninput="MetricsModule.markDirty()" />
            <textarea class="inline-edit" id="metric-edit-definition" rows="3" style="resize:vertical" oninput="MetricsModule.markDirty()">${escapeHtml(m.definition)}</textarea>
            <div>
              <label style="font-size:12px;color:var(--muted)">关联数据集（选填）</label>
              ${this.renderDatasetChecks("metric-edit", m.datasets || [])}
            </div>
            <textarea class="inline-edit" id="metric-edit-notes" rows="1" style="resize:vertical" placeholder="备注（选填）" oninput="MetricsModule.markDirty()">${escapeHtml(m.notes || "")}</textarea>
            <div style="display:flex;gap:8px">
              <button class="btn btn-sm" onclick="MetricsModule.updateMetric('${escapeHtml(m.id)}')">保存</button>
              <button class="btn btn-sm" onclick="MetricsModule.cancelMetricEdit()">取消</button>
            </div>
          </div>
        </div>
      `;
    },

    markDirty() {
      if (this.editingMetricId) EditGuard.mark(`metric:${this.editingMetricId}`);
    },

    /** 只重绘指标列表（保留新建表单/历史口径折叠区状态） */
    refreshList() {
      const list = document.getElementById("metrics-list");
      if (!list) return;
      list.innerHTML = this.metrics.length === 0
        ? '<p class="empty-state">暂无指标定义，点击「新建指标」创建。</p>'
        : this.metrics.map((m) => this.renderMetricCard(m)).join("");
    },

    async showEditForm(metricId) {
      if (this.editingMetricId === metricId) return;
      // v0.10.1: 另一张卡在编辑且有未保存更改时先确认
      if (this.editingMetricId && EditGuard.has(`metric:${this.editingMetricId}`)) {
        const ok = await EditGuard.confirmDiscard("切换到其他指标将丢失未保存的修改，确定继续？");
        if (!ok) return;
      }
      this.editingMetricId = metricId;
      EditGuard.unmark(`metric:${metricId}`);
      this.refreshList();
      const input = document.getElementById("metric-edit-name");
      if (input) { input.focus(); input.select(); }
    },

    async cancelMetricEdit() {
      const prev = this.editingMetricId;
      this.editingMetricId = null;
      if (prev) EditGuard.unmark(`metric:${prev}`);
      this.refreshList();
    },

    async createMetric() {
      const name = document.getElementById("metric-new-name").value.trim();
      const definition = document.getElementById("metric-new-definition").value.trim();
      if (!name || !definition) { showToast("名称和计算规则不能为空", "warning"); return; }

      const status = document.getElementById("metric-form-status");
      status.textContent = "保存中...";
      status.className = "save-status saving";
      try {
        const res = await api.fetch("/metrics", {
          method: "POST",
          body: JSON.stringify({
            name,
            definition,
            datasets: this.collectDatasetChecks("metric-new"),
            notes: document.getElementById("metric-new-notes").value.trim(),
            expectedRevision: this.currentRevision,
          }),
        });
        this.currentRevision = res.data.revision ?? this.currentRevision;
        showToast("指标已保存，终端提问将遵守该口径", "success");
        await this.load();
      } catch (err) {
        status.textContent = err.code === "REVISION_CONFLICT" ? "版本冲突，请刷新" : `失败: ${err.message}`;
        status.className = "save-status error";
      }
    },

    async updateMetric(metricId) {
      const name = document.getElementById("metric-edit-name").value.trim();
      const definition = document.getElementById("metric-edit-definition").value.trim();
      if (!name || !definition) { showToast("名称和计算规则不能为空", "warning"); return; }

      const status = document.getElementById("metric-form-status");
      status.textContent = "保存中...";
      status.className = "save-status saving";
      try {
        const res = await api.fetch(`/metrics/${metricId}`, {
          method: "PATCH",
          body: JSON.stringify({
            name,
            definition,
            datasets: this.collectDatasetChecks("metric-edit"),
            notes: document.getElementById("metric-edit-notes").value.trim(),
            expectedRevision: this.currentRevision,
          }),
        });
        this.currentRevision = res.data.revision ?? this.currentRevision;
        // v0.10.1: 保存成功 → 回查看态
        this.editingMetricId = null;
        EditGuard.unmark(`metric:${metricId}`);
        showToast("指标已保存，终端提问将遵守该口径", "success");
        await this.load();
      } catch (err) {
        status.textContent = err.code === "REVISION_CONFLICT" ? "版本冲突，请刷新" : err.code === "LEGACY_READ_ONLY" ? "历史口径只读" : `失败: ${err.message}`;
        status.className = "save-status error";
      }
    },

    async remove(metricId) {
      const ok = await showConfirm("删除此指标定义？Agent 将不再按该口径写 SQL。（软删除，可在 includeArchived 中找回）", { title: "删除指标", confirmText: "删除" });
      if (!ok) return;

      const status = document.getElementById("metrics-save-status");
      try {
        await api.fetch(`/metrics/${metricId}`, {
          method: "DELETE",
          body: JSON.stringify({ expectedRevision: this.currentRevision }),
        });
        EditGuard.unmark(`metric:${metricId}`);
        if (this.editingMetricId === metricId) this.editingMetricId = null;
        showToast("已删除", "success");
        await this.load();
      } catch (err) {
        const msg = err.code === "LEGACY_READ_ONLY" ? "历史口径为归档数据，不可删除" : err.message;
        if (status) {
          status.textContent = `失败: ${msg}`;
          status.className = "save-status error";
        } else {
          showToast(msg, "error");
        }
      }
    },
  };

  // ========================================================================
  // Module: 已验证查询（v0.15 VQ-6：口径管理页最小管理面，spec D-2）
  //   只读列表 + 启用/停用 + 删除；编辑不进前端，走对话 verify_query
  // ========================================================================

  const VerifiedQueriesModule = {
    verified: [],

    async load() {
      const el = document.getElementById("verified-queries-content");
      if (!el) return;
      try {
        const res = await api.fetch("/verified-queries");
        this.verified = res.data?.verified || [];
        el.innerHTML = this.render();
      } catch (err) {
        el.innerHTML = `<p class="empty-state">已验证查询加载失败: ${escapeHtml(err.message)}</p>`;
      }
    },

    render() {
      const rows = this.verified.length === 0
        ? '<p class="empty-state">暂无已验证口径。对话中说「就按这个口径」即可把 Q→SQL 晋升为定论口径，后续同类问题自动沿用。</p>'
        : this.verified.map((e) => `
          <div class="card">
            <div class="card-title" style="font-size:13px">${escapeHtml(e.question)}</div>
            <div style="margin-top:2px;color:var(--ink);font-size:12px;font-family:var(--font-mono,monospace);white-space:pre-wrap;word-break:break-all">${escapeHtml(e.sql)}</div>
            ${e.note ? `<div style="margin-top:2px;font-size:11px;color:var(--muted)">口径备注: ${escapeHtml(e.note)}</div>` : ""}
            <div class="card-meta">
              <span class="tag ${e.enabled ? "status-user-confirmed" : "status-ai-guessed"}">${e.enabled ? "启用" : "停用"}</span>
              <span style="font-size:11px;color:var(--muted)">命中 ${e.hitCount} 次｜${formatDate(e.verifiedAt)} 由 ${escapeHtml(e.verifiedBy)} 确认</span>
              <span style="margin-left:auto;display:flex;gap:6px">
                <button class="btn btn-sm btn-ghost" onclick="VerifiedQueriesModule.toggle('${e.id}', ${!e.enabled})">${e.enabled ? "停用" : "启用"}</button>
                <button class="btn btn-sm btn-danger" onclick="VerifiedQueriesModule.revoke('${e.id}')">删除</button>
              </span>
            </div>
          </div>`).join("");

      return `
        <div>
          <div style="display:flex;gap:8px;margin-bottom:12px;align-items:center">
            <strong style="font-size:13px">已验证查询（知识层）</strong>
            <span class="count-badge">${this.verified.length}</span>
            <span style="color:var(--muted);font-size:12px">命中后自动沿用并标注「已验证口径」；修改口径请在对话中用 verify_query</span>
          </div>
          ${rows}
        </div>`;
    },

    async toggle(id, enabled) {
      try {
        await api.fetch(`/verified-queries/${id}/toggle`, { method: "POST", body: JSON.stringify({ enabled }) });
        showToast(enabled ? "已启用" : "已停用", "success");
        await this.load();
      } catch (err) {
        showToast(`失败: ${err.message}`, "error");
      }
    },

    async revoke(id) {
      const ok = await showConfirm("删除该已验证口径？后续同类问题不再自动沿用。", { title: "删除已验证口径", confirmText: "删除" });
      if (!ok) return;
      try {
        await api.fetch(`/verified-queries/${id}`, { method: "DELETE" });
        showToast("已删除", "success");
        await this.load();
      } catch (err) {
        showToast(`失败: ${err.message}`, "error");
      }
    },
  };

  // ========================================================================
  // Module: 口径中心（v0.33 KC-3：四类定义聚合 + 影响面回放）
  //   GET  /api/calibers                        列表（items / counts / unusedCount / labels）
  //   GET  /api/calibers/:id/impact?limit=20     用过该口径的答案
  //   POST /api/calibers/:id/impact/replay       回放选中项（≤20，写令牌）
  //   同名不合并：id 是唯一键，按 kind 分组展示。
  // ========================================================================

  const CALIBER_KIND_FALLBACK = { metric: "指标口径", default: "默认口径", verified: "已验证口径", dictionary: "字段定义" };
  /** 回放状态徽标（五态） */
  const CALIBER_REPLAY_LABELS = {
    same: { text: "一致", cls: "caliber-replay-same" },
    changed: { text: "已变化", cls: "caliber-replay-changed" },
    no_baseline: { text: "无基线", cls: "caliber-replay-nobase" },
    blocked: { text: "被拦截", cls: "caliber-replay-blocked" },
    error: { text: "失败", cls: "caliber-replay-error" },
  };

  const CalibersModule = {
    items: [],
    counts: {},
    labels: CALIBER_KIND_FALLBACK,
    unusedCount: 0,
    /** 当前筛选（空串 = 全部） */
    kindFilter: "",
    /** 详情里勾选要回放的 provenance */
    selected: new Set(),
    /** 当前打开的详情 id（抽屉关闭后清空） */
    activeId: "",
    impact: [],
    replaying: false,
    lastFocus: null,

    async load() {
      const el = document.getElementById("calibers-content");
      if (!el) return;
      try {
        const res = await api.fetch("/calibers");
        const data = res.data || {};
        this.items = data.items || [];
        this.counts = data.counts || {};
        this.labels = { ...CALIBER_KIND_FALLBACK, ...(data.labels || {}) };
        this.unusedCount = data.unusedCount || 0;
        el.innerHTML = this.render();
      } catch (err) {
        el.innerHTML = `<p class="empty-state">口径加载失败：${escapeHtml(err.message)}</p>`;
      }
    },

    /** 空态分两种：一条定义都没有 / 有定义但从未被任何答案使用 */
    renderEmpty() {
      if (this.items.length === 0) {
        return `<div class="empty-state-rich">
          <p class="empty-state-text">还没有任何口径定义。</p>
          <p class="empty-state-hint">口径来自三处：指标口径（知识页手工维护）、已验证口径（对话里「就按这个口径」）、
            字段字典里用户确认过的字段含义。任意一处有了定义，这里就会出现。</p>
        </div>`;
      }
      return `<div class="empty-state-rich">
        <p class="empty-state-text">没有任何答案使用过这些口径（全部 hitCount = 0）。</p>
        <p class="empty-state-hint">定义已经存在，只是还没在查询里被命中。当 AI 用某个默认口径或已验证口径回答问题后，命中次数会累加。</p>
      </div>`;
    },

    render() {
      const filtered = this.kindFilter ? this.items.filter((i) => i.kind === this.kindFilter) : this.items;
      const kinds = ["metric", "default", "verified", "dictionary"];
      const chips = kinds
        .map((kind) => {
          const n = this.counts[kind] || 0;
          return `<button class="caliber-filter${this.kindFilter === kind ? " active" : ""}"
                    onclick="CalibersModule.setFilter('${kind}')">${escapeHtml(this.labels[kind])} <span class="count-badge">${n}</span></button>`;
        })
        .join("");

      if (this.items.length === 0) {
        return `<div>${this.renderEmpty()}</div>`;
      }

      const unusedNote = this.unusedCount > 0
        ? `<p class="caliber-hint">其中 ${this.unusedCount} 条定义从未被任何答案使用（命中次数 = 0）。</p>`
        : "";

      const rows = filtered.map((item) => {
        const hit = item.hitCount ?? 0;
        const stateTag = item.kind !== "dictionary" && hit === 0
          ? `<span class="tag tag-warning" title="还没有任何答案使用过">未使用</span>`
          : "";
        return `<tr class="caliber-row" onclick="CalibersModule.openDetail('${escapeHtml(item.id)}')">
          <td>
            <div class="caliber-name">${escapeHtml(item.name)}</div>
            ${item.denominator ? `<div class="caliber-sub">分母：${escapeHtml(item.denominator)}</div>` : ""}
            ${item.includeReturns === false ? `<div class="caliber-sub">不含退货/取消单</div>` : ""}
          </td>
          <td><span class="tag tag-dataset">${escapeHtml(this.labels[item.kind] || item.kind)}</span></td>
          <td class="caliber-def">${escapeHtml(item.definition).slice(0, 140)}${item.definition && item.definition.length > 140 ? "…" : ""}</td>
          <td>${escapeHtml(item.granularity || "—")}</td>
          <td class="num">${item.kind === "dictionary" ? "—" : hit}</td>
          <td>${item.lastUsedAt ? formatDate(item.lastUsedAt) : "—"}</td>
          <td>
            ${item.active ? `<span class="tag status-user-confirmed">启用</span>` : `<span class="tag status-ai-guessed">停用</span>`}
            ${stateTag}
          </td>
        </tr>`;
      }).join("");

      const table = filtered.length === 0
        ? `<p class="empty-state">这一类还没有口径。</p>`
        : `<div class="table-container"><table class="data-table caliber-table">
            <thead><tr>
              <th>名称</th><th>类型</th><th>定义</th><th>粒度</th><th>命中次数</th><th>最近使用</th><th>状态</th>
            </tr></thead>
            <tbody>${rows}</tbody>
          </table></div>`;

      return `<div>
        <div class="caliber-head">
          <strong style="font-size:13px">口径中心</strong>
          <span class="count-badge">${this.items.length}</span>
          <span class="caliber-hint-inline">同名不合并：指标与已验证口径各自一行。字典字段为只读展示。</span>
        </div>
        <div class="caliber-filters">
          <button class="caliber-filter${this.kindFilter === "" ? " active" : ""}" onclick="CalibersModule.setFilter('')">全部 <span class="count-badge">${this.items.length}</span></button>
          ${chips}
        </div>
        ${unusedNote}
        ${table}
      </div>`;
    },

    setFilter(kind) {
      this.kindFilter = kind;
      const el = document.getElementById("calibers-content");
      if (el) el.innerHTML = this.render();
    },

    // ------------------------------------------------------------ 详情抽屉

    async openDetail(id) {
      const item = this.items.find((i) => i.id === id);
      if (!item) return;
      this.activeId = id;
      this.selected = new Set();
      this.impact = [];
      this.impactError = "";
      this.replayResults = [];

      const drawer = document.getElementById("caliber-drawer");
      const backdrop = document.getElementById("caliber-drawer-backdrop");
      if (!drawer || !backdrop) return;

      this.lastFocus = document.activeElement;
      drawer.hidden = false;
      backdrop.hidden = false;
      requestAnimationFrame(() => {
        drawer.classList.add("open");
        document.body.classList.add("drawer-open");
      });

      this.renderDetail();
      const closeBtn = drawer.querySelector(".context-drawer-head button");
      if (closeBtn) closeBtn.focus();

      try {
        const res = await api.fetch(`/calibers/${encodeURIComponent(id)}/impact?limit=20`);
        this.impact = res.data?.items || [];
      } catch (err) {
        this.impactError = err.message;
      }
      this.renderDetail();
    },

    /** 抽屉定位说明（v0.35）：口径中心是只读审计视图，写操作在下方编辑折叠区 */
    auditHint(kind) {
      if (kind === "verified") {
        return "这里是审计视图，只读。要启停/删除请到下方「已验证口径 · 编辑」。";
      }
      if (kind === "dictionary") {
        return "这里是审计视图，只读。要改字段含义请到下方「字段字典 · 按表」。";
      }
      return "这里是审计视图，只读。要改定义请到下方「指标口径 · 编辑」。";
    },

    /** 从 dictionary 类型的 id（`dict:<table>.<col>`）解析所属表名；失败返回空串 */
    dictTableFromId(item) {
      const raw = String(item?.id || "").replace(/^dict:/, "");
      // 表名本身可能带点，优先用 datasets（聚合侧写入的就是 entry.tableName）
      const tables = Array.isArray(item?.datasets) ? item.datasets : [];
      for (const t of tables) {
        if (t && raw.startsWith(t + ".")) return t;
      }
      const dot = raw.lastIndexOf(".");
      return dot > 0 ? raw.slice(0, dot) : "";
    },

    /**
     * 抽屉里的「去编辑」：定位/展开对应编辑区，字典还要切到该条目所属的表，然后关闭抽屉。
     * 不把编辑搬进抽屉——口径中心的只读语义是 v0.33 的架构红线。
     */
    async gotoEditor() {
      const item = this.items.find((i) => i.id === this.activeId);
      if (!item) return;

      const section = item.kind === "verified"
        ? "verified"
        : item.kind === "dictionary" ? "dictionary" : "metrics";
      const tableName = section === "dictionary" ? this.dictTableFromId(item) : "";

      // 先关抽屉：body.drawer-open 会锁住滚动容器，锁着时 scrollIntoView 不生效
      this.closeDetail();
      KnowledgeSections.expand(section);

      if (tableName) {
        // 切表会重建字典内容：有未保存修改时先确认（用户拒绝则停在原表，区已展开）
        if (EditGuard.has("dict")) {
          const ok = await EditGuard.confirmDiscard("切换表将丢失未保存的修改，确定继续？");
          if (!ok) return;
        }
        DictionariesModule.setTable(tableName);
      }
    },

    closeDetail() {
      const drawer = document.getElementById("caliber-drawer");
      const backdrop = document.getElementById("caliber-drawer-backdrop");
      this.activeId = "";
      this.selected = new Set();
      this.replaying = false;
      if (drawer) {
        drawer.classList.remove("open");
        drawer.hidden = true;
      }
      if (backdrop) backdrop.hidden = true;
      document.body.classList.remove("drawer-open");
      if (this.lastFocus && this.lastFocus.focus) this.lastFocus.focus();
    },

    renderDetail() {
      const drawer = document.getElementById("caliber-drawer");
      const body = document.getElementById("caliber-drawer-body");
      const title = document.getElementById("caliber-drawer-title");
      const sub = document.getElementById("caliber-drawer-sub");
      const item = this.items.find((i) => i.id === this.activeId);
      if (!drawer || !body || !item) return;

      if (title) title.textContent = item.name;
      if (sub) {
        sub.textContent = `${this.labels[item.kind] || item.kind}｜${item.id}`;
      }

      const meta = [
        item.granularity ? `粒度：${escapeHtml(item.granularity)}` : "",
        item.denominator ? `分母：${escapeHtml(item.denominator)}` : "",
        item.includeReturns === false ? "不含退货/取消单" : "",
        item.kind === "dictionary" ? "" : `命中 ${item.hitCount ?? 0} 次`,
        item.lastUsedAt ? `最近使用 ${formatDate(item.lastUsedAt)}` : "",
        item.updatedAt ? `更新于 ${formatDate(item.updatedAt)}` : "",
      ].filter(Boolean);

      const replayBlocked = item.kind === "dictionary";
      const canReplay = !replayBlocked && this.selected.size > 0 && !this.replaying;

      const impactRows = this.impact.map((rec) => {
        const checked = this.selected.has(rec.provenanceId);
        return `<label class="caliber-impact-row">
          <input type="checkbox" ${checked ? "checked" : ""} ${replayBlocked ? "disabled" : ""}
                 onchange="CalibersModule.toggleSelect('${escapeHtml(rec.provenanceId)}', this.checked)">
          <span class="caliber-impact-main">
            <span class="caliber-impact-q">${escapeHtml(rec.question || "（无问题描述）")}</span>
            <span class="caliber-impact-meta">
              ${escapeHtml(rec.outlet)}｜${formatDate(rec.createdAt)}｜${rec.rowCount ?? "-"} 行
              ${rec.hasDigest ? "" : `<span class="tag tag-warning">无结果摘要</span>`}
            </span>
            <code class="caliber-impact-sql">${escapeHtml(rec.sql)}</code>
          </span>
        </label>`;
      }).join("");

      const impactSection = this.impactError
        ? `<p class="empty-state">影响面加载失败：${escapeHtml(this.impactError)}</p>`
        : this.impact.length === 0
          ? `<p class="empty-state">还没有任何答案用过这条口径。</p>`
          : impactRows;

      const resultRows = (this.replayResults || []).map((r) => {
        const label = CALIBER_REPLAY_LABELS[r.status] || { text: r.status, cls: "" };
        return `<div class="caliber-replay-row">
          <span class="caliber-replay-badge ${label.cls}">${label.text}</span>
          <code class="caliber-impact-sql">${escapeHtml(r.provenanceId)}</code>
          <span class="caliber-impact-meta">
            ${r.newRowCount !== undefined ? `${r.newRowCount} 行` : ""}
            ${r.message ? `｜${escapeHtml(r.message)}` : ""}
          </span>
        </div>`;
      }).join("");

      body.innerHTML = `
        <div class="context-drawer-content">
          <div class="caliber-meta">${meta.map((m) => `<span>${m}</span>`).join("")}</div>
          <div class="caliber-hint" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <span>${escapeHtml(this.auditHint(item.kind))}</span>
            <button class="btn btn-sm btn-ghost" onclick="CalibersModule.gotoEditor()">去编辑</button>
          </div>
          <div class="semantics-section-title">定义</div>
          <pre class="caliber-definition">${escapeHtml(item.definition)}</pre>
          ${item.datasets && item.datasets.length ? `<p class="caliber-hint">涉及数据集：${item.datasets.map(escapeHtml).join("、")}</p>` : ""}

          <div class="semantics-section-title">用过它的答案（${this.impact.length}）</div>
          ${replayBlocked ? `<p class="caliber-hint">字段定义不参与回放（它不是一条可重跑的查询口径）。</p>` : ""}
          <div class="caliber-impact-list">${impactSection}</div>

          ${replayBlocked ? "" : `
            <div class="context-drawer-actions">
              <button class="btn btn-primary btn-sm" ${canReplay ? "" : "disabled"}
                      onclick="CalibersModule.replaySelected()">
                ${this.replaying ? "回放中…" : `回放选中项（${this.selected.size}）`}
              </button>
              <span class="caliber-hint">最多 20 条；只读重跑，不改历史、不改口径。</span>
            </div>`}

          ${resultRows ? `<div class="semantics-section-title">回放结果</div><div class="caliber-replay-list">${resultRows}</div>` : ""}
        </div>`;
    },

    toggleSelect(provenanceId, checked) {
      if (checked) {
        if (this.selected.size >= 20) {
          showToast("一次最多回放 20 条", "warning");
          this.renderDetail();
          return;
        }
        this.selected.add(provenanceId);
      } else {
        this.selected.delete(provenanceId);
      }
      this.renderDetail();
    },

    async replaySelected() {
      if (this.replaying || this.selected.size === 0) return;
      this.replaying = true;
      this.replayResults = [];
      this.renderDetail();
      try {
        const res = await api.fetch(`/calibers/${encodeURIComponent(this.activeId)}/impact/replay`, {
          method: "POST",
          body: JSON.stringify({ provenanceIds: Array.from(this.selected) }),
        });
        this.replayResults = res.data?.results || [];
        const changed = this.replayResults.filter((r) => r.status === "changed").length;
        showToast(changed > 0 ? `回放完成：${changed} 条结果已变化` : "回放完成：结果一致", changed > 0 ? "warning" : "success");
      } catch (err) {
        showToast(`回放失败：${err.message}`, "error");
      } finally {
        this.replaying = false;
        this.renderDetail();
      }
    },
  };

  // ========================================================================
  // Module: 图表（v0.14：GET /api/charts —— 分页 + 数据集筛选 + 放大查看 + 复制重跑）
  //   数据源字段（ChartSummary）：id / title / generatedAt / dataset /
  //   sourceReport（来源报告文件）/ sourceReportId / thumbnailUrl（可能缺省）
  // ========================================================================

  const ChartsModule = {
    page: 1,
    size: 24,
    totalPages: 1,
    total: 0,
    /** 当前数据集筛选（空串 = 全部） */
    dataset: "",
    items: [],

    async load() {
      const panel = document.getElementById("charts-panel");
      if (!panel) return;
      showLoading("charts-body");

      try {
        const qs = `page=${this.page}&size=${this.size}${this.dataset ? `&dataset=${encodeURIComponent(this.dataset)}` : ""}`;
        const res = await api.fetch(`/charts?${qs}`);
        const { items, total, page, totalPages } = res.data;
        this.items = items || [];
        this.total = total || 0;
        this.page = page || 1;
        this.totalPages = totalPages || 1;

        await this.syncDatasetFilter();

        const body = document.getElementById("charts-body");
        if (!body) return;

        // 空状态必须有引导：图表由 generate_report 产生
        if (this.items.length === 0) {
          body.innerHTML = buildGuideEmptyStateHtml(
            "bar-chart",
            "暂无图表",
            "图表由 <code>generate_report</code> 产生——在对话中让 Agent 生成分析报告后，图表会自动收录到这里。",
            '<button class="btn btn-sm" onclick="ChartsModule.copyRerunHint()">复制生成指令</button>'
          );
          return;
        }

        body.innerHTML = `
          <div class="charts-toolbar">
            <span class="charts-count">共 <span class="num">${this.total}</span> 张图表${this.dataset ? ` · 数据集：${escapeHtml(this.dataset)}` : ""}</span>
          </div>
          <div class="chart-grid">
            ${this.items.map((c) => this.renderCard(c)).join("")}
          </div>
          ${this.renderPagination()}
        `;
      } catch (err) {
        showError("charts-body", `加载失败: ${err.message}`);
      }
    },

    /** 渲染单张图表卡（缩略图缺失时降级为占位卡） */
    renderCard(chart) {
      const title = chart.title || "未命名图表";
      const thumb = chart.thumbnailUrl
        ? `<img src="${escapeHtml(chart.thumbnailUrl)}" alt="${escapeHtml(title)}" loading="lazy" />`
        : `<div class="chart-thumb-placeholder">${EMPTY_STATE_ICONS["bar-chart"]}<span>${escapeHtml(title)}</span></div>`;
      return `
        <div class="chart-card" role="button" tabindex="0" onclick="ChartsModule.openChart('${escapeHtml(chart.id)}')">
          ${thumb}
          <div class="chart-info">
            <div class="chart-card-title">${escapeHtml(title)}</div>
            <div class="chart-card-meta">
              ${chart.dataset ? `<span class="tag tag-dataset">${escapeHtml(chart.dataset)}</span>` : ""}
              <span class="chart-card-time num">${formatDate(chart.generatedAt)}</span>
            </div>
            ${chart.sourceReport ? `<div class="chart-card-source num" title="来源报告文件">📄 ${escapeHtml(chart.sourceReport)}</div>` : ""}
            <div class="chart-card-actions">
              <button class="btn btn-sm btn-ghost" onclick="event.stopPropagation();ChartsModule.copyRerun('${escapeHtml(chart.id)}')">复制重跑</button>
              <button class="btn btn-sm btn-ghost" onclick="event.stopPropagation();ChartsModule.download('${escapeHtml(chart.id)}')">下载</button>
            </div>
          </div>
        </div>
      `;
    },

    /** 顶部数据集筛选：选项 = 已加载数据集 ∪ 当前页图表用到的数据集 */
    async syncDatasetFilter() {
      const sel = document.getElementById("chart-dataset-filter");
      if (!sel) return;
      let names = [];
      try {
        const res = await api.fetch("/datasets");
        names = (res.data || []).map((d) => d.name);
      } catch { names = []; }
      this.items.forEach((c) => { if (c.dataset && !names.includes(c.dataset)) names.push(c.dataset); });
      if (this.dataset && !names.includes(this.dataset)) names.push(this.dataset);
      sel.innerHTML =
        `<option value="">全部数据集</option>` +
        names.map((n) => `<option value="${escapeHtml(n)}"${n === this.dataset ? " selected" : ""}>${escapeHtml(n)}</option>`).join("");
    },

    async setDataset(dataset) {
      this.dataset = dataset || "";
      this.page = 1;
      await this.load();
    },

    async setPage(page) {
      const next = Math.min(Math.max(1, page), this.totalPages);
      if (next === this.page) return;
      this.page = next;
      await this.load();
    },

    /** 分页条：页码窗口最多 7 个，两端省略 */
    renderPagination() {
      if (this.totalPages <= 1) return "";
      const cur = this.page;
      const total = this.totalPages;
      const btn = (p) =>
        p === cur
          ? `<button class="pagination-btn active">${p}</button>`
          : `<button class="pagination-btn" onclick="ChartsModule.setPage(${p})">${p}</button>`;
      const pages = [];
      let start = Math.max(1, cur - 3);
      let end = Math.min(total, start + 6);
      start = Math.max(1, end - 6);
      if (start > 1) {
        pages.push(btn(1));
        if (start > 2) pages.push('<span class="pagination-info">…</span>');
      }
      for (let p = start; p <= end; p++) pages.push(btn(p));
      if (end < total) {
        if (end < total - 1) pages.push('<span class="pagination-info">…</span>');
        pages.push(btn(total));
      }
      return `
        <div class="pagination">
          <button class="pagination-btn" ${cur <= 1 ? "disabled" : ""} onclick="ChartsModule.setPage(${cur - 1})">上一页</button>
          ${pages.join("")}
          <button class="pagination-btn" ${cur >= total ? "disabled" : ""} onclick="ChartsModule.setPage(${cur + 1})">下一页</button>
          <span class="pagination-info">第 ${cur} / ${total} 页 · 共 ${this.total} 张</span>
        </div>
      `;
    },

    /** 点开放大查看（详情接口失败时用列表数据兜底） */
    async openChart(chartId) {
      let chart = this.items.find((c) => c.id === chartId) || null;
      try {
        const res = await api.fetch(`/charts/${encodeURIComponent(chartId)}`);
        if (res.data) chart = res.data;
      } catch { /* 详情不可用则沿用列表数据 */ }
      if (!chart) return;

      const title = chart.title || "图表";
      const overlay = document.createElement("div");
      overlay.className = "modal-overlay";
      overlay.id = "chart-viewer-overlay";
      overlay.innerHTML = `
        <div class="modal-dialog chart-viewer-dialog">
          <div class="modal-header">
            <h3>${escapeHtml(title)}</h3>
            <button class="btn btn-sm" data-action="close">关闭</button>
          </div>
          <div class="modal-body">
            <div class="chart-viewer-frame">
              ${chart.thumbnailUrl
                ? `<img src="${escapeHtml(chart.thumbnailUrl)}" alt="${escapeHtml(title)}" />`
                : `<div class="chart-thumb-placeholder chart-thumb-placeholder-lg">${EMPTY_STATE_ICONS["bar-chart"]}<span>该图表暂无缩略图，可在来源报告中查看</span></div>`}
            </div>
            <dl class="chart-viewer-meta">
              <div><dt>数据集</dt><dd>${chart.dataset ? escapeHtml(chart.dataset) : "—"}</dd></div>
              <div><dt>生成时间</dt><dd class="num">${formatDate(chart.generatedAt)}</dd></div>
              ${chart.sourceReport ? `<div><dt>来源报告</dt><dd class="num">${escapeHtml(chart.sourceReport)}</dd></div>` : ""}
            </dl>
            <div class="modal-footer">
              <button class="btn btn-sm" onclick="ChartsModule.download('${escapeHtml(chart.id)}')">下载 PNG</button>
              <button class="btn btn-sm" onclick="ChartsModule.copyRerun('${escapeHtml(chart.id)}')">复制回对话重跑</button>
              <button class="btn btn-sm" data-action="close">关闭</button>
            </div>
          </div>
        </div>`;

      const close = () => overlay.remove();
      overlay.addEventListener("click", (e) => {
        const action = e.target.dataset?.action;
        if (action === "close" || e.target === overlay) close();
      });
      const escHandler = (e) => {
        if (e.key === "Escape") { close(); document.removeEventListener("keydown", escHandler); }
      };
      document.addEventListener("keydown", escHandler);
      document.body.appendChild(overlay);
    },

    /**
     * 复制回对话重跑：ChartSummary 不带 SQL，故复制标题 + 数据集 + 来源报告，
     * 粘回对话即可让 Agent 重跑同源分析。
     */
    copyRerun(chartId) {
      const chart = this.items.find((c) => c.id === chartId);
      if (!chart) { showToast("图表信息缺失，无法生成重跑指令", "warning"); return; }
      const lines = [`请重新生成图表「${chart.title || "未命名图表"}」`];
      if (chart.dataset) lines.push(`数据集：${chart.dataset}`);
      if (chart.sourceReport) lines.push(`来源报告：${chart.sourceReport}`);
      copyToClipboard(lines.join("\n"));
    },

    /** 空状态 CTA：复制生成图表的指令 */
    copyRerunHint() {
      copyToClipboard("请运行 generate_report 生成分析报告，并把产出的图表收录到 Dashboard");
    },

    /**
     * v0.33 EX-1：下载图表原图。
     * 先试 PNG；服务端说没有 PNG 源（SVG 报告）时自动回落到 SVG，
     * 回落的失败原因如实抛给用户，不静默。
     */
    async download(chartId, format = "png") {
      const chart = this.items.find((c) => c.id === chartId) || {};
      const base = safeFileName([ProjectsModule.current()?.name, chart.title || chartId], `chart-${chartId}`);
      try {
        await downloadApiFile(`/charts/${encodeURIComponent(chartId)}/download?format=${format}`, `${base}.${format}`);
        showToast("已开始下载", "info");
      } catch (err) {
        if (format === "png" && /没有 PNG 源文件/.test(err.message)) {
          await this.download(chartId, "svg");
          return;
        }
        showToast(err.message, "error");
      }
    },
  };

  // ========================================================================
  // Module: 本地副本（v0.14：GET /api/materializations —— 物化清单 + 漂移状态）
  //   数据源字段：targetTable / alias / table / rows / columns / sourceRowCount /
  //   durationMs / endpoint（无凭据）/ dbSizeBefore / dbSizeAfter / decimalWarnings /
  //   materializedAt / localExists / currentRows / drift / driftState
  // ========================================================================

  /** driftState → 徽章语义色 class + 中文标签 */
  const DRIFT_BADGES = {
    synced: { cls: "matz-badge-success", label: "已同步" },
    ahead: { cls: "matz-badge-info", label: "本地更多" },
    stale: { cls: "matz-badge-warning", label: "本地过期" },
    dropped: { cls: "matz-badge-danger", label: "副本已删除" },
    unknown: { cls: "matz-badge-muted", label: "状态未知" },
  };

  /** 字节数 → B / KB / MB / GB（.duckdb 体积展示） */
  function formatBytes(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n)) return "—";
    const units = ["B", "KB", "MB", "GB"];
    let v = Math.abs(n);
    let i = 0;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    const text = `${v.toFixed(i === 0 || v >= 100 ? 0 : 1)} ${units[i]}`;
    return n < 0 ? `-${text}` : text;
  }

  /** 耗时 → "312 ms" / "1.2 s" */
  function formatDuration(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n)) return "—";
    return n >= 1000 ? `${(n / 1000).toFixed(1)} s` : `${Math.round(n)} ms`;
  }

  const MaterializationsModule = {
    items: [],

    async load() {
      const panel = document.getElementById("materializations-panel");
      if (!panel) return;
      showLoading("materializations-panel");

      try {
        const res = await api.fetch("/materializations");
        this.items = (res.data && res.data.items) || [];

        // 说明性文案：讲清楚只读快照 + 改动回对话
        const intro = `<p class="panel-note">本地副本是远端表的<strong>只读快照</strong>，用于加速重复查询，不会回写远端；需要替换或删除副本，请回到对话里让 Agent 执行。</p>`;

        if (this.items.length === 0) {
          panel.innerHTML = intro + buildGuideEmptyStateHtml(
            "layers",
            "暂无本地副本",
            "当远程大表需要反复查询时，在对话里让 Agent 执行 <code>materialize_remote_table</code>，把只读快照拉到本地加速。",
            '<button class="btn btn-sm" onclick="MaterializationsModule.copyToolHint()">复制工具名</button>'
          );
          return;
        }

        panel.innerHTML = intro + `
          <div class="matz-list">
            ${this.items.map((m) => this.renderCard(m)).join("")}
          </div>`;
      } catch (err) {
        showError("materializations-panel", `加载失败: ${err.message}`);
      }
    },

    /** 渲染单条物化卡：源表 → 本地表 + 度量 + 漂移徽章 */
    renderCard(m) {
      const state = DRIFT_BADGES[m.driftState] ? m.driftState : "unknown";
      const badge = DRIFT_BADGES[state];

      // 漂移：当前行数 vs 物化时远端行数（±差值）
      const delta = m.drift === null || m.drift === undefined || !Number.isFinite(Number(m.drift))
        ? null
        : Number(m.drift);
      const driftLine = !m.localExists
        ? "本地表已不存在（副本已被移除）"
        : m.currentRows === null || m.currentRows === undefined
          ? "无法读取当前行数"
          : `当前 <span class="num">${Number(m.currentRows).toLocaleString()}</span> 行 vs 物化时 <span class="num">${Number(m.sourceRowCount).toLocaleString()}</span> 行（<span class="num">${delta === null ? "±?" : `${delta > 0 ? "+" : ""}${delta}`}</span>）`;

      // .duckdb 体积变化（after - before）
      let sizeLine = "";
      if (m.dbSizeBefore !== null && m.dbSizeBefore !== undefined &&
          m.dbSizeAfter !== null && m.dbSizeAfter !== undefined) {
        const deltaBytes = Number(m.dbSizeAfter) - Number(m.dbSizeBefore);
        const sign = deltaBytes > 0 ? "+" : deltaBytes === 0 ? "±" : "";
        sizeLine = `<div class="matz-line"><span class="matz-line-label">.duckdb 体积</span><span class="num">${formatBytes(m.dbSizeBefore)} → ${formatBytes(m.dbSizeAfter)}（${sign}${formatBytes(Math.abs(deltaBytes))}）</span></div>`;
      }

      const warnings = (m.decimalWarnings && m.decimalWarnings.length > 0)
        ? `<div class="matz-warnings">${m.decimalWarnings.map((w) => `<span class="tag tag-warning" title="精度降级提示">${escapeHtml(w)}</span>`).join("")}</div>`
        : "";

      return `
        <div class="card matz-card matz-state-${state}">
          <div class="matz-head">
            <div class="matz-route">
              <span class="matz-node">
                <span class="matz-node-label">远端</span>
                <span class="matz-node-value num">${escapeHtml(m.alias)}.${escapeHtml(m.table)}</span>
              </span>
              <span class="matz-arrow" aria-hidden="true">→</span>
              <span class="matz-node">
                <span class="matz-node-label">本地</span>
                <span class="matz-node-value num">${escapeHtml(m.targetTable)}</span>
              </span>
            </div>
            <span class="matz-badge ${badge.cls}">${badge.label}</span>
          </div>
          <div class="matz-stats">
            <div class="matz-stat"><span class="matz-stat-value num">${Number(m.rows || 0).toLocaleString()} × ${Number(m.columns || 0).toLocaleString()}</span><span class="matz-stat-label">行 × 列</span></div>
            <div class="matz-stat"><span class="matz-stat-value num">${formatDuration(m.durationMs)}</span><span class="matz-stat-label">物化耗时</span></div>
            <div class="matz-stat"><span class="matz-stat-value num">${formatDate(m.materializedAt)}</span><span class="matz-stat-label">物化时间</span></div>
          </div>
          <div class="matz-lines">
            <div class="matz-line"><span class="matz-line-label">漂移</span><span>${driftLine}</span></div>
            ${m.endpoint ? `<div class="matz-line"><span class="matz-line-label">endpoint</span><span class="num">${escapeHtml(m.endpoint)}</span></div>` : ""}
            ${sizeLine}
          </div>
          ${warnings}
          <div class="matz-note">只读快照：修改或移除副本请回到对话里让 Agent 执行。</div>
        </div>
      `;
    },

    /** 空状态 CTA：复制工具名，粘回对话即可发起物化 */
    copyToolHint() {
      copyToClipboard("materialize_remote_table");
    },
  };


  // ========================================================================
  // v0.25: AI 注入检查器（只读）
  // 数据：GET /api/context/{latest,estimated,catalog,sections/:id}
  // 入口：对话页常驻条 + 右侧抽屉；知识 > AI 注入；概览入口卡
  // 安全：提示词正文一律 textContent；只有内部生成的标签走 innerHTML
  // ========================================================================

  const CONTEXT_SOURCE_LABELS = { builtin: "内置", project: "项目", user: "用户", auto: "自动" };
  const CONTEXT_SOURCE_CLASS = {
    builtin: "source-builtin",
    project: "source-project",
    user: "source-user",
    auto: "source-auto",
  };
  const CONTEXT_NAV_IDS = ["P-02", "P-03", "P-04"];

  const ContextModule = {
    snapshot: null,
    catalog: null,
    open: false,
    expanded: new Set(),
    fullText: new Map(),
    lastFocus: null,
    keyHandler: null,

    fmt(n) {
      return Number(n || 0).toLocaleString("en-US");
    },

    timeLabel(iso) {
      if (!iso) return "";
      try {
        return new Date(iso).toLocaleTimeString("zh-CN", {
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
        });
      } catch {
        return "";
      }
    },

    /** 最新快照；没有真实轮次时回落到预估 */
    async fetchSnapshot() {
      try {
        const latest = (await api.fetch("/context/latest")).data;
        // 只信真实轮次：estimated 是「当时」的快照，数据改过就过期了，
        // 必须回到 /context/estimated 重算（它有 5 秒缓存，不会打爆引擎）
        if (latest && latest.mode === "runtime") return latest;
      } catch { /* 后端不可用 → 试预估 */ }
      try {
        return (await api.fetch("/context/estimated")).data;
      } catch {
        return null;
      }
    },

    async ensureCatalog() {
      if (this.catalog) return this.catalog;
      try {
        this.catalog = (await api.fetch("/context/catalog")).data;
      } catch {
        this.catalog = null;
      }
      return this.catalog;
    },

    // ------------------------------------------------------------ 常驻条

    async refreshStrip() {
      this.snapshot = await this.fetchSnapshot();
      this.renderStrip();
      if (this.open) this.renderDrawer();
      return this.snapshot;
    },

    renderStrip() {
      const strip = document.getElementById("chat-context-strip");
      const text = document.getElementById("chat-context-strip-text");
      if (!strip || !text) return;
      const s = this.snapshot;
      if (!s) {
        strip.hidden = true;
        strip.classList.remove("is-estimated");
        text.textContent = "";
        return;
      }
      const t = s.totals || {};
      const prefix = s.mode === "estimated" ? "预估上下文" : "AI 本轮看到";
      const truncated = t.truncatedSections ? ` · ${t.truncatedSections} 段被截断` : "";
      text.textContent = `${prefix} ${t.sections || 0} 段 · ${this.fmt(t.chars)} 字${truncated}`;
      strip.hidden = false;
      strip.classList.toggle("is-estimated", s.mode === "estimated");
    },

    // ------------------------------------------------------------ 抽屉

    async openDrawer() {
      const drawer = document.getElementById("context-drawer");
      const backdrop = document.getElementById("context-drawer-backdrop");
      if (!drawer || !backdrop) return;

      this.lastFocus = document.activeElement;
      drawer.hidden = false;
      backdrop.hidden = false;
      this.open = true;
      // 先挂到页面上再加类，过渡动画才会生效
      requestAnimationFrame(() => {
        drawer.classList.add("open");
        document.body.classList.add("drawer-open");
      });

      await this.ensureCatalog();
      await this.refreshStrip();
      this.bindKeys();
      const closeBtn = drawer.querySelector(".context-drawer-head button");
      if (closeBtn) closeBtn.focus();
    },

    closeDrawer() {
      const drawer = document.getElementById("context-drawer");
      const backdrop = document.getElementById("context-drawer-backdrop");
      this.open = false;
      this.unbindKeys();
      if (drawer) {
        drawer.classList.remove("open");
        drawer.hidden = true;
      }
      if (backdrop) backdrop.hidden = true;
      document.body.classList.remove("drawer-open");
      if (this.lastFocus && typeof this.lastFocus.focus === "function") this.lastFocus.focus();
      this.lastFocus = null;
    },

    bindKeys() {
      if (this.keyHandler) return;
      this.keyHandler = (e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          this.closeDrawer();
          return;
        }
        if (e.key !== "Tab") return;
        const drawer = document.getElementById("context-drawer");
        if (!drawer) return;
        const focusables = Array.from(
          drawer.querySelectorAll("button, a[href], [tabindex]:not([tabindex='-1'])")
        ).filter((el) => !el.disabled && el.offsetParent !== null);
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      };
      document.addEventListener("keydown", this.keyHandler);
    },

    unbindKeys() {
      if (this.keyHandler) {
        document.removeEventListener("keydown", this.keyHandler);
        this.keyHandler = null;
      }
    },

    renderDrawer() {
      const body = document.getElementById("context-drawer-body");
      const sub = document.getElementById("context-drawer-sub");
      if (!body) return;
      const s = this.snapshot;

      if (!s) {
        body.innerHTML = "";
        const empty = document.createElement("div");
        empty.className = "empty-state-rich";
        empty.innerHTML = '<p class="empty-state-title">还没有提问记录</p><p class="empty-state-text">提一个问题后，这里会显示 AI 本轮收到的上下文。</p>';
        body.appendChild(empty);
        if (sub) sub.textContent = "";
        return;
      }

      const t = s.totals || {};
      if (sub) {
        const head = s.mode === "estimated"
          ? "预估 · 实际以运行时为准"
          : `第 ${s.seq} 轮${s.promptPreview ? " · " + s.promptPreview : ""}`;
        sub.textContent = `${head} · ${this.timeLabel(s.createdAt)} · ${this.fmt(t.chars)} 字 ≈ ${this.fmt(t.tokens)} tokens`;
      }

      body.innerHTML = "";
      const wrap = document.createElement("div");
      wrap.className = "context-drawer-content";
      body.appendChild(wrap);

      this.renderSections(wrap, s);
      this.renderTools(wrap, s);
      this.renderSkills(wrap, s);
      // 硬约束不在注入文本里，但主入口也得能看到「这些改不了」
      void this.renderDrawerHardConstraints(wrap, s);

      const actions = document.createElement("div");
      actions.className = "context-drawer-actions";
      const copyBtn = document.createElement("button");
      copyBtn.className = "btn btn-sm";
      copyBtn.textContent = "复制完整上下文";
      copyBtn.onclick = () => this.copyFull();
      actions.appendChild(copyBtn);
      if (s.mode === "estimated") {
        const hint = document.createElement("span");
        hint.className = "context-hint";
        hint.textContent = "尚未提问，展示的是预估上下文";
        actions.appendChild(hint);
      }
      wrap.appendChild(actions);
    },

    // ------------------------------------------------------------ 段列表

    renderSections(root, snapshot) {
      const title = document.createElement("div");
      title.className = "semantics-section-title";
      title.textContent = "注入段（按真实顺序）";
      root.appendChild(title);

      const list = document.createElement("div");
      list.className = "context-sections";
      root.appendChild(list);

      const navSections = snapshot.sections.filter((s) => CONTEXT_NAV_IDS.includes(s.id));
      const navChars = navSections.reduce((sum, s) => sum + (s.chars || 0), 0);
      const navBudget = (navSections.find((s) => s.budget) || {}).budget || 0;

      let navGroup = null;
      for (const s of snapshot.sections) {
        if (s.id === "P-02") {
          navGroup = document.createElement("div");
          navGroup.className = "context-nav-group";
          const head = document.createElement("div");
          head.className = "context-group-head";
          head.innerHTML =
            `<span>数据导航组</span>` +
            `<span class="context-group-meta num">${this.fmt(navChars)}${navBudget ? " / " + this.fmt(navBudget) : ""} 字</span>`;
          navGroup.appendChild(head);
          if (navBudget) {
            const bar = document.createElement("div");
            bar.className = "context-budget";
            const fill = document.createElement("div");
            fill.className = "context-budget-fill";
            fill.style.width = `${Math.min(100, Math.round((navChars / navBudget) * 100))}%`;
            if (navChars > navBudget) fill.classList.add("over");
            bar.appendChild(fill);
            navGroup.appendChild(bar);
          }
          list.appendChild(navGroup);
        }
        // 组内不再重复显示单段预算：组头已经显示「已用 / 预算」，
        // P-02 的 budget 本来就是整个导航组的预算，写两遍会让人以为是两份
        const inGroup = Boolean(navGroup) && CONTEXT_NAV_IDS.includes(s.id);
        const target = inGroup ? navGroup : list;
        this.renderSection(target, s, { hideBudget: inGroup });
      }
    },

    renderSection(container, s, opts = {}) {
      const empty = !s.text;
      const el = document.createElement("div");
      el.className = `context-section${empty ? " is-empty" : ""}`;
      el.dataset.id = s.id;

      const head = document.createElement("button");
      head.type = "button";
      head.className = "context-section-head";
      head.disabled = empty;

      const srcLabel = CONTEXT_SOURCE_LABELS[s.source] || s.source;
      const srcClass = CONTEXT_SOURCE_CLASS[s.source] || "source-builtin";
      const meta = [];
      if (empty) {
        meta.push(s.emptyReason || "未注入");
      } else {
        meta.push(`${this.fmt(s.chars)} 字`);
        if (s.budget && !opts.hideBudget) meta.push(`预算 ${this.fmt(s.budget)}`);
        meta.push(`≈${this.fmt(s.tokens)}`);
        if (s.items) meta.push(`${this.fmt(s.items)} 条`);
        if (s.omitted) meta.push(`另有 ${this.fmt(s.omitted)} 条未列出`);
      }
      head.innerHTML =
        `<span class="context-badge ${srcClass}">${srcLabel}</span>` +
        `<span class="context-section-title">${escapeHtml(s.title)}</span>` +
        `<span class="context-section-id num">${escapeHtml(s.id)}</span>` +
        `<span class="context-section-meta num">${escapeHtml(meta.join(" · "))}</span>` +
        (s.truncated && !empty ? '<span class="context-badge layer-warn">⚠ 已截断</span>' : "") +
        (empty ? "" : '<span class="context-caret" aria-hidden="true">›</span>');

      const bodyEl = document.createElement("div");
      bodyEl.className = "context-section-body";
      bodyEl.hidden = true;

      const pre = document.createElement("pre");
      pre.className = "context-text";
      pre.textContent = s.text || "";
      bodyEl.appendChild(pre);

      const actions = document.createElement("div");
      actions.className = "context-section-actions";
      if (s.textTruncated) {
        const more = document.createElement("button");
        more.className = "btn btn-sm";
        more.textContent = "展开全文";
        more.onclick = () => this.loadFullSection(s.id);
        actions.appendChild(more);
      }
      if (s.editRoute) {
        const edit = document.createElement("button");
        edit.className = "btn btn-sm btn-ghost";
        edit.textContent = "去编辑";
        edit.onclick = () => this.goEdit(s.editRoute);
        actions.appendChild(edit);
      }
      if (actions.children.length > 0) bodyEl.appendChild(actions);

      if (!empty) head.onclick = () => this.toggleSection(el, s.id);
      el.appendChild(head);
      el.appendChild(bodyEl);
      container.appendChild(el);
    },

    toggleSection(el, id) {
      const body = el.querySelector(".context-section-body");
      if (!body) return;
      const willOpen = body.hidden;
      body.hidden = !willOpen;
      el.classList.toggle("is-open", willOpen);
      if (willOpen) {
        this.expanded.add(id);
        const s = (this.snapshot?.sections || []).find((x) => x.id === id);
        if (s && s.textTruncated) void this.loadFullSection(id);
      } else {
        this.expanded.delete(id);
      }
    },

    async loadFullSection(id) {
      try {
        const data = (await api.fetch(`/context/sections/${encodeURIComponent(id)}`)).data;
        if (!data) return;
        this.fullText.set(id, data.text || "");
        document.querySelectorAll(`.context-section[data-id="${id}"] .context-text`).forEach((pre) => {
          pre.textContent = data.text || "";
        });
        document.querySelectorAll(`.context-section[data-id="${id}"] .context-section-actions .btn`).forEach((btn) => {
          if (btn.textContent === "展开全文") btn.remove();
        });
      } catch (err) {
        showToast(`加载全文失败：${err.message}`, "error");
      }
    },

    async copyFull() {
      const s = this.snapshot;
      if (!s) return;
      const lines = [];
      const stamp = s.mode === "estimated" ? "预估" : `第 ${s.seq} 轮`;
      lines.push(`AI 注入上下文 · ${stamp} · ${formatDate(s.createdAt)}`);
      lines.push(`共 ${s.totals.sections} 段 · ${this.fmt(s.totals.chars)} 字 ≈ ${this.fmt(s.totals.tokens)} tokens`);
      lines.push("");
      for (const sec of s.sections) {
        let text = this.fullText.get(sec.id);
        if (text === undefined) {
          if (sec.textTruncated) {
            try {
              const res = await api.fetch(`/context/sections/${encodeURIComponent(sec.id)}`);
              text = res.data?.text ?? sec.text;
            } catch {
              text = sec.text;
            }
          } else {
            text = sec.text;
          }
        }
        lines.push(`[${sec.id} ${sec.title}]`);
        lines.push(text || "（未注入）");
        lines.push("");
      }
      copyToClipboard(lines.join("\n"));
    },

    goEdit(route) {
      Dashboard.openRouteFromString(route);
    },

    // ------------------------------------------------------------ 工具 / 技能 / 硬约束

    renderTools(root, snapshot) {
      const tools = snapshot.tools || [];
      if (tools.length === 0) return;
      const active = tools.filter((t) => t.active).length;
      const title = document.createElement("div");
      title.className = "semantics-section-title";
      title.textContent = `工具（${tools.length} 个 · ${active} 个本轮可见）`;
      root.appendChild(title);

      const grid = document.createElement("div");
      grid.className = "context-tools-grid";
      for (const t of tools) {
        const card = document.createElement("div");
        card.className = `context-tool${t.active ? "" : " is-inactive"}`;
        const name = document.createElement("div");
        name.className = "context-tool-name";
        name.textContent = t.name;
        if (!t.active) {
          const badge = document.createElement("span");
          badge.className = "context-badge";
          badge.textContent = "本轮不可用";
          name.appendChild(badge);
        }
        const desc = document.createElement("div");
        desc.className = "context-tool-desc";
        desc.textContent = t.description || "";
        card.appendChild(name);
        card.appendChild(desc);
        if ((t.requiredBySkills || []).length > 0) {
          const req = document.createElement("div");
          req.className = "context-tool-req";
          req.textContent = `技能依赖：${t.requiredBySkills.join("、")}`;
          card.appendChild(req);
        }
        grid.appendChild(card);
      }
      root.appendChild(grid);
    },

    renderSkills(root, snapshot) {
      const skills = snapshot.skills || [];
      if (skills.length === 0) {
        // 预估模式下 Pi 还没给出技能目录（session_start 拿不到 systemPromptOptions），
        // 说清楚「什么时候会有」，而不是默默留白让人以为没有技能
        if (snapshot.mode === "estimated") {
          const hint = document.createElement("div");
          hint.className = "semantics-section-title";
          hint.textContent = "技能";
          root.appendChild(hint);
          const note = document.createElement("div");
          note.className = "context-hint";
          note.textContent = "首次对话后显示（技能目录在真实轮次里才有）";
          root.appendChild(note);
        }
        return;
      }
      const title = document.createElement("div");
      title.className = "semantics-section-title";
      title.textContent = `技能（${skills.length} 个）`;
      root.appendChild(title);

      const list = document.createElement("div");
      list.className = "context-skills";
      for (const s of skills) {
        const row = document.createElement("div");
        row.className = "context-skill";
        const name = document.createElement("div");
        name.className = "context-skill-name";
        name.textContent = s.name;
        const desc = document.createElement("div");
        desc.className = "context-skill-desc";
        desc.textContent = s.description || "";
        const meta = document.createElement("div");
        meta.className = "context-skill-meta";
        const parts = [];
        if ((s.requires || []).length > 0) parts.push(`依赖工具：${s.requires.join("、")}`);
        if (s.bodyLines) parts.push(`正文 ${s.bodyLines} 行`);
        if (s.location) parts.push(s.location);
        meta.textContent = parts.join(" · ");
        row.appendChild(name);
        row.appendChild(desc);
        row.appendChild(meta);
        list.appendChild(row);
      }
      root.appendChild(list);
    },

    renderHardConstraints(root, hardConstraints) {
      if (!hardConstraints || hardConstraints.length === 0) return;
      const title = document.createElement("div");
      title.className = "semantics-section-title";
      title.textContent = "硬约束（只读）";
      root.appendChild(title);

      const list = document.createElement("div");
      list.className = "context-hard-list";
      for (const h of hardConstraints) {
        const row = document.createElement("div");
        row.className = `context-hard-row${h.enabled ? "" : " is-off"}`;
        const label = document.createElement("span");
        label.className = "context-hard-label";
        label.textContent = h.label;
        const value = document.createElement("span");
        value.className = "context-hard-value num";
        value.textContent = h.value;
        const badge = document.createElement("span");
        badge.className = "context-badge layer-hard";
        badge.textContent = "硬约束 · 只读";
        row.appendChild(label);
        row.appendChild(value);
        row.appendChild(badge);
        list.appendChild(row);
      }
      root.appendChild(list);
    },

    /**
     * 抽屉底部的硬约束入口。
     *
     * 硬约束（只读、路径白名单、确定性检查…）不属于注入文本，抽屉里只给一行摘要，
     * 详情留在知识页——避免抽屉变成第二个「知识页」。
     */
    async renderDrawerHardConstraints(wrap, snapshot) {
      const catalog = await this.ensureCatalog();
      const hard = catalog && catalog.hardConstraints;
      if (!hard || hard.length === 0) return;
      // 期间抽屉可能被关掉或被下一轮 refreshStrip 重绘，旧节点不要再挂上去
      if (!this.open || this.snapshot !== snapshot) return;

      const row = document.createElement("button");
      row.type = "button";
      row.className = "context-hard-link";
      const badge = document.createElement("span");
      badge.className = "context-badge layer-hard";
      badge.textContent = "硬约束";
      const text = document.createElement("span");
      text.className = "context-hard-link-text";
      text.textContent = `${hard.length} 项只读，注入之外的安全阀`;
      const action = document.createElement("span");
      action.className = "context-hard-link-action";
      action.textContent = "查看 ›";
      row.appendChild(badge);
      row.appendChild(text);
      row.appendChild(action);
      row.onclick = () => {
        this.closeDrawer();
        Dashboard.switchTab("knowledge", "context");
      };
      wrap.appendChild(row);
    },

    // ------------------------------------------------------------ 知识页

    async renderPage() {
      const root = document.getElementById("context-page");
      if (!root) return;
      root.innerHTML = '<div class="empty-state-rich"><p class="empty-state-text">加载中…</p></div>';

      const snapshot = await this.fetchSnapshot();
      const catalog = await this.ensureCatalog();
      this.snapshot = snapshot;
      this.renderStrip();

      root.innerHTML = "";
      if (!snapshot) {
        const empty = document.createElement("div");
        empty.className = "empty-state-rich";
        empty.innerHTML = '<p class="empty-state-title">还没有上下文快照</p><p class="empty-state-text">提一个问题后，这里会显示 AI 本轮收到的九段注入。</p>';
        root.appendChild(empty);
        if (catalog) this.renderHardConstraints(root, catalog.hardConstraints);
        return;
      }

      const banner = document.createElement("div");
      banner.className = "context-page-banner";
      if (snapshot.mode === "estimated") {
        banner.innerHTML =
          '<span class="context-badge layer-warn">预估</span>' +
          "<span>尚未提问，展示的是预估上下文；实际以运行时为准。</span>";
      } else {
        banner.innerHTML =
          `<span class="context-badge source-builtin">第 ${snapshot.seq} 轮</span>` +
          `<span class="context-page-prompt">${escapeHtml(snapshot.promptPreview || "")}</span>` +
          `<span class="context-hint">${escapeHtml(this.timeLabel(snapshot.createdAt))} · ${this.fmt(snapshot.totals.chars)} 字 ≈ ${this.fmt(snapshot.totals.tokens)} tokens</span>`;
      }
      root.appendChild(banner);

      this.renderSections(root, snapshot);
      this.renderTools(root, snapshot);
      this.renderSkills(root, snapshot);
      this.renderHardConstraints(root, catalog && catalog.hardConstraints);

      const actions = document.createElement("div");
      actions.className = "context-drawer-actions";
      const copyBtn = document.createElement("button");
      copyBtn.className = "btn btn-sm";
      copyBtn.textContent = "复制完整上下文";
      copyBtn.onclick = () => this.copyFull();
      actions.appendChild(copyBtn);
      root.appendChild(actions);
    },

    // ------------------------------------------------------------ 概览入口卡

    async renderOverviewCard() {
      const el = document.getElementById("overview-context-card");
      if (!el) return;
      const s = await this.fetchSnapshot();
      this.snapshot = s;
      this.renderStrip();

      const t = s?.totals;
      const summary = s
        ? `${t.sections} 段 · ${this.fmt(t.chars)} 字${t.truncatedSections ? ` · ${t.truncatedSections} 段被截断` : ""}`
        : "提问后显示";
      const modeTag = s?.mode === "estimated"
        ? '<span class="context-badge layer-warn">预估</span>'
        : '<span class="context-badge source-builtin">运行时</span>';

      el.innerHTML = "";
      const btn = document.createElement("button");
      btn.className = "overview-context-card";
      btn.onclick = () => Dashboard.switchTab("knowledge", "context");
      const label = document.createElement("span");
      label.className = "overview-context-label";
      label.innerHTML = "AI 注入 " + modeTag;
      const value = document.createElement("span");
      value.className = "overview-context-value num";
      value.textContent = summary;
      const sub = document.createElement("span");
      sub.className = "overview-context-sub";
      sub.textContent = "查看 AI 本轮收到的系统提示 →";
      btn.appendChild(label);
      btn.appendChild(value);
      btn.appendChild(sub);
      el.appendChild(btn);
    },
  };

  window.ContextModule = ContextModule;

  // ========================================================================
  // Init
  // ========================================================================

  window.ReportsModule = ReportsModule;
  window.DictionariesModule = DictionariesModule;
  window.TableCardsModule = TableCardsModule;
  window.DatasetsModule = DatasetsModule;

  window.SqlHistoryModule = SqlHistoryModule;
  window.MetricsModule = MetricsModule;
  // v0.33 KC-3 验收发现：这两个模块的内联 onclick 按钮一直点不动——
  // 定义在 IIFE 里的 const 对 HTML 不可见，停用/启用/删除点下去就是 ReferenceError。
  window.VerifiedQueriesModule = VerifiedQueriesModule;
  window.CalibersModule = CalibersModule;
  // v0.35: 知识页编辑折叠区的开关是 HTML 内联 onclick 调的，必须挂 window
  window.KnowledgeSections = KnowledgeSections;
  window.ChartsModule = ChartsModule;
  window.MaterializationsModule = MaterializationsModule;

  // ========================================================================
  // Module: 查询 Tab（v0.23 W-2）
  // 只读 SQL Runner（POST /api/sql/run）→ 结果分页/复制/导出 CSV →
  // 存为已验证口径（POST /api/verified-queries）或固定到看板（POST /api/dashboard/cards）。
  // ========================================================================

  const QUERY_DRAFT_KEY = "dashboard-query-draft";
  const QUERY_PAGE_SIZE = 50;

  const QueryModule = {
    result: null,
    page: 1,
    lastSql: "",
    inited: false,

    init() {
      if (this.inited) return;
      this.inited = true;

      const input = document.getElementById("query-input");
      const gutter = document.getElementById("query-gutter");
      const runBtn = document.getElementById("query-run-btn");
      const clearBtn = document.getElementById("query-clear-btn");
      const panel = document.getElementById("query-result-panel");
      if (!input || !gutter || !runBtn || !panel) return;

      const syncGutter = () => {
        const lines = input.value.split("\n").length;
        let text = "";
        for (let i = 1; i <= lines; i++) text += (i === 1 ? "" : "\n") + i;
        gutter.textContent = text;
        gutter.scrollTop = input.scrollTop;
      };

      try {
        const draft = localStorage.getItem(QUERY_DRAFT_KEY);
        if (draft) input.value = draft;
      } catch { /* localStorage 不可用时忽略 */ }

      input.addEventListener("input", () => {
        syncGutter();
        try { localStorage.setItem(QUERY_DRAFT_KEY, input.value); } catch { /* 忽略 */ }
      });
      input.addEventListener("scroll", () => { gutter.scrollTop = input.scrollTop; });
      input.addEventListener("keydown", (event) => {
        if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
          event.preventDefault();
          this.run();
        }
      });

      runBtn.addEventListener("click", () => this.run());
      clearBtn?.addEventListener("click", () => {
        input.value = "";
        syncGutter();
        try { localStorage.removeItem(QUERY_DRAFT_KEY); } catch { /* 忽略 */ }
        this.result = null;
        this.renderEmpty("输入只读 SQL 后按 Ctrl / Cmd + Enter 运行。");
        const status = document.getElementById("query-status");
        if (status) status.textContent = "";
      });

      panel.addEventListener("click", (event) => {
        const target = event.target.closest("[data-query-action]");
        if (!target) return;
        const action = target.getAttribute("data-query-action");
        if (action === "prev") this.changePage(-1);
        else if (action === "next") this.changePage(1);
        else if (action === "copy") this.copyAll();
        else if (action === "csv") this.exportCsv();
        else if (action === "verified") this.saveVerified();
        else if (action === "pin") this.pinToBoard();
        else if (action === "map") this.pinToMap();
      });

      syncGutter();
    },

    currentSql() {
      const input = document.getElementById("query-input");
      return (input?.value || "").trim();
    },

    /**
     * v0.32 CT-2：把外部生成的 SQL 填进编辑器。
     * 只填不跑——执行仍要用户在这里确认，安全链一条不少。
     */
    fill(sql) {
      const input = document.getElementById("query-input");
      if (!input) return false;
      input.value = String(sql || "");
      input.dispatchEvent(new Event("input"));
      switchTab("query");
      input.focus();
      return true;
    },

    async run() {
      const sql = this.currentSql();
      const status = document.getElementById("query-status");
      if (!sql) {
        showToast("请输入 SQL", "info");
        return;
      }

      const runBtn = document.getElementById("query-run-btn");
      if (runBtn) runBtn.disabled = true;
      if (status) status.textContent = "运行中…";
      try {
        const res = await api.fetch("/sql/run", {
          method: "POST",
          body: JSON.stringify({ sql }),
        });
        this.result = res.data;
        this.lastSql = sql;
        this.page = 1;
        this.renderResult();
        if (status) {
          status.textContent =
            `完成：${res.data.rowCount} 行 · ${res.data.durationMs} ms` +
            (res.data.truncated ? " · 已达行数上限，结果被截断" : "");
        }
      } catch (err) {
        this.result = null;
        this.renderEmpty(`运行失败：${err.message}`, true);
        if (status) status.textContent = "失败";
      } finally {
        if (runBtn) runBtn.disabled = false;
      }
    },

    renderEmpty(message, isError = false) {
      const panel = document.getElementById("query-result-panel");
      if (!panel) return;
      panel.innerHTML = `<p class="empty-state${isError ? " query-error-text" : ""}">${escapeHtml(message)}</p>`;
    },

    renderResult() {
      const panel = document.getElementById("query-result-panel");
      const result = this.result;
      if (!panel || !result) return;

      const totalPages = Math.max(1, Math.ceil(result.rowCount / QUERY_PAGE_SIZE));
      const page = Math.min(this.page, totalPages);
      this.page = page;
      const start = (page - 1) * QUERY_PAGE_SIZE;
      const rows = result.rows.slice(start, start + QUERY_PAGE_SIZE);

      const header = result.columns
        .map((column) => `<th>${escapeHtml(column.name)}<span class="query-col-type">${escapeHtml(column.type || "")}</span></th>`)
        .join("");
      const body = rows
        .map((row) => `<tr>${row.map((value) => `<td>${this.formatCell(value)}</td>`).join("")}</tr>`)
        .join("");

      const pagination = totalPages > 1
        ? `<div class="query-pagination">
            <button class="btn btn-sm btn-ghost" data-query-action="prev" ${page <= 1 ? "disabled" : ""}>上一页</button>
            <span class="num">第 ${page} / ${totalPages} 页</span>
            <button class="btn btn-sm btn-ghost" data-query-action="next" ${page >= totalPages ? "disabled" : ""}>下一页</button>
          </div>`
        : "";

      panel.innerHTML = `
        <div class="query-result-head">
          <span class="charts-count">共 <span class="num">${result.rowCount.toLocaleString()}</span> 行 · <span class="num">${result.columns.length}</span> 列${result.truncated ? " · 已截断" : ""}</span>
          <div class="query-result-actions">
            <button class="btn btn-sm btn-ghost" data-query-action="copy" type="button">复制</button>
            <button class="btn btn-sm btn-ghost" data-query-action="csv" type="button">导出 CSV</button>
            <button class="btn btn-sm btn-ghost" data-query-action="verified" type="button">存为口径</button>
            <button class="btn btn-sm btn-ghost" data-query-action="pin" type="button">固定到看板</button>
            <button class="btn btn-sm btn-ghost" data-query-action="map" type="button">钉到地图</button>
          </div>
        </div>
        <div class="table-container query-table-wrap">
          <table class="data-table">
            <thead><tr>${header}</tr></thead>
            <tbody>${body}</tbody>
          </table>
        </div>
        ${pagination}`;
    },

    formatCell(value) {
      if (value === null || value === undefined) return '<span class="cell-null">NULL</span>';
      if (typeof value === "object") return escapeHtml(JSON.stringify(value));
      return escapeHtml(String(value));
    },

    changePage(delta) {
      if (!this.result) return;
      const totalPages = Math.max(1, Math.ceil(this.result.rowCount / QUERY_PAGE_SIZE));
      const next = this.page + delta;
      if (next < 1 || next > totalPages) return;
      this.page = next;
      this.renderResult();
    },

    toTsv() {
      if (!this.result) return "";
      const lines = [this.result.columns.map((column) => column.name).join("\t")];
      for (const row of this.result.rows) {
        lines.push(row.map((value) => (value === null || value === undefined ? "" : String(value))).join("\t"));
      }
      return lines.join("\n");
    },

    copyAll() {
      if (!this.result) return;
      copyToClipboard(this.toTsv());
    },

    exportCsv() {
      if (!this.result) return;
      const quote = (value) => `"${String(value === null || value === undefined ? "" : value).replace(/"/g, '""')}"`;
      const lines = [this.result.columns.map((column) => quote(column.name)).join(",")];
      for (const row of this.result.rows) lines.push(row.map(quote).join(","));
      // BOM 让 Excel 正确识别 UTF-8
      const blob = new Blob(["\ufeff" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `query_${Date.now()}.csv`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      showToast("已导出 CSV", "success");
    },

    defaultQuestion() {
      const sql = this.lastSql || this.currentSql();
      const comment = sql.split("\n").find((line) => line.trim().startsWith("--"));
      if (comment) return comment.replace(/^\s*--\s*/, "").trim().slice(0, 120);
      const tables = Array.from(sql.matchAll(/(?:from|join)\s+("?[\w.]+"?)/gi))
        .map((match) => match[1].replace(/"/g, ""));
      const unique = [...new Set(tables)].slice(0, 3);
      return unique.length > 0 ? `查询 ${unique.join("、")} 的口径` : "查询 Tab 口径";
    },

    async saveVerified() {
      if (!this.result) return;
      const question = await showPrompt("这条 SQL 对应的问法（后续同类问题会复用该口径）", this.defaultQuestion());
      if (!question || !question.trim()) return;
      try {
        const res = await api.fetch("/verified-queries", {
          method: "POST",
          body: JSON.stringify({ question: question.trim(), sql: this.lastSql }),
        });
        showToast(
          res.data?.updated ? "已更新已验证口径" : "已存入知识层（已验证口径）",
          "success",
        );
      } catch (err) {
        showToast(err.message, "error");
      }
    },

    async pinToBoard() {
      if (!this.result) return;
      const title = await showPrompt("卡片标题", this.defaultQuestion());
      if (!title || !title.trim()) return;

      const columnNames = this.result.columns.map((column) => column.name);
      let type = "table";
      if (this.result.rowCount === 1 && columnNames.length === 1) {
        type = "kpi";
      } else {
        const chosen = await showPrompt(
          "卡片类型：table / kpi / bar / line / pie / scatter（默认 table）",
          "table",
        );
        if (chosen === null) return;
        const normalized = chosen.trim().toLowerCase();
        const allowed = ["table", "kpi", "bar", "line", "pie", "scatter"];
        if (!allowed.includes(normalized)) {
          showToast(`不支持的卡片类型：${chosen}`, "error");
          return;
        }
        type = normalized;
      }

      const body = { title: title.trim(), type, sql: this.lastSql, rationale: "从查询 Tab 固定" };
      if (["bar", "line", "pie", "scatter"].includes(type)) {
        const x = await showPrompt("维度/时间列（x 轴）", columnNames[0] || "");
        if (x === null) return;
        const y = await showPrompt("指标列（y 轴）", columnNames[1] || columnNames[0] || "");
        if (y === null) return;
        body.x = x.trim();
        body.y = y.trim();
      } else if (type === "kpi" && columnNames.length > 1) {
        const y = await showPrompt("指标列", columnNames[0] || "");
        if (y === null) return;
        body.y = y.trim();
      }

      try {
        await api.fetch("/dashboard/cards", { method: "POST", body: JSON.stringify(body) });
        showToast("已固定到看板", "success");
      } catch (err) {
        if (err.code === "DASHBOARD_NOT_FOUND") {
          showToast("看板尚未生成：先在看板页点「重新生成」，再回来固定", "error", 5000);
          return;
        }
        showToast(err.message, "error", 5000);
      }
    },

    // ---------------------------------------------------------------- 钉到地图

    /**
     * v0.34 MP-3：查询页结果里的答案卡钉到分析地图。
     *
     * 卡片直接沿用后端随结果返回的 answerCard（不伪造）；面板复用 MapsModule。
     */
    async pinToMap() {
      if (!this.result) return;
      const card = this.result.answerCard;
      if (!card) {
        // 查询没走 Trust 管道时没有答案卡；伪造一张会让地图里出现假卡片
        showToast("这次查询没有答案卡，无法钉入", "info", 3000);
        return;
      }
      const panelEl = document.getElementById("query-result-panel");
      if (!panelEl) return;

      // 再点一次收起（与卡片「入图」同构）
      const existing = panelEl.querySelector(".query-map-panel");
      if (existing) {
        existing.remove();
        return;
      }

      const container = document.createElement("div");
      // 借用答案卡面板的样式，不另起一套
      container.className = "ac-panel query-map-panel";
      const head = panelEl.querySelector(".query-result-head");
      if (head) head.insertAdjacentElement("afterend", container);
      else panelEl.prepend(container);

      const captured = this.buildCapturedVisual();
      await window.MapsModule.openForContext({
        card,
        container,
        sourceKind: "query",
        // 现场结果照常带上；摘要由服务端按 card.provenanceId 自己查 provenance，
        // 查得到就校验后接受 captured，查不到会自动降级重跑——前端不必也不该伪造 digest
        ...(captured ? { visual: captured.visual, ...(captured.digest ? { visualDigest: captured.digest } : {}) } : {}),
        onDone: () => { container.remove(); },
      });
    },

    /**
     * 从当前结果里取「现场截图」。
     *
     * digest 不是必需品：服务端会用 `card.provenanceId` 去查 provenance 里的
     * `resultSummary.digest`，拿到就拿它校验、拿不到就降级重跑。所以这里只要
     * 结果行在手就带上 visual——白跑一次 SQL 没有意义。
     *
     * 浏览器里若确实能读到摘要（将来 /api/sql/run 补返回），`resultDigest()`
     * 会顺带把它一起发上去，作为「客户端自报」的第二条凭据。
     */
    buildCapturedVisual() {
      const result = this.result;
      if (!result || !Array.isArray(result.rows) || !Array.isArray(result.columns)) return null;
      if (result.rows.length === 0) return null;
      const digest = this.resultDigest();

      const rows = result.rows.slice(0, MAP_CAPTURED_MAX_ROWS);
      const isKpi = rows.length === 1 && result.columns.length === 1;
      // 保守选择：只用 kpi / table，形状推断交给服务端（它有权威推断规则）
      const chartType = isKpi ? "kpi" : "table";
      return {
        ...(digest ? { digest } : {}),
        visual: {
          kind: chartType === "kpi" ? "chart" : "table",
          chartType,
          ...(isKpi ? { y: result.columns[0].name } : {}),
          ...(result.answerCard?.headline?.unit ? { unit: result.answerCard.headline.unit } : {}),
          columns: result.columns.map((column) => ({ name: column.name, type: column.type })),
          rows,
          truncated: rows.length < result.rows.length || result.truncated === true,
          capturedAt: new Date().toISOString(),
          source: "captured",
        },
      };
    },

    /**
     * 结果摘要。服务端目前只回 provenanceId，不存在的字段一律跳过；
     * 将来补了 resultSummary.digest 就能直接走 captured，不用改调用方。
     */
    resultDigest() {
      const result = this.result;
      if (!result) return "";
      const candidates = [
        result.visualDigest,
        result.digest,
        result.resultSummary && result.resultSummary.digest,
        result.answerCard && result.answerCard.resultSummary && result.answerCard.resultSummary.digest,
        result.answerCard && result.answerCard.digest,
      ];
      for (const value of candidates) {
        if (typeof value === "string" && value.startsWith("sha256:")) return value;
      }
      return "";
    },
  };

  window.QueryModule = QueryModule;
  // v0.17: 概览 / 自动化（子 Tab 与复制按钮依赖 window 全局）
  window.OverviewModule = OverviewModule;
  window.AutomationModule = AutomationModule;
  // v0.18: 项目切换器
  window.ProjectsModule = ProjectsModule;

  // ========================================================================
  // v0.12 M-8: 连接指示器——活跃远程连接 + 白名单状态（GET /api/connections）
  // 调研 §5.4-7 要求：界面上能看出"正在连外网"
  // ========================================================================
  const ConnectionsModule = {
    async refresh() {
      const el = document.getElementById("connection-indicator");
      if (!el) return;
      try {
        const res = await api.fetch("/connections");
        const { connections } = res.data;
        if (connections && connections.length > 0) {
          el.innerHTML = connections.map((c) =>
            `<span class="conn-pill conn-active" title="别名 ${escapeHtml(c.alias)} · 只读连接 · ${escapeHtml(c.endpoint)}">🔗 ${escapeHtml(c.dialectType)}: ${escapeHtml(c.endpoint)}</span>`
          ).join("");
        } else {
          // 无活跃远程连接时不渲染任何东西：白名单是否为空属于实现细节，
          // 要不要连远程库由项目类型决定，用户不需要一个常驻的「未启用」标签
          el.innerHTML = "";
        }
      } catch {
        el.innerHTML = "";
      }
    },
  };

  // ========================================================================
  // v0.19: 对话 Tab（仅 `npx pida` 启动的面板可用）
  //
  // 数据流：EventSource(/api/chat/stream) → snapshot / item / delta / state / ui_request
  // 编辑租约：最新标签页可写，其余只读（服务端 leaseHolder 判定）
  // 渲染：模型输出一律先 escapeHtml 再走受限 Markdown，不执行任何模型提供的 HTML
  // ========================================================================

  const CHAT_CLIENT_KEY = "dashboard-chat-client-id";
  const CHAT_MAX_ATTACHMENTS = 4;
  const CHAT_MAX_IMAGE_BYTES = 6 * 1024 * 1024;
  const CHAT_ALLOWED_MIME = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

  const CHAT_EMPTY_STATE = `<div class="empty-state-rich">
    <span class="empty-state-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2Z"/></svg></span>
    <p class="empty-state-title">开始分析</p>
    <p class="empty-state-text">直接提问，或先在「数据」页上传文件。支持图片附件与技能选择。</p>
  </div>`;

  function chatClientId() {
    let id = sessionStorage.getItem(CHAT_CLIENT_KEY);
    if (!id) {
      id = crypto.randomUUID ? crypto.randomUUID() : `c${Date.now()}${Math.random().toString(16).slice(2)}`;
      sessionStorage.setItem(CHAT_CLIENT_KEY, id);
    }
    return id;
  }

  function chatTime(ts) {
    if (!ts) return "";
    try {
      return new Date(ts).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
    } catch { return ""; }
  }

  function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => reject(new Error("读取文件失败"));
      reader.readAsDataURL(file);
    });
  }

  /**
   * v0.31 AC-4：未验证归因提示。
   * 只提示，不改正文——模型说的话原样保留，判定放在提示条里。
   */
  function renderSpeculation(speculation) {
    if (!speculation || !Array.isArray(speculation.phrases) || speculation.phrases.length === 0) return "";
    const phrases = speculation.phrases.map((p) => `<code>${escapeHtml(p)}</code>`).join(" ");
    const sentences = Array.isArray(speculation.sentences)
      ? speculation.sentences.map((s) => `<li>${escapeHtml(s)}</li>`).join("")
      : "";
    return `<div class="chat-speculation">
      <span class="chat-speculation-title">⚠ 含未验证归因（${phrases}）——仅为假设，未被查询结果支撑</span>
      ${sentences ? `<ul>${sentences}</ul>` : ""}
    </div>`;
  }

  /**
   * v0.31 AC-3：渲染答案卡。
   * 实现在 answer-card.js（可单测），这里只转发；缺失时静默降级为空串。
   */
  function renderAnswerCards(cards, options) {
    if (!Array.isArray(cards) || cards.length === 0) return "";
    if (!window.AnswerCardView) return "";
    try {
      return window.AnswerCardView.renderAll(cards, options);
    } catch {
      return "";
    }
  }

  /**
   * 受限 Markdown：实现在 markdown.js（可单测的安全边界），这里只做转发。
   * 任何模型提供的 HTML 都会先转义，只放开受限语法。
   */
  function renderMarkdownSafe(source) {
    if (window.DashboardMarkdown) return window.DashboardMarkdown.render(source);
    return escapeHtml(source);
  }

  const ChatModule = {
    loaded: false,
    available: false,
    clientId: chatClientId(),
    es: null,

    items: new Map(),
    order: [],
    skills: [],
    showAllSkills: false,
    selectedSkill: "",
    attachments: [],

    streaming: false,
    leaseHolder: null,
    connectionState: "connecting",
    contextPercent: null,
    queueTotal: 0,
    modelLabel: "",
    sessionCwd: "",

    renderQueue: new Set(),
    renderTimer: null,
    interactionsBound: false,

    // ---------------------------------------------------------------- 初始化

    async init() {
      if (this.loaded) {
        this.connect();
        return;
      }
      try {
        const res = await api.fetch("/chat/state");
        this.loaded = true;
        const data = res.data || {};
        if (!data.available) {
          this.available = false;
          this.renderBanner();
          this.updateComposer();
          this.updateStatus();
          return;
        }
        this.applySnapshot(data);
        this.bindInteractions();
        this.connect();
      } catch (err) {
        this.loaded = true;
        this.available = false;
        const banner = document.getElementById("chat-banner");
        if (banner) {
          banner.hidden = false;
          banner.textContent = `对话状态读取失败: ${err.message}`;
        }
        this.updateComposer();
      }
    },

    connect() {
      if (this.es) return;
      this.es = new EventSource(`${API_BASE}/chat/stream?clientId=${encodeURIComponent(this.clientId)}`);
      this.es.onopen = () => {
        this.connectionState = "connected";
        this.updateStatus();
      };
      this.es.onmessage = (event) => {
        this.connectionState = "connected";
        try {
          this.handleEvent(JSON.parse(event.data));
        } catch (err) {
          console.warn("[Chat] 事件解析失败:", err.message);
        }
      };
      this.es.onerror = () => {
        // EventSource 自动重连；给用户可见状态，不要只停在“正在连接…”
        this.connectionState = "reconnecting";
        this.updateStatus();
      };
    },

    bindInteractions() {
      if (this.interactionsBound) return;
      this.interactionsBound = true;

      const panel = document.getElementById("chat-panel");
      if (panel) {
        panel.addEventListener("dragover", (event) => {
          event.preventDefault();
          panel.classList.add("drag-over");
        });
        panel.addEventListener("dragleave", () => panel.classList.remove("drag-over"));
        panel.addEventListener("drop", (event) => {
          event.preventDefault();
          panel.classList.remove("drag-over");
          this.handleFiles(event.dataTransfer ? event.dataTransfer.files : null);
        });
      }

      const input = document.getElementById("chat-input");
      if (input) {
        input.addEventListener("paste", (event) => {
          const files = [...((event.clipboardData && event.clipboardData.files) || [])];
          if (files.length > 0) {
            event.preventDefault();
            this.handleFiles(files);
          }
        });
        input.addEventListener("keydown", (event) => {
          if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
            event.preventDefault();
            this.send();
          }
        });
      }

      // 确认卡按钮统一用事件委托（避免把模型/文案拼进 onclick）
      const dialogs = document.getElementById("chat-dialogs");
      if (dialogs) {
        dialogs.addEventListener("click", (event) => {
          const btn = event.target.closest("[data-dialog-id]");
          if (!btn) return;
          event.preventDefault();
          const id = btn.dataset.dialogId;
          const value = btn.dataset.dialogValue;
          if (value === "__INPUT__") {
            const field = dialogs.querySelector(`[data-dialog-input="${id}"]`);
            this.respondDialog(id, field ? field.value : "");
            return;
          }
          if (value === "__CANCEL__") {
            this.respondDialog(id, null);
            return;
          }
          this.respondDialog(id, value === "__ALLOW__" ? true : value);
        });
      }
    },

    // ---------------------------------------------------------------- 事件

    handleEvent(envelope) {
      const payload = envelope.payload || {};
      switch (envelope.type) {
        case "snapshot":
          this.applySnapshot(payload);
          break;
        case "item":
          this.upsert(payload);
          break;
        case "delta":
          this.applyDelta(payload);
          break;
        case "item_end": {
          const item = this.items.get(payload.itemId);
          if (item) {
            if (payload.text !== undefined) item.text = payload.text;
            if (payload.thinking !== undefined) item.thinking = payload.thinking;
            item.error = payload.error || undefined;
            item.streaming = false;
            // v0.31 AC-3：本轮答案卡（由后端构造，前端只负责显示）
            if (payload.cards && payload.cards.length) item.cards = payload.cards;
            if (payload.speculation) item.speculation = payload.speculation;
            this.replaceItem(item);
          }
          // v0.25: 一轮回答结束 → 刷新「AI 注入」常驻条（快照在此刻已写入）
          if (item && item.role === "assistant") ContextModule.refreshStrip();
          break;
        }
        case "tool_end":
          this.upsert(payload);
          break;
        case "state":
          this.applyState(payload);
          break;
        case "ui_request":
          this.addDialog(payload);
          break;
        case "ui_closed":
          this.closeDialog(payload.id);
          break;
        case "notice":
          this.upsert(payload);
          break;
        case "error":
          showToast(payload.message || "对话发生错误", "error");
          break;
        default:
          break;
      }
    },

    applySnapshot(snapshot) {
      this.available = true;
      this.items = new Map();
      this.order = [];
      for (const item of snapshot.items || []) {
        this.items.set(item.id, item);
        this.order.push(item.id);
      }
      this.skills = snapshot.skills || [];
      this.sessionCwd = snapshot.sessionCwd || "";
      this.modelLabel = snapshot.model ? snapshot.model.name : "";
      this.streaming = !!snapshot.streaming;
      this.leaseHolder = snapshot.leaseHolder || null;
      this.applyUsage(snapshot.contextUsage);
      this.applyQueue(snapshot.queue);
      this.selectedSkill = "";
      this.renderSkills();
      this.renderMessages();
      this.renderDialogs(snapshot.pendingDialogs || []);
      this.renderBanner();
      this.applyAnalysisContext(snapshot.analysisContext);
      this.updateStatus();
      this.updateComposer();
    },

    applyState(state) {
      this.streaming = !!state.streaming;
      this.leaseHolder = state.leaseHolder || null;
      this.applyUsage(state.contextUsage);
      this.applyQueue(state.queue);
      // v0.32 CT-1：卡片合并后上下文会变，服务端随 state 一起推
      if (state.analysisContext) this.applyAnalysisContext(state.analysisContext);
      this.updateStatus();
      this.updateComposer();
    },

    applyUsage(usage) {
      this.contextPercent = usage && typeof usage.percent === "number" ? usage.percent : null;
    },

    applyQueue(queue) {
      this.queueTotal = queue ? (queue.steering || 0) + (queue.followUp || 0) : 0;
    },

    applyDelta(payload) {
      const item = this.items.get(payload.itemId);
      if (!item) return;
      if (payload.kind === "thinking") item.thinking = `${item.thinking || ""}${payload.delta || ""}`;
      else item.text = `${item.text || ""}${payload.delta || ""}`;
      this.scheduleRender(item.id);
    },

    upsert(item) {
      if (!item || !item.id) return;
      if (!this.items.has(item.id)) {
        this.order.push(item.id);
        this.removeEmptyState();
      }
      this.items.set(item.id, item);
      this.replaceItem(item);
    },

    /**
     * v0.31 EX-2：按 card id 取复制用的 Markdown。
     * 卡片可能挂在助手条目上，也可能挂在工具条目上，两处都找一遍。
     */
    findCardMarkdown(cardId) {
      if (!cardId) return "";
      for (const item of this.items.values()) {
        const pools = [];
        if (Array.isArray(item.cards)) pools.push(item.cards);
        if (item.tool && item.tool.card) pools.push([item.tool.card]);
        for (const pool of pools) {
          const hit = pool.find((card) => card && card.id === cardId);
          if (hit && hit.markdown) return hit.markdown;
        }
      }
      return "";
    },

    /** v0.32：按 id 取整张卡（下钻 / 入链要拿 sql、columns、question） */
    findCard(cardId) {
      if (!cardId) return null;
      for (const item of this.items.values()) {
        const pools = [];
        if (Array.isArray(item.cards)) pools.push(item.cards);
        if (item.tool && item.tool.card) pools.push([item.tool.card]);
        for (const pool of pools) {
          const hit = pool.find((card) => card && card.id === cardId);
          if (hit) return hit;
        }
      }
      return null;
    },

    scheduleRender(id) {
      this.renderQueue.add(id);
      if (this.renderTimer) return;
      this.renderTimer = setTimeout(() => {
        this.renderTimer = null;
        for (const itemId of this.renderQueue) {
          const item = this.items.get(itemId);
          if (item) this.replaceItem(item);
        }
        this.renderQueue.clear();
      }, 60);
    },

    // ---------------------------------------------------------------- 渲染

    removeEmptyState() {
      const box = document.getElementById("chat-messages");
      if (!box) return;
      const empty = box.querySelector(".empty-state-rich");
      if (empty) empty.remove();
    },

    renderMessages() {
      const box = document.getElementById("chat-messages");
      if (!box) return;
      if (this.order.length === 0) {
        box.innerHTML = CHAT_EMPTY_STATE;
        return;
      }
      box.innerHTML = this.order.map((id) => this.itemHtml(this.items.get(id))).join("");
      this.scrollToBottom(true);
    },

    itemHtml(item) {
      if (!item) return "";
      const id = escapeHtml(item.id);

      if (item.role === "user") {
        const skill = item.skill ? `<span class="chat-skill-chip">技能 · ${escapeHtml(item.skill)}</span>` : "";
        const thumbs = (item.attachments || []).map((attachment, index) => {
          const src = attachment.id
            ? `${API_BASE}/chat/attachment/${encodeURIComponent(attachment.id)}`
            : (attachment.dataUrl || "");
          return src
            ? `<img class="chat-thumb" src="${escapeHtml(src)}" alt="附件 ${index + 1}" title="${escapeHtml(attachment.name || "")}">`
            : "";
        }).join("");
        return `<div class="chat-msg chat-msg-user" data-id="${id}">
          <div class="chat-msg-body">
            ${skill}
            ${item.text ? `<div class="chat-bubble">${escapeHtml(item.text)}</div>` : ""}
            ${thumbs ? `<div class="chat-thumbs">${thumbs}</div>` : ""}
          </div>
          <span class="chat-msg-time">${chatTime(item.at)}</span>
        </div>`;
      }

      if (item.role === "assistant") {
        const thinking = item.thinking
          ? `<details class="chat-thinking"><summary>思考过程</summary><div class="chat-thinking-body">${escapeHtml(item.thinking)}</div></details>`
          : "";
        const error = item.error ? `<div class="chat-error">${escapeHtml(item.error)}</div>` : "";
        // v0.31 AC-3：卡片由后端构造，这里只渲染；正文说什么是模型的事
        const cards = renderAnswerCards(item.cards);
        const speculation = renderSpeculation(item.speculation);
        return `<div class="chat-msg chat-msg-assistant" data-id="${id}">
          ${thinking}
          <div class="chat-bubble md">${renderMarkdownSafe(item.text || "")}${item.streaming ? '<span class="chat-cursor"></span>' : ""}</div>
          ${cards}
          ${speculation}
          ${error}
          <span class="chat-msg-time">${chatTime(item.at)}</span>
        </div>`;
      }

      if (item.role === "tool") {
        const tool = item.tool || {};
        const status = tool.running ? "执行中" : (tool.isError ? "失败" : "完成");
        const statusClass = tool.running ? "running" : (tool.isError ? "error" : "done");
        const args = tool.args !== undefined
          ? `<pre class="chat-pre">${escapeHtml(JSON.stringify(tool.args, null, 2))}</pre>`
          : "";
        const result = tool.resultText ? `<pre class="chat-pre">${escapeHtml(tool.resultText)}</pre>` : "";
        const toolImages = (tool.images || []).map((attachment, index) => {
          const src = attachment.id
            ? `${API_BASE}/chat/attachment/${encodeURIComponent(attachment.id)}`
            : "";
          if (!src) return "";
          return `<span class="chat-thumb-cell">
            <a class="chat-thumb-link" href="${escapeHtml(src)}" target="_blank" rel="noopener noreferrer"><img class="chat-thumb chat-thumb-tool" src="${escapeHtml(src)}" alt="工具图片 ${index + 1}" title="${escapeHtml(attachment.name || "点击放大")}"></a>
            <button type="button" class="chat-thumb-download" data-download-attachment="${escapeHtml(attachment.id)}" data-attachment-name="${escapeHtml(attachment.name || `图 ${index + 1}`)}" title="下载这张图">下载</button>
          </span>`;
        }).join("");
        const imagesBlock = toolImages ? `<div class="chat-thumbs">${toolImages}</div>` : "";
        // v0.31 AC-3：工具条目自己也带卡（折叠在详情里，不抢正文）
        const toolCard = renderAnswerCards(tool.card ? [tool.card] : null);
        return `<div class="chat-msg chat-msg-tool" data-id="${id}">
          <details class="chat-tool">
            <summary>
              <span class="chat-tool-name">${escapeHtml(tool.name || "工具")}</span>
              <span class="chat-tool-status ${statusClass}">${status}</span>
            </summary>
            ${args}${result}${imagesBlock}${toolCard}
          </details>
        </div>`;
      }

      const level = item.noticeLevel || "info";
      return `<div class="chat-notice chat-notice-${escapeHtml(level)}" data-id="${id}">${escapeHtml(item.text || "")}</div>`;
    },

    replaceItem(item) {
      const box = document.getElementById("chat-messages");
      if (!box || !item) return;
      const existing = box.querySelector(`[data-id="${CSS.escape(String(item.id))}"]`);
      const holder = document.createElement("div");
      holder.innerHTML = this.itemHtml(item);
      const next = holder.firstElementChild;
      if (!next) return;

      if (existing) {
        // 折叠状态（思考 / 工具详情）在重渲染后保留
        const before = [...existing.querySelectorAll("details")];
        const after = [...next.querySelectorAll("details")];
        before.forEach((details, index) => {
          if (after[index]) after[index].open = details.open;
        });
        existing.replaceWith(next);
      } else {
        box.appendChild(next);
      }
      this.scrollToBottom(false);
    },

    scrollToBottom(force) {
      const box = document.getElementById("chat-messages");
      if (!box) return;
      const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
      if (force || nearBottom) box.scrollTop = box.scrollHeight;
    },

    renderSkills() {
      const select = document.getElementById("chat-skill-select");
      if (!select) return;
      const list = this.showAllSkills ? this.skills : this.skills.filter((skill) => skill.owned);
      const options = ['<option value="">不使用技能</option>'].concat(
        list.map((skill) => `<option value="${escapeHtml(skill.name)}" title="${escapeHtml(skill.description || "")}">${escapeHtml(skill.name)}</option>`),
      );
      select.innerHTML = options.join("");
      if (this.selectedSkill && !list.some((skill) => skill.name === this.selectedSkill)) {
        this.selectedSkill = "";
      }
      select.value = this.selectedSkill;
    },

    setSkill(value) {
      this.selectedSkill = value || "";
    },

    toggleAllSkills(checked) {
      this.showAllSkills = !!checked;
      this.renderSkills();
    },

    // ---------------------------------------------------------------- 状态 / 输入区

    isWritable() {
      // v0.23 W-4：租约只能通过「接管编辑」显式获取，SSE 连接不再自动抢占
      return !!this.leaseHolder && this.leaseHolder === this.clientId;
    },

    async takeoverLease() {
      try {
        const res = await api.fetch("/chat/lease", {
          method: "POST",
          body: JSON.stringify({ clientId: this.clientId }),
        });
        this.leaseHolder = (res.data && res.data.leaseHolder) || null;
        this.updateComposer();
        showToast(
          this.isWritable() ? "已接管编辑" : "接管失败：请刷新后重试",
          this.isWritable() ? "info" : "error",
        );
      } catch (err) {
        showToast(err.message, "error");
      }
    },

    updateStatus() {
      const el = document.getElementById("chat-status");
      const parts = [];
      if (this.modelLabel) parts.push(this.modelLabel);
      if (typeof this.contextPercent === "number") parts.push(`上下文 ${this.contextPercent}%`);
      if (this.connectionState === "reconnecting") parts.push("连接断开，正在重连…");
      if (this.streaming) parts.push("执行中…");
      else if (this.queueTotal > 0) parts.push(`队列 ${this.queueTotal}`);
      if (el) el.textContent = parts.join(" · ");

      const stopBtn = document.getElementById("chat-stop-btn");
      if (stopBtn) stopBtn.hidden = !this.streaming;
    },

    // ---------------------------------------------------------------- v0.32 CT-1 分析上下文

    /**
     * 渲染上下文条。
     *
     * 与 P-10 注入同源：这里显示什么，模型下一轮就看到什么。
     * 表/口径/数据源由答案卡自动并入（不可删），时间窗只能手动设（可清）。
     */
    applyAnalysisContext(ctx) {
      this.analysisContext = ctx || null;
      this.renderContextBar();
    },

    renderContextBar() {
      const bar = document.getElementById("chat-ctx-bar");
      const chips = document.getElementById("chat-ctx-chips");
      if (!bar || !chips) return;

      const ctx = this.analysisContext;
      const hasAny = !!ctx && (
        (ctx.tables && ctx.tables.length)
        || (ctx.dataSources && ctx.dataSources.length)
        || ctx.timeWindow
        || (ctx.calibers && ctx.calibers.length)
        || (ctx.filters && ctx.filters.length)
      );
      if (!hasAny) {
        bar.hidden = true;
        chips.innerHTML = "";
        return;
      }
      bar.hidden = false;

      const parts = [];
      const writable = this.isWritable();

      if (ctx.tables && ctx.tables.length) {
        parts.push('<span class="ctx-label">表</span>');
        for (const name of ctx.tables.slice(0, 6)) {
          parts.push(
            `<span class="ctx-chip" title="${escapeHtml(name)}"><span class="ctx-chip-text">${escapeHtml(name)}</span></span>`,
          );
        }
        if (ctx.tables.length > 6) {
          parts.push(`<span class="ctx-label">+${ctx.tables.length - 6}</span>`);
        }
      }

      if (ctx.timeWindow) {
        const w = ctx.timeWindow;
        const span = w.start || w.end
          ? `${w.start || "?"}~${w.end || "?"}`
          : w.dataCutoff
            ? `截止 ${w.dataCutoff}`
            : w.column || "已设";
        parts.push('<span class="ctx-label">时间窗</span>');
        parts.push(
          `<span class="ctx-chip" title="${escapeHtml(span)}"><span class="ctx-chip-text">${escapeHtml(span)}</span>`
          + (writable
            ? '<button class="ctx-chip-x" type="button" aria-label="清除时间窗" onclick="ChatModule.clearContextWindow()">×</button>'
            : "")
          + "</span>",
        );
      }

      if (ctx.calibers && ctx.calibers.length) {
        parts.push('<span class="ctx-label">口径</span>');
        for (const c of ctx.calibers.slice(0, 3)) {
          parts.push(
            `<span class="ctx-chip" title="${escapeHtml(c.name)}"><span class="ctx-chip-text">${escapeHtml(c.name)}</span></span>`,
          );
        }
      }

      if (ctx.filters && ctx.filters.length) {
        parts.push('<span class="ctx-label">过滤</span>');
        for (const f of ctx.filters.slice(0, 4)) {
          const text = `${f.column} ${f.op} ${f.value}`;
          parts.push(
            `<span class="ctx-chip" title="${escapeHtml(text)}"><span class="ctx-chip-text">${escapeHtml(text)}</span></span>`,
          );
        }
      }

      if (ctx.dataSources && ctx.dataSources.length) {
        parts.push('<span class="ctx-label">数据源</span>');
        for (const s of ctx.dataSources.slice(0, 3)) {
          const text = s.kind === "local" ? "本地 DuckDB" : `${s.kind}${s.label ? `:${s.label}` : ""}`;
          parts.push(
            `<span class="ctx-chip" title="${escapeHtml(text)}"><span class="ctx-chip-text">${escapeHtml(text)}</span></span>`,
          );
        }
      }

      chips.innerHTML = parts.join("");
    },

    toggleContextEditor() {
      const editor = document.getElementById("chat-ctx-editor");
      if (!editor) return;
      editor.hidden = !editor.hidden;
      if (!editor.hidden) {
        const w = (this.analysisContext && this.analysisContext.timeWindow) || {};
        const startEl = document.getElementById("chat-ctx-start");
        const endEl = document.getElementById("chat-ctx-end");
        if (startEl) startEl.value = w.start || "";
        if (endEl) endEl.value = w.end || "";
      }
    },

    /** PATCH /api/chat/context；失败就把服务端的拒绝理由原样提示出来 */
    async patchAnalysisContext(patch) {
      if (!this.isWritable()) {
        showToast("只读：请先接管编辑", "error");
        return false;
      }
      try {
        const res = await api.fetch("/chat/context", {
          method: "PATCH",
          body: JSON.stringify({ clientId: this.clientId, ...patch }),
        });
        this.applyAnalysisContext(res.data);
        return true;
      } catch (err) {
        showToast(err.message || "上下文更新失败", "error");
        return false;
      }
    },

    async applyContextWindow() {
      const start = (document.getElementById("chat-ctx-start") || {}).value || "";
      const end = (document.getElementById("chat-ctx-end") || {}).value || "";
      if (!start && !end) {
        showToast("请至少填一个日期", "error");
        return;
      }
      if (start && end && start > end) {
        showToast("开始日期晚于结束日期", "error");
        return;
      }
      const timeWindow = {};
      if (start) timeWindow.start = start;
      if (end) timeWindow.end = end;
      const ok = await this.patchAnalysisContext({ timeWindow });
      if (ok) {
        const editor = document.getElementById("chat-ctx-editor");
        if (editor) editor.hidden = true;
        showToast("时间窗已应用", "info");
      }
    },

    async clearContextWindow() {
      const ok = await this.patchAnalysisContext({ timeWindow: null });
      if (ok) showToast("时间窗已清除", "info");
    },

    updateComposer() {
      const writable = this.available && this.isWritable();
      for (const id of ["chat-input", "chat-send-btn", "chat-skill-select"]) {
        const el = document.getElementById(id);
        if (el) el.disabled = !writable;
      }
      const composer = document.getElementById("chat-composer");
      if (composer) composer.hidden = !this.available;

      const leaseHint = document.getElementById("chat-lease-hint");
      const leaseBtn = document.getElementById("chat-lease-btn");
      if (leaseHint) {
        if (!this.available || writable) {
          leaseHint.hidden = true;
        } else {
          leaseHint.hidden = false;
          leaseHint.textContent = this.leaseHolder
            ? "另一个标签页正在编辑"
            : "只读（未接管编辑）";
        }
      }
      if (leaseBtn) {
        leaseBtn.hidden = !(this.available && !writable);
      }

      const sendBtn = document.getElementById("chat-send-btn");
      if (sendBtn) sendBtn.textContent = this.streaming ? "排队下一轮" : "发送";

      const hint = document.getElementById("chat-hint");
      if (hint) {
        hint.textContent = !this.available
          ? ""
          : this.streaming
            ? "执行中：发送的指令会排队，当前回合结束立即处理"
            : "";
      }
    },

    renderBanner() {
      const el = document.getElementById("chat-banner");
      if (!el) return;
      if (!this.loaded) { el.hidden = true; return; }

      if (!this.available) {
        el.hidden = false;
        el.className = "chat-banner";
        el.innerHTML = "对话仅在 <code>npx pida</code> 启动的面板中可用；当前面板由 TUI 的 <code>/dashboard</code> 启动，请回终端对话。";
        return;
      }

      const browsing = window.ProjectsModule && window.ProjectsModule.current ? window.ProjectsModule.current() : null;
      if (browsing && browsing.cwd && this.sessionCwd && browsing.cwd !== this.sessionCwd) {
        el.hidden = false;
        el.className = "chat-banner";
        el.textContent = `正在浏览「${browsing.name}」，对话仍在「${this.sessionCwd}」。`;
        return;
      }

      el.hidden = true;
    },

    // ---------------------------------------------------------------- 发送 / 中断

    async send() {
      if (!this.available) return;
      if (!this.isWritable()) {
        showToast("另一个标签页正在编辑对话", "warning");
        return;
      }

      const input = document.getElementById("chat-input");
      const text = input ? input.value.trim() : "";
      if (!text && !this.selectedSkill && this.attachments.length === 0) return;

      const body = { text, clientId: this.clientId };
      if (this.selectedSkill) body.skill = this.selectedSkill;
      if (this.attachments.length > 0) {
        body.images = this.attachments.map((attachment) => ({
          name: attachment.name,
          mimeType: attachment.mimeType,
          dataUrl: attachment.dataUrl,
        }));
      }

      try {
        const res = await api.fetch("/chat/message", { method: "POST", body: JSON.stringify(body) });
        if (input) input.value = "";
        this.attachments = [];
        this.selectedSkill = "";
        this.renderAttachments();
        const select = document.getElementById("chat-skill-select");
        if (select) select.value = "";
        if (res.data && res.data.queued) showToast("当前回合结束后发送", "info");
      } catch (err) {
        showToast(err.message, "error");
      }
    },

    async stop() {
      try {
        await api.fetch("/chat/stop", { method: "POST", body: JSON.stringify({ clientId: this.clientId }) });
      } catch (err) {
        showToast(err.message, "error");
      }
    },

    // ---------------------------------------------------------------- 附件

    pickFiles() {
      const input = document.getElementById("chat-file-input");
      if (input) input.click();
    },

    async handleFiles(fileList) {
      const files = [...(fileList || [])];
      for (const file of files) {
        if (this.attachments.length >= CHAT_MAX_ATTACHMENTS) {
          showToast(`最多 ${CHAT_MAX_ATTACHMENTS} 张图片`, "warning");
          break;
        }
        if (!CHAT_ALLOWED_MIME.has(file.type)) {
          showToast(`不支持的图片类型: ${file.type || file.name}`, "warning");
          continue;
        }
        if (file.size > CHAT_MAX_IMAGE_BYTES) {
          showToast(`图片过大（上限 6MB）: ${file.name}`, "warning");
          continue;
        }
        try {
          const dataUrl = await readFileAsDataUrl(file);
          this.attachments.push({ name: file.name, mimeType: file.type, dataUrl });
        } catch (err) {
          showToast(`读取失败: ${file.name}`, "error");
        }
      }
      const picker = document.getElementById("chat-file-input");
      if (picker) picker.value = "";
      this.renderAttachments();
    },

    removeAttachment(index) {
      this.attachments.splice(index, 1);
      this.renderAttachments();
    },

    renderAttachments() {
      const box = document.getElementById("chat-attachments");
      if (!box) return;
      if (this.attachments.length === 0) {
        box.hidden = true;
        box.innerHTML = "";
        return;
      }
      box.hidden = false;
      box.innerHTML = this.attachments.map((attachment, index) => `
        <div class="chat-attachment">
          <img src="${escapeHtml(attachment.dataUrl)}" alt="${escapeHtml(attachment.name || `图片 ${index + 1}`)}">
          <button type="button" class="chat-attachment-remove" title="移除" onclick="ChatModule.removeAttachment(${index})">×</button>
        </div>`).join("");
    },

    // ---------------------------------------------------------------- 确认门

    renderDialogs(list) {
      const box = document.getElementById("chat-dialogs");
      if (!box) return;
      box.innerHTML = "";
      const dialogs = list || [];
      for (const request of dialogs) this.addDialog(request);
      box.hidden = dialogs.length === 0;
    },

    addDialog(request) {
      const box = document.getElementById("chat-dialogs");
      if (!box || !request || !request.id) return;
      box.hidden = false;

      const id = escapeHtml(request.id);
      const title = escapeHtml(request.title || "需要确认");
      const message = request.message ? `<p class="chat-dialog-message">${escapeHtml(request.message)}</p>` : "";
      const timeout = request.timeout ? `<span class="chat-dialog-timeout">${Math.round(request.timeout / 1000)} 秒后自动拒绝</span>` : "";

      let controls = "";
      if (request.method === "confirm") {
        controls = `<button type="button" class="btn btn-sm" data-dialog-id="${id}" data-dialog-value="__CANCEL__">拒绝</button>
          <button type="button" class="btn btn-sm btn-primary" data-dialog-id="${id}" data-dialog-value="__ALLOW__">允许</button>`;
      } else if (request.method === "select") {
        controls = (request.options || []).map((option) =>
          `<button type="button" class="btn btn-sm" data-dialog-id="${id}" data-dialog-value="${escapeHtml(option)}">${escapeHtml(option)}</button>`).join("")
          + `<button type="button" class="btn btn-sm btn-ghost" data-dialog-id="${id}" data-dialog-value="__CANCEL__">取消</button>`;
      } else {
        controls = `<input class="inline-edit chat-dialog-input" data-dialog-input="${id}" placeholder="${escapeHtml(request.placeholder || "")}">
          <button type="button" class="btn btn-sm btn-primary" data-dialog-id="${id}" data-dialog-value="__INPUT__">提交</button>
          <button type="button" class="btn btn-sm btn-ghost" data-dialog-id="${id}" data-dialog-value="__CANCEL__">取消</button>`;
      }

      box.insertAdjacentHTML("beforeend", `<div class="chat-dialog" data-dialog-card="${id}">
        <div class="chat-dialog-head"><span class="chat-dialog-title">${title}</span>${timeout}</div>
        ${message}
        <div class="chat-dialog-actions">${controls}</div>
      </div>`);
      box.querySelector(`[data-dialog-card="${id}"]`).scrollIntoView({ block: "nearest" });
    },

    async respondDialog(id, value) {
      try {
        await api.fetch("/chat/dialog", { method: "POST", body: JSON.stringify({ id, value, clientId: this.clientId }) });
      } catch (err) {
        showToast(err.message, "warning");
      } finally {
        this.closeDialog(id);
      }
    },

    closeDialog(id) {
      const box = document.getElementById("chat-dialogs");
      if (!box) return;
      const card = box.querySelector(`[data-dialog-card="${id}"]`);
      if (card) card.remove();
      if (box.children.length === 0) box.hidden = true;
    },
  };

  window.ChatModule = ChatModule;

  // ========================================================================
  // v0.32 CT-2: 下钻面板（挂在答案卡上）
  //
  // 只做两件事：把列名/日期收进来，把后端生成的 SQL 显示出来。
  // 执行仍走查询页原有的安全链（checkSql → isReadOnly → 行数上限），
  // 所以这里没有「直接跑」按钮——生成 ≠ 执行。
  // ========================================================================

  const DRILL_ACTION_SPECS = [
    { id: "split_by", label: "按列拆分明细", fields: ["column"] },
    { id: "top_n", label: "取 Top N 行", fields: ["column", "n"] },
    { id: "change_granularity", label: "换时间粒度", fields: ["column", "unit"] },
    { id: "compare_previous", label: "对比上一窗口", fields: ["column", "metric", "dates"] },
    { id: "distribution", label: "分布 / 占比", fields: ["column", "bins"] },
    { id: "attribute", label: "按维度归因", fields: ["dimension", "metric"] },
  ];

  const DRILL_UNITS = [
    ["day", "日"], ["week", "周"], ["month", "月"], ["quarter", "季"], ["year", "年"],
  ];

  /** 卡片上可能出现的列名（columns + 时间窗字段），用于 datalist 提示 */
  function cardColumnNames(card) {
    const names = [];
    for (const col of card.columns || []) {
      if (col && typeof col.name === "string" && col.name) names.push(col.name);
    }
    if (card.window && card.window.column && !names.includes(card.window.column)) {
      names.push(card.window.column);
    }
    return names;
  }

  const DrillModule = {
    specs: DRILL_ACTION_SPECS,
    card: null,
    panel: null,
    result: null,

    /** btn 必传：同一张卡可能同时出现在工具条目与助手消息里，面板要贴着按钮找 */
    open(cardId, btn) {
      const card = window.ChatModule.findCard(cardId);
      const panel = btn ? btn.closest(".ac-card")?.querySelector(".ac-panel") : null;
      if (!card || !panel) return;
      // 再点一次收起
      if (panel.dataset.mode === "drill" && !panel.hidden) {
        panel.hidden = true;
        return;
      }
      this.card = card;
      this.panel = panel;
      this.result = null;
      panel.dataset.mode = "drill";
      panel.innerHTML = this.renderHtml(card, cardId);
      panel.hidden = false;
      this.syncFields();
    },

    renderHtml(card, cardId) {
      const cols = cardColumnNames(card);
      const listId = `drill-cols-${cardId}`;
      const listAttr = cols.length ? ` list="${escapeHtml(listId)}"` : "";
      const datalist = cols.length
        ? `<datalist id="${escapeHtml(listId)}">${cols.map((n) => `<option value="${escapeHtml(n)}"></option>`).join("")}</datalist>`
        : "";

      const textField = (key, label, placeholder) =>
        `<label class="ac-field" data-drill-field="${key}"><span>${label}</span><input type="text" data-drill-input="${key}" placeholder="${escapeHtml(placeholder)}"${listAttr}></label>`;

      const options = this.specs.map((s) => `<option value="${s.id}">${escapeHtml(s.label)}</option>`).join("");
      const units = DRILL_UNITS.map(([value, label]) => `<option value="${value}"${value === "month" ? " selected" : ""}>${label}</option>`).join("");

      return `<div class="ac-panel-head">
        <span class="ac-panel-title">下钻</span>
        <select class="ac-select" data-drill-action>${options}</select>
        <span class="ac-spacer"></span>
        <button type="button" class="btn btn-sm btn-ghost" data-drill-close>收起</button>
      </div>
      ${datalist}
      <div class="ac-panel-fields">
        ${textField("column", "列", "列名，如 region")}
        ${textField("dimension", "维度列", "维度列名")}
        ${textField("metric", "指标列", "指标列名，如 amount")}
        <label class="ac-field" data-drill-field="n"><span>行数</span><input type="number" data-drill-input="n" value="20" min="1" max="1000"></label>
        <label class="ac-field" data-drill-field="unit"><span>粒度</span><select data-drill-input="unit">${units}</select></label>
        <label class="ac-field" data-drill-field="bins"><span>分桶数</span><input type="number" data-drill-input="bins" min="2" max="50" placeholder="留空 = 类别占比"></label>
        <label class="ac-field" data-drill-field="start"><span>开始日期</span><input type="date" data-drill-input="start"></label>
        <label class="ac-field" data-drill-field="end"><span>结束日期</span><input type="date" data-drill-input="end"></label>
      </div>
      <div class="ac-panel-actions">
        <button type="button" class="btn btn-sm" data-drill-run>生成 SQL</button>
        <span class="ac-panel-hint" data-drill-hint>只生成 SQL，不执行；运行仍在查询页确认</span>
      </div>
      <div class="ac-panel-result" data-drill-result hidden>
        <pre class="ac-sql" data-drill-sql></pre>
        <div class="ac-panel-actions">
          <button type="button" class="btn btn-sm" data-drill-fill>填入查询页</button>
          <button type="button" class="btn btn-sm btn-ghost" data-drill-copy>复制 SQL</button>
        </div>
      </div>`;
    },

    /** 按动作显隐字段：compare_previous 的「列」就是时间列 */
    syncFields() {
      const panel = this.panel;
      if (!panel) return;
      const select = panel.querySelector("[data-drill-action]");
      const action = select ? select.value : "split_by";
      const spec = this.specs.find((s) => s.id === action) || this.specs[0];
      const visible = new Set(spec.fields);

      panel.querySelectorAll("[data-drill-field]").forEach((label) => {
        const key = label.getAttribute("data-drill-field");
        const show = key === "start" || key === "end" ? visible.has("dates") : visible.has(key);
        label.hidden = !show;
      });

      const columnLabel = panel.querySelector('[data-drill-field="column"] > span');
      if (columnLabel) columnLabel.textContent = action === "compare_previous" ? "时间列" : "列";

      // 换动作后旧结果不再对应当前参数，直接收起，避免看错
      const resultBox = panel.querySelector("[data-drill-result]");
      if (resultBox) resultBox.hidden = true;
      this.result = null;
    },

    async generate() {
      const panel = this.panel;
      const card = this.card;
      if (!panel || !card) return;

      const select = panel.querySelector("[data-drill-action]");
      const action = select ? select.value : "split_by";
      const params = {};
      panel.querySelectorAll("[data-drill-field]").forEach((label) => {
        if (label.hidden) return;
        const input = label.querySelector("[data-drill-input]");
        if (!input) return;
        const key = input.getAttribute("data-drill-input");
        const value = String(input.value || "").trim();
        if (!value) return;
        params[key === "start" ? "current_start" : key === "end" ? "current_end" : key] = value;
      });

      const hint = panel.querySelector("[data-drill-hint]");
      const resultBox = panel.querySelector("[data-drill-result]");
      if (hint) {
        hint.classList.remove("ac-panel-error");
        hint.textContent = "生成中…";
      }

      try {
        const res = await api.fetch("/chat/drill", {
          method: "POST",
          body: JSON.stringify({ baseSql: card.sql, action, params }),
        });
        const data = res.data || {};
        this.result = { sqls: Array.isArray(data.sqls) ? data.sqls : [], description: data.description || "" };
        const pre = panel.querySelector("[data-drill-sql]");
        if (pre) pre.textContent = this.result.sqls.join("\n\n-- ----\n\n");
        if (resultBox) resultBox.hidden = this.result.sqls.length === 0;
        if (hint) hint.textContent = this.result.description || "已生成";
      } catch (err) {
        this.result = null;
        if (resultBox) resultBox.hidden = true;
        if (hint) {
          hint.textContent = `无法下钻：${err.message}`;
          hint.classList.add("ac-panel-error");
        }
      }
    },

    fill() {
      if (!this.result || this.result.sqls.length === 0) return;
      QueryModule.fill(this.result.sqls.join("\n\n"));
      showToast("已填入查询页，确认后按 Ctrl / Cmd + Enter 运行", "info", 3000);
    },

    copy() {
      if (!this.result || this.result.sqls.length === 0) return;
      copyToClipboard(this.result.sqls.join("\n\n"));
    },
  };

  window.DrillModule = DrillModule;

  // ========================================================================
  // v0.32 CT-3: 分析链（卡片入链 + 产物页清单）
  //
  // 入链钉的是**此刻**的卡片快照，之后模型再查也不会改动已钉的步骤。
  // 草稿由后端确定性拼装，这里只负责展示与复制。
  // ========================================================================

  const ChainsModule = {
    items: [],
    card: null,
    panel: null,

    async openPicker(cardId, btn) {
      const card = window.ChatModule.findCard(cardId);
      const panel = btn ? btn.closest(".ac-card")?.querySelector(".ac-panel") : null;
      if (!card || !panel) return;
      if (panel.dataset.mode === "chain" && !panel.hidden) {
        panel.hidden = true;
        return;
      }
      this.card = card;
      this.panel = panel;
      panel.dataset.mode = "chain";
      panel.hidden = false;
      panel.innerHTML = `<div class="ac-panel-head">
        <span class="ac-panel-title">加入分析链</span>
        <span class="ac-spacer"></span>
        <button type="button" class="btn btn-sm btn-ghost" data-chain-close>收起</button>
      </div><p class="ac-panel-hint">加载分析链…</p>`;

      await this.fetchChains();
      if (this.panel !== panel) return;
      panel.innerHTML = this.pickerHtml();
    },

    async fetchChains() {
      try {
        const res = await api.fetch("/chains");
        this.items = (res.data && res.data.chains) || [];
      } catch {
        // 取不到清单不影响新建链，按空清单渲染
        this.items = [];
      }
    },

    pickerHtml() {
      const options = this.items
        .map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.title)}（${c.itemCount} 步）</option>`)
        .join("");
      return `<div class="ac-panel-head">
        <span class="ac-panel-title">加入分析链</span>
        <span class="ac-spacer"></span>
        <button type="button" class="btn btn-sm btn-ghost" data-chain-close>收起</button>
      </div>
      <div class="ac-panel-fields">
        <label class="ac-field ac-field-wide"><span>加到哪条链</span><select data-chain-select>
          <option value="">— 新建一条 —</option>${options}
        </select></label>
        <label class="ac-field ac-field-wide"><span>新链标题</span><input type="text" data-chain-title placeholder="${this.items.length ? "留空 = 不新建" : "例如：上季度复购率下钻"}"></label>
        <label class="ac-field ac-field-wide"><span>这一步的备注</span><input type="text" data-chain-note placeholder="可选，写给未来的自己"></label>
      </div>
      <div class="ac-panel-actions">
        <button type="button" class="btn btn-sm" data-chain-confirm>加入</button>
        <span class="ac-panel-hint" data-chain-hint>钉住的是此刻的卡片快照，之后不会被覆盖</span>
      </div>`;
    },

    async confirm() {
      const panel = this.panel;
      const card = this.card;
      if (!panel || !card) return;

      const select = panel.querySelector("[data-chain-select]");
      const titleInput = panel.querySelector("[data-chain-title]");
      const noteInput = panel.querySelector("[data-chain-note]");
      const hint = panel.querySelector("[data-chain-hint]");

      let chainId = select ? String(select.value || "").trim() : "";
      const title = titleInput ? String(titleInput.value || "").trim() : "";
      if (!chainId && !title) {
        if (hint) hint.textContent = "选一条链，或者给新链起个标题";
        return;
      }
      if (hint) {
        hint.classList.remove("ac-panel-error");
        hint.textContent = "写入中…";
      }

      try {
        if (!chainId) {
          const created = await api.fetch("/chains", { method: "POST", body: JSON.stringify({ title }) });
          chainId = created.data && created.data.chain ? created.data.chain.id : "";
          if (!chainId) throw new Error("新建分析链失败");
        }
        const res = await api.fetch(`/chains/${encodeURIComponent(chainId)}/items`, {
          method: "POST",
          body: JSON.stringify({
            question: card.question,
            sql: card.sql,
            card,
            note: noteInput ? String(noteInput.value || "").trim() : "",
          }),
        });
        const count = res.data && res.data.chain && Array.isArray(res.data.chain.items)
          ? res.data.chain.items.length
          : 0;
        if (hint) hint.textContent = `已加入（该链共 ${count} 步）`;
        this.items = [];
        showToast("已加入分析链", "success", 2000);
      } catch (err) {
        if (hint) {
          hint.textContent = `加入失败：${err.message}`;
          hint.classList.add("ac-panel-error");
        }
      }
    },

    // ------------------------------------------------------------ 产物页清单

    async load() {
      const panel = document.getElementById("chains-panel");
      if (!panel) return;
      showLoading("chains-panel");
      try {
        const res = await api.fetch("/chains");
        this.items = (res.data && res.data.chains) || [];
        const intro = `<p class="panel-note">分析链把「问 → 查 → 看」钉成一串可回放的步骤；每一步都带着<strong>入链那一刻</strong>的答案卡快照。草稿是确定性拼装，不调模型。</p>`;

        if (this.items.length === 0) {
          panel.innerHTML = intro + `<p class="empty-state">还没有分析链。在对话页的答案卡上点「入链」，第一步就钉下了。</p>`;
          return;
        }
        panel.innerHTML = intro + `<div class="chain-list">${this.items.map((c) => this.renderRow(c)).join("")}</div>`;
      } catch (err) {
        showError("chains-panel", `加载失败: ${err.message}`);
      }
    },

    renderRow(chain) {
      return `<div class="chain-row" data-chain-id="${escapeHtml(chain.id)}">
        <div class="chain-row-main">
          <span class="chain-row-title">${escapeHtml(chain.title)}</span>
          <span class="chain-row-meta">${Number(chain.itemCount) || 0} 步 · 更新于 ${escapeHtml(formatDate(chain.updatedAt))}</span>
        </div>
        <div class="chain-row-actions">
          <button type="button" class="btn btn-sm" data-chain-import="${escapeHtml(chain.id)}">导入地图</button>
          <button type="button" class="btn btn-sm" data-chain-draft="${escapeHtml(chain.id)}">草稿</button>
          <button type="button" class="btn btn-sm btn-danger-ghost" data-chain-remove="${escapeHtml(chain.id)}">删除</button>
        </div>
      </div>`;
    },

    async toggleDraft(id) {
      const row = document.querySelector(`.chain-row[data-chain-id="${CSS.escape(id)}"]`);
      if (!row) return;
      const existing = row.querySelector(".chain-draft-box");
      if (existing) {
        existing.remove();
        return;
      }
      try {
        const res = await api.fetch(`/chains/${encodeURIComponent(id)}/draft`);
        const markdown = (res.data && res.data.markdown) || "";
        const box = document.createElement("div");
        box.className = "chain-draft-box";
        const copyBtn = `<button type="button" class="btn btn-sm" data-chain-copy="${escapeHtml(id)}">复制 Markdown</button>`;
        box.innerHTML = `<div class="chain-draft-actions">${copyBtn}<button type="button" class="btn btn-sm btn-ghost" data-chain-draft="${escapeHtml(id)}">收起</button></div><pre class="chain-draft">${escapeHtml(markdown)}</pre>`;
        row.appendChild(box);
      } catch (err) {
        showToast(err.message, "error");
      }
    },

    copyDraft(id, button) {
      const row = document.querySelector(`.chain-row[data-chain-id="${CSS.escape(id)}"]`);
      const pre = row ? row.querySelector(".chain-draft") : null;
      if (!pre) return;
      copyToClipboard(pre.textContent || "");
      if (button) {
        button.textContent = "已复制";
        setTimeout(() => { button.textContent = "复制 Markdown"; }, 1600);
      }
    },

    /** 两步确认：第一次点变「确认删除」，再点才真删 */
    async remove(id, button) {
      if (button && button.dataset.armed !== "1") {
        button.dataset.armed = "1";
        button.textContent = "确认删除";
        button.classList.add("btn-danger");
        setTimeout(() => {
          if (!button.isConnected) return;
          button.dataset.armed = "";
          button.textContent = "删除";
          button.classList.remove("btn-danger");
        }, 4000);
        return;
      }
      try {
        await api.fetch(`/chains/${encodeURIComponent(id)}`, { method: "DELETE" });
        showToast("分析链已删除", "info", 2000);
        await this.load();
      } catch (err) {
        showToast(err.message, "error");
      }
    },
  };

  window.ChainsModule = ChainsModule;

  // ========================================================================
  // v0.34 MP-3：钉到分析地图（前端入口）
  //
  // 只做「入口与交互」，画布归 MP-4。这里不读地图文件、不改后端：
  // 全部通过 /api/maps 的 HTTP 接口完成。卡片与图表快照一律由服务端深拷贝，
  // 前端只负责把「此刻的卡片」交上去。
  //
  // 三个入口共用一套选图逻辑（openForContext）：
  // - 对话答案卡「入图」→ 卡片下方的 .ac-panel
  // - 查询页「钉到地图」→ 结果区临时面板
  // - 分析链「导入地图」→ 链行下方临时面板，逐项串行
  // ========================================================================

  /** 查询页 captured 快照最多带多少行（与 spec §4.2 / capture-visual 的 200 行一致） */
  const MAP_CAPTURED_MAX_ROWS = 200;

  const MapsModule = {
    /** 当前打开的选图上下文；换入口时旧面板的回调直接作废 */
    state: null,
    /** GET /api/maps 的清单缓存（每次打开都重新拉，地图可能刚在别处新建） */
    maps: [],

    /**
     * 对话答案卡入口：与 ChainsModule.openPicker 同构。
     * 再点一次同一个「入图」收起面板。
     */
    async openPicker(cardId, btn) {
      const card = window.ChatModule.findCard(cardId);
      const panel = btn ? btn.closest(".ac-card")?.querySelector(".ac-panel") : null;
      if (!card || !panel) return;
      if (panel.dataset.mode === "map" && !panel.hidden) {
        panel.hidden = true;
        return;
      }
      await this.openForContext({ card, container: panel, sourceKind: "chat" });
    },

    /**
     * 共用选图面板。对话 / 查询页 / 链导入都走这里，差别只在 container 与上下文。
     *
     * @param {object} ctx
     * @param {object} [ctx.card]            单卡钉入时的答案卡
     * @param {HTMLElement} ctx.container    面板容器（必须是 .ac-panel 或同结构）
     * @param {object} [ctx.visual]          现场图表快照（仅查询页；digest 由服务端查 provenance，可缺省）
     * @param {string} [ctx.visualDigest]    客户端自报的摘要（可选第二条凭据，不是必需）
     * @param {string} [ctx.parentNodeId]    下钻/重新取数时的父节点（本任务暂不传）
     * @param {object} [ctx.chain]           链导入时传整条链（含 items[].card）
     * @param {string} [ctx.sourceKind]      chat / query / chain
     * @param {Function} [ctx.onDone]        成功回调（查询页本轮不用刷新地图清单）
     */
    async openForContext(ctx) {
      const container = ctx && ctx.container;
      if (!container) return;
      this.state = ctx;
      ctx.submitting = false;
      container.dataset.mode = "map";
      container.hidden = false;
      container.innerHTML = `<div class="ac-panel-head">
        <span class="ac-panel-title">钉到分析地图</span>
        <span class="ac-spacer"></span>
        <button type="button" class="btn btn-sm btn-ghost" data-map-close>收起</button>
      </div><p class="ac-panel-hint">加载分析地图…</p>`;

      const loaded = await this.fetchMaps();
      // 等待期间用户可能点了别的入口：旧容器直接放弃渲染
      if (this.state !== ctx) return;
      if (!loaded.ok) {
        // 清单都拉不到时不能假装「还没有地图」——那样用户会以为点新建就能用
        container.innerHTML = `<div class="ac-panel-head">
          <span class="ac-panel-title">钉到分析地图</span>
          <span class="ac-spacer"></span>
          <button type="button" class="btn btn-sm btn-ghost" data-map-close>收起</button>
        </div><p class="ac-panel-hint ac-panel-error">加载地图清单失败：${escapeHtml(loaded.message)}</p>
        <div class="ac-panel-actions"><button type="button" class="btn btn-sm" data-map-retry>重试</button></div>`;
        return;
      }
      container.innerHTML = this.pickerHtml(ctx);
    },

    /** 重试：沿用当前上下文重新加载清单 */
    async retry() {
      const state = this.state;
      if (!state || !state.container) return;
      await this.openForContext(state);
    },

    async fetchMaps() {
      try {
        const res = await api.fetch("/maps");
        this.maps = (res.data && res.data.maps) || [];
        return { ok: true };
      } catch (err) {
        this.maps = [];
        return { ok: false, message: err && err.message ? err.message : "请求失败" };
      }
    },

    /** 建议的默认地图标题：1 行 1 列时用 headline 标签，否则取问题前 30 字 */
    defaultMapTitle(card) {
      if (!card) return "";
      if (card.headline && card.headline.label) return String(card.headline.label).slice(0, 30);
      if (card.question) return String(card.question).slice(0, 30);
      return "";
    },

    pickerHtml(ctx) {
      const card = ctx && ctx.card;
      const chain = ctx && ctx.chain;
      const options = this.maps
        .map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.title)}（${Number(m.nodeCount) || 0} 个节点）</option>`)
        .join("");
      // 已有地图在前，「新建」固定最后一项；清单为空时它就是唯一选项
      const hasExisting = this.maps.length > 0;
      const defaultTitle = this.defaultMapTitle(card) || (chain ? String(chain.title || "").slice(0, 30) : "");
      const isChain = Boolean(chain);
      const submitLabel = isChain ? "导入" : "钉入";
      const hint = isChain
        ? "按链顺序逐项钉入，会自动连成 derived 关系；没有卡片的步骤会被跳过"
        : "钉住的是此刻的卡片快照，之后不会被覆盖";
      return `<div class="ac-panel-head">
        <span class="ac-panel-title">${isChain ? "导入分析链到地图" : "钉到分析地图"}</span>
        <span class="ac-spacer"></span>
        <button type="button" class="btn btn-sm btn-ghost" data-map-close>收起</button>
      </div>
      <div class="ac-panel-fields">
        <label class="ac-field ac-field-wide"><span>钉到哪张地图</span><select data-map-select>
          ${options}
          <option value="">＋ 新建地图…</option>
        </select></label>
        <label class="ac-field ac-field-wide" data-map-title-field${hasExisting ? " hidden" : ""}><span>新地图标题</span><input type="text" data-map-title value="${escapeHtml(defaultTitle)}" placeholder="例如：复购率掉因排查"></label>
        ${isChain ? "" : `<label class="ac-field ac-field-wide"><span>这一步的备注</span><input type="text" data-map-note placeholder="可选，写给未来的自己"></label>`}
      </div>
      <div class="ac-panel-actions">
        <button type="button" class="btn btn-sm" data-map-confirm>${submitLabel}</button>
        <span class="ac-panel-hint" data-map-hint>${hint}</span>
      </div>`;
    },

    /** 选「新建」时才显示标题输入框；选已有地图时收起 */
    syncTitleField(select) {
      if (!select) return;
      const panel = select.closest(".ac-panel");
      const field = panel ? panel.querySelector("[data-map-title-field]") : null;
      if (field) field.hidden = Boolean(String(select.value || "").trim());
    },

    /**
     * 单卡钉入的请求体。
     *
     * visual 只有「查询页能拿到现场结果、且同时有 digest」时才带；
     * 对话卡片没有完整结果行，不带 visual，让服务端走 rerun → preview 兜底。
     */
    buildNodeBody(ctx, note) {
      const card = ctx.card;
      const body = { card, note };
      if (card && card.question) body.question = card.question;
      if (ctx.parentNodeId) body.parentNodeId = ctx.parentNodeId;
      if (ctx.sourceKind) body.source = { kind: ctx.sourceKind };
      // 有现场结果就带上；摘要可选——服务端按 card.provenanceId 查 provenance 校验，
      // 查不到会自动降级重跑（见 routes/maps.ts 的 expectedDigest 解析）
      if (ctx.visual) {
        body.visual = ctx.visual;
        if (ctx.visualDigest) body.visualDigest = ctx.visualDigest;
      }
      return body;
    },

    async confirm() {
      const state = this.state;
      if (!state || !state.container) return;
      // 面板已被重渲染/移除（查询页翻页、切换 Tab）时不再写入，避免写到不存在的 DOM 上
      if (state.container.isConnected === false) return;
      // 防连点：串行导入一次已经在跑，再点一次会重复建节点
      if (state.submitting) return;
      const container = state.container;
      const select = container.querySelector("[data-map-select]");
      const titleInput = container.querySelector("[data-map-title]");
      const noteInput = container.querySelector("[data-map-note]");
      const hint = container.querySelector("[data-map-hint]");

      let mapId = select ? String(select.value || "").trim() : "";
      const title = titleInput ? String(titleInput.value || "").trim() : "";
      const note = noteInput ? String(noteInput.value || "").trim() : "";

      if (!mapId && !title) {
        if (hint) hint.textContent = "选一张地图，或者给新地图起个标题";
        return;
      }
      state.submitting = true;
      if (hint) {
        hint.classList.remove("ac-panel-error");
        hint.textContent = "写入中…";
      }

      let createdMap = false;
      try {
        if (!mapId) {
          const created = await api.fetch("/maps", { method: "POST", body: JSON.stringify({ title }) });
          mapId = created.data && created.data.map ? created.data.map.id : "";
          if (!mapId) throw new Error("新建分析地图失败");
          createdMap = true;
        }
        if (state.chain) {
          await this.importChain(state, mapId, createdMap, hint);
        } else {
          await this.pinOne(state, mapId, note, createdMap, hint);
        }
      } catch (err) {
        // 兜底错误（新建地图失败、网络错误）原样提示，不改写成「已成功」
        if (hint) {
          hint.textContent = `操作失败：${err.message}`;
          hint.classList.add("ac-panel-error");
        }
        showToast(err.message, "error", 5000);
      } finally {
        state.submitting = false;
      }
    },

    /** 单卡钉入 */
    async pinOne(state, mapId, note, createdMap, hint) {
      const body = this.buildNodeBody(state, note);
      try {
        const res = await api.fetch(`/maps/${encodeURIComponent(mapId)}/nodes`, {
          method: "POST",
          body: JSON.stringify(body),
        });
        const suggestions = res.data && Array.isArray(res.data.suggestions) ? res.data.suggestions : [];
        let message = createdMap ? "已新建地图并钉入节点" : "已钉入分析地图";
        if (suggestions.length > 0) message += ` · ${suggestions.length} 条关联建议等你确认`;
        showToast(message, "success", 3500);
        if (hint) hint.textContent = "已钉入";
        if (state.container) state.container.hidden = true;
        // v0.34 MP-4：钉入成功后给出「打开地图」，并在当前正看这张图时刷新画布
        this.offerOpenMap(state, mapId);
        // MP-5：正在看这张图时，把响应里的建议交给 MapModule，等画布重建完再画
        // （loadMap 会清空临时元素，所以必须存起来、在 open() 末尾落笔）
        const nodeId = res.data && res.data.node ? res.data.node.id : "";
        if (suggestions.length > 0 && nodeId && window.MapModule) {
          window.MapModule.pendingSuggestions = { mapId, nodeId, suggestions };
        }
        this.afterPin(mapId);
        if (typeof state.onDone === "function") state.onDone(res.data);
      } catch (err) {
        // 409 不是错误：这张卡已经在这张图里，说清楚就行
        if (err.code === "NODE_ALREADY_PINNED") {
          showToast("这张卡片已经在这张地图里了", "info", 3000);
          if (hint) hint.textContent = "这张卡片已经在这张地图里了";
          return;
        }
        throw err;
      }
    },

    /**
     * 链导入：逐项串行。
     *
     * 串行不是保守，是正确性要求：
     * - 每一步都要拿上一项的 nodeId 当 parentNodeId（父子关系依赖顺序）；
     * - 并行写同一张图会撞 revision。
     * 部分失败保留已成功的，并把「第几步、什么原因」如实告诉用户。
     */
    async importChain(state, mapId, createdMap, hint) {
      const chain = state.chain;
      const items = chain && Array.isArray(chain.items) ? chain.items : [];
      let parentId = "";
      let imported = 0;
      let skipped = 0;
      let duplicated = 0;
      let failedAt = 0;
      let failure = "";

      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        // 没有卡片快照的步骤无法入图：跳过并计入汇总
        if (!item || !item.card) {
          skipped += 1;
          continue;
        }
        const body = {
          card: item.card,
          question: item.question,
          note: item.note,
          source: { kind: "chain", ref: chain.id },
        };
        // 第一步不给父节点；之后每一项接上一项，服务端据此建 derived 边
        if (parentId) body.parentNodeId = parentId;
        try {
          const res = await api.fetch(`/maps/${encodeURIComponent(mapId)}/nodes`, {
            method: "POST",
            body: JSON.stringify(body),
          });
          imported += 1;
          const node = res.data && res.data.node;
          if (node && node.id) parentId = node.id;
        } catch (err) {
          // 同一条链导入第二次：这一步已经在地图里，用它的 nodeId 续接后面的步骤，
          // 不把「重复」当成失败——否则整条链会在第一步就中断。
          const existingId = err && err.data && err.data.error ? err.data.error.nodeId : undefined;
          if (err.code === "NODE_ALREADY_PINNED" && typeof existingId === "string" && existingId) {
            duplicated += 1;
            parentId = existingId;
            continue;
          }
          failedAt = i + 1;
          failure = err.message;
          break;
        }
      }

      const parts = [];
      parts.push(createdMap ? `已新建地图并导入 ${imported} 步` : `已导入 ${imported} 步`);
      if (duplicated > 0) parts.push(`${duplicated} 步已在地图里，直接接上`);
      if (skipped > 0) parts.push(`跳过 ${skipped} 步（无卡片）`);
      if (failedAt > 0) parts.push(`第 ${failedAt} 步失败：${failure}`);
      const summary = parts.join("；");

      if (failedAt > 0) {
        showToast(summary, "warning", 7000);
      } else {
        showToast(summary, "success", 3500);
      }
      if (hint) {
        hint.textContent = summary;
        if (failedAt > 0) hint.classList.add("ac-panel-error");
      }
      if (state.container) state.container.hidden = true;
      if (typeof state.onDone === "function") state.onDone({ imported, skipped, failedAt });
      // v0.34 MP-4：链导入后同样「打开地图」+ 刷当前画布
      if (imported > 0) this.offerOpenMap(state, mapId);
      if (imported > 0) this.afterPin(mapId);
    },

    /**
     * v0.34 MP-4：钉入成功后的「打开地图」提示。
     *
     * MP-3 时地图还没有 Tab，只能 toast；现在有画布了，给一个可点的入口。
     * 用 toast 容器挂一个按钮：不引入新的模态弹窗，也不打断当前操作。
     */
    offerOpenMap(state, mapId) {
      if (!mapId) return;
      const host = document.getElementById("toast-container");
      if (!host) return;
      const toast = document.createElement("div");
      toast.className = "toast toast-info map-open-toast";
      toast.innerHTML =
        '<span class="map-open-toast-text">已写入地图</span>' +
        '<button type="button" class="btn btn-sm" data-map-open-now>打开地图</button>';
      const btn = toast.querySelector("[data-map-open-now]");
      if (btn) {
        btn.addEventListener("click", () => {
          toast.remove();
          Dashboard.switchTab("map");
          window.MapModule.open(mapId);
        });
      }
      host.appendChild(toast);
      setTimeout(() => toast.remove(), 8000);
    },

    /** 钉入 / 导入之后：当前若正在看这张图，刷新画布与清单 */
    afterPin(mapId) {
      // 用 window.MapModule 而不是直接引用 const：模块定义在下方，
      // 钉入可能早于地图 Tab 首次访问，避免 TDZ 风险。
      const mod = window.MapModule;
      if (mod && typeof mod.onExternalChange === "function") mod.onExternalChange(mapId);
    },

    /**
     * 分析链入口：拉整条链（含每步卡片快照），在链行下方开选图面板。
     * 再点一次同一个「导入地图」收起。
     */
    async openChainImport(chainId, btn) {
      const row = btn ? btn.closest(".chain-row") : null;
      if (!row) return;
      const existing = row.querySelector(".chain-map-box");
      if (existing) {
        existing.remove();
        return;
      }
      const box = document.createElement("div");
      box.className = "chain-map-box";
      box.innerHTML = `<p class="ac-panel-hint">加载分析链…</p>`;
      row.appendChild(box);

      let chain = null;
      try {
        const res = await api.fetch(`/chains/${encodeURIComponent(chainId)}`);
        chain = res.data && res.data.chain ? res.data.chain : null;
      } catch (err) {
        box.innerHTML = `<p class="ac-panel-hint ac-panel-error">加载分析链失败：${escapeHtml(err.message)}</p>`;
        return;
      }
      if (!chain) {
        box.innerHTML = `<p class="ac-panel-hint ac-panel-error">链不存在或已被删除</p>`;
        return;
      }
      // 复用同一个面板容器：先把壳换掉，再由 openForContext 渲染
      box.className = "chain-map-box ac-panel";
      await this.openForContext({ chain, container: box, sourceKind: "chain" });
    },
  };

  window.MapsModule = MapsModule;

  // ========================================================================
  // v0.34 MP-4：地图 Tab —— 薄模块
  //
  // 这里只管「页面骨架与清单动作」：选图、新建、重命名、删除、导出、左栏列表。
  // 画布细节（节点渲染、缩略图、拖动、详情、聚焦、回放）全部在 map.js 的 MapView 里，
  // 依赖由 mountMapView() 注入——map.js 不直接读全局 api。
  // ========================================================================

  const MapModule = {
    /** GET /api/maps 的清单 */
    maps: [],
    currentId: "",
    /** 左栏子 Tab：cards（可钉卡片）/ nodes（节点列表） */
    sideTab: "cards",
    /** 可钉卡片（GET /api/maps/pinnable） */
    pinnable: [],
    nodeFilter: "",
    /** 地图删除的二次确认：{ id, at } */
    pendingDelete: null,
    /** 新建/重命名的内联对话框状态：{ mode, mapId, value } */
    dialog: null,
    /** MP-5：钉入时带回的建议，等 loadMap 重建完画布再画：{ mapId, nodeId, suggestions } */
    pendingSuggestions: null,
    /** MapView 是否已挂载到画布容器 */
    mounted: false,

    async load() {
      this.mounted = this.mountMapView();
      await this.refreshList();
      const select = document.getElementById("map-select");
      const wanted = this.currentId || (this.maps[0] && this.maps[0].id) || "";
      if (select) select.value = wanted;
      if (wanted) await this.open(wanted);
      else this.renderEmpty();
      void this.loadPinnable();
    },

    /** 把 MapView 挂到 #map-canvas；重复进入 Tab 复用已挂载的实例 */
    mountMapView() {
      const view = window.MapView;
      const host = document.getElementById("map-canvas");
      if (!view || !host) return false;
      if (view.isMounted && view.isMounted()) return true;
      return view.mount(host, {
        api,
        escapeHtml,
        showToast,
        formatDate,
        onOpenCard: (cardId) => this.openCardInChat(cardId),
        onPinRequest: () => this.showSideTab("cards", true),
        onChainImport: () => this.importChainHint(),
        onFocusSearch: () => {
          const input = document.getElementById("map-node-search");
          if (input) input.focus();
        },
        getChainCount: () => (window.ChainsModule && Array.isArray(ChainsModule.items) ? ChainsModule.items.length : 0),
        // MP-5：左栏「· 建议 N」跟着画布算出来的候选走；只重绘节点列表段，不动输入框
        onSuggestionCounts: () => this.refreshSuggestionMarks(),
        // ECharts 是 app.js 按需加载的 vendor；map.js 不直接碰 loadVendorScript，
        // 由这里注入，保持 map.js 与 app.js 的加载策略解耦。
        ensureEcharts: () => loadVendorScript("/vendor/echarts.min.js"),
      });
    },

    /** 地图清单 */
    async refreshList() {
      try {
        const res = await api.fetch("/maps");
        this.maps = (res.data && res.data.maps) || [];
      } catch (err) {
        this.maps = [];
        showToast(`地图清单加载失败：${err.message}`, "error", 5000);
      }
      this.renderMapSelect();
      this.renderSide();
    },

    renderMapSelect() {
      const select = document.getElementById("map-select");
      if (!select) return;
      if (this.maps.length === 0) {
        select.innerHTML = '<option value="">还没有地图</option>';
        return;
      }
      select.innerHTML = this.maps
        .map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.title)}（${Number(m.nodeCount) || 0}）</option>`)
        .join("");
      if (this.currentId && this.maps.some((m) => m.id === this.currentId)) select.value = this.currentId;
    },

    /** 打开一张地图：左边栏 + 画布 + 顶栏状态一起换 */
    async open(mapId) {
      if (!mapId) return;
      this.currentId = mapId;
      const select = document.getElementById("map-select");
      if (select) select.value = mapId;
      this.nodeFilter = "";
      this.renderSide();
      hideCanvasHint();
      if (!this.mounted) this.mounted = this.mountMapView();
      if (!window.MapView) {
        showToast("画布库未加载，无法显示地图", "error", 5000);
        return;
      }
      const map = await window.MapView.loadMap(mapId);
      this.renderSide(map);
      this.syncLayoutButton();
      this.syncSuggestionButton();
      // MP-5：钉入时暂存的建议，等画布重建完再画（loadMap 会清掉临时元素）
      const pending = this.pendingSuggestions;
      if (pending && pending.mapId === mapId && Array.isArray(pending.suggestions)) {
        this.pendingSuggestions = null;
        window.MapView.adoptSuggestions(pending.nodeId, pending.suggestions);
      }
    },

    /** 别处（钉入 / 链导入）改了地图数据：当前正在看这张图时重载 */
    onExternalChange(mapId) {
      if (!mapId || mapId !== this.currentId) return;
      const tabActive = document.getElementById("tab-map")?.classList.contains("active");
      if (!tabActive) return;
      void this.open(mapId);
    },

    renderEmpty() {
      const select = document.getElementById("map-select");
      if (select) select.innerHTML = '<option value="">还没有地图</option>';
      this.renderSide();
      const detail = document.getElementById("map-detail");
      if (detail) {
        detail.innerHTML =
          '<div class="map-detail-empty"><p class="empty-state-title">还没有分析地图</p>' +
          '<p class="empty-state-text">点顶栏「新建」，或在对话卡片上点「入图」——第一张图就有了。</p></div>';
      }
      showCanvasHint("还没有分析地图。先在顶栏新建一张，再从对话或分析链把卡片钉进来。");
    },

    // ------------------------------------------------------------ 左栏

    showSideTab(tab, refresh) {
      this.sideTab = tab === "nodes" ? "nodes" : "cards";
      this.renderSide();
      if (this.sideTab === "cards" && refresh) void this.loadPinnable();
    },

    async loadPinnable() {
      try {
        const res = await api.fetch("/maps/pinnable");
        this.pinnable = (res.data && res.data.cards) || [];
      } catch {
        // 可钉卡片拉不到不阻塞画布：左栏给一句说明就行
        this.pinnable = [];
      }
      if (this.sideTab === "cards") this.renderSide();
    },

    renderSide(map) {
      const side = document.getElementById("map-side");
      if (!side) return;
      const current = map || (window.MapView && window.MapView.getNodes ? { nodes: window.MapView.getNodes() } : { nodes: [] });
      const nodes = Array.isArray(current.nodes) ? current.nodes : [];
      const cardsHtml = this.sideTab === "cards" ? this.renderPinnableList() : this.renderNodeList(nodes);
      side.innerHTML =
        '<div class="map-side-tabs">' +
        `<button type="button" class="map-side-tab${this.sideTab === "cards" ? " active" : ""}" data-map-side-tab="cards">可钉卡片</button>` +
        `<button type="button" class="map-side-tab${this.sideTab === "nodes" ? " active" : ""}" data-map-side-tab="nodes">节点 <span class="count-badge">${nodes.length}</span></button>` +
        "</div>" +
        cardsHtml;
    },

    renderPinnableList() {
      if (!this.currentId) {
        return '<p class="map-side-empty">先新建或选择一张地图，再把卡片钉进来。</p>';
      }
      if (this.pinnable.length === 0) {
        return '<p class="map-side-empty">还没有可钉的卡片。去对话里问一句，或运行一条查询后回来。</p>';
      }
      const rows = this.pinnable
        .map((entry, index) => {
          const card = entry.card || {};
          const title = card.headline && card.headline.label
            ? card.headline.label
            : card.question || `卡片 ${index + 1}`;
          const source = entry.sourceKind === "chain" ? "分析链" : "对话";
          return `<div class="map-side-row" data-map-pin-row="${index}">
            <div class="map-side-row-main">
              <span class="map-side-row-title">${escapeHtml(title)}</span>
              <span class="map-side-row-meta">${escapeHtml(source)} · ${escapeHtml(formatDate(entry.at || card.createdAt))}</span>
            </div>
            <button type="button" class="btn btn-sm" data-map-pin-card="${index}">钉入</button>
          </div>`;
        })
        .join("");
      return `<div class="map-side-list">${rows}</div>`;
    },

    renderNodeList(nodes) {
      if (nodes.length === 0) {
        return '<p class="map-side-empty">这张地图还没有节点。</p>';
      }
      return `<div class="map-side-search">
          <input type="search" class="inline-edit" id="map-node-search" placeholder="搜索节点标题 / 问题" value="${escapeHtml(this.nodeFilter)}" autocomplete="off">
        </div>
        <div class="map-side-list" data-map-node-list>${this.renderNodeRows(nodes)}</div>`;
    },

    /** 节点行（单独抽出来，搜索时只更新这一段，不重建输入框，避免失焦） */
    renderNodeRows(nodes) {
      const keyword = this.nodeFilter.trim().toLowerCase();
      const filtered = keyword
        ? nodes.filter((node) => {
            const haystack = `${node.title || ""} ${node.question || ""}`.toLowerCase();
            return haystack.includes(keyword);
          })
        : nodes;
      const rows = filtered
        .map((node) => {
          const kind = (node.card && node.card.caliber && node.card.caliber.kind) || "default";
          // MP-5：有建议关系的节点行加一个小标记（数量来自 MapView 的会话内计数）
          const suggestCount = this.suggestionCountOf(node.id);
          const suggestMark = suggestCount > 0
            ? ` <span class="map-side-suggest" title="有建议关系待确认">· 建议 ${escapeHtml(String(suggestCount))}</span>`
            : "";
          return `<button type="button" class="map-side-row map-side-node" data-map-node-id="${escapeHtml(node.id)}">
            <span class="map-side-row-main">
              <span class="map-side-row-title">${escapeHtml(node.title)}</span>
              <span class="map-side-row-meta">${escapeHtml(formatDate(node.pinnedAt))} · ${escapeHtml(MAP_CALIBER_LABEL[kind] || kind)}${suggestMark}</span>
            </span>
          </button>`;
        })
        .join("");
      return rows || '<p class="map-side-empty">没有匹配的节点。</p>';
    },

    /** 某个节点的建议关系数（MapView 会话内算出来的；没有就是 0） */
    suggestionCountOf(nodeId) {
      const view = window.MapView;
      if (!view || typeof view.getSuggestionCounts !== "function") return 0;
      try {
        const counts = view.getSuggestionCounts() || {};
        return Number(counts[String(nodeId)]) || 0;
      } catch {
        return 0;
      }
    },

    /** 搜索输入时只替换列表容器 */
    filterNodeList() {
      const list = document.querySelector("#map-side [data-map-node-list]");
      if (!list) return;
      const nodes = window.MapView && window.MapView.getNodes ? window.MapView.getNodes() : [];
      list.innerHTML = this.renderNodeRows(nodes);
    },

    /** 建议计数变化后刷新左栏节点列表（左栏不在「节点」子 Tab 时什么都不做） */
    refreshSuggestionMarks() {
      if (this.sideTab !== "nodes") return;
      const list = document.querySelector("#map-side [data-map-node-list]");
      const nodes = window.MapView && window.MapView.getNodes ? window.MapView.getNodes() : [];
      if (!list) {
        this.renderSide();
        return;
      }
      list.innerHTML = this.renderNodeRows(nodes);
    },

    /** 左栏可钉卡片：直接建节点（服务端去重；重复时告诉用户已在地图里） */
    async pinPinnable(index) {
      const entry = this.pinnable[Number(index)];
      if (!entry || !entry.card || !this.currentId) return;
      const card = entry.card;
      const body = { card, source: { kind: entry.sourceKind === "chain" ? "chain" : "chat" } };
      if (card.question) body.question = card.question;
      if (entry.sourceRef) body.source.ref = entry.sourceRef;
      try {
        const res = await api.fetch(`/maps/${encodeURIComponent(this.currentId)}/nodes`, {
          method: "POST",
          body: JSON.stringify(body),
        });
        const created = res && res.data ? res.data : {};
        showToast("已钉入地图", "success", 2500);
        this.pinnable = this.pinnable.filter((item) => item !== entry);
        // MP-5：钉入响应里自带建议边；暂存后由 open() 在画布重建后落笔
        if (created.node && Array.isArray(created.suggestions) && created.suggestions.length > 0) {
          this.pendingSuggestions = { mapId: this.currentId, nodeId: created.node.id, suggestions: created.suggestions };
        }
        await this.open(this.currentId);
        void this.loadPinnable();
      } catch (err) {
        if (err.code === "NODE_ALREADY_PINNED") {
          showToast("这张卡片已经在这张地图里了", "info", 3000);
          return;
        }
        showToast(`钉入失败：${err.message}`, "error", 5000);
      }
    },

    // ------------------------------------------------------------ 顶栏动作

    /** 内联对话框（新建 / 重命名）；不弹 window.prompt，窄屏也好看 */
    openDialog(mode) {
      const dialog = document.getElementById("map-dialog");
      if (!dialog) return;
      const isNew = mode === "new";
      const current = this.maps.find((m) => m.id === this.currentId);
      this.dialog = { mode, mapId: isNew ? "" : this.currentId, value: isNew ? "" : (current ? current.title : "") };
      dialog.hidden = false;
      dialog.innerHTML = `<form class="map-dialog-form" data-map-dialog-form>
        <span class="map-dialog-title">${isNew ? "新建地图" : "重命名地图"}</span>
        <input class="inline-edit" data-map-dialog-input value="${escapeHtml(this.dialog.value)}" placeholder="例如：复购率掉因排查" aria-label="地图标题">
        <div class="map-dialog-actions">
          <button type="submit" class="btn btn-sm btn-primary" data-map-dialog-ok>确定</button>
          <button type="button" class="btn btn-sm btn-ghost" data-map-dialog-cancel>取消</button>
        </div>
      </form>`;
      const input = dialog.querySelector("[data-map-dialog-input]");
      if (input) input.focus();
    },

    closeDialog() {
      const dialog = document.getElementById("map-dialog");
      if (dialog) {
        dialog.hidden = true;
        dialog.innerHTML = "";
      }
      this.dialog = null;
    },

    async submitDialog() {
      const dialogState = this.dialog;
      if (!dialogState) return;
      const input = document.querySelector("#map-dialog [data-map-dialog-input]");
      const title = input ? String(input.value || "").trim() : "";
      if (!title) {
        showToast("地图标题不能为空", "warning", 2500);
        return;
      }
      try {
        if (dialogState.mode === "new") {
          const res = await api.fetch("/maps", { method: "POST", body: JSON.stringify({ title }) });
          const mapId = res.data && res.data.map ? res.data.map.id : "";
          this.closeDialog();
          await this.refreshList();
          if (mapId) await this.open(mapId);
          showToast("已新建地图", "success", 2500);
        } else {
          await api.fetch(`/maps/${encodeURIComponent(dialogState.mapId)}`, {
            method: "PATCH",
            body: JSON.stringify({ title }),
          });
          this.closeDialog();
          await this.refreshList();
          showToast("已重命名", "success", 2500);
        }
      } catch (err) {
        showToast(`操作失败：${err.message}`, "error", 5000);
      }
    },

    async removeCurrent(button) {
      if (!this.currentId) return;
      const now = Date.now();
      const pending = this.pendingDelete;
      if (!pending || pending.id !== this.currentId || now - pending.at > 4000) {
        this.pendingDelete = { id: this.currentId, at: now };
        if (button) {
          button.textContent = "确认删除";
          button.classList.add("btn-danger");
          setTimeout(() => {
            if (!button.isConnected) return;
            button.textContent = "删除";
            button.classList.remove("btn-danger");
          }, 4000);
        }
        showToast("再点一次「确认删除」会永久删除这张地图", "warning", 4000);
        return;
      }
      this.pendingDelete = null;
      const removedId = this.currentId;
      try {
        await api.fetch(`/maps/${encodeURIComponent(removedId)}`, { method: "DELETE" });
        showToast("已删除地图", "success", 2500);
        this.currentId = "";
        if (window.MapView) window.MapView.destroy();
        this.mounted = false;
        await this.refreshList();
        const next = this.maps[0] && this.maps[0].id;
        if (next) await this.open(next);
        else {
          this.mounted = this.mountMapView();
          this.renderEmpty();
        }
      } catch (err) {
        showToast(`删除失败：${err.message}`, "error", 5000);
      }
    },

    /** 导出确定性 Markdown（服务端拼装，前端只负责预览与下载） */
    async exportMarkdown() {
      if (!this.currentId) {
        showToast("先选一张地图", "warning", 2500);
        return;
      }
      try {
        const res = await api.fetch(`/maps/${encodeURIComponent(this.currentId)}/draft`);
        const data = res.data || {};
        const markdown = String(data.markdown || "");
        if (!markdown) throw new Error("草稿为空");
        // MP-6：先预览再下载，避免「点一下就把文件落盘、用户不知道内容」。
        // 文件名在打开预览时算好，下载与预览标题用同一个。
        const stamp = new Date();
        const ymd = `${stamp.getFullYear()}${String(stamp.getMonth() + 1).padStart(2, "0")}${String(stamp.getDate()).padStart(2, "0")}`;
        const name = `${safeFileName([data.title || "分析地图"], "分析地图")}-${ymd}.md`;
        this.showExportPreview({ markdown, name, nodeCount: data.nodeCount, edgeCount: data.edgeCount });
      } catch (err) {
        showToast(`导出失败：${err.message}`, "error", 5000);
      }
    },

    /**
     * 导出预览弹层：只读展示服务端返回的 Markdown 原文，底部「下载 .md / 复制 / 关闭」。
     * 有环回退标注时显眼提示一句（那条 Markdown 本身也会带 ⚠️ 行）。
     */
    showExportPreview({ markdown, name, nodeCount, edgeCount }) {
      const overlay = document.createElement("div");
      overlay.className = "modal-overlay map-export-overlay";
      const hasCycle = markdown.includes("检测到环");
      const meta = `${Number(nodeCount) || 0} 个节点 · ${Number(edgeCount) || 0} 条关系`;
      overlay.innerHTML = `
        <div class="modal-dialog map-export-dialog" role="dialog" aria-label="导出预览">
          <div class="modal-header"><h3>导出预览</h3></div>
          <div class="modal-body">
            <p class="map-export-meta">${escapeHtml(name)} · ${escapeHtml(meta)}</p>
            ${hasCycle ? '<p class="map-export-warn">⚠️ 这张地图含环，Markdown 已回退为按钉入时间排序，文首有说明。</p>' : ""}
            <pre class="map-export-pre"></pre>
          </div>
          <div class="modal-footer">
            <button class="btn btn-sm" data-map-export-action="copy">复制</button>
            <button class="btn btn-sm btn-primary" data-map-export-action="download">下载 .md</button>
            <button class="btn btn-sm btn-ghost" data-map-export-action="close">关闭</button>
          </div>
        </div>
      `;
      // Markdown 原文走 textContent，不拼进 innerHTML：里面有任意用户文本
      const pre = overlay.querySelector(".map-export-pre");
      if (pre) pre.textContent = markdown;

      const close = () => {
        overlay.remove();
        document.removeEventListener("keydown", escHandler);
      };
      const escHandler = (event) => {
        if (event.key === "Escape") close();
      };
      overlay.addEventListener("click", (event) => {
        if (event.target === overlay) { close(); return; }
        const btn = event.target.closest("[data-map-export-action]");
        if (!btn) return;
        const action = btn.getAttribute("data-map-export-action");
        if (action === "close") { close(); return; }
        if (action === "copy") { copyToClipboard(markdown); return; }
        if (action === "download") {
          const blob = new Blob([markdown], { type: "text/markdown;charset=utf-8" });
          const url = URL.createObjectURL(blob);
          const link = document.createElement("a");
          link.href = url;
          link.download = name;
          document.body.appendChild(link);
          link.click();
          link.remove();
          setTimeout(() => URL.revokeObjectURL(url), 4000);
          showToast(`已导出 ${name}`, "success", 3000);
        }
      });
      document.addEventListener("keydown", escHandler);
      document.body.appendChild(overlay);
    },

    /** 布局方向开关：按钮文案跟随当前方向 */
    toggleLayout() {
      if (!window.MapView) return;
      const next = this.rankDir === "LR" ? "TB" : "LR";
      this.rankDir = next;
      void window.MapView.setRankDir(next).then(() => this.syncLayoutButton());
    },

    syncLayoutButton() {
      const btn = document.querySelector('[data-map-action="layout"]');
      if (btn) btn.textContent = `方向 ${this.rankDir || "TB"}`;
    },

    /** 建议开关按钮的按下态跟随 MapView 的真实状态（重载地图后默认开） */
    syncSuggestionButton() {
      const btn = document.querySelector('[data-map-action="suggestions"]');
      if (!btn) return;
      const on = !window.MapView || typeof window.MapView.isShowingSuggestions !== "function"
        ? true
        : window.MapView.isShowingSuggestions();
      btn.classList.toggle("active", on);
      btn.setAttribute("aria-pressed", on ? "true" : "false");
    },

    /** 分组显示与折叠（v0.34 只读：建组/改组/解散是 v0.35） */
    toggleGroups() {
      if (!window.MapView) return;
      const result = window.MapView.toggleGroups();
      if (result.action === "none") {
        showToast("这张地图没有分组", "info", 2500);
        return;
      }
      showToast(result.action === "collapse" ? `已折叠 ${result.count} 个分组` : `已展开 ${result.count} 个分组`, "info", 2500);
    },

    /**
     * MP-5「建议关系」开关：只控制建议虚线显示，不为全图算建议（spec §6.2）。
     * 默认开；关掉后选中节点也不再拉建议。
     */
    toggleSuggestions(button) {
      if (!window.MapView || typeof window.MapView.setShowSuggestions !== "function") return;
      const next = !(window.MapView.isShowingSuggestions && window.MapView.isShowingSuggestions());
      window.MapView.setShowSuggestions(next);
      if (button) {
        button.classList.toggle("active", next);
        button.setAttribute("aria-pressed", next ? "true" : "false");
      }
      showToast(next ? "已显示建议关系" : "已隐藏建议关系", "info", 2000);
    },

    /** 「从对话钉入」：把左栏切到可钉卡片（含对话与链路），没有可钉卡片时告诉用户去哪 */
    fromChat() {
      this.showSideTab("cards", true);
      if (!this.currentId) {
        showToast("先新建一张地图，再从对话或查询页钉入", "warning", 3500);
      } else if (this.pinnable.length === 0) {
        showToast("还没有可钉卡片：去对话里问一句，或先在查询页跑一条", "info", 4000);
      }
    },

    importChainHint() {
      Dashboard.switchTab("assets", "chains");
      showToast("在分析链行上点「导入地图」即可整条导入", "info", 4000);
    },

    openCardInChat(cardId) {
      const found = window.ChatModule && typeof ChatModule.findCard === "function" ? ChatModule.findCard(cardId) : null;
      if (!found) {
        showToast("原卡片已不在本轮对话里", "info", 3000);
        return;
      }
      Dashboard.switchTab("chat");
      setTimeout(() => {
        const el = document.querySelector(`.ac-card[data-card-id="${CSS.escape(cardId)}"]`);
        if (el) el.scrollIntoView({ behavior: "smooth", block: "center" });
      }, 60);
    },
  };

  /** 左栏节点列表与地图节点共用的口径中文名 */
  const MAP_CALIBER_LABEL = {
    user: "用户",
    verified: "已验证",
    default: "默认",
    dictionary: "字典",
    model: "模型",
  };

  /** 画布容器上层的提示（未加载 / 无地图时用；MapView 自己也有 overlay，这里只做兜底） */
  function showCanvasHint(text) {
    const host = document.getElementById("map-canvas");
    if (!host) return;
    const wrap = host.parentNode;
    if (!wrap) return;
    let hint = wrap.querySelector(".map-canvas-hint");
    if (!hint) {
      hint = document.createElement("p");
      hint.className = "map-canvas-hint";
      wrap.appendChild(hint);
    }
    hint.textContent = text;
    hint.hidden = false;
  }

  function hideCanvasHint() {
    const hint = document.querySelector(".map-canvas-hint");
    if (hint) hint.hidden = true;
  }

  window.MapModule = MapModule;

  // ========================================================================
  // v0.20: 自动探索 —— 关系图与判断看板
  //
  // 关系图在「数据 > 关系」子 Tab；看板是独立一级 Tab。
  // Mermaid / ECharts 作为 vendor 静态资源按需加载（首次进入才请求）。
  // ========================================================================

  const vendorScripts = new Map();

  /** 按需加载 vendor 脚本（同一地址只加载一次） */
  function loadVendorScript(src) {
    if (vendorScripts.has(src)) return vendorScripts.get(src);
    const promise = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = src;
      script.async = true;
      script.onload = () => resolve();
      script.onerror = () => {
        vendorScripts.delete(src);
        reject(new Error(`资源加载失败: ${src}`));
      };
      document.head.appendChild(script);
    });
    vendorScripts.set(src, promise);
    return promise;
  }

  function chartColors() {
    const dark = document.documentElement.getAttribute("data-theme") !== "light";
    return {
      text: dark ? "#aab3c5" : "#5b6475",
      axis: dark ? "rgba(170, 179, 197, 0.35)" : "rgba(91, 100, 117, 0.35)",
      split: dark ? "rgba(148, 163, 184, 0.12)" : "rgba(148, 163, 184, 0.22)",
    };
  }

  function formatBoardValue(value, unit) {
    if (value === null || value === undefined || value === "") return "—";
    const asNumber = Number(value);
    if (Number.isFinite(asNumber)) {
      const formatted = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 }).format(asNumber);
      return unit ? `${formatted} ${unit}` : formatted;
    }
    return String(value);
  }

  function numericCell(value) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  // ---------------------------------------------------------------- 关系图

  const RELATION_SOURCE_LABELS = { inferred: "推断", confirmed: "已确认", constraint: "约束" };

  const RelationsModule = {
    loaded: false,
    data: null,
    mermaidSeq: 0,
    eventsBound: false,

    async load(force = false) {
      if (this.loaded && !force) return;
      this.loaded = true;
      const box = document.getElementById("relations-content");
      if (!box) return;
      box.innerHTML = `<div class="skeleton">${[1, 2].map(() => '<div class="skeleton-card"><div class="skeleton-line title"></div><div class="skeleton-line long"></div></div>').join("")}</div>`;
      this.bindEvents();

      try {
        const res = await api.fetch("/explore/relations");
        this.data = res.data || null;
        await this.render();
      } catch (err) {
        box.innerHTML = `<p class="empty-state">关系图读取失败：${escapeHtml(err.message)}</p>`;
      }
    },

    async render() {
      const box = document.getElementById("relations-content");
      if (!box) return;
      const data = this.data;
      if (!data) {
        box.innerHTML = `<div class="empty-state-rich">
          <span class="empty-state-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="6" cy="6" r="3"/><circle cx="18" cy="18" r="3"/><path d="M9 6h6a3 3 0 0 1 3 3v6"/></svg></span>
          <p class="empty-state-title">还没有关系图</p>
          <p class="empty-state-text">连接或加载数据后会自动推断表间关系。</p>
          <button class="btn btn-sm" type="button" onclick="RelationsModule.regenerate()">立即推断</button>
        </div>`;
        return;
      }

      const rows = data.relations.map((relation) => this.relationRow(relation)).join("");
      box.innerHTML = `
        <section class="panel relations-panel">
          <div class="relations-head">
            <span class="relations-meta">${escapeHtml(data.sourceKind)} · ${data.tables.length} 张表 · ${data.relations.length} 条关系</span>
            <span class="relations-actions">
              <button class="btn btn-sm" type="button" onclick="RelationsModule.copyMermaid()">复制 Mermaid</button>
              <button class="btn btn-sm" type="button" onclick="RelationsModule.regenerate()">重新推断</button>
            </span>
          </div>
          ${data.needsRegenerate ? `<p class="empty-state">该关系图来自旧版产物（缺少结构快照），确认/删除关系后 Mermaid 可能不同步，请点「重新推断」。</p>` : ""}
          <div class="mermaid-canvas" id="mermaid-canvas"><div class="skeleton"><div class="skeleton-block"></div></div></div>
          <div class="relations-list">${rows || '<p class="empty-state">没有推断出表间关系。若表里没有 xxx_id 一类的列，关系图可能只有实体。</p>'}</div>
        </section>`;

      const canvas = document.getElementById("mermaid-canvas");
      try {
        await this.renderMermaid(data.mermaid, canvas);
      } catch (err) {
        if (canvas) {
          canvas.innerHTML = `<pre class="chat-pre">${escapeHtml(data.mermaid)}</pre>
            <p class="empty-state">图形渲染失败（已回退为 Mermaid 文本）：${escapeHtml(err.message)}</p>`;
        }
      }
    },

    async renderMermaid(text, canvas) {
      await loadVendorScript("/vendor/mermaid.min.js");
      if (!window.mermaid) throw new Error("Mermaid 未加载");
      window.mermaid.initialize({
        startOnLoad: false,
        securityLevel: "strict",
        theme: document.documentElement.getAttribute("data-theme") === "light" ? "default" : "dark",
      });
      this.mermaidSeq += 1;
      const rendered = await window.mermaid.render(`pda-mermaid-${this.mermaidSeq}`, text);
      canvas.innerHTML = rendered.svg;
    },

    relationRow(relation) {
      const label = RELATION_SOURCE_LABELS[relation.source] || relation.source;
      const confidence = Math.round((relation.confidence ?? 0) * 100);
      const confirmButton = relation.source === "inferred"
        ? `<button class="btn btn-sm btn-ghost" type="button" data-rel-confirm="${escapeHtml(relation.id)}">确认</button>`
        : "";
      return `<div class="relation-row">
        <span class="relation-pair"><code>${escapeHtml(relation.from.table)}.${escapeHtml(relation.from.column)}</code>
          <span class="relation-arrow">→</span>
          <code>${escapeHtml(relation.to.table)}.${escapeHtml(relation.to.column)}</code></span>
        <span class="relation-meta">${escapeHtml(label)} · 置信 ${confidence}%</span>
        <span class="relation-actions">${confirmButton}
          <button class="btn btn-sm btn-ghost" type="button" data-rel-reject="${escapeHtml(relation.id)}">删除</button>
        </span>
      </div>`;
    },

    bindEvents() {
      if (this.eventsBound) return;
      this.eventsBound = true;
      document.addEventListener("click", (event) => {
        const confirmButton = event.target.closest("[data-rel-confirm]");
        if (confirmButton) {
          this.feedback(confirmButton.dataset.relConfirm, "confirm");
          return;
        }
        const rejectButton = event.target.closest("[data-rel-reject]");
        if (rejectButton) this.feedback(rejectButton.dataset.relReject, "reject");
      });
    },

    async feedback(id, action) {
      try {
        const res = await api.fetch("/explore/relations/feedback", {
          method: "POST",
          body: JSON.stringify({ id, action, expectedRevision: this.data ? this.data.revision : -1 }),
        });
        this.data = res.data;
        await this.render();
      } catch (err) {
        showToast(err.message, "error");
      }
    },

    async regenerate() {
      try {
        const res = await api.fetch("/explore/relations/regenerate", { method: "POST" });
        this.data = res.data;
        await this.render();
        showToast("关系已重新推断", "info");
      } catch (err) {
        showToast(err.message, "error");
      }
    },

    copyMermaid() {
      if (!this.data || !this.data.mermaid) return;
      copyToClipboard(this.data.mermaid);
      showToast("Mermaid 已复制", "info");
    },
  };

  window.RelationsModule = RelationsModule;

  // ---------------------------------------------------------------- 判断看板

  const CARD_TYPE_LABELS = { kpi: "KPI", line: "趋势", bar: "柱状", pie: "占比", scatter: "散点", table: "明细" };

  const BoardsModule = {
    loaded: false,
    data: null,
    status: null,
    cardData: new Map(),
    charts: [],
    /** v0.33 EX-1：cardId → ECharts 实例，下载 PNG 时按卡片取 */
    chartInstances: new Map(),
    editingId: null,
    pollTimer: null,
    eventsBound: false,
    resizeBound: false,
    /** v0.33 EX-3：导出快照进行中（防连点） */
    snapshotting: false,

    async load(force = false) {
      if (this.loaded && !force) {
        this.pollIfNeeded();
        return;
      }
      this.loaded = true;
      this.bindEvents();
      const grid = document.getElementById("board-grid");
      if (grid) grid.innerHTML = `<div class="skeleton">${[1, 2, 3, 4].map(() => '<div class="skeleton-card"><div class="skeleton-line title"></div><div class="skeleton-line long"></div><div class="skeleton-line medium"></div></div>').join("")}</div>`;

      try {
        await Promise.all([this.fetchDashboard(), this.fetchStatus()]);
        this.render();
        this.pollIfNeeded();
        await this.loadAllCardData();
        this.renderCards();
      } catch (err) {
        if (grid) grid.innerHTML = `<p class="empty-state">看板读取失败：${escapeHtml(err.message)}</p>`;
      }
    },

    async reload() {
      await this.load(true);
    },

    async fetchDashboard() {
      const res = await api.fetch("/dashboard");
      this.data = res.data || null;
    },

    async fetchStatus() {
      const res = await api.fetch("/explore/status");
      this.status = res.data || null;
    },

    async loadAllCardData() {
      this.cardData = new Map();
      const cards = this.data ? this.data.cards : [];
      await Promise.all(cards.map(async (card) => {
        try {
          const res = await api.fetch(`/dashboard/cards/${encodeURIComponent(card.id)}/data`);
          this.cardData.set(card.id, res.data);
        } catch (err) {
          this.cardData.set(card.id, { error: err.message });
        }
      }));
    },

    async regenerate() {
      try {
        await api.fetch("/dashboard/regenerate", { method: "POST" });
        showToast("已开始生成看板", "info");
        await this.fetchStatus();
        this.renderStatus();
        this.pollIfNeeded();
      } catch (err) {
        showToast(err.message, "error");
      }
    },

    /**
     * v0.33 EX-3：导出看板快照。
     * 服务端跑一遍卡片 SQL，生成单文件 HTML（ECharts 内联、无外链），
     * 生成完直接把文件路径告诉用户，也可以当场在新标签打开。
     */
    async exportSnapshot() {
      if (this.snapshotting) return;
      if (!this.data || !this.data.cards || this.data.cards.length === 0) {
        showToast("看板还没有卡片，先点「重新生成」", "warning");
        return;
      }
      this.snapshotting = true;
      const btn = document.getElementById("board-snapshot-btn");
      if (btn) { btn.disabled = true; btn.textContent = "生成中…"; }
      try {
        const res = await api.fetch("/dashboard/snapshot", { method: "POST" });
        const data = res.data || {};
        const failed = Array.isArray(data.failedCards) ? data.failedCards.length : 0;
        showToast(
          `快照已生成：${data.path || data.id}${failed ? `（${failed} 张卡片导出失败）` : ""}`,
          failed ? "warning" : "success",
          6000,
        );
        if (data.url) {
          // 快照是静态页，按需打开；不自动弹窗打断当前操作
          const link = document.getElementById("board-snapshot-link");
          const banner = document.getElementById("board-snapshot-banner");
          if (link) {
            link.href = `${API_BASE}${data.url}`;
            link.hidden = false;
            link.textContent = `打开快照（${data.path}）`;
          }
          if (banner) banner.hidden = false;
        }
      } catch (err) {
        showToast(err.message, "error", 6000);
      } finally {
        this.snapshotting = false;
        if (btn) { btn.disabled = false; btn.textContent = "导出快照"; }
      }
    },

    async cancel() {
      try {
        await api.fetch("/explore/cancel", { method: "POST" });
        showToast("已请求取消", "info");
      } catch (err) {
        showToast(err.message, "error");
      }
    },

    pollIfNeeded() {
      const active = !!(this.status && (this.status.running || this.status.pending));
      const cancelBtn = document.getElementById("board-cancel-btn");
      if (cancelBtn) cancelBtn.hidden = !active;
      const regenBtn = document.getElementById("board-regenerate-btn");
      if (regenBtn) regenBtn.disabled = active;
      const snapshotBtn = document.getElementById("board-snapshot-btn");
      if (snapshotBtn) snapshotBtn.disabled = active || this.snapshotting;

      if (active && !this.pollTimer) {
        this.pollTimer = setInterval(async () => {
          try {
            await this.fetchStatus();
            const stillActive = !!(this.status && (this.status.running || this.status.pending));
            this.renderStatus();
            if (!stillActive) {
              clearInterval(this.pollTimer);
              this.pollTimer = null;
              await Promise.all([this.fetchDashboard(), this.fetchStatus()]);
              this.render();
              await this.loadAllCardData();
              this.renderCards();
              this.pollIfNeeded();
            }
          } catch {
            // 轮询失败下一轮再试
          }
        }, 2000);
      } else if (!active && this.pollTimer) {
        clearInterval(this.pollTimer);
        this.pollTimer = null;
      }
    },

    render() {
      this.renderStatus();
      this.renderCards();
    },

    renderStatus() {
      const meta = document.getElementById("board-meta");
      const banner = document.getElementById("board-banner");
      if (!meta || !banner) return;
      const dashboard = this.data;
      const status = this.status;

      const parts = [];
      if (dashboard && dashboard.generatedAt) parts.push(`上次生成 ${formatDate(dashboard.generatedAt)}`);
      if (dashboard) parts.push(`${dashboard.cards.length} 张卡`);
      if (status && status.autoExplore === false) parts.push("自动探索已关闭");
      meta.textContent = parts.join(" · ");

      if (status && (status.running || status.pending)) {
        banner.hidden = false;
        banner.textContent = "正在探索数据并生成看板…（可取消）";
        return;
      }
      if (status && status.error) {
        banner.hidden = false;
        banner.textContent = `探索失败：${status.error}`;
        return;
      }
      if (dashboard && dashboard.status === "stale") {
        banner.hidden = false;
        banner.textContent = "数据表结构可能已变化，建议重新生成看板。";
        return;
      }
      if (dashboard && dashboard.status === "error" && dashboard.error) {
        banner.hidden = false;
        banner.textContent = `看板生成失败：${dashboard.error}`;
        return;
      }
      banner.hidden = true;
    },

    renderCards() {
      const grid = document.getElementById("board-grid");
      const rejected = document.getElementById("board-rejected");
      if (!grid || !rejected) return;

      this.charts.forEach((chart) => {
        try { chart.dispose(); } catch { /* 已释放 */ }
      });
      this.charts = [];
      this.chartInstances.clear();

      const cards = this.data ? this.data.cards : [];
      if (cards.length === 0) {
        grid.innerHTML = `<div class="empty-state-rich">
          <span class="empty-state-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 3v18h18"/><rect x="7" y="10" width="3" height="7"/><rect x="12" y="6" width="3" height="11"/><rect x="17" y="13" width="3" height="4"/></svg></span>
          <p class="empty-state-title">还没有看板</p>
          <p class="empty-state-text">连接或加载数据后会自动生成；也可以点右上角「重新生成」。</p>
        </div>`;
      } else {
        grid.innerHTML = cards.map((card) => this.cardHtml(card)).join("");
        for (const card of cards) this.drawCardGraphic(card);
      }

      const rejectedItems = this.data && this.data.rejected ? this.data.rejected : [];
      if (rejectedItems.length > 0) {
        rejected.hidden = false;
        rejected.innerHTML = `<div class="board-rejected-head">AI 提议但未通过校验（${rejectedItems.length}）</div>
          <ul class="board-rejected-list">${rejectedItems.map((item) =>
            `<li><strong>${escapeHtml(item.title)}</strong>：${escapeHtml(item.reason)}</li>`).join("")}</ul>`;
      } else {
        rejected.hidden = true;
        rejected.innerHTML = "";
      }
    },

    cardHtml(card) {
      const typeLabel = CARD_TYPE_LABELS[card.type] || card.type;
      const data = this.cardData.get(card.id);
      const editing = this.editingId === card.id;

      let body = "";
      if (editing) {
        body = `<div class="board-card-edit">
          <label>标题<input class="inline-edit" data-edit-title value="${escapeHtml(card.title)}"></label>
          <label>类型<select class="select" data-edit-type>${["kpi", "line", "bar", "pie", "scatter", "table"].map((type) =>
            `<option value="${type}" ${type === card.type ? "selected" : ""}>${CARD_TYPE_LABELS[type]}</option>`).join("")}</select></label>
          <label>维度 x<input class="inline-edit" data-edit-x value="${escapeHtml(card.x || "")}" placeholder="如 order_date"></label>
          <label>指标 y<input class="inline-edit" data-edit-y value="${escapeHtml(card.y || "")}" placeholder="如 total"></label>
          <label>单位<input class="inline-edit" data-edit-unit value="${escapeHtml(card.unit || "")}" placeholder="如 元"></label>
          <div class="board-card-edit-actions">
            <button class="btn btn-sm btn-primary" type="button" data-save-card="${escapeHtml(card.id)}">保存并重算</button>
            <button class="btn btn-sm" type="button" data-cancel-edit="${escapeHtml(card.id)}">取消</button>
          </div>
        </div>`;
      } else if (card.type === "kpi") {
        body = this.kpiHtml(card, data);
      } else if (card.type === "table") {
        body = this.tableHtml(data);
      } else {
        body = `<div class="board-chart" id="board-chart-${escapeHtml(card.id)}">
          <p class="empty-state">${data ? "无数据" : "加载中…"}</p>
        </div>`;
      }

      return `<section class="board-card board-card-${card.type}" data-card-id="${escapeHtml(card.id)}">
        <div class="board-card-head">
          <span class="board-card-title">${escapeHtml(card.title)}</span>
          <span class="board-card-tag">${typeLabel}</span>
          <span class="board-card-actions">
            ${editing ? "" : `<button class="btn btn-sm btn-ghost" type="button" data-edit-card="${escapeHtml(card.id)}">编辑</button>`}
            ${editing || !["line", "bar", "pie", "scatter"].includes(card.type) ? "" : `<button class="btn btn-sm btn-ghost" type="button" data-download-card="${escapeHtml(card.id)}">下载 PNG</button>`}
            <button class="btn btn-sm btn-ghost" type="button" data-delete-card="${escapeHtml(card.id)}">删除</button>
          </span>
        </div>
        ${body}
        ${card.rationale ? `<p class="board-card-rationale">${escapeHtml(card.rationale)}</p>` : ""}
      </section>`;
    },

    kpiHtml(card, data) {
      if (!data) return `<div class="board-kpi-value">…</div>`;
      if (data.error) return `<div class="board-kpi-value board-kpi-error">读取失败</div>`;
      if (!data.rows || data.rows.length === 0) return `<div class="board-kpi-value">—<span class="board-kpi-note">数据不足</span></div>`;
      const index = card.y ? data.columns.findIndex((column) => column.toLowerCase() === card.y.toLowerCase()) : 0;
      const value = data.rows[0][index >= 0 ? index : 0];
      return `<div class="board-kpi-value">${escapeHtml(formatBoardValue(value, card.unit))}</div>`;
    },

    tableHtml(data) {
      if (!data) return `<p class="empty-state">加载中…</p>`;
      if (data.error) return `<p class="empty-state">读取失败：${escapeHtml(data.error)}</p>`;
      if (!data.rows || data.rows.length === 0) return `<p class="empty-state">数据不足</p>`;
      const rows = data.rows.slice(0, 50).map((row) => `<tr>${data.columns.map((_, index) =>
        `<td>${escapeHtml(formatBoardValue(row[index]))}</td>`).join("")}</tr>`).join("");
      return `<div class="board-table-wrap"><table class="board-table">
        <thead><tr>${data.columns.map((column) => `<th>${escapeHtml(column)}</th>`).join("")}</tr></thead>
        <tbody>${rows}</tbody></table></div>`;
    },

    drawCardGraphic(card) {
      if (card.type === "kpi" || card.type === "table" || this.editingId === card.id) return;
      const data = this.cardData.get(card.id);
      const container = document.getElementById(`board-chart-${card.id}`);
      if (!container) return;

      if (!data) {
        container.innerHTML = '<p class="empty-state">加载中…</p>';
        return;
      }
      if (data.error) {
        container.innerHTML = `<p class="empty-state">读取失败：${escapeHtml(data.error)}</p>`;
        return;
      }
      if (!data.rows || data.rows.length === 0) {
        container.innerHTML = '<p class="empty-state">数据不足</p>';
        return;
      }

      const option = this.chartOption(card, data);
      if (!option) {
        container.innerHTML = '<p class="empty-state">无法绘制（检查维度与指标列）</p>';
        return;
      }

      loadVendorScript("/vendor/echarts.min.js")
        .then(() => {
          if (!window.echarts) throw new Error("ECharts 未加载");
          const chart = window.echarts.init(container);
          chart.setOption(option);
          this.charts.push(chart);
          this.chartInstances.set(card.id, chart);
          if (!this.resizeBound) {
            this.resizeBound = true;
            window.addEventListener("resize", () => {
              this.charts.forEach((item) => { try { item.resize(); } catch { /* 已释放 */ } });
            });
          }
        })
        .catch((err) => {
          container.innerHTML = `<p class="empty-state">图表渲染失败：${escapeHtml(err.message)}</p>`;
        });
    },

    chartOption(card, data) {
      const colors = chartColors();
      const findIndex = (name) => data.columns.findIndex((column) => column.toLowerCase() === String(name || "").toLowerCase());
      const xIndex = card.x ? findIndex(card.x) : 0;
      const yIndex = card.y ? findIndex(card.y) : 1;
      if (card.type === "scatter") {
        if (xIndex < 0 || yIndex < 0) return null;
        const points = data.rows
          .map((row) => [numericCell(row[xIndex]), numericCell(row[yIndex])])
          .filter((pair) => pair[0] !== null && pair[1] !== null);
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
      const values = data.rows.map((row) => numericCell(row[yIndex]) ?? 0);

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

      const base = {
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

      if (card.type === "line") {
        base.series = [{ type: "line", smooth: true, showSymbol: false, areaStyle: { opacity: 0.12 }, data: values }];
      } else {
        base.series = [{ type: "bar", data: values, barMaxWidth: 28 }];
      }
      return base;
    },

    bindEvents() {
      if (this.eventsBound) return;
      this.eventsBound = true;

      document.addEventListener("click", async (event) => {
        const editButton = event.target.closest("[data-edit-card]");
        if (editButton) {
          this.editingId = editButton.dataset.editCard;
          this.renderCards();
          return;
        }
        const cancelButton = event.target.closest("[data-cancel-edit]");
        if (cancelButton) {
          this.editingId = null;
          this.renderCards();
          return;
        }
        const saveButton = event.target.closest("[data-save-card]");
        if (saveButton) {
          await this.saveCard(saveButton.dataset.saveCard);
          return;
        }
        const deleteButton = event.target.closest("[data-delete-card]");
        if (deleteButton) {
          await this.deleteCard(deleteButton.dataset.deleteCard);
          return;
        }
        const downloadButton = event.target.closest("[data-download-card]");
        if (downloadButton) {
          this.downloadCardPng(downloadButton.dataset.downloadCard);
        }
      });
    },

    /**
     * v0.33 EX-1：看板图表卡导出 PNG。
     * 用 ECharts 自己的 getDataURL（2 倍像素）——这就是屏幕上看到的那张图，
     * 不重新查询、不重新渲染，不会因为重跑而与屏上不一致。
     */
    downloadCardPng(cardId) {
      const chart = this.chartInstances.get(cardId);
      if (!chart) {
        showToast("图表还没渲染完成，稍后再试", "warning");
        return;
      }
      const card = this.data ? (this.data.cards || []).find((c) => c.id === cardId) : null;
      const title = card ? card.title : cardId;
      let dataUrl;
      try {
        dataUrl = chart.getDataURL({ type: "png", pixelRatio: 2, backgroundColor: "transparent" });
      } catch (err) {
        showToast(`导出失败：${err.message}`, "error");
        return;
      }
      const link = document.createElement("a");
      const base = safeFileName([ProjectsModule.current()?.name, title], `board-card-${cardId}`);
      link.href = dataUrl;
      link.download = `${base}.png`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      showToast("已开始下载", "info");
    },

    async saveCard(id) {
      const cardEl = document.querySelector(`.board-card[data-card-id="${CSS.escape(id)}"]`);
      if (!cardEl || !this.data) return;
      const read = (selector) => {
        const field = cardEl.querySelector(selector);
        return field ? field.value.trim() : "";
      };
      const body = {
        expectedRevision: this.data.revision,
        title: read("[data-edit-title]"),
        type: read("[data-edit-type]"),
        x: read("[data-edit-x]"),
        y: read("[data-edit-y]"),
        unit: read("[data-edit-unit]"),
      };

      try {
        const res = await api.fetch(`/dashboard/cards/${encodeURIComponent(id)}`, {
          method: "PATCH",
          body: JSON.stringify(body),
        });
        this.data = res.data;
        this.editingId = null;
        await this.loadAllCardData();
        this.renderCards();
        showToast("卡片已更新", "info");
      } catch (err) {
        if (err.code === "REVISION_CONFLICT") {
          await this.reload();
        }
        showToast(err.message, "error");
      }
    },

    async deleteCard(id) {
      if (!this.data) return;
      try {
        const res = await api.fetch(`/dashboard/cards/${encodeURIComponent(id)}`, {
          method: "DELETE",
          body: JSON.stringify({ expectedRevision: this.data.revision }),
        });
        this.data = res.data;
        this.cardData.delete(id);
        this.renderCards();
        showToast("卡片已删除", "info");
      } catch (err) {
        showToast(err.message, "error");
      }
    },
  };

  window.BoardsModule = BoardsModule;

  // Expose to modules
  window.Dashboard = {
    apiFetch: api.fetch.bind(api),
    escapeHtml,
    showToast,
    getWriteToken: () => writeToken,
    refreshConnections: () => ConnectionsModule.refresh(),

    /** 一级 Tab 跳转（概览卡片 / 待办行 / 内部联动共用）；可选 subId 深链 */
    switchTab(tabId, subId) {
      if (VALID_TABS.includes(tabId)) switchTab(tabId, subId);
    },

    /**
     * v0.25: 路由字符串跳转（"去编辑"链接共用）。
     * "/knowledge?sub=metrics" → switchTab("knowledge", "metrics")
     */
    openRouteFromString(route) {
      if (!route) return;
      let tab = "overview";
      let sub;
      try {
        const url = new URL(route, location.origin);
        tab = url.pathname.replace(/^\//, "") || "overview";
        sub = url.searchParams.get("sub") || undefined;
      } catch {
        return;
      }
      if (!VALID_TABS.includes(tab)) return;
      switchTab(tab, sub);
      const drawer = document.getElementById("context-drawer");
      if (drawer && !drawer.hidden) ContextModule.closeDrawer();
    },

    /** 二级子 Tab 跳转（onclick 依赖 window 全局） */
    switchSubTab(tabId, subId) {
      switchSubTab(tabId, subId);
    },

    toggleTheme() {
      const html = document.documentElement;
      const current = html.getAttribute("data-theme");
      const next = current === "dark" ? "light" : "dark";
      html.setAttribute("data-theme", next);
      localStorage.setItem("dashboard-theme", next);
      // 图标切换交给 CSS（[data-theme] 下 .icon-moon/.icon-sun），不覆盖按钮内容
      // v0.34 MP-4：画布颜色来自主题变量，切主题要通知 MapView 重算
      window.dispatchEvent(new CustomEvent("dashboard:themechange", { detail: { theme: next } }));
    },

    refreshPanel(panel) {
      // 重置懒加载标记，强制重新加载
      tabInitialized[panel] = false;
      // v0.12 M-8: 数据面板刷新时同步刷新连接指示器
      if (panel === "data") ConnectionsModule.refresh();
      // 添加旋转动画
      const btn = document.querySelector(`#tab-${panel} .panel-refresh-btn`);
      if (btn) {
        btn.classList.add("spinning");
        setTimeout(() => btn.classList.remove("spinning"), 800);
      }
      switchTab(panel);
    },

    // v0.11 P2: copySql 已移除——SQL 复制按钮统一走下方 document 级事件委托（见「SQL 代码块复制」段）

    /**
     * v0.10 A-2: 复制体检卡建议问句。
     * copyToClipboard 优先走 navigator.clipboard，失败降级 execCommand 并 toast 提示。
     * v0.11: 建议问句改为 chip 列表，按钮文案同步为「复制」。
     */
    copyQuestion(btn, text) {
      if (event) event.stopPropagation();
      copyToClipboard(text);
      btn.classList.add("copied");
      btn.textContent = "已复制";
      setTimeout(() => { btn.classList.remove("copied"); btn.textContent = "复制"; }, 2000);
    },

    /**
     * v0.10.1: 打开上传模态弹窗（数据 Tab 右上角 [＋] 按钮）
     */
    openUploadModal() {
      UploadModule.openModal();
    },

    /**
     * v0.10.2: 全局切表唯一入口——统一 EditGuard 检查并按序联动全部区块：
     * 体检卡 → 表卡片 → 字段字典 → 数据预览。
     * @returns 是否完成切换（false = 用户在未保存确认中取消）
     */
    async selectTable(tableName) {
      const ok = await EditGuard.confirmDiscard("切换表将丢失未保存的修改，确定切换？");
      if (!ok) return false;

      DatasetsModule.currentTableName = tableName;
      EditGuard.unmark("dict");
      DictionariesModule.editingCol = null;
      EditGuard.unmark("tc");
      TableCardsModule.mode = "view";
      localStorage.setItem("dashboard-last-dataset", tableName);

      // ② 体检卡：清掉上一张表的画像后走接口拉取目标表
      DatasetsModule.currentProfile = null;
      DatasetsModule.fetchProfile(tableName);
      // ⑤ 数据预览
      const rowsSel = document.getElementById("dataset-rows");
      DatasetsModule.loadPreview(tableName, rowsSel ? rowsSel.value : 50);
      // ③ 表卡片
      TableCardsModule.setTable(tableName);
      // ④ 字段字典
      DictionariesModule.setTable(tableName);
      return true;
    },

    /**
     * v0.10 A-2: 上传成功（loaded.ok）后的联动——
     * 定位到该表的预览 + 体检卡 + 建议问句（下半区）。
     * v0.10.2: 表卡片/字段字典分区同步跟随全局选择切到新表。
     * 联动失败只影响展示，不影响已成功的上传/建表。
     */
    async showUploadedTable(loaded) {
      switchTab("data");
      try {
        await DatasetsModule.showTable(loaded.tableName, loaded.dataProfile || null);
        TableCardsModule.setTable(loaded.tableName);
        await DictionariesModule.setTable(loaded.tableName);
      } catch (err) {
        console.warn("[Dashboard] showUploadedTable failed:", err.message);
        showToast(`预览联动失败: ${err.message}`, "warning");
      }
    },
  };

  // 主题图标由 CSS 按 [data-theme] 切换，这里不再改写按钮内容（会清掉 SVG）

  // ========================================================================
  // v0.11 P2: SQL 代码块复制——document 级事件委托，集中绑定一次，
  // 覆盖任意渲染点生成的 [data-sql-copy] 按钮；复制内容取自同区块 .sql-code 的文本
  // ========================================================================

  document.addEventListener("click", (e) => {
    const btn = e.target.closest(".sql-copy-btn[data-sql-copy]");
    if (btn) {
      e.stopPropagation();
      const code = btn.closest(".sql-code-wrapper")?.querySelector(".sql-code");
      if (!code) return;
      copyToClipboard(code.textContent || "");
      btn.classList.add("copied");
      btn.textContent = "已复制";
      setTimeout(() => { btn.classList.remove("copied"); btn.textContent = "复制"; }, 2000);
      return;
    }

    // v0.31 EX-2：答案卡「复制」——内容由后端预生成的 card.markdown 提供
    const cardBtn = e.target.closest(".ac-copy[data-copy-card]");
    if (cardBtn) {
      e.stopPropagation();
      const cardId = cardBtn.getAttribute("data-copy-card");
      const markdown = ChatModule.findCardMarkdown(cardId);
      if (!markdown) {
        showToast("这张卡没有可复制的内容", "warning", 2000);
        return;
      }
      copyToClipboard(markdown);
      cardBtn.classList.add("copied");
      cardBtn.textContent = "已复制";
      setTimeout(() => { cardBtn.classList.remove("copied"); cardBtn.textContent = "复制"; }, 2000);
      return;
    }

    // v0.32 CT-2/CT-3：下钻 / 入链（卡片头部按钮，面板挂在同卡片下方）
    const drillBtn = e.target.closest("[data-drill-card]");
    if (drillBtn) {
      e.stopPropagation();
      window.DrillModule.open(drillBtn.getAttribute("data-drill-card"), drillBtn);
      return;
    }
    const chainBtn = e.target.closest("[data-chain-card]");
    if (chainBtn) {
      e.stopPropagation();
      void window.ChainsModule.openPicker(chainBtn.getAttribute("data-chain-card"), chainBtn);
      return;
    }
    // v0.34 MP-3：答案卡「入图」——与「入链」同构，面板挂在同卡片下方
    const pinMapBtn = e.target.closest("[data-pin-map]");
    if (pinMapBtn) {
      e.stopPropagation();
      void window.MapsModule.openPicker(pinMapBtn.getAttribute("data-pin-map"), pinMapBtn);
      return;
    }

    // v0.18: 点击项目菜单外部时收起
    if (!e.target.closest("#project-switcher")) {
      ProjectsModule.closeMenu();
    }
  });

  // v0.32：下钻 / 分析链面板内部的交互（委托到 document，面板是动态插入的）
  document.addEventListener("click", (e) => {
    const closeDrill = e.target.closest("[data-drill-close]");
    if (closeDrill) {
      const panel = closeDrill.closest(".ac-panel");
      if (panel) panel.hidden = true;
      return;
    }
    if (e.target.closest("[data-drill-run]")) { void DrillModule.generate(); return; }
    if (e.target.closest("[data-drill-fill]")) { DrillModule.fill(); return; }
    if (e.target.closest("[data-drill-copy]")) { DrillModule.copy(); return; }

    const closeChain = e.target.closest("[data-chain-close]");
    if (closeChain) {
      const panel = closeChain.closest(".ac-panel");
      if (panel) panel.hidden = true;
      return;
    }
    if (e.target.closest("[data-chain-confirm]")) { void ChainsModule.confirm(); return; }

    // v0.34 MP-3：地图选图面板（对话 / 查询页 / 链导入共用同一套 data-map-* 钩子）
    const closeMap = e.target.closest("[data-map-close]");
    if (closeMap) {
      const panel = closeMap.closest(".ac-panel");
      if (panel) panel.hidden = true;
      return;
    }
    if (e.target.closest("[data-map-confirm]")) { void MapsModule.confirm(); return; }
    if (e.target.closest("[data-map-retry]")) { void MapsModule.retry(); return; }

    // 产物页：链「导入地图」
    const importBtn = e.target.closest("[data-chain-import]");
    if (importBtn) { void MapsModule.openChainImport(importBtn.getAttribute("data-chain-import"), importBtn); return; }

    // 产物页：草稿 / 删除 / 复制
    const draftBtn = e.target.closest("[data-chain-draft]");
    if (draftBtn) { void ChainsModule.toggleDraft(draftBtn.getAttribute("data-chain-draft")); return; }
    const removeBtn = e.target.closest("[data-chain-remove]");
    if (removeBtn) { void ChainsModule.remove(removeBtn.getAttribute("data-chain-remove"), removeBtn); return; }
    const copyBtn = e.target.closest("[data-chain-copy]");
    if (copyBtn) { ChainsModule.copyDraft(copyBtn.getAttribute("data-chain-copy"), copyBtn); return; }

    // v0.34 MP-4：地图 Tab 的一切（顶栏、左栏、对话框）。全部 data-* + 委托，
    // 不新增内联 onclick——与 v0.32/MP-3 的约定一致。
    const mapAction = e.target.closest("[data-map-action]");
    if (mapAction) {
      const action = mapAction.getAttribute("data-map-action");
      if (action === "new") { MapModule.openDialog("new"); return; }
      if (action === "rename") { MapModule.openDialog("rename"); return; }
      if (action === "delete") { void MapModule.removeCurrent(mapAction); return; }
      if (action === "export") { void MapModule.exportMarkdown(); return; }
      if (action === "fit") { window.MapView && window.MapView.fit(); return; }
      if (action === "zoom-in") { window.MapView && window.MapView.zoomIn(); return; }
      if (action === "zoom-out") { window.MapView && window.MapView.zoomOut(); return; }
      if (action === "layout") { MapModule.toggleLayout(); return; }
      if (action === "groups") { MapModule.toggleGroups(); return; }
      if (action === "suggestions") { MapModule.toggleSuggestions(mapAction); return; }
      if (action === "playback") { window.MapView && window.MapView.playbackStart(); return; }
      if (action === "reload") { if (MapModule.currentId) void MapModule.open(MapModule.currentId); return; }
      if (action === "from-chat") { MapModule.fromChat(); return; }
      if (action === "side") {
        const side = document.getElementById("map-side");
        if (side) side.classList.toggle("drawer-open");
        return;
      }
    }

    const sideTab = e.target.closest("[data-map-side-tab]");
    if (sideTab) { MapModule.showSideTab(sideTab.getAttribute("data-map-side-tab")); return; }

    const pinCard = e.target.closest("[data-map-pin-card]");
    if (pinCard) { void MapModule.pinPinnable(pinCard.getAttribute("data-map-pin-card")); return; }

    const sideNode = e.target.closest("[data-map-node-id]");
    if (sideNode) {
      if (window.MapView) window.MapView.focusNode(sideNode.getAttribute("data-map-node-id"));
      return;
    }

    if (e.target.closest("[data-map-dialog-ok]")) { e.preventDefault(); void MapModule.submitDialog(); return; }
    if (e.target.closest("[data-map-dialog-cancel]")) { MapModule.closeDialog(); return; }

    // v0.33 EX-1：对话里的图表缩略图下载（附件缓存走既有 GET /api/chat/attachment/:id）
    const attBtn = e.target.closest("[data-download-attachment]");
    if (attBtn) {
      e.preventDefault();
      const id = attBtn.getAttribute("data-download-attachment");
      const name = safeFileName([attBtn.getAttribute("data-attachment-name")], `attachment-${id}`);
      const ext = /\.(png|jpe?g|gif|webp|svg)$/i.exec(name || "");
      downloadApiFile(`/chat/attachment/${encodeURIComponent(id)}`, ext ? name : `${name}.png`)
        .then(() => showToast("已开始下载", "info"))
        .catch((err) => showToast(err.message, "error"));
      return;
    }
  });

  // 动作切换时按需显隐字段（change 事件不冒泡也能被抓到，用捕获阶段）
  document.addEventListener("change", (e) => {
    if (e.target.closest("[data-drill-action]")) DrillModule.syncFields();
    // v0.34 MP-3：选「新建地图」时才显示标题输入框
    const mapSelect = e.target.closest("[data-map-select]");
    if (mapSelect) MapsModule.syncTitleField(mapSelect);
    // v0.34 MP-4：顶栏切换地图 → 打开它
    const mapSwitch = e.target.closest("[data-map-switch]");
    if (mapSwitch && mapSwitch.value) void MapModule.open(String(mapSwitch.value));
  }, true);

  // v0.34 MP-4：左栏节点搜索（绘图里的节点可能上百个，搜索是键盘/无障碍回退）
  document.addEventListener("input", (e) => {
    const search = e.target.closest("#map-node-search");
    if (!search) return;
    MapModule.nodeFilter = String(search.value || "");
    MapModule.filterNodeList();
  });

  // 全局键盘快捷键
  document.addEventListener("keydown", (e) => {
    // Alt+1~9 切换前 9 个一级 Tab；v0.34 起第 10 个（SQL 历史）用 Alt+0
    if (e.altKey && !e.ctrlKey && !e.metaKey) {
      const idx = e.key === "0" ? 9 : parseInt(e.key, 10) - 1;
      if (Number.isInteger(idx) && idx >= 0 && idx < VALID_TABS.length) {
        e.preventDefault();
        switchTab(VALID_TABS[idx]);
        return;
      }
    }
    // Esc 关闭报告弹窗（上传弹窗有自己的捕获阶段 Esc 处理）
    if (e.key === "Escape") {
      const reportModal = document.getElementById("report-modal");
      if (reportModal) { reportModal.remove(); return; }
      // v0.33 KC-3: 口径详情抽屉
      const caliberDrawer = document.getElementById("caliber-drawer");
      if (caliberDrawer && !caliberDrawer.hidden) { CalibersModule.closeDetail(); return; }
    }
  });

  async function init() {
    try {
      const res = await api.fetch("/config");
      writeToken = res.data.writeToken;

      // v0.27 P3-1：版本号来自 package.json（经 /api/config 下发），缺失就留空
      const versionEl = document.getElementById("app-version");
      if (versionEl && res.data.version) versionEl.textContent = `v${res.data.version}`;

      // 缓存口径数据（用于编辑）
      try {
        const metricsRes = await api.fetch("/metrics");
        window._metricsCache = metricsRes.data.metrics;
      } catch { /* 忽略 */ }

    console.log("[Dashboard] Initialized");

    // v0.18: 先加载项目列表（后续所有请求要带 X-Project-Id）
    await ProjectsModule.load();

    // v0.12 M-8: 初始化连接指示器
    ConnectionsModule.refresh();

    // 绑定报告搜索框事件（骨架保留在 DOM 中，只需绑定一次）
    ReportsModule.bindSearchEvents();

    // 初始化完成后，恢复上次访问的 tab（此时所有模块已定义）
    // v0.17: 旧版本 last-tab key（v1~v3）读到即丢弃（不迁移不报错）
    LEGACY_LAST_TAB_KEYS.forEach((k) => localStorage.removeItem(k));
    // v0.11: 无 last-tab 或值不合法时也显式初始化默认面板——
    // 全新环境此前不会触发懒加载，默认 active 的面板停留在静态占位直到手动切 Tab。
    // switchTab 对已是 active 的面板幂等（classList.toggle 强制布尔），重复调用安全。
    // v0.17: 默认落在「概览」——打开即知项目状态。
    const lastTab = localStorage.getItem(LAST_TAB_KEY);
    switchTab(lastTab && VALID_TABS.includes(lastTab) ? lastTab : "overview");

    // v0.25: 首屏拉一次上下文快照（常驻条 + 概览卡共用）
    void ContextModule.refreshStrip();
  } catch (err) {
      console.warn("[Dashboard] Init failed:", err.message);
      document.querySelectorAll(".panel-body").forEach((el) => {
        el.innerHTML = `<p class="empty-state">无法连接到 API 服务: ${escapeHtml(err.message)}</p>`;
      });
    }
  }

  init();
})();
