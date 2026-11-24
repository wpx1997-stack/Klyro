/**
 * QuickShell appearance / theme module.
 *
 * This is the *only* module allowed to write `document.documentElement.dataset`
 * (`data-theme`, `data-accent`, `data-density`). Everything else consumes the
 * semantic CSS variables that `src/styles/themes.css` derives from those
 * attributes — never writing colors or backgrounds directly.
 */

export type ThemeSetting = "dark" | "light" | "system";
export type Accent = "blue" | "cyan" | "purple" | "green" | "amber";
export type Density = "compact" | "comfortable";
export type ResolvedTheme = "dark" | "light";

export interface AppearanceSettings {
  theme: ThemeSetting;
  accent: Accent;
  density: Density;
}

export type AppearanceListener = (settings: AppearanceSettings) => void;

const appearanceListeners = new Set<AppearanceListener>();

/**
 * Subscribes to successful appearance applications (theme / accent / density).
 *
 * `applyAppearance` notifies listeners after writing the root attributes, so
 * consumers that cannot use CSS variables directly — most notably xterm —
 * can rebuild their own theme from the freshly computed tokens.
 *
 * Returns an unsubscribe function.
 */
export function onAppearanceChanged(listener: AppearanceListener): () => void {
  appearanceListeners.add(listener);
  return () => {
    appearanceListeners.delete(listener);
  };
}

/** Resolves a `system` setting into a concrete dark/light value. Pure. */
export function resolveTheme(setting: ThemeSetting, prefersDark: boolean): ResolvedTheme {
  if (setting === "system") {
    return prefersDark ? "dark" : "light";
  }
  return setting;
}

/** Whether the system prefers a dark color scheme. */
function systemPrefersDark(doc: Document): boolean {
  const view = doc.defaultView;
  if (view && typeof view.matchMedia === "function") {
    return view.matchMedia("(prefers-color-scheme: dark)").matches;
  }
  return false;
}

/**
 * Applies appearance settings by writing `data-theme` / `data-accent` /
 * `data-density` onto `<html>`. A `system` theme is resolved here so the
 * attribute always carries a concrete `dark` / `light` value.
 */
export function applyAppearance(settings: AppearanceSettings, doc: Document = document): void {
  const root = doc.documentElement;
  const prefersDark = settings.theme === "system" ? systemPrefersDark(doc) : false;
  root.dataset.theme = resolveTheme(settings.theme, prefersDark);
  root.dataset.accent = settings.accent;
  root.dataset.density = settings.density;

  // Copy the list first so listeners may unsubscribe (or subscribe) safely.
  for (const listener of [...appearanceListeners]) {
    listener({ ...settings });
  }
}

/**
 * Watches system color-scheme changes and only invokes `onChange` while the
 * current setting is `system`. Returns an unsubscribe function.
 */
export function watchSystemTheme(
  getSetting: () => ThemeSetting,
  onChange: () => void,
): () => void {
  const view = window;
  if (typeof view.matchMedia !== "function") {
    return () => {};
  }
  const query = view.matchMedia("(prefers-color-scheme: dark)");
  const listener = () => {
    if (getSetting() === "system") {
      onChange();
    }
  };
  query.addEventListener("change", listener);
  return () => query.removeEventListener("change", listener);
}
