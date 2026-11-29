/**
 * QuickShell application shell (topbar + workspace tab bar) and boot-error
 * screen.
 *
 * The session-manager body (sidebar + main) is provided by
 * `src/views/session-manager.ts`; the dynamic tab bar/workspace/status bar is
 * provided by `src/workspace/workspace.ts`. `main.ts` assembles them. Actions
 * that land in later milestones surface a "将在下一步接入" toast.
 */

import brandIconUrl from "./assets/quickshell-icon.svg";
import { el, icon, showToast } from "./lib/dom";
import { formatChord } from "./shortcuts/keymap";
import type { AppStore } from "./store/app-store";
import { openSettingsDialog } from "./views/settings-dialog";
import { HOME_TAB_ID, type WorkspaceStore } from "./workspace/store";
import type { WorkspaceView } from "./workspace/workspace";

export interface ShellOptions {
  topbarActions?: HTMLElement[];
  /** Opens the command palette; falls back to the M4 placeholder toast. */
  onOpenPalette?: () => void;
}

/** Builds the topbar: brand, search trigger, extra actions and settings. */
function buildTopbar(
  store: AppStore,
  options: ShellOptions = {},
): HTMLElement {
  const brandMark = el("img", "qs-brand-mark");
  brandMark.src = brandIconUrl;
  brandMark.alt = "";
  brandMark.setAttribute("aria-hidden", "true");
  const brand = el("div", "qs-brand", [
    brandMark,
    el("div", "qs-brand-name", [
      "QuickShell",
      el("span", "qs-brand-badge", [`v${__APP_VERSION__}`]),
    ]),
  ]);

  const commandTrigger = el("button", "qs-command-trigger", [
    icon("i-search"),
    el("span", "qs-command-label", ["搜索会话、命令…"]),
    el("span", "qs-kbd", [formatChord("Mod+K")]),
  ]);
  commandTrigger.type = "button";
  commandTrigger.addEventListener("click", () => {
    if (options.onOpenPalette) {
      options.onOpenPalette();
      return;
    }
    showToast("info", "命令面板", "将在 M4 接入");
  });

  const settingsButton = el("button", "qs-icon-btn", [icon("i-settings")]);
  settingsButton.type = "button";
  settingsButton.setAttribute("aria-label", "设置");
  settingsButton.addEventListener("click", () => openSettingsDialog(store));

  const actions = el("div", "qs-topbar-actions", [
    ...(options.topbarActions ?? []),
    settingsButton,
  ]);

  return el("header", "qs-topbar", [el("div", "qs-topbar-inner", [brand, commandTrigger, actions])]);
}

/** Renders the QuickShell shell (topbar + workspace + provided home body). */
export function renderShell(
  root: HTMLElement,
  home: HTMLElement,
  workspaceView: WorkspaceView,
  appStore: AppStore,
  workspaceStore: WorkspaceStore,
  options: ShellOptions = {},
): void {
  // Keep the session-manager DOM mounted at all times; switching tabs only
  // hides it so search/filter state and focus survive.
  const syncHome = (): void => {
    home.hidden = workspaceStore.snapshot().activeTabId !== HOME_TAB_ID;
  };
  workspaceStore.subscribe(syncHome);
  syncHome();

  root.replaceChildren(
    buildTopbar(appStore, options),
    workspaceView.element,
    home,
  );
}

/** Renders a fatal boot error into `root`. */
export function renderBootError(root: HTMLElement, message: string): void {
  root.replaceChildren(
    el("div", "qs-boot-error", [
      el("div", "qs-boot-error-icon", [icon("i-alert-circle")]),
      el("div", "qs-boot-error-title", ["QuickShell 启动失败"]),
      el("div", "qs-boot-error-message", [message]),
    ]),
  );
}
