/**
 * v0.19 对话安全渲染
 *
 * 模型输出一律先整体转义，再只放开一组受限语法（标题 / 列表 / 行内代码 / 代码块 /
 * 粗斜体 / http(s) 链接）。任何模型提供的 HTML 标签都只会以文本形式出现，
 * 不会进入 innerHTML 的执行路径。
 *
 * 独立成文件是为了能被单元测试直接加载（安全边界需要可断言）。
 */

(function () {
  "use strict";

  function escapeHtml(str) {
    if (!str) return "";
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function renderInline(line, codes) {
    return line
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/\*([^*]+)\*/g, "<em>$1</em>")
      .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
      .replace(/\u0000C(\d+)\u0000/g, (_match, index) => `<pre class="chat-pre"><code>${codes[Number(index)]}</code></pre>`);
  }

  function render(source) {
    if (!source) return "";

    // 先抽出代码块（内容已在转义后的文本里），避免其中的 # / * / 链接被再次解释
    const codes = [];
    const text = escapeHtml(source).replace(/```[^\n]*\n([\s\S]*?)```/g, (_match, code) => {
      codes.push(code);
      return `\u0000C${codes.length - 1}\u0000`;
    });

    const out = [];
    let listTag = null;
    const closeList = () => {
      if (listTag) {
        out.push(`</${listTag}>`);
        listTag = null;
      }
    };

    for (const rawLine of text.split("\n")) {
      const line = rawLine.trimEnd();
      if (!line.trim()) {
        closeList();
        continue;
      }

      const codeLine = line.trim().match(/^\u0000C(\d+)\u0000$/);
      if (codeLine) {
        closeList();
        out.push(`<pre class="chat-pre"><code>${codes[Number(codeLine[1])]}</code></pre>`);
        continue;
      }

      const heading = line.match(/^(#{1,4})\s+(.*)$/);
      if (heading) {
        closeList();
        const level = Math.min(heading[1].length + 2, 6);
        out.push(`<h${level}>${renderInline(heading[2], codes)}</h${level}>`);
        continue;
      }

      const bullet = line.match(/^\s*[-*]\s+(.*)$/);
      if (bullet) {
        if (listTag !== "ul") {
          closeList();
          out.push("<ul>");
          listTag = "ul";
        }
        out.push(`<li>${renderInline(bullet[1], codes)}</li>`);
        continue;
      }

      const ordered = line.match(/^\s*\d+\.\s+(.*)$/);
      if (ordered) {
        if (listTag !== "ol") {
          closeList();
          out.push("<ol>");
          listTag = "ol";
        }
        out.push(`<li>${renderInline(ordered[1], codes)}</li>`);
        continue;
      }

      closeList();
      out.push(`<p>${renderInline(line, codes)}</p>`);
    }
    closeList();
    return out.join("");
  }

  window.DashboardMarkdown = { render, escapeHtml };
})();
