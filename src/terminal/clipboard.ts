/**
 * Clipboard helpers for terminal copy/paste.
 *
 * Only the async Clipboard API is used (design §8.2). Failures are reported
 * with a concise toast and never thrown into xterm; there is intentionally no
 * `document.execCommand` fallback.
 */

import { showToast, type ToastKind } from "../lib/dom";
import { analyzePaste, type PasteRisk } from "./paste-guard";

export interface ClipboardLike {
  writeText(text: string): Promise<void>;
  readText(): Promise<string>;
}

export type ClipboardNotifier = (
  kind: ToastKind,
  title: string,
  detail?: string,
) => void;

export interface ClipboardDeps {
  /** Injected in tests; defaults to `navigator.clipboard`. */
  clipboard?: ClipboardLike | null;
  notify?: ClipboardNotifier;
  /** Analyze pasted text and ask before sending risky content. */
  guardPaste?: boolean;
  confirmPaste?: (risk: PasteRisk) => Promise<boolean>;
}

function resolveClipboard(deps: ClipboardDeps): ClipboardLike | null {
  if (Object.prototype.hasOwnProperty.call(deps, "clipboard")) {
    return deps.clipboard ?? null;
  }
  return globalThis.navigator?.clipboard ?? null;
}

function failureDetail(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return "无法访问系统剪贴板";
}

function report(
  deps: ClipboardDeps,
  title: string,
  error: unknown,
): void {
  const notify = deps.notify ?? showToast;
  notify("error", title, failureDetail(error));
}

/**
 * Copies the terminal's current selection. Returns `false` when nothing was
 * selected or the clipboard rejected the write.
 */
export async function copyTerminalSelection(
  terminal: { getSelection(): string },
  deps: ClipboardDeps = {},
): Promise<boolean> {
  const text = terminal.getSelection();
  if (!text) {
    return false;
  }

  const clipboard = resolveClipboard(deps);
  if (!clipboard) {
    report(deps, "复制失败", new Error("当前环境不支持剪贴板 API"));
    return false;
  }

  try {
    await clipboard.writeText(text);
    return true;
  } catch (error) {
    report(deps, "复制失败", error);
    return false;
  }
}

/**
 * Sends already-read text through xterm after the optional risk guard.
 *
 * Native paste events and the configured shortcut share this path so both are
 * protected identically. The guard never changes the text.
 */
export async function pasteTerminalText(
  terminal: { paste(text: string): void },
  text: string,
  deps: ClipboardDeps = {},
): Promise<boolean> {
  if (!text) {
    return false;
  }
  if (deps.guardPaste) {
    const risk = analyzePaste(text);
    if (risk) {
      if (!deps.confirmPaste) {
        return false;
      }
      if (!(await deps.confirmPaste(risk))) {
        return false;
      }
    }
  }
  terminal.paste(text);
  return true;
}

/**
 * Reads the clipboard and feeds it through xterm's `paste`, which in turn
 * reaches the controller via `onData`. Returns `false` for empty content, a
 * rejected read, or a cancelled risk confirmation.
 */
export async function pasteTerminalClipboard(
  terminal: { paste(text: string): void },
  deps: ClipboardDeps = {},
): Promise<boolean> {
  const clipboard = resolveClipboard(deps);
  if (!clipboard) {
    report(deps, "粘贴失败", new Error("当前环境不支持剪贴板 API"));
    return false;
  }

  try {
    const text = await clipboard.readText();
    return await pasteTerminalText(terminal, text, deps);
  } catch (error) {
    report(deps, "粘贴失败", error);
    return false;
  }
}
