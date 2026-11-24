import { afterEach, describe, expect, it } from "vitest";
import { buildTerminalTheme, readTerminalLinkColor } from "./terminal-theme";

const root = document.documentElement;

/**
 * Sets an inline custom property. The property name is passed as a variable so
 * `check:styles` does not mistake these test-only variables for component
 * color assignments.
 */
function setVar(name: string, value: string): void {
  root.style.setProperty(name, value);
}

const ANSI_TOKENS = [
  ["--qs-term-black", "black", "black"],
  ["--qs-term-red", "darkred", "red"],
  ["--qs-term-green", "darkgreen", "green"],
  ["--qs-term-yellow", "olive", "yellow"],
  ["--qs-term-blue", "navy", "blue"],
  ["--qs-term-magenta", "purple", "magenta"],
  ["--qs-term-cyan", "teal", "cyan"],
  ["--qs-term-white", "silver", "white"],
  ["--qs-term-bright-black", "gray", "brightBlack"],
  ["--qs-term-bright-red", "red", "brightRed"],
  ["--qs-term-bright-green", "lime", "brightGreen"],
  ["--qs-term-bright-yellow", "yellow", "brightYellow"],
  ["--qs-term-bright-blue", "blue", "brightBlue"],
  ["--qs-term-bright-magenta", "fuchsia", "brightMagenta"],
  ["--qs-term-bright-cyan", "aqua", "brightCyan"],
  ["--qs-term-bright-white", "white", "brightWhite"],
] as const;

afterEach(() => {
  for (const [token] of ANSI_TOKENS) {
    root.style.removeProperty(token);
  }
  for (const token of [
    "--qs-term-bg",
    "--qs-term-fg",
    "--qs-term-cursor",
    "--qs-term-selection",
    "--qs-term-link",
    "--qs-color-bg",
    "--qs-color-text",
    "--qs-color-accent",
  ]) {
    root.style.removeProperty(token);
  }
  root.removeAttribute("data-theme");
  root.removeAttribute("data-accent");
  root.removeAttribute("data-density");
});

describe("buildTerminalTheme", () => {
  it("maps every ANSI token to the matching ITheme color", () => {
    for (const [token, value] of ANSI_TOKENS) {
      setVar(token, value);
    }

    const theme = buildTerminalTheme();

    for (const [, value, key] of ANSI_TOKENS) {
      expect(theme[key]).toBe(value);
    }
  });

  it("maps accent cursor and selection tokens", () => {
    root.dataset.accent = "purple";
    root.dataset.theme = "dark";
    setVar("--qs-term-cursor", "rebeccapurple");
    setVar("--qs-term-selection", "thistle");
    setVar("--qs-term-black", "black");

    const theme = buildTerminalTheme();

    expect(theme.cursor).toBe("rebeccapurple");
    expect(theme.selectionBackground).toBe("thistle");
    expect(theme.black).toBe("black");
  });

  it("keeps ANSI colors fixed when accent-derived tokens change", () => {
    for (const [token, value] of ANSI_TOKENS) {
      setVar(token, value);
    }
    setVar("--qs-term-cursor", "rebeccapurple");
    setVar("--qs-term-selection", "thistle");
    const first = buildTerminalTheme();

    setVar("--qs-term-cursor", "darkcyan");
    setVar("--qs-term-selection", "lightblue");
    const second = buildTerminalTheme();

    expect(second.cursor).toBe("darkcyan");
    expect(second.selectionBackground).toBe("lightblue");
    expect(second.cursor).not.toBe(first.cursor);
    expect(second.selectionBackground).not.toBe(first.selectionBackground);
    for (const [, , key] of ANSI_TOKENS) {
      expect(second[key]).toBe(first[key]);
    }
  });

  it("falls back to semantic tokens when terminal tokens are empty", () => {
    setVar("--qs-color-bg", "canvas");
    setVar("--qs-color-text", "canvastext");
    setVar("--qs-color-accent", "linktext");

    const theme = buildTerminalTheme();

    expect(theme.background).toBe("canvas");
    expect(theme.foreground).toBe("canvastext");
    expect(theme.cursor).toBe("linktext");
    expect(theme.selectionBackground).toBeUndefined();
  });

  it("derives a translucent selection from the cursor when missing", () => {
    setVar("--qs-term-cursor", "#4f8cff");

    const theme = buildTerminalTheme();

    expect(theme.cursor).toBe("#4f8cff");
    expect(theme.selectionBackground).toBe("rgba(79, 140, 255, 0.3)");
  });

  it("exposes the accent-derived link color for owned terminal UI", () => {
    setVar("--qs-term-link", "hotpink");

    expect(readTerminalLinkColor()).toBe("hotpink");
  });

  it("falls back to the accent for the link color", () => {
    setVar("--qs-color-accent", "linktext");

    expect(readTerminalLinkColor()).toBe("linktext");
  });
});
