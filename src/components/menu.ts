/**
 * Fixed-position dropdown / context menu.
 *
 * Menus are appended to `<body>` (not to the card that opened them) so a store
 * re-render cannot remove them mid-interaction. They close on outside pointer
 * events, Escape, Tab, scroll and resize, and restore focus to the trigger when
 * it still exists.
 *
 * A menu is a flat list; callers open a second menu for drill-down actions such
 * as "移动到分组".
 */

import { el, icon } from "../lib/dom";

export interface MenuItem {
  label: string;
  iconId?: string;
  danger?: boolean;
  disabled?: boolean;
  /** Shows a check mark, used for the currently selected folder. */
  checked?: boolean;
  /** Small text shown at the trailing edge (for example a shortcut). */
  hint?: string;
  onSelect?: () => void;
}

export type MenuEntry = MenuItem | { separator: true };

export interface MenuOptions {
  entries: MenuEntry[];
  /** Opens below this element, right-aligned when `align` is `"end"`. */
  anchor?: HTMLElement;
  /** Explicit viewport coordinates; used by right-click context menus. */
  x?: number;
  y?: number;
  align?: "start" | "end";
  ariaLabel?: string;
  /** Matches the menu's minimum width to the anchor's width; used by selects. */
  matchAnchorWidth?: boolean;
  /** Focuses the checked item instead of the first one; used by selects. */
  focusChecked?: boolean;
  /**
   * Leaves closing to the anchor when the anchor is pressed; used by selects so
   * a second click on the trigger toggles the list closed.
   */
  ignoreAnchorPointerDown?: boolean;
  /** Resolved after close so re-rendered triggers can still receive focus. */
  returnFocus?: () => HTMLElement | null;
  onClose?: () => void;
}

export interface MenuHandle {
  readonly root: HTMLElement;
  close(): void;
}

const VIEWPORT_MARGIN = 8;
const ANCHOR_GAP = 4;

function isSeparator(entry: MenuEntry): entry is { separator: true } {
  return "separator" in entry;
}

/** Opens a menu and returns a handle for closing it programmatically. */
export function openMenu(options: MenuOptions): MenuHandle {
  const root = el("div", "qs-menu");
  root.setAttribute("role", "menu");
  if (options.ariaLabel) {
    root.setAttribute("aria-label", options.ariaLabel);
  }

  const items: HTMLButtonElement[] = [];

  for (const entry of options.entries) {
    if (isSeparator(entry)) {
      const separator = el("div", "qs-menu__separator");
      separator.setAttribute("role", "separator");
      root.append(separator);
      continue;
    }

    const button = el("button", "qs-menu__item");
    button.type = "button";
    button.setAttribute("role", "menuitem");
    if (entry.danger) {
      button.classList.add("is-danger");
    }
    if (entry.disabled) {
      button.disabled = true;
      button.setAttribute("aria-disabled", "true");
    }
    if (entry.iconId) {
      button.append(icon(entry.iconId, "qs-icon"));
    }
    button.append(el("span", "qs-menu__label", [entry.label]));
    if (entry.hint) {
      button.append(el("span", "qs-menu__hint", [entry.hint]));
    }
    if (entry.checked) {
      button.append(icon("i-check", "qs-icon qs-menu__check"));
      button.setAttribute("aria-checked", "true");
      button.setAttribute("role", "menuitemradio");
    }
    button.addEventListener("click", () => {
      if (entry.disabled) {
        return;
      }
      close();
      entry.onSelect?.();
    });
    items.push(button);
    root.append(button);
  }

  root.style.visibility = "hidden";
  document.body.append(root);
  if (options.matchAnchorWidth) {
    const width = options.anchor?.getBoundingClientRect().width ?? 0;
    if (width > 0) {
      root.style.minWidth = `${Math.ceil(width)}px`;
    }
  }
  position();

  const first = items.find((item) => !item.disabled);
  const checked = items.find(
    (item) => item.getAttribute("aria-checked") === "true" && !item.disabled,
  );
  (options.focusChecked && checked ? checked : first)?.focus();

  let closed = false;

  function position(): void {
    const menuRect = root.getBoundingClientRect();
    const anchorRect = options.anchor?.getBoundingClientRect();
    let x: number;
    let y: number;
    if (options.x !== undefined && options.y !== undefined) {
      x = options.x;
      y = options.y;
    } else if (anchorRect) {
      x =
        options.align === "end"
          ? anchorRect.right - menuRect.width
          : anchorRect.left;
      y = anchorRect.bottom + ANCHOR_GAP;
    } else {
      x = VIEWPORT_MARGIN;
      y = VIEWPORT_MARGIN;
    }
    const maxX = Math.max(VIEWPORT_MARGIN, window.innerWidth - menuRect.width - VIEWPORT_MARGIN);
    const maxY = Math.max(VIEWPORT_MARGIN, window.innerHeight - menuRect.height - VIEWPORT_MARGIN);
    root.style.left = `${Math.min(Math.max(VIEWPORT_MARGIN, x), maxX)}px`;
    root.style.top = `${Math.min(Math.max(VIEWPORT_MARGIN, y), maxY)}px`;
    root.style.visibility = "";
  }

  function focusAt(index: number): void {
    if (items.length === 0) {
      return;
    }
    const enabled = items.filter((item) => !item.disabled);
    if (enabled.length === 0) {
      return;
    }
    const bounded = ((index % enabled.length) + enabled.length) % enabled.length;
    enabled[bounded].focus();
  }

  function onKeydown(event: KeyboardEvent): void {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.key === "Tab") {
      close();
      return;
    }
    if (
      event.key !== "ArrowDown" &&
      event.key !== "ArrowUp" &&
      event.key !== "Home" &&
      event.key !== "End"
    ) {
      return;
    }
    event.preventDefault();
    const enabled = items.filter((item) => !item.disabled);
    if (enabled.length === 0) {
      return;
    }
    const current = enabled.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "Home") {
      focusAt(0);
    } else if (event.key === "End") {
      focusAt(enabled.length - 1);
    } else if (event.key === "ArrowDown") {
      focusAt(current < 0 ? 0 : current + 1);
    } else {
      focusAt(current < 0 ? enabled.length - 1 : current - 1);
    }
  }

  function onPointerDown(event: PointerEvent): void {
    const target = event.target as Node | null;
    if (
      target &&
      (root.contains(target) ||
        (options.ignoreAnchorPointerDown &&
          options.anchor?.contains(target)))
    ) {
      return;
    }
    close();
  }

  function onViewportChange(): void {
    close();
  }

  document.addEventListener("pointerdown", onPointerDown, true);
  document.addEventListener("keydown", onKeydown, true);
  document.addEventListener("scroll", onViewportChange, true);
  window.addEventListener("resize", onViewportChange);
  window.addEventListener("blur", onViewportChange);

  function close(): void {
    if (closed) {
      return;
    }
    closed = true;
    document.removeEventListener("pointerdown", onPointerDown, true);
    document.removeEventListener("keydown", onKeydown, true);
    document.removeEventListener("scroll", onViewportChange, true);
    window.removeEventListener("resize", onViewportChange);
    window.removeEventListener("blur", onViewportChange);
    root.remove();
    const target = options.returnFocus?.();
    if (target?.isConnected) {
      target.focus();
    }
    options.onClose?.();
  }

  return { root, close };
}
