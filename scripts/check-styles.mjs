#!/usr/bin/env node
/**
 * QuickShell style constraint checker.
 *
 * Enforces the single-source style architecture (§9.7):
 *   1. Only `src/styles/tokens.css` may contain color literals
 *      (`#hex`, `rgb()`, `hsl()`, `rgba()`, `hsla()`).
 *   2. Only `src/styles/themes.css` may use `[data-theme=...]` selectors.
 *   3. TypeScript must not assign colors directly via
 *      `style.color` / `style.backgroundColor` / `style.borderColor`.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const root = process.cwd();
const errors = [];

/** Recursively collects files under `dir` whose extension is in `exts`. */
function walk(dir, exts) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      out.push(...walk(full, exts));
    } else if (exts.some((ext) => entry.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Strips comments while preserving newlines so reported line numbers stay
 * accurate. When `lineComments` is true, `//` comments are also stripped.
 */
function stripComments(source, lineComments) {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const c = source[i];
    const next = source[i + 1];
    if (c === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      if (end === -1) {
        out += source.slice(i).replace(/[^\n]/g, " ");
        break;
      }
      out += source.slice(i, end + 2).replace(/[^\n]/g, " ");
      i = end + 2;
    } else if (lineComments && c === "/" && next === "/") {
      const end = source.indexOf("\n", i + 2);
      const stop = end === -1 ? source.length : end;
      out += source.slice(i, stop).replace(/[^\n]/g, " ");
      i = stop;
    } else {
      out += c;
      i += 1;
    }
  }
  return out;
}

const colorLiteral = /#[\da-fA-F]{3,8}\b|\b(?:rgba?|hsla?)\(/;

for (const file of walk(join(root, "src", "styles"), [".css"])) {
  const rel = relative(root, file);
  const isTokens = rel.replaceAll("\\", "/").endsWith("styles/tokens.css");
  const isThemes = rel.replaceAll("\\", "/").endsWith("styles/themes.css");
  const source = stripComments(readFileSync(file, "utf8"), false);
  const lines = source.split("\n");

  lines.forEach((line, index) => {
    if (!isTokens && colorLiteral.test(line)) {
      errors.push(`${rel}:${index + 1}: 禁止在 tokens.css 之外使用颜色字面量`);
    }
    if (!isThemes && line.includes("[data-theme=")) {
      errors.push(`${rel}:${index + 1}: 禁止在 themes.css 之外使用 [data-theme= 选择器`);
    }
  });
}

// Direct style assignments that carry a color. `background` is included
// alongside the `*Color` properties so shorthand writes cannot slip through.
const styleColorAssignment =
  /\.style\.(?:color|backgroundColor|borderColor|borderBlockColor|borderInlineColor|outlineColor|background|fill|stroke|caretColor|textDecorationColor)\s*(=|\.)/;

// `style.setProperty(...)` is the other way to write an inline color. Reject a
// color-named property (including CSS custom properties mentioning "color") and
// any inline color literal passed as the value.
const styleSetPropertyColorProperty =
  /\.style\.setProperty\s*\(\s*["'`](?:[^"'`]*color[^"'`]*|background(?:-color)?|fill|stroke)["'`]\s*,/i;
const styleSetPropertyColorLiteral =
  /\.style\.setProperty\s*\([^;]*?(?:#[\da-fA-F]{3,8}\b|\b(?:rgba?|hsla?)\()/;

for (const file of walk(join(root, "src"), [".ts", ".tsx"])) {
  const rel = relative(root, file);
  const source = stripComments(readFileSync(file, "utf8"), true);
  const lines = source.split("\n");
  lines.forEach((line, index) => {
    if (
      styleColorAssignment.test(line) ||
      styleSetPropertyColorProperty.test(line) ||
      styleSetPropertyColorLiteral.test(line)
    ) {
      errors.push(`${rel}:${index + 1}: 禁止在 TypeScript 中直接赋值颜色`);
    }
  });
}

if (errors.length > 0) {
  for (const error of errors) {
    console.error(`style check: ${error}`);
  }
  process.exit(1);
}

console.log("style check: ok");
