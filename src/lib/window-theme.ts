/**
 * Native window decoration theme.
 *
 * The app shell is themed through `data-theme` on `<html>`, but the Windows
 * title bar and border belong to the native window. Tauri follows the OS theme
 * by default, so a light OS frame can surround a dark app (and vice versa).
 * Sync the native window to the resolved app theme after every appearance
 * change so the window reads as one surface.
 */

import type { Theme } from "@tauri-apps/api/window";

/** The subset of Tauri's Window API used here; injectable for tests. */
export interface WindowThemeTarget {
  setTheme(theme?: Theme | null): Promise<void>;
}

/** Resolves the already-resolved `data-theme` to a native window theme. */
export function nativeThemeFor(root: HTMLElement = document.documentElement): Theme {
  return root.dataset.theme === "light" ? "light" : "dark";
}

/**
 * Applies the app's resolved theme to the native window chrome.
 *
 * Theme sync is cosmetic: if the platform or permission rejects the call, the
 * app keeps working with the OS window theme.
 */
export async function syncWindowTheme(
  target: WindowThemeTarget,
  root: HTMLElement = document.documentElement,
): Promise<void> {
  try {
    await target.setTheme(nativeThemeFor(root));
  } catch {
    // Non-fatal: the web content theme is still correct.
  }
}
