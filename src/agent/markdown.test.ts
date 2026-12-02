import { describe, expect, it } from "vitest";
import { markdownToHtml, renderMarkdown } from "./markdown";

function html(source: string): string {
  const template = document.createElement("template");
  template.innerHTML = markdownToHtml(source);
  return template.innerHTML;
}

describe("markdown", () => {
  it("renders paragraphs, bold and inline code", () => {
    const out = html("你好 **世界**，用 `date` 查看。");
    expect(out).toBe("<p>你好 <strong>世界</strong>，用 <code>date</code> 查看。</p>");
  });

  it("renders fenced code blocks without interpreting their content", () => {
    const out = html("```bash\nls <dir>\n```");
    expect(out).toContain('<pre class="qs-md-pre"><code class="language-bash">');
    expect(out).toContain("ls &lt;dir&gt;");
  });

  it("renders unordered and ordered lists", () => {
    const out = html("- 一\n- 二\n\n1. 甲\n2. 乙");
    expect(out).toContain("<ul><li>一</li><li>二</li></ul>");
    expect(out).toContain("<ol><li>甲</li><li>乙</li></ol>");
  });

  it("renders headings and horizontal rules", () => {
    const out = html("## 输出\n\n---");
    expect(out).toContain("<h2>输出</h2>");
    expect(out).toContain("<hr>");
  });

  it("escapes raw HTML from the model", () => {
    const out = html('<img src=x onerror="alert(1)">');
    expect(out).toContain("&lt;img");
    expect(out).not.toContain("<img");
  });

  it("keeps only http(s)/mailto links", () => {
    const out = html("[点我](javascript:alert(1)) 和 [文档](https://example.com)");
    expect(out).not.toContain("javascript:");
    expect(out).not.toContain('href="javascript');
    expect(out).toContain('<a href="https://example.com" target="_blank"');
  });

  it("returns a fragment usable in the DOM", () => {
    const fragment = renderMarkdown("**粗体**");
    const host = document.createElement("div");
    host.append(fragment);
    expect(host.querySelector("strong")?.textContent).toBe("粗体");
  });
});
