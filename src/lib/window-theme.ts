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

/** Native chrome color sink; injectable for tests. */
export interface WindowChromeColorTarget {
  setChromeColor(color: string): Promise<void>;
}

/**
 * Reads the header surface color from the resolved theme. The native Windows
 * title bar is painted outside the webview, so it cannot inherit CSS directly.
 */
export function resolvedChromeColor(
  root: HTMLElement = document.documentElement,
): string {
  const computed = getComputedStyle(root)
    .getPropertyValue("--qs-color-bg-elevated")
    .trim();
  return computed || root.style.getPropertyValue("--qs-color-bg-elevated").trim();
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
  chrome?: WindowChromeColorTarget,
): Promise<void> {
  try {
    await target.setTheme(nativeThemeFor(root));
  } catch {
    // Non-fatal: the web content theme is still correct.
  }
  if (!chrome) {
    return;
  }
  try {
    const color = resolvedChromeColor(root);
    if (color) {
      await chrome.setChromeColor(color);
    }
  } catch {
    // Non-fatal: unsupported Windows builds keep the OS title-bar color.
  }
}
