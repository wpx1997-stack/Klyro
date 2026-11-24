import { renderBootError, renderShell } from "./app";
import { toIpcError } from "./ipc/errors";
import { applyAppearance, watchSystemTheme, type AppearanceSettings } from "./lib/theme";
import { AppStore } from "./store/app-store";
import { WorkspaceStore } from "./workspace/store";
import { createWorkspaceView } from "./workspace/workspace";
import { renderSessionManager } from "./views/session-manager";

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
    applyAppearance(snapshot.settings ?? DEFAULT_APPEARANCE);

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
    renderShell(
      root,
      renderSessionManager(store),
      createWorkspaceView(workspaceStore, store),
      store,
      workspaceStore,
    );
  } catch (error) {
    renderBootError(root, toIpcError(error).message);
  }
}

void boot();
