# Pi 生态 Web 对话方案调研（2026-10-29）

> 性质：技术选型调研，非执行 spec。目的：为「把对话做进 Dashboard 面板」找现成可复用方案。
> 信源：pi.dev 包目录（P0，包 README 原文）+ 本地 `@earendil-works/pi-coding-agent` v0.79.10 类型定义（P0，源码级核实）。

---

## 0. 结论先行

**现成方案有，而且不止一个，成熟度足够直接复用。** 这些方案都不重现 Pi 的内置对话框（`ctx.ui.confirm` / `select` / `input`），但该缺口已在同进程内验证解决——见 §4。

| 方案 | 形态 | 月下载 | 复用价值 |
|---|---|---|---|
| **`pi-web-ui`**（xing-shuyin） | 全功能 cockpit：chat + 文件 + 终端 + Git | 14.5K | 最高，但功能远超我们需要 |
| **`@kkkiio/pi-web-ui`** | 单会话镜像，React + WS，进程内起服务 | 309 | 高，架构与我们最像 |
| **`@narumitw/pi-webui`** | 当前会话浏览器伴侣，SSE，编辑租约 | — | 高，工程细节最扎实 |
| `pi-web-chat` | OpenWebUI 风格，移动友好 | 2K | 中，偏通用 |

**建议**：不整体套用任何一个，而是**取 `@narumitw/pi-webui` 的同步模型 + 复用我们现有 Dashboard 外壳**。理由见 §4。

---

## 1. 本地 SDK 能力核实（源码级，非文档推断）

以下全部在本地 v0.79.10 上实测通过：

| 能力 | 结论 | 证据 |
|---|---|---|
| 无 TUI 创建会话 | ✅ | `createAgentSession()` 直接导出，`sessionId` 正常生成 |
| 加载本扩展（不装进 Pi） | ✅ | `DefaultResourceLoader({ additionalExtensionPaths: [dist/index.js] })` |
| 工具注册 | ✅ **18 个全在** | `extension.tools` 是 `Map`，`size === 18` |
| 命令注册 | ✅ | `dashboard`、`report` |
| 事件绑定 | ✅ | `session_start` / `session_shutdown` / `before_agent_start` / `tool_call` / `tool_execution_start` / `tool_execution_end` |
| 发送消息 | ✅ | `session.prompt(text, options)` |
| 流式订阅 | ✅ | `session.subscribe(listener) => unsubscribe` |
| 扩展内发消息 | ✅ | `pi.sendUserMessage(content, { deliverAs })` |
| 模型 | ✅ | 自动读取已配置模型，无需额外 API key |

**踩坑记录**：`extension.tools` / `handlers` 是 `Map` 而非普通对象，用 `Object.keys()` 统计会恒为 0——调研初期因此误判"扩展加载失败"。

## 2. UI 对话框能力核实

```typescript
interface ExtensionUIContext {
  select(title, options, opts?): Promise<string | undefined>;
  confirm(title, message, opts?): Promise<boolean>;
  input(title, placeholder?, opts?): Promise<string | undefined>;
  notify(message, type?): void;
  // …
}
```

关键：`ctx.hasUI` 在 **TUI 和 RPC 模式下都为 true**（[types.d.ts](file:///Users/mare/pi-agent/pi-data-agent-extension/node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts#L210-L214)）。

这意味着 RPC 模式有完整的对话框协议：

```jsonc
// RpcExtensionUIRequest
{ "type": "extension_ui_request", "id": "…", "method": "confirm", "title": "…", "message": "…", "timeout": 120000 }
{ "type": "extension_ui_request", "id": "…", "method": "select",  "title": "…", "options": ["…"] }
{ "type": "extension_ui_request", "id": "…", "method": "input",   "title": "…", "placeholder": "…" }
```

**所以确认门在 Web 端是能实现的**——只要前端接住 `extension_ui_request` 并回 `extension_ui_response`。

## 3. 三个候选方案详解

### 3.1 `pi-web-ui`（xing-shuyin，14.5K/月，v0.113.0）

- 定位："browser cockpit" —— chat + 工作区文件管理 + 在线代码编辑 + 终端执行 + 可视化 Git + 多 Agent 工作流 + 远程 SSH 项目
- 技术：Pi extension 形式，`./extensions` 入口
- 亮点：已有 `ask_user_question` 人机问卷机制（单/多选、富选项预览、自由文本），且**豁免看门狗超时、可跨页面刷新恢复**
- 体积：10.5 MB
- 判断：**功能远超我们需要**。我们用不上终端、Git、代码编辑，而这些恰恰是它体积和复杂度的主要来源。适合做参考，不适合直接套。

### 3.2 `@kkkiio/pi-web-ui`（309/月，v0.1.1）

- 定位：与运行中的 Pi 会话连接，同一会话、同一消息、同一工具，只是换块屏幕；终端和浏览器双向同步
- 技术：React + Vite + Tailwind + shadcn/ui，HTTP + WebSocket，**extension 本身就是 server，无额外进程**
- 架构图与我们设想完全一致：
  ```
  Pi TUI ←→ Pi 进程（extension 内起 server） ←→ 浏览器
  ```
- 功能：流式文本/思考块、工具调用折叠、图片粘贴、模型切换、会话历史、命令面板、明暗主题
- 安全：绑 `127.0.0.1`，**无内置认证**（作者明说本地无需）
- 体积：22.2 MB
- 判断：架构最贴近，但 **React 构建链 + 22MB 体积** 与我们「零构建、轻量本地工具」的定位冲突。

### 3.3 `@narumitw/pi-webui`（v0.49.3，实验性）

- 定位：**当前会话的浏览器伴侣**，刻意做小——一个会话聊天页，没有会话管理器、shell、文件浏览器、Git UI
- 技术：React + Radix Primitives，**SSE**（非 WebSocket），1.3 MB
- 工程细节最扎实，值得直接借鉴的设计：

| 设计点 | 做法 | 对我们的价值 |
|---|---|---|
| 流式传输 | SSE + 有序事件游标 | 比 WS 简单，断线重连只需 `Last-Event-ID` |
| 断线恢复 | 从游标重连，gap 后用权威快照替换状态 | 避免消息错乱 |
| 编辑租约 | 刷新/新标签页夺取 lease，旧标签降为只读 | 多标签页不会互相覆盖 |
| 发送语义 | 空闲直接发；忙碌时默认「Queue next」，**Steer 是独立动作不是默认** | 避免误把补充说明变成打断 |
| 草稿保留 | 发送失败保留草稿 + 请求 ID 防重复提交 | 体验细节 |
| 安全引导 | 一次性 bootstrap 链接，`/webui` 菜单签发 | 比无认证更稳 |
| Markdown | 安全子集渲染，**不执行模型提供的 HTML** | 必须照做 |
| 资源 | 浏览器资源本地打包，**不依赖 CDN** | 与我们离线自包含原则一致 |

- 判断：**同步模型和交互细节最值得抄，但也明确不重现 TUI 对话框。**

## 4. 共同缺口：确认门（已解决）

两个候选的 README 都明确写了「不重现 Pi 的内置对话框 / 自定义 TUI 组件」：

> "It does not reproduce ANSI colors, terminal wrapping, footer/widgets, **built-in dialogs**, arbitrary custom TUI components…"

而我们的写操作确认门正是依赖 `ctx.ui.confirm`：

```typescript
// tools/materialize-remote.ts:311
const confirmed = await ctx.ui.confirm("Materialize Remote Table", gate.confirmMessage, { timeout: 120000 });
```

**补充实测（2026-10-29）：这个缺口可以在同进程内解决，不需要 RPC 子进程。**

`AgentSession` 暴露公开的 `extensionRunner` getter，`ExtensionRunner.setUIContext(ctx, mode)` 也是公开方法：

```js
const runner = session.extensionRunner;
runner.hasUI();                              // false（默认 print）
runner.setUIContext(myWebUIContext, "rpc");
runner.hasUI();                              // true
```

实测输出：

```
默认 hasUI(): false
注入后 hasUI(): true
注入后 mode: rpc
resolveConfirmGate 判定: confirm          ← 原本是 block
确认回调返回: true
捕获的调用: [{"method":"confirm","title":"Materialize Remote Table","timeout":120000}]
```

即：注入自定义 `ExtensionUIContext` 后，`ctx.ui.confirm / select / input / notify` 全部会被转发到自定义实现，`resolveConfirmGate` 也从 `block` 变为 `confirm`。**改造成本 = 写一个 4 方法的对象 + 一条 SSE 往返**，无需改任何扩展代码。

原 fail-closed 兜底（[security.ts](../../pi-data-agent-extension/src/security.ts)）仍然保留，作为「WebUIContext 未注入」时的最后一道防线。

## 5. 附件与技能（也已验证）

| 能力 | 结论 | 证据 |
|---|---|---|
| 图片附件 | ✅ | `PromptOptions.images: ImageContent[]` |
| 技能枚举 | ✅ | `resourceLoader.getSkills()` → 43 个（含本扩展 5 个） |
| 技能注入 | ✅ | `<skill name="…" location="…">…</skill>` 文本块，`parseSkillBlock()` 可解析 |

## 6. 推荐方案

**不整体套用**，取长补短：

| 层 | 来源 | 理由 |
|---|---|---|
| 会话承载 | 本地已验证的 `createAgentSession` | 已实测通过，18 工具全在 |
| 传输 | SSE + 事件游标 | 抄 `@narumitw/pi-webui`，比 WS 简单且够用 |
| 交互语义 | 编辑租约 + Queue/Steer 分离 | 抄 `@narumitw/pi-webui` |
| 会话 UI | 复用我们现有 Dashboard 外壳（vanilla JS） | 保持零构建与视觉一致 |
| 确认门 | 同进程注入 `ExtensionUIContext` → Web 弹窗 | §4 已实测；三家都没做，但同进程注入不改扩展代码 |
| 安全 | 一次性 bootstrap token + 编辑租约 | 抄 `@narumitw/pi-webui` |

**为什么不直接 `pi install` 一个**：
1. 体积（10–22 MB）与我们轻量本地工具定位冲突
2. React 构建链破坏现有零构建约定
3. 它们的 UI 与我们已建成的六页信息架构（概览/数据/知识/产物/自动化/SQL 历史）不融合，会变成"两套界面拼在一起"
4. 确认门它们都不做——不过我们已找到同进程注入方案，不需整体套用也能解决

**但调研不是白费**：§3.3 那张表里的七个工程细节，是别人踩过坑的结论，直接照抄能省掉大量试错。

## 7. 风险与未验证项

| 项 | 状态 |
|---|---|
| 三个包的实际代码质量 | 未审（仅读 README）。若决定复用某段实现，需按项目既有规则做源码审查 |
| SSE 在 Pi 进程内与 Dashboard 现有 Express 的共存 | 未验证。两者都是 HTTP server，需确认能挂同一端口或分配独立端口 |
| 编辑租约在多标签页下的边界 | 未验证 |
| 会话与 TUI 共享（`--session` 复用） | 未验证。`AgentSessionRuntime` 支持 `switchSession`，但跨进程共享同一 session 文件的行为需实测 |
| 长会话上下文膨胀 | 未验证。Web 端交互频率可能高于 TUI，压缩策略需观察 |

## 8. Sources

**Pi 官方（P0）**
- [pi SDK 文档](../../pi-data-agent-extension/node_modules/@earendil-works/pi-coding-agent/docs/sdk.md)（本地 v0.79.10）
- [pi RPC 模式文档](../../pi-data-agent-extension/node_modules/@earendil-works/pi-coding-agent/docs/rpc.md)
- [ExtensionAPI 类型定义](../../pi-data-agent-extension/node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts)

**生态包（P0，README 原文）**
- [pi-web-ui](https://pi.dev/packages/pi-web-ui)（xing-shuyin，v0.113.0，14.5K/月，2026-10-28）
- [@kkkiio/pi-web-ui](https://pi.dev/packages/@kkkiio/pi-web-ui?name=web-ui)（v0.1.1，309/月，2026-06-06）
- [@narumitw/pi-webui](https://pi.dev/packages/@narumitw/pi-webui?name=web)（v0.49.3，2026-08-05）
- [pi-web-chat](https://pi.dev/packages/pi-web-chat?name=web)（v?，2K/月，2026-07-29）

> 时效提示：生态包迭代快（`pi-web-ui` 在调研当天仍发版），复用前需复核版本与代码。
