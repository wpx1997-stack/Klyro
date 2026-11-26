/**
 * Terminal keyboard shortcuts and the in-terminal search overlay.
 *
 * The shortcut predicates are pure so they can be unit-tested without xterm or
 * a DOM. `createTerminalSearch` owns only the overlay chrome; searching is
 * delegated to xterm's `SearchAddon` (design §8.2 / §9.1).
 *
 * Plain Ctrl+C is deliberately not a shortcut: it must keep reaching the PTY as
 * SIGINT. Copy/paste require Ctrl+Shift+C / Ctrl+Shift+V. Meta is accepted as a
 * substitute for Ctrl for future macOS builds.
 */

import { el, icon } from "../lib/dom";

/** Decoration colors used to highlight search matches (xterm addon options). */
export interface SearchDecorationOptions {
  matchBackground?: string;
  matchBorder?: string;
  matchOverviewRuler?: string;
  activeMatchBackground?: string;
  activeMatchBorder?: string;
  activeMatchColorOverviewRuler?: string;
}

export interface SearchOptions {
  decorations?: SearchDecorationOptions;
}

/** The subset of xterm's `SearchAddon` the overlay needs. */
export interface SearchAddonLike {
  findNext(term: string, options?: SearchOptions): boolean;
  findPrevious(term: string, options?: SearchOptions): boolean;
  clearDecorations?(): void;
  onDidChangeResults?(
    listener: (event: { resultIndex: number; resultCount: number }) => void,
  ): { dispose(): void };
}

export interface TerminalSearchOptions {
  /** The `.qs-terminal-host`; the overlay is positioned inside it. */
  host: HTMLElement;
  addon: SearchAddonLike;
  /** Resolves current-theme decoration colors for match highlighting. */
  decorations?: () => SearchDecorationOptions;
  /** Called after the overlay closes (used to restore xterm focus). */
  onClose?: () => void;
  /** Clears xterm's selection so a later copy cannot copy the last match. */
  clearSelection?: () => void;
}

export interface TerminalSearch {
  readonly element: HTMLElement;
  readonly input: HTMLInputElement;
  readonly closeButton: HTMLButtonElement;
  open(): void;
  close(): void;
  /** True when a key event originated inside the overlay. */
  containsTarget(target: EventTarget | null): boolean;
  dispose(): void;
}

function modifierPressed(event: KeyboardEvent): boolean {
  return (event.ctrlKey || event.metaKey) && !event.altKey;
}

/** Ctrl+F / ⌘F. */
export function isSearchShortcut(event: KeyboardEvent): boolean {
  return modifierPressed(event) && event.key.toLowerCase() === "f";
}

/** Ctrl+Shift+C / ⌘⇧C. Plain Ctrl+C is not intercepted. */
export function isCopyShortcut(event: KeyboardEvent): boolean {
  return (
    modifierPressed(event) &&
    event.shiftKey &&
    event.key.toLowerCase() === "c"
  );
}

/** Ctrl+Shift+V / ⌘⇧V. */
export function isPasteShortcut(event: KeyboardEvent): boolean {
  return (
    modifierPressed(event) &&
    event.shiftKey &&
    event.key.toLowerCase() === "v"
  );
}

/**
 * Builds the per-terminal search overlay. It is hidden until `open()` and is
 * removed by `dispose()` (the terminal view calls this on teardown).
 */
export function createTerminalSearch(
  options: TerminalSearchOptions,
): TerminalSearch {
  const input = document.createElement("input");
  input.type = "text";
  input.className = "qs-terminal-search-input";
  input.placeholder = "搜索终端…";
  input.setAttribute("aria-label", "搜索终端");
  input.spellcheck = false;

  const count = el("span", "qs-terminal-search-count");
  count.hidden = true;

  const previousButton = searchButton("i-chevron-up", "上一个匹配");
  const nextButton = searchButton("i-chevron-down", "下一个匹配");
  const closeButton = searchButton("i-x", "关闭搜索");
  closeButton.classList.add("qs-terminal-search-close");

  const element = el("div", "qs-terminal-search", [
    input,
    count,
    previousButton,
    nextButton,
    closeButton,
  ]);
  element.hidden = true;
  element.setAttribute("role", "search");
  element.setAttribute("aria-label", "终端搜索");

  let lastResult = { resultIndex: -1, resultCount: 0 };

  const resultSubscription = options.addon.onDidChangeResults?.((event) => {
    lastResult = event;
    renderCount();
  });

  function renderCount(): void {
    if (input.value === "") {
      count.hidden = true;
      return;
    }
    if (lastResult.resultCount === 0) {
      count.textContent = "无结果";
      count.hidden = false;
      return;
    }
    const capped = lastResult.resultCount >= 1000;
    const total = capped ? "1000+" : String(lastResult.resultCount);
    count.textContent =
      lastResult.resultIndex >= 0
        ? `${lastResult.resultIndex + 1}/${total}`
        : capped
          ? total
          : `共 ${lastResult.resultCount} 个`;
    count.hidden = false;
  }

  function run(direction: "next" | "previous"): void {
    const term = input.value;
    if (term === "") {
      count.hidden = true;
      options.addon.clearDecorations?.();
      return;
    }
    count.hidden = true;
    const searchOptions: SearchOptions = {
      decorations: options.decorations?.() ?? {},
    };
    if (direction === "previous") {
      options.addon.findPrevious(term, searchOptions);
    } else {
      options.addon.findNext(term, searchOptions);
    }
  }

  function open(): void {
    element.hidden = false;
    input.focus();
    input.select();
  }

  function close(): void {
    const wasOpen = !element.hidden;
    element.hidden = true;
    count.hidden = true;
    lastResult = { resultIndex: -1, resultCount: 0 };
    options.addon.clearDecorations?.();
    options.clearSelection?.();
    if (wasOpen) {
      options.onClose?.();
    }
  }

  input.addEventListener("input", () => run("next"));

  // Handle the keyboard on the overlay container, not just the input, so
  // Enter/Escape keep working while focus is on the prev/next/close buttons.
  element.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      run(event.shiftKey ? "previous" : "next");
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  });
  previousButton.addEventListener("click", () => run("previous"));
  nextButton.addEventListener("click", () => run("next"));
  closeButton.addEventListener("click", () => close());

  options.host.append(element);

  return {
    element,
    input,
    closeButton,
    open,
    close,
    containsTarget(target: EventTarget | null): boolean {
      return target instanceof Node && element.contains(target);
    },
    dispose(): void {
      resultSubscription?.dispose();
      element.remove();
    },
  };
}

function searchButton(iconId: string, label: string): HTMLButtonElement {
  const button = el("button", "qs-terminal-search-btn", [icon(iconId)]);
  button.type = "button";
  button.setAttribute("aria-label", label);
  button.title = label;
  return button;
}
