import { renderBootError, renderShell } from "./app";
import { toIpcError } from "./ipc/errors";
import { applyAppearance, type AppearanceSettings } from "./lib/theme";
import { AppStore } from "./store/app-store";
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

    renderShell(root, renderSessionManager(store));
  } catch (error) {
    renderBootError(root, toIpcError(error).message);
  }
}

void boot();
