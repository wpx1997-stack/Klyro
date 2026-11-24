/**
 * Roving-tabindex keyboard navigation for a horizontal `role="tablist"`.
 * Pure helper so the wrap/Home/End behaviour is unit-testable.
 */

export type TabNavigationKey = "ArrowLeft" | "ArrowRight" | "Home" | "End";

/** Returns the tab id that should become active, or null for non-nav keys. */
export function resolveTabNavigation<T extends string>(
  tabs: readonly T[],
  current: T,
  key: string,
): T | null {
  if (tabs.length === 0) {
    return null;
  }
  const index = tabs.indexOf(current);
  if (index === -1) {
    return null;
  }

  switch (key) {
    case "ArrowLeft":
      return tabs[(index - 1 + tabs.length) % tabs.length];
    case "ArrowRight":
      return tabs[(index + 1) % tabs.length];
    case "Home":
      return tabs[0];
    case "End":
      return tabs[tabs.length - 1];
    default:
      return null;
  }
}
