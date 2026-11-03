/**
 * v0.19 P2 — 对话安全渲染（markdown.js）
 *
 * 直接加载前端脚本做断言：模型输出的 HTML 只能以文本出现，HTML 注入路径必须被堵死。
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

interface MarkdownApi {
  render(source: string): string;
  escapeHtml(source: string): string;
}

/** 在 Node 里执行 markdown.js（它只依赖 window，不碰 DOM） */
function loadMarkdown(): MarkdownApi {
  const file = join(fileURLToPath(new URL(".", import.meta.url)), "..", "dashboard", "static", "markdown.js");
  const source = readFileSync(file, "utf8");
  const sandbox: { window: Record<string, unknown> } = { window: {} };
  new Function("window", source)(sandbox.window);
  return sandbox.window.DashboardMarkdown as MarkdownApi;
}

const md = loadMarkdown();

describe("renderMarkdownSafe — HTML 注入", () => {
  it("script 标签被转义，不产生可执行标签", () => {
    const html = md.render(`<script>alert('xss')</script>`);
    expect(html).not.toContain("<script");
    expect(html).toContain("&lt;script&gt;");
  });

  it("img onerror / iframe / on* 属性全部转义", () => {
    const html = md.render(`<img src=x onerror=alert(1)>\n<iframe src="https://evil"></iframe>\n<a href="javascript:alert(2)">x</a>`);
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<iframe");
    // javascript: 只作为文本出现，不会进入 href 属性
    expect(html).not.toContain('href="javascript');
    expect(html).toContain("&lt;img");
  });

  it("只允许 http(s) 链接；其他协议保持纯文本", () => {
    const http = md.render("[官网](https://example.com)");
    expect(http).toContain('<a href="https://example.com"');

    const js = md.render("[点我](javascript:alert(1))");
    expect(js).not.toContain("<a href");
    expect(js).toContain("javascript:alert(1)");

    // 引号被转义后无法逃逸 href 上下文
    const escape = md.render(`[x](https://example.com/" onmouseover="alert(1))`);
    expect(escape).not.toContain('onmouseover="alert(1)"');
  });
});

describe("renderMarkdownSafe — 受限语法", () => {
  it("标题 / 列表 / 粗体 / 行内代码", () => {
    const html = md.render("## 结论\n- **销售额** 上涨\n- `orders` 表\n1. 第一步");
    expect(html).toContain("<h4>结论</h4>");
    expect(html).toContain("<strong>销售额</strong>");
    expect(html).toContain("<ul>");
    expect(html).toContain("<code>orders</code>");
    expect(html).toContain("<ol>");
    expect(html).toContain("<li>第一步</li>");
  });

  it("代码块内容不被二次解析，且已转义", () => {
    const html = md.render("```sql\nselect * from t where x < 3\n```");
    expect(html).toContain('<pre class="chat-pre"><code class="language-sql">');
    expect(html).toContain("x &lt; 3");
    expect(html).not.toContain("<strong>");
  });

  it("GFM 表格渲染表头/单元格/对齐，单元格内容仍转义", () => {
    const html = md.render(
      [
        "| 指标 | 金额 | 说明 |",
        "| --- | ---: | :---: |",
        "| 销售额 | 1234 | <script>alert(1)</script> |",
        "| **订单数** | 56 | `orders` |",
      ].join("\n"),
    );
    expect(html).toContain('<table class="chat-table">');
    expect(html).toContain('<th class="align-left">指标</th>');
    expect(html).toContain('<th class="align-right">金额</th>');
    expect(html).toContain('<th class="align-center">说明</th>');
    expect(html).toContain("<strong>订单数</strong>");
    expect(html).toContain("<code>orders</code>");
    expect(html).not.toContain("<script");
    expect(html).toContain("&lt;script&gt;");
  });

  it("空输入返回空串", () => {
    expect(md.render("")).toBe("");
  });
});
