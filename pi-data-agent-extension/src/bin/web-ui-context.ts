/**
 * Web 面板的 ExtensionUIContext 实现
 *
 * 扩展里的 `ctx.ui.confirm/select/input/notify` 会转发到这里，再由 bridge 决定
 * 实际应答来源（P1 为终端提示，P2 为 SSE + 前端 POST）。
 *
 * 注入后 `extensionRunner.hasUI()` 由 false 变 true，写操作确认门
 * （resolveConfirmGate）从 block 变为 confirm，不需要 RPC 子进程。
 */

import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";

export type UIDialogMethod = "confirm" | "select" | "input";

/** 一次对话框请求（P2 会把它序列化进 SSE） */
export interface UIDialogRequest {
  method: UIDialogMethod;
  title: string;
  /** confirm 的正文 */
  message?: string;
  /** select 的候选项 */
  options?: string[];
  /** input 的占位提示 */
  placeholder?: string;
  /** 超时毫秒数；超时按拒绝处理（fail-closed） */
  timeout?: number;
}

/** 应答值：confirm → boolean；select/input → 字符串，取消时为 undefined */
export type UIDialogResponse = boolean | string | undefined;

/** 对话框与通知的落点 */
export interface WebUIBridge {
  request(request: UIDialogRequest): Promise<UIDialogResponse>;
  notify(message: string, level?: "info" | "warning" | "error"): void;
}

/**
 * 创建 Web 版 UI 上下文。
 *
 * 四个对话框转发到 bridge；TUI 专属能力（widget / footer / 主题 / 编辑器）为空实现。
 */
export function createWebUIContext(bridge: WebUIBridge): ExtensionUIContext {
  const context = {
    select: async (title: string, options: string[], opts?: { timeout?: number }) => {
      const value = await bridge.request({ method: "select", title, options, timeout: opts?.timeout });
      return typeof value === "string" ? value : undefined;
    },
    confirm: async (title: string, message: string, opts?: { timeout?: number }) => {
      const value = await bridge.request({ method: "confirm", title, message, timeout: opts?.timeout });
      return value === true;
    },
    input: async (title: string, placeholder?: string, opts?: { timeout?: number }) => {
      const value = await bridge.request({ method: "input", title, placeholder, timeout: opts?.timeout });
      return typeof value === "string" ? value : undefined;
    },
    notify: (message: string, level?: "info" | "warning" | "error") => bridge.notify(message, level),

    // ---- TUI 专属能力：Web 面板无对应物，空实现 ----
    onTerminalInput: () => () => {},
    setStatus: () => {},
    setWorkingMessage: () => {},
    setWorkingVisible: () => {},
    setWorkingIndicator: () => {},
    setHiddenThinkingLabel: () => {},
    setWidget: () => {},
    setFooter: () => {},
    setHeader: () => {},
    setTitle: () => {},
    custom: (async () => undefined) as unknown as ExtensionUIContext["custom"],
    pasteToEditor: () => {},
    setEditorText: () => {},
    getEditorText: () => "",
    editor: async () => undefined,
    addAutocompleteProvider: () => {},
    setEditorComponent: () => {},
    getEditorComponent: () => undefined,
    theme: {} as ExtensionUIContext["theme"],
    getAllThemes: () => [],
    getTheme: () => undefined,
    setTheme: () => ({ success: false, error: "Web 面板不支持切换主题" }),
    getToolsExpanded: () => true,
    setToolsExpanded: () => {},
  };

  return context as unknown as ExtensionUIContext;
}
