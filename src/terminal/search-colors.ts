/**
 * Search decoration colors for xterm.
 *
 * xterm's decoration renderer only accepts opaque `#RRGGBB` backgrounds for
 * match cells (translucent or color-mix values throw while rendering). We
 * therefore blend the accent with the terminal background ourselves and emit
 * solid hex colors. Borders/ruler colors are also opaque hex.
 */

import type { SearchDecorationOptions } from "./search";

export interface Rgb {
  r: number;
  g: number;
  b: number;
}

/** Parses a browser-computed `rgb()` / `rgba()` color string. */
export function parseCssRgb(value: string): Rgb | null {
  const match = value.match(
    /rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})/i,
  );
  if (!match) {
    return null;
  }
  const clamp = (channel: string): number =>
    Math.min(255, Math.max(0, Number(channel)));
  return {
    r: clamp(match[1]),
    g: clamp(match[2]),
    b: clamp(match[3]),
  };
}

function mix(base: Rgb, accent: Rgb, ratio: number): Rgb {
  const channel = (from: number, to: number): number =>
    Math.round(from + (to - from) * ratio);
  return {
    r: channel(base.r, accent.r),
    g: channel(base.g, accent.g),
    b: channel(base.b, accent.b),
  };
}

function toHex({ r, g, b }: Rgb): string {
  return `#${[r, g, b]
    .map((channel) => channel.toString(16).padStart(2, "0"))
    .join("")}`;
}

/**
 * Returns solid match colors, or `{}` when the theme colors cannot be read
 * (the count still works, but no highlight is drawn).
 */
export function searchDecorations(
  accent: Rgb | null,
  background: Rgb | null,
): SearchDecorationOptions {
  if (!accent || !background) {
    return {};
  }
  const accentHex = toHex(accent);
  return {
    matchBackground: toHex(mix(background, accent, 0.2)),
    matchBorder: accentHex,
    matchOverviewRuler: accentHex,
    activeMatchBackground: toHex(mix(background, accent, 0.35)),
    activeMatchBorder: accentHex,
    activeMatchColorOverviewRuler: accentHex,
  };
}
