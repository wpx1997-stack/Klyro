import type { ITerminalOptions } from "@xterm/xterm";
import type { AppSettings } from "../ipc/types";

/**
 * Maps the persisted terminal settings onto xterm options.
 *
 * `allowProposedApi` is required by the Unicode11 addon. Theme is applied
 * separately from the computed CSS tokens (see `terminal-theme.ts`).
 */
export function terminalOptions(settings: AppSettings): ITerminalOptions {
  return {
    fontFamily: settings.terminalFont,
    fontSize: settings.terminalFontSize,
    lineHeight: settings.terminalLineHeight,
    cursorStyle: settings.terminalCursor,
    cursorBlink: settings.terminalCursorBlink,
    scrollback: settings.scrollback,
    allowProposedApi: true,
  };
}
