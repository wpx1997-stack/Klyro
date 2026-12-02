import { describe, expect, it } from "vitest";
import { markdownToHtml, renderMarkdown } from "./markdown";

function render(source: string): HTMLElement {
  const host = document.createElement("div");
  host.append(renderMarkdown(source));
  return host;
}

describe("markdown", () => {
  it("renders paragraphs, bold, italic and inline code", () => {
    const host = render("你好 **世界**，*斜体*，用 `date` 查看。");
    expect(host.querySelector("strong")?.textContent).toBe("世界");
    expect(host.querySelector("em")?.textContent).toBe("斜体");
    expect(host.querySelector("code")?.textContent).toBe("date");
  });

  it("renders bold closed by full-width punctuation before Chinese text", () => {
    const host = render("**硬链接（hard link）**指向同一个文件。");
    expect(host.querySelector("strong")?.textContent).toBe("硬链接（hard link）");
    expect(host.textContent).not.toContain("**");
  });

  it("keeps CJK bold inside inline code untouched", () => {
    const host = render("运行 `echo **a）**b` 即可。");
    expect(host.querySelector("strong")).toBeNull();
    expect(host.querySelector("code")?.textContent).toBe("echo **a）**b");
  });

  it("renders fenced code blocks without interpreting their content", () => {
    const host = render("```bash\nls <dir>\n```");
    const code = host.querySelector("pre code");
    expect(code?.textContent?.trim()).toBe("ls <dir>");
    expect(code?.classList.contains("language-bash")).toBe(true);
  });

  it("renders nested lists", () => {
    const host = render("- 一\n    - 子项\n- 二");
    expect(host.querySelectorAll("ul")).toHaveLength(2);
    expect(host.querySelector("li ul li")?.textContent).toBe("子项");
  });

  it("renders ordered lists and task lists", () => {
    const host = render("1. 甲\n2. 乙\n\n- [x] 已完成\n- [ ] 未完成");
    expect(host.querySelectorAll("ol > li")).toHaveLength(2);
    expect(host.querySelectorAll('input[type="checkbox"]')).toHaveLength(2);
  });

  it("renders tables", () => {
    const host = render(
      "| 字段 | 含义 |\n| --- | --- |\n| Wed | 星期三 |\n| Dec | 12 月 |",
    );
    expect(host.querySelectorAll("table th")).toHaveLength(2);
    expect(host.querySelectorAll("table td")).toHaveLength(4);
    expect(host.querySelector("table")?.textContent).toContain("星期三");
  });

  it("renders headings, blockquotes, strikethrough and rules", () => {
    const host = render("## 输出\n\n> 引用\n\n~~删掉~~\n\n---");
    expect(host.querySelector("h2")?.textContent).toBe("输出");
    expect(host.querySelector("blockquote")?.textContent).toContain("引用");
    expect(host.querySelector("del")?.textContent).toBe("删掉");
    expect(host.querySelector("hr")).not.toBeNull();
  });

  it("removes scripts and event handlers from model output", () => {
    const out = markdownToHtml(
      '<script>alert(1)</script>\n\n<img src="https://x.test/a.png" onerror="alert(1)">',
    );
    expect(out).not.toContain("<script");
    expect(out).not.toContain("onerror");
  });

  it("strips javascript: links", () => {
    const out = markdownToHtml("[点我](javascript:alert(1))");
    expect(out.toLowerCase()).not.toContain("javascript:");
  });

  it("marks external links as safe new-tab links", () => {
    const host = render("[文档](https://example.com)");
    const anchor = host.querySelector("a")!;
    expect(anchor.getAttribute("href")).toBe("https://example.com");
    expect(anchor.getAttribute("target")).toBe("_blank");
    expect(anchor.getAttribute("rel")).toBe("noreferrer noopener");
  });
});
