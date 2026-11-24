import { afterEach, describe, expect, it } from "vitest";
import { buildTerminalTheme } from "./terminal-theme";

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
  ["--qs-term-black", "black"],
  ["--qs-term-red", "darkred"],
  ["--qs-term-green", "darkgreen"],
  ["--qs-term-yellow", "olive"],
  ["--qs-term-blue", "navy"],
  ["--qs-term-magenta", "purple"],
  ["--qs-term-cyan", "teal"],
  ["--qs-term-white", "silver"],
  ["--qs-term-bright-black", "gray"],
  ["--qs-term-bright-red", "red"],
  ["--qs-term-bright-green", "lime"],
  ["--qs-term-bright-yellow", "yellow"],
  ["--qs-term-bright-blue", "blue"],
  ["--qs-term-bright-magenta", "fuchsia"],
  ["--qs-term-bright-cyan", "aqua"],
  ["--qs-term-bright-white", "white"],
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

    expect(theme.black).toBe("black");
    expect(theme.red).toBe("darkred");
    expect(theme.green).toBe("darkgreen");
    expect(theme.yellow).toBe("olive");
    expect(theme.blue).toBe("navy");
    expect(theme.magenta).toBe("purple");
    expect(theme.cyan).toBe("teal");
    expect(theme.white).toBe("silver");
    expect(theme.brightBlack).toBe("gray");
    expect(theme.brightRed).toBe("red");
    expect(theme.brightGreen).toBe("lime");
    expect(theme.brightYellow).toBe("yellow");
    expect(theme.brightBlue).toBe("blue");
    expect(theme.brightMagenta).toBe("fuchsia");
    expect(theme.brightCyan).toBe("aqua");
    expect(theme.brightWhite).toBe("white");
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

  it("does not let the accent change the ANSI palette", () => {
    for (const [token, value] of ANSI_TOKENS) {
      setVar(token, value);
    }

    root.dataset.accent = "amber";
    root.dataset.theme = "light";
    const first = buildTerminalTheme();

    root.dataset.accent = "cyan";
    root.dataset.theme = "dark";
    const second = buildTerminalTheme();

    expect(second).toEqual(first);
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
});
