import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const read = (path: string): string =>
  readFileSync(resolve(process.cwd(), path), "utf8");

const workspaceCss = read("src/styles/views/workspace.css");
const indexCss = read("src/styles/index.css");
const xtermViewSource = read("src/terminal/xterm-view.ts");

describe("terminal host theme", () => {
  it("loads xterm's vendor CSS into a layer that app views can override", () => {
    // `.xterm .xterm-viewport { background-color: #000 }` is unlayered in
    // xterm.css; unlayered rules beat every layered app rule regardless of
    // selector specificity, so the vendor import must live in its own layer
    // *before* views.
    expect(indexCss).toMatch(
      /@import\s+["']@xterm\/xterm\/css\/xterm\.css["']\s+layer\(vendor\)/,
    );
    const order = indexCss
      .match(/@layer\s+([^;]+);/)?.[1]
      .split(",")
      .map((layer) => layer.trim());
    expect(order).toContain("vendor");
    expect(order!.indexOf("vendor")).toBeLessThan(order!.indexOf("views"));
    expect(xtermViewSource).not.toContain(
      'import "@xterm/xterm/css/xterm.css"',
    );
  });

  it("paints the xterm padding and viewport with the semantic background", () => {
    expect(workspaceCss).toMatch(
      /\.qs-terminal-host\s+\.xterm\s*\{[^}]*background\s*:\s*var\(--qs-term-bg\)/s,
    );
    expect(workspaceCss).toMatch(
      /\.qs-terminal-host\s+\.xterm\s+\.xterm-viewport\s*\{[^}]*background(?:-color)?\s*:\s*var\(--qs-term-bg\)/s,
    );
  });
});

describe("split log layout", () => {
  it("sizes the log half, never the terminal half", () => {
    expect(workspaceCss).toMatch(
      /\.qs-workspace-terminal\.is-split-vertical\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s+5px\s+minmax\(0,\s*var\(--qs-split-size,\s*50%\)\)/s,
    );
    expect(workspaceCss).toMatch(
      /\.qs-workspace-terminal\.is-split-vertical\s*\{[^}]*grid-template-rows:\s*auto\s+auto\s+minmax\(0,\s*1fr\)/s,
    );
    expect(workspaceCss).toMatch(
      /\.qs-workspace-terminal\.is-split-horizontal\s*\{[^}]*grid-template-rows:\s*auto\s+auto\s+minmax\(0,\s*1fr\)\s+5px\s+minmax\(0,\s*var\(--qs-split-size,\s*50%\)\)/s,
    );
  });
});
