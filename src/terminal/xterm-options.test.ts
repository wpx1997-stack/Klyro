import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "../lib/settings-draft";
import { terminalOptions } from "./xterm-options";

describe("terminalOptions", () => {
  it("maps terminal settings to xterm options", () => {
    const options = terminalOptions({
      ...DEFAULT_SETTINGS,
      terminalFont: "Test Mono, monospace",
      terminalFontSize: 18,
      terminalLineHeight: 1.6,
      terminalCursor: "bar",
      terminalCursorBlink: false,
      scrollback: 20000,
    });

    expect(options.fontFamily).toBe("Test Mono, monospace");
    expect(options.fontSize).toBe(18);
    expect(options.lineHeight).toBe(1.6);
    expect(options.cursorStyle).toBe("bar");
    expect(options.cursorBlink).toBe(false);
    expect(options.scrollback).toBe(20000);
    expect(options.allowProposedApi).toBe(true);
  });

  it("uses the defaults unchanged", () => {
    const options = terminalOptions(DEFAULT_SETTINGS);

    expect(options.fontFamily).toBe(DEFAULT_SETTINGS.terminalFont);
    expect(options.fontSize).toBe(DEFAULT_SETTINGS.terminalFontSize);
    expect(options.lineHeight).toBe(DEFAULT_SETTINGS.terminalLineHeight);
    expect(options.cursorStyle).toBe(DEFAULT_SETTINGS.terminalCursor);
    expect(options.cursorBlink).toBe(DEFAULT_SETTINGS.terminalCursorBlink);
    expect(options.scrollback).toBe(DEFAULT_SETTINGS.scrollback);
  });
});
