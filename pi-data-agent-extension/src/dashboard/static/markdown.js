/**
 * v0.19 对话安全渲染（v0.23 增补 GFM 表格 / 代码块语言）
 *
 * 模型输出一律先整体转义，再只放开一组受限语法（标题 / 列表 / 表格 / 行内代码 /
 * 代码块 / 粗斜体 / http(s) 链接）。任何模型提供的 HTML 标签都只会以文本形式出现，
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

  function codeHtml(entry) {
    const lang = entry && entry.lang ? ` class="language-${entry.lang}"` : "";
    return `<pre class="chat-pre"><code${lang}>${entry ? entry.code : ""}</code></pre>`;
  }

  function renderInline(line, codes) {
    return line
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/\*([^*]+)\*/g, "<em>$1</em>")
      .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
      .replace(/\u0000C(\d+)\u0000/g, (_match, index) => codeHtml(codes[Number(index)]));
  }

  /** 分隔行：| --- | :---: | ---: | */
  function isTableSeparator(line) {
    return /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);
  }

  function splitTableRow(line) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|") || !trimmed.endsWith("|")) return null;
    const cells = trimmed
      .slice(1, -1)
      .split("|")
      .map((cell) => cell.trim());
    return cells.length >= 2 ? cells : null;
  }

  function parseAlignments(line) {
    return (
      splitTableRow(line)?.map((cell) => {
        const left = cell.startsWith(":");
        const right = cell.endsWith(":");
        if (left && right) return "center";
        if (right) return "right";
        return "left";
      }) ?? []
    );
  }

  function render(source) {
    if (!source) return "";

    // 先抽出代码块（内容已在转义后的文本里），避免其中的 # / * / 链接被再次解释
    const codes = [];
    const text = escapeHtml(source).replace(/```([^\n`]*)\n([\s\S]*?)```/g, (_match, lang, code) => {
      const language = String(lang || "")
        .trim()
        .replace(/[^a-zA-Z0-9_+-]/g, "");
      codes.push({ lang: language, code });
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

    const lines = text.split("\n");
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index].trimEnd();
      if (!line.trim()) {
        closeList();
        continue;
      }

      const codeLine = line.trim().match(/^\u0000C(\d+)\u0000$/);
      if (codeLine) {
        closeList();
        out.push(codeHtml(codes[Number(codeLine[1])]));
        continue;
      }

      const heading = line.match(/^(#{1,4})\s+(.*)$/);
      if (heading) {
        closeList();
        const level = Math.min(heading[1].length + 2, 6);
        out.push(`<h${level}>${renderInline(heading[2], codes)}</h${level}>`);
        continue;
      }

      // GFM 表格：表头 + 分隔行 + 连续数据行
      const headerCells = splitTableRow(line);
      if (headerCells && index + 1 < lines.length && isTableSeparator(lines[index + 1])) {
        closeList();
        const align = parseAlignments(lines[index + 1]);
        const rows = [];
        let cursor = index + 2;
        while (cursor < lines.length) {
          const cells = splitTableRow(lines[cursor]);
          if (!cells) break;
          rows.push(cells);
          cursor++;
        }
        const head = `<thead><tr>${headerCells
          .map(
            (cell, cellIndex) =>
              `<th class="align-${align[cellIndex] || "left"}">${renderInline(cell, codes)}</th>`,
          )
          .join("")}</tr></thead>`;
        const body = rows
          .map(
            (row) =>
              `<tr>${headerCells
                .map(
                  (_cell, cellIndex) =>
                    `<td class="align-${align[cellIndex] || "left"}">${renderInline(row[cellIndex] ?? "", codes)}</td>`,
                )
                .join("")}</tr>`,
          )
          .join("");
        out.push(`<table class="chat-table">${head}<tbody>${body}</tbody></table>`);
        index = cursor - 1;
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
