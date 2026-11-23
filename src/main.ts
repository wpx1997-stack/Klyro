import { renderBootError, renderShell } from "./app";
import { applyAppearance, type AppearanceSettings } from "./lib/theme";

const DEFAULT_APPEARANCE: AppearanceSettings = {
  theme: "dark",
  accent: "blue",
  density: "compact",
};

function boot(): void {
  // Apply the default appearance before rendering the shell. Settings are
  // loaded and applied in a later task; for now this keeps the dark shell
  // consistent with `index.html` and avoids a white flash.
  applyAppearance(DEFAULT_APPEARANCE);

  const root = document.getElementById("app");
  if (!root) {
    return;
  }

  try {
    renderShell(root);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    renderBootError(root, message);
  }
}

boot();
