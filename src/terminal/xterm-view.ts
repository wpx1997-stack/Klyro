import { Terminal, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebglAddon } from "@xterm/addon-webgl";
// Vendor exception (design §9.1): xterm ships its own structural CSS.
import "@xterm/xterm/css/xterm.css";
import type { AppSettings } from "../ipc/types";
import { buildTerminalTheme } from "./terminal-theme";
import { terminalOptions } from "./xterm-options";

export interface TerminalView {
  readonly terminal: Terminal;
  readonly searchAddon: SearchAddon;
  /** Writes raw PTY bytes from the Tauri binary channel. */
  write(data: ArrayBuffer): void;
  /** Re-measures the container. No-op while the host is not laid out yet. */
  fit(): void;
  focus(): void;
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
      terminal.write(new Uint8Array(data));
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
    dispose(): void {
      terminal.dispose();
      webglAddon = null;
    },
    setSettings(next: AppSettings): void {
      terminal.options = terminalOptions(next);
    },
    setTheme(theme: ITheme = buildTerminalTheme()): void {
      terminal.options.theme = theme;
    },
  };

  view.fit();
  return view;
}
