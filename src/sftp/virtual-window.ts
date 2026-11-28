/**
 * Fixed-row windowing for the SFTP listing.
 *
 * The list keeps a single scroll container and renders only the rows that
 * intersect the viewport plus an overscan band on both sides. The math is
 * pure and deterministic so jsdom tests exercise the same code path the
 * browser uses (`clientHeight` is 0 there; the panel supplies a fallback).
 */

/** CSS row height; `.qs-sftp-row` pins the same value. */
export const SFTP_ROW_HEIGHT = 23;

/** Extra rows rendered above and below the viewport. */
export const SFTP_OVERSCAN = 8;

export interface RowWindow {
  /** First rendered index (inclusive). */
  start: number;
  /** Last rendered index (exclusive). */
  end: number;
}

/**
 * Rows `[start, end)` to render for a scroll position, clamped so the window
 * never leaves the list. `scrollTop` is clamped to the real maximum, which
 * keeps the last row reachable even when callers pass an out-of-range value.
 */
export function rowWindow(
  scrollTop: number,
  viewport: number,
  count: number,
  rowHeight: number = SFTP_ROW_HEIGHT,
  overscan: number = SFTP_OVERSCAN,
): RowWindow {
  if (count <= 0) {
    return { start: 0, end: 0 };
  }
  const height = rowHeight > 0 ? rowHeight : SFTP_ROW_HEIGHT;
  const view = Number.isFinite(viewport) && viewport > 0 ? viewport : 0;
  const maxScroll = Math.max(0, count * height - view);
  const top = Number.isFinite(scrollTop)
    ? Math.min(Math.max(scrollTop, 0), maxScroll)
    : 0;

  const first = Math.floor(top / height);
  const visible = Math.ceil(view / height);
  const start = Math.max(0, Math.min(count, first - overscan));
  const end = Math.min(count, first + visible + overscan);
  return { start, end: Math.max(start, end) };
}
