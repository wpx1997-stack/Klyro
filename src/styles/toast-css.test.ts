import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const read = (path: string): string =>
  readFileSync(resolve(process.cwd(), path), "utf8");

const toastCss = read("src/styles/components/toast.css");
const layoutCss = read("src/styles/layout.css");
const indexHtml = read("index.html");
const domSource = read("src/lib/dom.ts");

describe("global toast placement", () => {
  it("anchors the toast stack at the top center, below the topbar", () => {
    expect(toastCss).toMatch(/\.qs-toast-root\s*\{[^}]*position:\s*fixed/s);
    expect(toastCss).toMatch(
      /\.qs-toast-root\s*\{[^}]*top:\s*calc\(var\(--qs-topbar-h\)\s*\+\s*12px\)/s,
    );
    expect(toastCss).toMatch(/\.qs-toast-root\s*\{[^}]*left:\s*50%/s);
    expect(toastCss).toMatch(
      /\.qs-toast-root\s*\{[^}]*transform:\s*translateX\(-50%\)/s,
    );
    expect(toastCss).toMatch(/\.qs-toast-root\s*\{[^}]*align-items:\s*center/s);
  });

  it("defines the topbar height globally for body-level portals", () => {
    expect(layoutCss).toMatch(
      /@layer base\s*\{[^}]*:root\s*\{[^}]*--qs-topbar-h:\s*48px/s,
    );
  });

  it("no longer pins the stack to the bottom-right", () => {
    expect(toastCss).not.toMatch(
      /\.qs-toast-root\s*\{[^}]*\bright:\s*16px/s,
    );
    expect(toastCss).not.toMatch(
      /\.qs-toast-root\s*\{[^}]*\bbottom:\s*16px/s,
    );
  });

  it("keeps a single root shared by every business view", () => {
    expect(indexHtml.match(/id="toast-root"/g)).toHaveLength(1);
    expect(domSource).toContain('getElementById("toast-root")');
  });
});
