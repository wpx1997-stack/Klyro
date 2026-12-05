import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { renderBootError, renderShell } from "./app";
import { buildAppCommands } from "./commands/app-commands";
import { CommandPalette } from "./commands/command-palette";
import { api } from "./ipc/commands";
import { toIpcError } from "./ipc/errors";
import { installGlobalErrorLogging } from "./lib/app-log";
import { showToast } from "./lib/dom";
import {
  applyAppearance,
  onAppearanceChanged,
  watchSystemTheme,
  type AppearanceSettings,
} from "./lib/theme";
import { installWindowCloseGuard } from "./lib/window-close";
import { PerfPopover } from "./monitor/perf-popover";
import { NetworkPopover } from "./network/network-popover";
import { syncWindowTheme } from "./lib/window-theme";
import { SessionLogDialog } from "./session-log/dialog";
import { openEditor } from "./sftp/editor";
import { SftpPanel } from "./sftp/panel";
import { TransferPopover } from "./sftp/transfer-popover";
import { TransferStore } from "./sftp/transfer-store";
import { openTransfersPanel } from "./snippets/popover-switch";
import type { QuickCommand } from "./snippets/quick-command";
import { sendSnippet } from "./snippets/send-snippet";
import { SnippetPopover } from "./snippets/snippet-popover";
import { SnippetStore } from "./snippets/snippet-store";
import { ShortcutManager } from "./shortcuts/manager";
import { nextTerminalTabId } from "./shortcuts/tab-cycle";
import { AppStore } from "./store/app-store";
import { needsTerminalSettingsUpdate } from "./terminal/settings-sync";
import { TerminalController } from "./terminal/terminal-session";
import { createTerminalView } from "./terminal/xterm-view";
import { HOME_TAB_ID, WorkspaceStore } from "./workspace/store";
import { SplitLogPane } from "./workspace/split-log";
import { promptSplitPath } from "./workspace/split-path-dialog";
import { createWorkspaceView } from "./workspace/workspace";
import { openSessionEditor } from "./views/session-editor";
import { renderSessionManager } from "./views/session-manager";
import { openSettingsDialog } from "./views/settings-dialog";

const DEFAULT_APPEARANCE: AppearanceSettings = {
  theme: "dark",
  accent: "blue",
  density: "compact",
};

async function boot(): Promise<void> {
  const root = document.getElementById("app");
  if (!root) {
    return;
  }

  const store = new AppStore();
  try {
    await store.loadAll();
    const snapshot = store.snapshot();

    // Apply the persisted appearance before rendering so the shell never
    // flashes with the wrong theme; fall back to dark defaults on first run.
    const appWindow = getCurrentWindow();
    const syncWindowChrome = (): void => {
      void syncWindowTheme(appWindow, document.documentElement, {
        setChromeColor: (color) =>
          invoke<void>("set_window_chrome_color", { color }),
      });
    };
    applyAppearance(snapshot.settings ?? DEFAULT_APPEARANCE);
    // The native title bar/border follows the OS by default; align both its
    // theme and its background with the resolved app header.
    syncWindowChrome();

    // Follow OS color-scheme changes while the persisted setting is `system`.
    // The settings dialog installs its own draft watcher during preview.
    void watchSystemTheme(
      () => store.snapshot().settings?.theme ?? "dark",
      () => {
        const settings = store.snapshot().settings;
        if (settings) {
          applyAppearance(settings);
        }
      },
    );

    const workspaceStore = new WorkspaceStore();
    let controller: TerminalController | null = null;
    const workspaceView = createWorkspaceView(workspaceStore, store, {
      onCloseTab: (tabId) => {
        void controller?.closeTab(tabId);
      },
      onCloseTabs: (tabIds) => {
        void controller?.closeTabs(tabIds);
      },
      onReconnectTab: (tabId) => {
        void controller?.reconnect(tabId);
      },
      onDuplicateTab: (tabId) => {
        const tab = workspaceStore.tabForId(tabId);
        const session = tab
          ? store.snapshot().sessions.find((item) => item.id === tab.sessionId)
          : undefined;
        if (session) {
          void controller?.openSession(session);
        }
      },
      onClearTab: (tabId) => {
        controller?.clearTerminal(tabId);
      },
      createSftpPanel: (tabId) => {
        let panel: SftpPanel;
        panel = new SftpPanel({
          api,
          transfer: new TransferStore(api),
          picker: {
            pickFiles: async () => {
              const { open } = await import("@tauri-apps/plugin-dialog");
              const selected = await open({
                title: "选择要上传的文件",
                multiple: true,
              });
              if (Array.isArray(selected)) {
                return selected;
              }
              return selected ? [selected] : [];
            },
            pickFolder: async () => {
              const { open } = await import("@tauri-apps/plugin-dialog");
              const selected = await open({
                title: "选择要上传的文件夹",
                directory: true,
                multiple: false,
                recursive: true,
              });
              return selected ? [selected] : [];
            },
          },
          downloadPicker: {
            saveFile: async (defaultName) => {
              const { save } = await import("@tauri-apps/plugin-dialog");
              return await save({
                title: "下载到…",
                defaultPath: defaultName,
              });
            },
            pickDirectory: async () => {
              const { open } = await import("@tauri-apps/plugin-dialog");
              const selected = await open({
                title: "选择下载文件夹",
                directory: true,
                multiple: false,
              });
              return selected ?? null;
            },
          },
          onCollapseChange: (collapsed) =>
            workspaceView.setSftpCollapsed(tabId, collapsed),
          onTogglePlacement: () =>
            workspaceView.setSftpPlacement(
              workspaceView.sftpPlacement === "left" ? "bottom" : "left",
            ),
          readClipboardFiles: () => api.readClipboardFiles(),
          onOpenLogSplit: (path, direction) => {
            void workspaceView.openSplitForTab(tabId, direction, path);
          },
          onOpenFile: (entry) => {
            void openEditor({
              api,
              terminalId: () => panel.terminalId,
              path: entry.path,
              onError: (message) =>
                showToast("error", "无法打开文件", message),
            });
          },
        });
        return panel;
      },
      createSplitPane: (callbacks) =>
        new SplitLogPane({
          api,
          onClose: callbacks.onClose,
          onError: callbacks.onError,
        }),
      promptSplitPath,
      onSplitError: (message) =>
        showToast("error", "分屏日志", message),
    });

    const transferPopover = new TransferPopover({
      storeForTab: (tabId) =>
        workspaceView.sftpPanelFor(tabId)?.transferStore ?? null,
      tabs: {
        activeTabId: () => workspaceStore.snapshot().activeTabId,
        titleFor: (tabId) => workspaceStore.tabForId(tabId)?.title ?? "",
        subscribe: (listener) => workspaceStore.subscribe(listener),
      },
      onError: (message) => showToast("error", "传输失败", message),
    });

    const networkPopover = new NetworkPopover({
      api,
      tabs: {
        activeSessionId: () => {
          const ws = workspaceStore.snapshot();
          if (ws.activeTabId === HOME_TAB_ID) {
            return null;
          }
          return workspaceStore.tabForId(ws.activeTabId)?.sessionId ?? null;
        },
        subscribe: (listener) => workspaceStore.subscribe(listener),
      },
      onError: (message) => showToast("error", "网络转发", message),
    });

    const perfPopover = new PerfPopover({
      api,
      tabs: {
        activeTarget: () => {
          const ws = workspaceStore.snapshot();
          if (ws.activeTabId === HOME_TAB_ID) {
            return null;
          }
          const tab = workspaceStore.tabForId(ws.activeTabId);
          if (!tab || !tab.terminalId || tab.status !== "connected") {
            return null;
          }
          const session = store
            .snapshot()
            .sessions.find((item) => item.id === tab.sessionId);
          return {
            terminalId: tab.terminalId,
            title: tab.title,
            host: session?.host ?? "",
          };
        },
        subscribe: (listener) => workspaceStore.subscribe(listener),
      },
    });

    const snippetStore = new SnippetStore(api);
    void snippetStore
      .load()
      .catch((error) =>
        showToast("warning", "快捷命令加载失败", toIpcError(error).message),
      );
    const send = (command: QuickCommand, execute: boolean): void => {
      sendSnippet({
        command,
        execute,
        workspace: {
          activeTabId: () => workspaceStore.snapshot().activeTabId,
          tabForId: (tabId) => workspaceStore.tabForId(tabId),
        },
        controller: () => controller,
        onUnavailable: () =>
          showToast("warning", "当前会话未连接", "连接成功后才能发送快捷命令"),
        onUsed: (id) => {
          void snippetStore.markUsed(id);
        },
      });
    };
    const snippetPopover = new SnippetPopover({
      store: snippetStore,
      actions: {
        insert: (snippet) => send(snippet, false),
        run: (snippet) => send(snippet, true),
      },
      onError: (message) => showToast("error", "快捷命令失败", message),
    });

    const openTransfers = (): void => {
      networkPopover.close(false);
      openTransfersPanel(snippetPopover, transferPopover);
    };

    const sessionLogDialog = new SessionLogDialog({
      api,
      tabs: {
        activeTab: () => {
          const ws = workspaceStore.snapshot();
          if (ws.activeTabId === HOME_TAB_ID) {
            return null;
          }
          const tab = workspaceStore.tabForId(ws.activeTabId);
          return tab
            ? {
                tabId: tab.id,
                sessionId: tab.sessionId,
                title: tab.title,
                status: tab.status,
                terminalId: tab.terminalId,
              }
            : null;
        },
        subscribe: (listener) => workspaceStore.subscribe(listener),
      },
      onLogIntent: (tabId, recording) =>
        workspaceStore.setLogIntent(tabId, recording),
      onError: (message) => showToast("error", "会话日志", message),
    });

    const commandPalette = new CommandPalette({
      getCommands: () => {
        const app = store.snapshot();
        const ws = workspaceStore.snapshot();
        return buildAppCommands({
          sessions: app.sessions,
          tabs: ws.tabs,
          activeTabId: ws.activeTabId,
          isSftpCollapsed: (tabId) => workspaceView.isSftpCollapsed(tabId),
          isSplitOpen: (tabId) => workspaceView.isSplitOpen(tabId),
          placement: workspaceView.sftpPlacement,
          tabForSession: (sessionId) =>
            ws.tabs.find((tab) => tab.sessionId === sessionId)?.id ?? null,
          actions: {
            focusTab: (tabId) => workspaceView.showTab(tabId),
            openSession: (session) => void controller?.openSession(session),
            showHome: () => workspaceView.showHome(),
            createSession: () => openSessionEditor({ mode: "create" }),
            openSettings: () => openSettingsDialog(store),
            reconnect: (tabId) => void controller?.reconnect(tabId),
            closeTab: (tabId) => void controller?.closeTab(tabId),
            setSftpCollapsed: (tabId, collapsed) =>
              workspaceView.setSftpCollapsed(tabId, collapsed),
            setSftpPlacement: (placement) =>
              workspaceView.setSftpPlacement(placement),
            openTransfers,
            openSessionLog: () => sessionLogDialog.open(),
            openSplit: (direction) => {
              const tabId = workspaceStore.snapshot().activeTabId;
              if (tabId !== HOME_TAB_ID) {
                void workspaceView.openSplitForTab(tabId, direction);
              }
            },
            closeSplit: (tabId) => workspaceView.closeSplitForTab(tabId),
          },
        });
      },
      onError: (message) => showToast("error", "命令执行失败", message),
    });

    // Native file drops are resolved against the active tab's file tree only.
    // Tauri positions are physical webview pixels; convert to CSS pixels before
    // `elementFromPoint`.
    let unlistenDragDrop: (() => void) | null = null;
    void getCurrentWebview()
      .onDragDropEvent((event) => {
        const payload = event.payload;
        const tabId = workspaceStore.snapshot().activeTabId;
        const panel = workspaceView.sftpPanelFor(tabId);
        if (!panel) {
          return;
        }
        if (payload.type === "leave") {
          panel.clearDropHighlight?.();
          return;
        }
        const logical = payload.position.toLogical(
          window.devicePixelRatio || 1,
        );
        if (payload.type === "over" || payload.type === "enter") {
          panel.dragOverAt?.(logical.x, logical.y);
          return;
        }
        panel.clearDropHighlight?.();
        void panel.dropAt?.(payload.paths, logical.x, logical.y);
      })
      .then((unlisten) => {
        unlistenDragDrop = unlisten;
        window.addEventListener(
          "beforeunload",
          () => {
            unlistenDragDrop?.();
            unlistenDragDrop = null;
          },
          { once: true },
        );
      })
      .catch((error) => {
        showToast("warning", "拖放上传未启用", toIpcError(error).message);
      });

    controller = new TerminalController({
      api,
      workspaceStore,
      workspaceView,
      sftp: workspaceView,
      getSettings: () => store.snapshot().settings,
      getSession: (sessionId) =>
        store.snapshot().sessions.find((session) => session.id === sessionId),
      // The backend stamps `last_connected_at`; reload so 最近连接 updates.
      onConnected: () => {
        void store.refreshSessions().catch(() => undefined);
      },
      createView: createTerminalView,
    });

    const activeTerminalTab = (): string | null => {
      const activeTabId = workspaceStore.snapshot().activeTabId;
      return activeTabId === HOME_TAB_ID ? null : activeTabId;
    };
    const cycleTab = (direction: 1 | -1): void => {
      const ws = workspaceStore.snapshot();
      const next = nextTerminalTabId(ws.tabs, ws.activeTabId, direction);
      if (next) {
        workspaceView.showTab(next);
      }
    };
    const shortcutManager = new ShortcutManager({
      getSettings: () => store.snapshot().settings,
      actions: {
        palette: () => commandPalette.open(),
        nextTab: () => cycleTab(1),
        previousTab: () => cycleTab(-1),
        closeTab: () => {
          const tabId = activeTerminalTab();
          if (tabId) {
            void controller?.closeTab(tabId);
          }
        },
        toggleFiles: () => {
          const tabId = activeTerminalTab();
          if (tabId) {
            workspaceView.setSftpCollapsed(
              tabId,
              !workspaceView.isSftpCollapsed(tabId),
            );
          }
        },
        transfers: openTransfers,
        sessionLog: () => sessionLogDialog.open(),
        splitRight: () => {
          const tabId = activeTerminalTab();
          if (tabId) {
            void workspaceView.openSplitForTab(tabId, "vertical");
          }
        },
        splitDown: () => {
          const tabId = activeTerminalTab();
          if (tabId) {
            void workspaceView.openSplitForTab(tabId, "horizontal");
          }
        },
      },
    });
    const uninstallShortcuts = shortcutManager.install();
    window.addEventListener("beforeunload", () => uninstallShortcuts(), {
      once: true,
    });

    // xterm cannot consume CSS variables: rebuild its theme after every
    // appearance application (including previews and system-theme changes).
    // The native window chrome must follow the same resolved theme.
    onAppearanceChanged(() => {
      syncWindowChrome();
      controller?.applyTheme();
    });

    // Terminal font/cursor/scrollback settings are not part of the appearance
    // attributes; apply them only when one of those fields actually changed.
    let appliedSettings = store.snapshot().settings;
    store.subscribe(() => {
      const next = store.snapshot().settings;
      if (!needsTerminalSettingsUpdate(appliedSettings, next)) {
        return;
      }
      appliedSettings = next;
      if (next) {
        controller?.applySettings(next);
      }
    });

    const home = renderSessionManager(store, {
      open: (session) => controller!.openSession(session),
      isConnecting: (sessionId) =>
        workspaceStore.connectingSessions.has(sessionId),
      close: (sessionId) => controller!.closeSession(sessionId),
      subscribe: (listener) => workspaceStore.subscribe(listener),
    });

    renderShell(root, home, workspaceView, store, workspaceStore, {
      topbarActions: [
        snippetPopover.button,
        sessionLogDialog.button,
        networkPopover.button,
        perfPopover.button,
        transferPopover.button,
      ],
      onOpenPalette: () => commandPalette.open(),
    });
    root.append(
      transferPopover.element,
      snippetPopover.element,
      networkPopover.element,
      perfPopover.element,
    );

    // Release probe: tools/perf/startup.mjs reads this mark over CDP.
    try {
      performance.mark("qs:boot:interactive");
    } catch {
      // User Timing is unavailable in some embedded/test environments.
    }

    // M2 keeps terminal state in memory; ask before discarding live sessions.
    // A confirmed exit only disposes the controller and destroys the window,
    // without waiting for backend disconnects (process teardown closes them).
    let unlistenWindowClose: (() => void) | null = null;
    void installWindowCloseGuard({
      getTabs: () => workspaceStore.snapshot().tabs,
      getSettings: () => store.snapshot().settings,
      onCloseRequested: (handler) => getCurrentWindow().onCloseRequested(handler),
      destroy: () => getCurrentWindow().destroy(),
      flushLogs: async () => {
        await Promise.all([
          api.stopAllSessionLogs(),
          api.stopAllLogTails(),
        ]);
      },
      dispose: () => controller?.dispose(),
      onError: (error) =>
        showToast("error", "关闭窗口失败", toIpcError(error).message),
    })
      .then((unlisten) => {
        unlistenWindowClose = unlisten;
        window.addEventListener(
          "beforeunload",
          () => {
            unlistenWindowClose?.();
            unlistenWindowClose = null;
          },
          { once: true },
        );
      })
      .catch((error) => {
        showToast("error", "窗口关闭保护未启用", toIpcError(error).message);
      });
  } catch (error) {
    renderBootError(root, toIpcError(error).message);
  }
}

// Uncaught errors must reach the application log before boot can fail.
installGlobalErrorLogging();
void boot();
