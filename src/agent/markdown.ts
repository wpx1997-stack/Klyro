/**
 * 极简 Markdown 渲染器，只处理模型回复里常见的语法。
 *
 * 所有来源文本先做 HTML 转义，再插入本模块生成的标签，因此模型输出无法
 * 注入任意 HTML；链接只允许 http/https/mailto。
 */

const CODE_TOKEN = "\u0001";

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function safeUrl(raw: string): string | null {
  const url = raw.trim();
  return /^(https?:|mailto:)/i.test(url) ? escapeHtml(url) : null;
}

/** 行内语法：代码、链接、粗体、斜体。 */
export function inlineHtml(source: string): string {
  const codes: string[] = [];
  let text = source.replace(/`([^`\n]+)`/g, (_match, code: string) => {
    codes.push(code);
    return `${CODE_TOKEN}${codes.length - 1}${CODE_TOKEN}`;
  });

  text = escapeHtml(text);

  text = text.replace(
    /\[([^\]]+)\]\(([^)\s]+)\)/g,
    (_match, label: string, url: string) => {
      const href = safeUrl(url);
      return href === null
        ? label
        : `<a href="${href}" target="_blank" rel="noreferrer noopener">${label}</a>`;
    },
  );

  text = text.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  text = text.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");

  return text.replace(
    new RegExp(`${CODE_TOKEN}(\\d+)${CODE_TOKEN}`, "g"),
    (_match, index: string) =>
      `<code>${escapeHtml(codes[Number(index)] ?? "")}</code>`,
  );
}

/** 块级语法：标题、列表、引用、代码块、分隔线、段落。 */
export function markdownToHtml(source: string): string {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index];

    const fence = /^```([\w+#.-]*)\s*$/.exec(line);
    if (fence) {
      const language = fence[1];
      const body: string[] = [];
      index += 1;
      while (index < lines.length && !/^```\s*$/.test(lines[index])) {
        body.push(lines[index]);
        index += 1;
      }
      index += 1;
      const className = language ? ` class="language-${language}"` : "";
      out.push(
        `<pre class="qs-md-pre"><code${className}>${escapeHtml(
          body.join("\n"),
        )}</code></pre>`,
      );
      continue;
    }

    if (line.trim() === "") {
      index += 1;
      continue;
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      out.push(`<h${level}>${inlineHtml(heading[2].trim())}</h${level}>`);
      index += 1;
      continue;
    }

    if (/^(-{3,}|\*{3,})\s*$/.test(line)) {
      out.push("<hr />");
      index += 1;
      continue;
    }

    if (/^>\s?/.test(line)) {
      const quoted: string[] = [];
      while (index < lines.length && /^>\s?/.test(lines[index])) {
        quoted.push(lines[index].replace(/^>\s?/, ""));
        index += 1;
      }
      out.push(`<blockquote>${inlineHtml(quoted.join("\n"))}</blockquote>`);
      continue;
    }

    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (index < lines.length && /^\s*[-*+]\s+/.test(lines[index])) {
        items.push(
          `<li>${inlineHtml(lines[index].replace(/^\s*[-*+]\s+/, ""))}</li>`,
        );
        index += 1;
      }
      out.push(`<ul>${items.join("")}</ul>`);
      continue;
    }

    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items: string[] = [];
      while (index < lines.length && /^\s*\d+[.)]\s+/.test(lines[index])) {
        items.push(
          `<li>${inlineHtml(lines[index].replace(/^\s*\d+[.)]\s+/, ""))}</li>`,
        );
        index += 1;
      }
      out.push(`<ol>${items.join("")}</ol>`);
      continue;
    }

    const paragraph: string[] = [line];
    index += 1;
    while (
      index < lines.length &&
      lines[index].trim() !== "" &&
      !/^```/.test(lines[index]) &&
      !/^(#{1,6})\s+/.test(lines[index]) &&
      !/^\s*([-*+]|\d+[.)])\s+/.test(lines[index]) &&
      !/^>\s?/.test(lines[index])
    ) {
      paragraph.push(lines[index]);
      index += 1;
    }
    out.push(`<p>${inlineHtml(paragraph.join("\n"))}</p>`);
  }

  return out.join("");
}

/** 渲染为可安全插入消息气泡的片段。 */
export function renderMarkdown(source: string): DocumentFragment {
  const template = document.createElement("template");
  template.innerHTML = markdownToHtml(source);
  return template.content;
}
