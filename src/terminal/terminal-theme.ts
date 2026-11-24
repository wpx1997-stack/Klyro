import type { ITheme } from "@xterm/xterm";

/**
 * Builds an xterm theme from the semantic terminal tokens.
 *
 * xterm cannot consume CSS variables directly, so the computed values are read
 * from `root` (`<html>` by default). The ANSI 16 palette is fixed per light /
 * dark theme; only cursor, selection and link tokens follow the accent, which
 * keeps syntax highlighters and `ls`/`vim` colors stable across accents.
 *
 * Missing terminal tokens fall back to the equivalent semantic app tokens.
 * xterm's own defaults remain in place when no sensible token exists.
 */

type AnsiKey = keyof Pick<
  ITheme,
  | "black"
  | "red"
  | "green"
  | "yellow"
  | "blue"
  | "magenta"
  | "cyan"
  | "white"
  | "brightBlack"
  | "brightRed"
  | "brightGreen"
  | "brightYellow"
  | "brightBlue"
  | "brightMagenta"
  | "brightCyan"
  | "brightWhite"
>;

const ANSI_TOKENS: ReadonlyArray<readonly [AnsiKey, string]> = [
  ["black", "--qs-term-black"],
  ["red", "--qs-term-red"],
  ["green", "--qs-term-green"],
  ["yellow", "--qs-term-yellow"],
  ["blue", "--qs-term-blue"],
  ["magenta", "--qs-term-magenta"],
  ["cyan", "--qs-term-cyan"],
  ["white", "--qs-term-white"],
  ["brightBlack", "--qs-term-bright-black"],
  ["brightRed", "--qs-term-bright-red"],
  ["brightGreen", "--qs-term-bright-green"],
  ["brightYellow", "--qs-term-bright-yellow"],
  ["brightBlue", "--qs-term-bright-blue"],
  ["brightMagenta", "--qs-term-bright-magenta"],
  ["brightCyan", "--qs-term-bright-cyan"],
  ["brightWhite", "--qs-term-bright-white"],
];

/** Reads computed custom properties for `root`. */
function computedStyleFor(root: HTMLElement): CSSStyleDeclaration {
  const view = root.ownerDocument.defaultView;
  return view ? view.getComputedStyle(root) : getComputedStyle(root);
}

/**
 * Converts a hex / rgb color into an `rgba()` string. Returns `undefined` for
 * colors this small helper cannot parse (for example `color-mix()`), leaving
 * the selection background to xterm's default.
 */
function withAlpha(color: string, alpha: number): string | undefined {
  const value = color.trim();

  const hex = /^#([\da-f]{3}|[\da-f]{6})$/i.exec(value);
  if (hex) {
    const digits = hex[1];
    const full =
      digits.length === 3
        ? digits
            .split("")
            .map((digit) => digit + digit)
            .join("")
        : digits;
    const red = Number.parseInt(full.slice(0, 2), 16);
    const green = Number.parseInt(full.slice(2, 4), 16);
    const blue = Number.parseInt(full.slice(4, 6), 16);
    return `rgba(${red}, ${green}, ${blue}, ${alpha})`;
  }

  const rgb = /^rgba?\(\s*(\d+)\s*[, ]\s*(\d+)\s*[, ]\s*(\d+)/i.exec(value);
  if (rgb) {
    return `rgba(${rgb[1]}, ${rgb[2]}, ${rgb[3]}, ${alpha})`;
  }

  return undefined;
}

export function buildTerminalTheme(root: HTMLElement = document.documentElement): ITheme {
  const styles = computedStyleFor(root);
  const read = (token: string): string => styles.getPropertyValue(token).trim();

  const background = read("--qs-term-bg") || read("--qs-color-bg");
  const foreground = read("--qs-term-fg") || read("--qs-color-text");
  const cursor = read("--qs-term-cursor") || read("--qs-color-accent");
  const selection = read("--qs-term-selection") || withAlpha(cursor, 0.3);

  const theme: ITheme = {
    background: background || undefined,
    foreground: foreground || undefined,
    cursor: cursor || undefined,
    selectionBackground: selection || undefined,
    selectionInactiveBackground: selection || undefined,
  };

  for (const [key, token] of ANSI_TOKENS) {
    const value = read(token);
    if (value) {
      theme[key] = value;
    }
  }

  return theme;
}

/**
 * Reads the accent-derived link color for owned terminal UI.
 *
 * xterm 6's `ITheme` has no link slot, so this accessor is the single hook for
 * Task 7's search/hyperlink chrome. Returns an empty string when neither the
 * terminal link token nor the accent token is available.
 */
export function readTerminalLinkColor(root: HTMLElement = document.documentElement): string {
  const styles = computedStyleFor(root);
  return (
    styles.getPropertyValue("--qs-term-link").trim() ||
    styles.getPropertyValue("--qs-color-accent").trim()
  );
}
