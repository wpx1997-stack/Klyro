/**
 * Pure comparison for the terminal subset of `AppSettings`.
 *
 * `main.ts` subscribes to the app store, which also ticks on search/filter and
 * appearance changes. Applying terminal settings only when one of these fields
 * actually changed keeps xterm from refitting on unrelated updates.
 */

import type { AppSettings } from "../ipc/types";

export type TerminalSettings = Pick<
  AppSettings,
  | "terminalFont"
  | "terminalFontSize"
  | "terminalLineHeight"
  | "terminalCursor"
  | "terminalCursorBlink"
  | "scrollback"
  | "confirmRiskyPaste"
  | "shortcuts"
>;

function shortcutMapsEqual(
  a: Record<string, string>,
  b: Record<string, string>,
): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  return (
    aKeys.length === bKeys.length &&
    aKeys.every((key) => a[key] === b[key])
  );
}

/** True when both snapshots exist and every terminal option matches. */
export function terminalSettingsEqual(
  previous: AppSettings | null | undefined,
  next: AppSettings | null | undefined,
): boolean {
  if (!previous || !next) {
    return previous === next;
  }
  return (
    previous.terminalFont === next.terminalFont &&
    previous.terminalFontSize === next.terminalFontSize &&
    previous.terminalLineHeight === next.terminalLineHeight &&
    previous.terminalCursor === next.terminalCursor &&
    previous.terminalCursorBlink === next.terminalCursorBlink &&
    previous.scrollback === next.scrollback &&
    previous.confirmRiskyPaste === next.confirmRiskyPaste &&
    shortcutMapsEqual(previous.shortcuts, next.shortcuts)
  );
}

/** Whether a loaded settings snapshot differs from the last applied one. */
export function needsTerminalSettingsUpdate(
  previous: AppSettings | null | undefined,
  next: AppSettings | null | undefined,
): boolean {
  return next !== null && next !== undefined && !terminalSettingsEqual(previous, next);
}
