import { describe, expect, it } from "vitest";
import { parseCssRgb, searchDecorations } from "./search-colors";

describe("parseCssRgb", () => {
  it("parses rgb/rgba computed colors", () => {
    expect(parseCssRgb("rgb(79, 140, 255)")).toEqual({
      r: 79,
      g: 140,
      b: 255,
    });
    expect(parseCssRgb("rgba(79, 140, 255, 0.5)")).toEqual({
      r: 79,
      g: 140,
      b: 255,
    });
  });

  it("clamps channels and rejects unsupported formats", () => {
    expect(parseCssRgb("rgb(300, 15, 42)")).toEqual({
      r: 255,
      g: 15,
      b: 42,
    });
    expect(parseCssRgb("color(srgb 1 0 0)")).toBeNull();
    expect(parseCssRgb("var(--qs-color-accent)")).toBeNull();
  });
});

describe("searchDecorations", () => {
  it("builds opaque #rrggbb backgrounds accepted by xterm", () => {
    const decorations = searchDecorations(
      { r: 79, g: 140, b: 255 },
      { r: 11, g: 15, b: 20 },
    );
    expect(decorations).toEqual({
      matchBackground: "#192843",
      matchBorder: "#4f8cff",
      matchOverviewRuler: "#4f8cff",
      activeMatchBackground: "#233b66",
      activeMatchBorder: "#4f8cff",
      activeMatchColorOverviewRuler: "#4f8cff",
    });
    expect(decorations.matchBackground).toMatch(/^#[\da-f]{6}$/);
    expect(decorations.activeMatchBackground).toMatch(/^#[\da-f]{6}$/);
  });

  it("returns no decorations when a token cannot be resolved", () => {
    expect(searchDecorations(null, { r: 0, g: 0, b: 0 })).toEqual({});
    expect(searchDecorations({ r: 79, g: 140, b: 255 }, null)).toEqual({});
  });
});
