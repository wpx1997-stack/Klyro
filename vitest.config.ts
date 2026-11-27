import { readFileSync } from "node:fs";
import { defineConfig } from "vitest/config";

// Vitest has its own config, so the version define must be repeated here.
const tauriConfig = JSON.parse(
  readFileSync(new URL("./src-tauri/tauri.conf.json", import.meta.url), "utf8"),
) as { version: string };

export default defineConfig({
  define: {
    __APP_VERSION__: JSON.stringify(tauriConfig.version),
  },
  test: {
    environment: "jsdom",
  },
});

