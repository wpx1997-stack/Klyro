import { Terminal, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebglAddon } from "@xterm/addon-webgl";
// xterm's structural CSS is imported by `styles/index.css` into the vendor
// layer so semantic app styles can override it (see the layer order there).
import type { AppSettings } from "../ipc/types";
import {
  copyTerminalSelection,
  pasteTerminalClipboard,
  pasteTerminalText,
} from "./clipboard";
import { confirmPasteRisk } from "./paste-dialog";
import { PasteGate } from "./paste-gate";
import { openTerminalContextMenu } from "./context-menu";
import type { MenuHandle } from "../components/menu";
import {
  createTerminalSearch,
  type SearchDecorationOptions,
} from "./search";
import {
  chordFromEvent,
  formatChord,
  resolveShortcuts,
} from "../shortcuts/keymap";
import { parseCssRgb, searchDecorations, type Rgb } from "./search-colors";
import { buildTerminalTheme } from "./terminal-theme";
import { terminalOptions } from "./xterm-options";
import { preserveClearScreen } from "./scrollback-clear";

/** Resolves a semantic color probe class to concrete RGB channels. */
function tokenColor(className: string): Rgb | null {
  const probe = document.createElement("span");
  probe.className = className;
  probe.hidden = true;
  document.body.append(probe);
  const value = getComputedStyle(probe).color;
  probe.remove();
  return parseCssRgb(value);
}

function searchDecorationOptions(): SearchDecorationOptions {
  return searchDecorations(
    tokenColor("qs-token-color-accent"),
    tokenColor("qs-token-color-term-bg"),
  );
}

export interface TerminalView {
  readonly terminal: Terminal;
  readonly searchAddon: SearchAddon;
  /** Writes raw PTY bytes from the Tauri binary channel. */
  write(data: ArrayBuffer): void;
  /** Re-measures the container. No-op while the host is not laid out yet. */
  fit(): void;
  focus(): void;
  /** Clears the viewport and scrollback locally; nothing is sent to the PTY. */
  clear(): void;
  dispose(): void;
  /**
   * Applies font, size, line-height, cursor and scrollback changes.
   * Font-size/line-height changes require the caller to `fit()` afterwards.
   */
  setSettings(settings: AppSettings): void;
  /** Applies a theme; defaults to rebuilding it from the current CSS tokens. */
  setTheme(theme?: ITheme): void;
}

/**
 * Number of rows that currently contain text. Only these need to be pushed
 * into scrollback before a clear; scrolling the whole blank screen would add
 * a large empty gap above the next application's output.
 */
function occupiedScreenRows(terminal: Terminal): number {
  const buffer = terminal.buffer.active;
  for (let row = terminal.rows - 1; row >= 0; row -= 1) {
    const line = buffer.getLine(buffer.baseY + row);
    if (line && line.translateToString(true).length > 0) {
      return row + 1;
    }
  }
  return 0;
}

/**
 * Creates the xterm instance for a terminal host.
 *
 * This module owns no IPC: the workspace/controller injects `onData` and
 * forwards resize events. The view is opened inside `container` immediately so
 * a hidden, pre-connect buffer can receive the first bytes (design §7.2.12).
 */
export function createTerminalView(
  container: HTMLElement,
  settings: AppSettings,
): TerminalView {
  let currentSettings = settings;
  let shortcuts = resolveShortcuts(settings.shortcuts);
  const clipboardGuard = {
    guardPaste: currentSettings.confirmRiskyPaste,
    confirmPaste: confirmPasteRisk,
  };
  const pasteGate = new PasteGate();
  const terminal = new Terminal({
    ...terminalOptions(settings),
    theme: buildTerminalTheme(),
  });

  const fitAddon = new FitAddon();
  const searchAddon = new SearchAddon();
  terminal.loadAddon(fitAddon);
  terminal.loadAddon(searchAddon);

  // Unicode11 requires `allowProposedApi: true` (set by `terminalOptions`).
  terminal.loadAddon(new Unicode11Addon());
  terminal.unicode.activeVersion = "11";

  terminal.open(container);

  // The search overlay is absolutely positioned inside the host, so showing it
  // never changes xterm's measured size or the PTY dimensions.
  const search = createTerminalSearch({
    host: container,
    addon: searchAddon,
    decorations: searchDecorationOptions,
    onClose: () => terminal.focus(),
    clearSelection: () => terminal.clearSelection(),
  });

  const clearTerminal = (): void => {
    terminal.clear();
    terminal.focus();
  };

  let contextMenu: MenuHandle | null = null;
  const shortcutHint = (chord: string | undefined): string | undefined =>
    chord ? formatChord(chord) : undefined;

  // WebView2 shows its own menu on the xterm textarea; replace it with the same
  // actions the keymap exposes. The search overlay keeps its native input menu.
  const onContextMenu = (event: MouseEvent): void => {
    if (search.containsTarget(event.target)) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    contextMenu?.close();
    const selection = terminal.getSelection();
    contextMenu = openTerminalContextMenu({
      x: event.clientX,
      y: event.clientY,
      hasSelection: selection !== "",
      hints: {
        copy: shortcutHint(shortcuts.copy),
        paste: shortcutHint(shortcuts.paste),
        search: shortcutHint(shortcuts.search),
      },
      onCopy: () => {
        void copyTerminalSelection(terminal);
      },
      onPaste: () => {
        pasteGate.run(() => pasteTerminalClipboard(terminal, clipboardGuard));
      },
      onPasteSelection: () => {
        const text = terminal.getSelection();
        if (text !== "") {
          pasteGate.run(() => pasteTerminalText(terminal, text, clipboardGuard));
        }
      },
      onSearch: () => search.open(),
      onClear: clearTerminal,
      onClose: () => {
        contextMenu = null;
        terminal.focus();
      },
    });
  };
  container.addEventListener("contextmenu", onContextMenu, true);

  const onKeyDown = (event: KeyboardEvent): void => {
    // The overlay's input/buttons keep their own typing and paste behavior.
    if (search.containsTarget(event.target)) {
      return;
    }
    const chord = chordFromEvent(event);
    if (chord !== null && chord === shortcuts.search) {
      event.preventDefault();
      event.stopPropagation();
      search.open();
      return;
    }
    if (chord !== null && chord === shortcuts.copy) {
      event.preventDefault();
      event.stopPropagation();
      void copyTerminalSelection(terminal);
      return;
    }
    if (chord !== null && chord === shortcuts.paste) {
      event.preventDefault();
      event.stopPropagation();
      pasteGate.run(() =>
        pasteTerminalClipboard(terminal, clipboardGuard),
      );
    }
  };
  // Capture phase: xterm listens on its hidden textarea and would otherwise
  // turn Ctrl+Shift+C/V into control bytes.
  container.addEventListener("keydown", onKeyDown, true);

  // WebView2 can paste through the native context menu / Shift+Insert without
  // the configured shortcut. Guard that path too; the search overlay keeps its
  // normal input paste behavior.
  const onPaste = (event: ClipboardEvent): void => {
    if (search.containsTarget(event.target)) {
      return;
    }
    const target = event.target;
    if (!(target instanceof Element) || target.closest(".xterm") === null) {
      return;
    }
    const text = event.clipboardData?.getData("text/plain") ?? "";
    if (text === "") {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    pasteGate.run(() => pasteTerminalText(terminal, text, clipboardGuard));
  };
  container.addEventListener("paste", onPaste, true);

  let resizeObserver: ResizeObserver | null = null;
  let clearCarry: Uint8Array = new Uint8Array(0);

  // WebGL is an optional accelerator: drivers, remote sessions and some
  // WebView2 configurations can fail to create a context. Any failure keeps
  // xterm's built-in renderer; context loss disposes the addon at runtime.
  let webglAddon: WebglAddon | null = null;
  let pendingAddon: WebglAddon | null = null;
  try {
    pendingAddon = new WebglAddon();
    pendingAddon.onContextLoss(() => {
      pendingAddon?.dispose();
      if (webglAddon === pendingAddon) {
        webglAddon = null;
      }
    });
    terminal.loadAddon(pendingAddon);
    webglAddon = pendingAddon;
  } catch {
    pendingAddon?.dispose();
    webglAddon = null;
  }

  const view: TerminalView = {
    terminal,
    searchAddon,
    write(data: ArrayBuffer): void {
      const bytes = new Uint8Array(data);
      const filtered = preserveClearScreen(
        bytes,
        terminal.rows,
        clearCarry,
        occupiedScreenRows(terminal),
      );
      clearCarry = filtered.carry;
      if (filtered.data.length > 0) {
        terminal.write(filtered.data);
      }
    },
    fit(): void {
      if (container.clientWidth === 0 || container.clientHeight === 0) {
        return;
      }
      try {
        fitAddon.fit();
      } catch {
        // The host can be detached or mid-resize; the next fit retries.
      }
    },
    focus(): void {
      terminal.focus();
    },
    clear(): void {
      clearTerminal();
    },
    dispose(): void {
      resizeObserver?.disconnect();
      resizeObserver = null;
      contextMenu?.close();
      contextMenu = null;
      container.removeEventListener("contextmenu", onContextMenu, true);
      container.removeEventListener("keydown", onKeyDown, true);
      container.removeEventListener("paste", onPaste, true);
      search.dispose();
      terminal.dispose();
      webglAddon = null;
    },
    setSettings(next: AppSettings): void {
      currentSettings = next;
      shortcuts = resolveShortcuts(next.shortcuts);
      clipboardGuard.guardPaste = next.confirmRiskyPaste;
      terminal.options = terminalOptions(next);
    },
    setTheme(theme: ITheme = buildTerminalTheme()): void {
      terminal.options.theme = theme;
    },
  };

  // `fit()` is a no-op for hidden/zero-size panes, so the observer cannot feed
  // a 0×0 PTY size back to the backend. `term.onResize` remains the only
  // source for the controller's `terminal_resize` calls.
  if (typeof ResizeObserver === "function") {
    resizeObserver = new ResizeObserver(() => view.fit());
    resizeObserver.observe(container);
  }

  view.fit();
  return view;
}
