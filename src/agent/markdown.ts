/**
 * Markdown 渲染：marked 解析 + DOMPurify 清洗。
 *
 * 不再手写语法解析，GFM 的表格、嵌套列表、任务列表、删除线、自动链接
 * 都由 marked 处理；DOMPurify 负责移除脚本、事件属性和危险协议。
 */

import DOMPurify from "dompurify";
import { marked, type TokenizerAndRendererExtension } from "marked";

marked.setOptions({ gfm: true, breaks: true });

/**
 * CommonMark 的强调闭合规则要求：闭合 `**` 前若是标点，其后必须跟空白或标点，
 * 否则不构成 right-flanking。中文常见写法「**硬链接（hard link）**指向」的闭合符
 * 前是全角括号、后是汉字，恰好不满足该规则，星号会被原样输出。
 *
 * 这里补一个内联扩展，只接管「内容以标点结尾且闭合符后紧跟非空白/非标点字符」
 * 的情况，其余加粗仍由 marked 内置规则处理。扩展在内置 tokenizer 之后运行，
 * 因此代码块、行内代码里的星号不会被误处理。
 */
const cjkStrong: TokenizerAndRendererExtension = {
  name: "cjkStrong",
  level: "inline",
  start(src: string) {
    const index = src.indexOf("**");
    return index === -1 ? undefined : index;
  },
  tokenizer(src: string) {
    if (!src.startsWith("**")) {
      return undefined;
    }
    const match = /^\*\*([^\n]+?)\*\*/.exec(src);
    if (!match) {
      return undefined;
    }
    const content = match[1];
    const next = src[match[0].length] ?? "";
    if (content.length === 0 || next === "" || !/\p{P}$/u.test(content)) {
      return undefined;
    }
    // 后接标点/空白时内置规则已能正确闭合，不需要接管。
    if (/^[\s\p{P}*]/u.test(next)) {
      return undefined;
    }
    return {
      type: "cjkStrong",
      raw: match[0],
      tokens: this.lexer.inlineTokens(content),
    };
  },
  renderer(token) {
    return `<strong>${this.parser.parseInline(token.tokens ?? [])}</strong>`;
  },
};

marked.use({ extensions: [cjkStrong] });

/** 解析并清洗为安全 HTML。 */
export function markdownToHtml(source: string): string {
  const raw = marked.parse(source, { async: false }) as string;
  return DOMPurify.sanitize(raw, {
    FORBID_TAGS: ["style", "iframe", "form", "object", "embed"],
    FORBID_ATTR: ["style"],
  });
}

/** 渲染为可插入消息气泡的片段，并给外部链接补上安全属性。 */
export function renderMarkdown(source: string): DocumentFragment {
  const template = document.createElement("template");
  template.innerHTML = markdownToHtml(source);
  for (const anchor of template.content.querySelectorAll("a[href]")) {
    anchor.setAttribute("target", "_blank");
    anchor.setAttribute("rel", "noreferrer noopener");
  }
  return template.content;
}
