/**
 * Markdown 渲染：marked 解析 + DOMPurify 清洗。
 *
 * 不再手写语法解析，GFM 的表格、嵌套列表、任务列表、删除线、自动链接
 * 都由 marked 处理；DOMPurify 负责移除脚本、事件属性和危险协议。
 */

import DOMPurify from "dompurify";
import { marked } from "marked";

marked.setOptions({ gfm: true, breaks: false });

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
