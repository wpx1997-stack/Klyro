import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createTerminalSearch,
  isCopyShortcut,
  isPasteShortcut,
  isSearchShortcut,
  type SearchAddonLike,
} from "./search";

type KeyInit = Partial<KeyboardEvent>;

/** Builds the minimal key event shape the pure helpers read. */
function key(keyValue: string, init: KeyInit = {}): KeyboardEvent {
  return {
    key: keyValue,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    ...init,
  } as KeyboardEvent;
}

function fakeAddon() {
  const calls: Array<{ direction: "next" | "previous"; term: string }> = [];
  const clearDecorations = vi.fn();
  const addon: SearchAddonLike = {
    findNext(term: string) {
      calls.push({ direction: "next", term });
      return true;
    },
    findPrevious(term: string) {
      calls.push({ direction: "previous", term });
      return true;
    },
    clearDecorations,
  };
  return {
    addon,
    calls,
    clearDecorations,
  };
}

afterEach(() => {
  document.body.replaceChildren();
});

describe("terminal keyboard shortcuts", () => {
  it("recognizes Ctrl+Shift+C/V without hijacking Ctrl+C", () => {
    const copy = key("C", { ctrlKey: true, shiftKey: true });
    const plainC = key("c", { ctrlKey: true });
    const paste = key("V", { ctrlKey: true, shiftKey: true });

    expect(isCopyShortcut(copy)).toBe(true);
    expect(isCopyShortcut(plainC)).toBe(false);
    expect(isPasteShortcut(paste)).toBe(true);
  });

  it("recognizes Ctrl+F case-insensitively", () => {
    expect(isSearchShortcut(key("f", { ctrlKey: true }))).toBe(true);
    expect(isSearchShortcut(key("F", { ctrlKey: true }))).toBe(true);
    expect(isSearchShortcut(key("f"))).toBe(false);
  });

  it("supports Meta for macOS", () => {
    expect(isSearchShortcut(key("f", { metaKey: true }))).toBe(true);
    expect(isCopyShortcut(key("c", { metaKey: true, shiftKey: true }))).toBe(
      true,
    );
    expect(isPasteShortcut(key("v", { metaKey: true, shiftKey: true }))).toBe(
      true,
    );
  });

  it("ignores Alt combinations", () => {
    expect(
      isSearchShortcut(key("f", { ctrlKey: true, altKey: true })),
    ).toBe(false);
    expect(
      isCopyShortcut(key("c", { ctrlKey: true, shiftKey: true, altKey: true })),
    ).toBe(false);
    expect(
      isPasteShortcut(key("v", { ctrlKey: true, shiftKey: true, altKey: true })),
    ).toBe(false);
  });
});

describe("createTerminalSearch", () => {
  it("opens the overlay, searches incrementally and moves next/previous", () => {
    const host = document.createElement("div");
    document.body.append(host);
    const fake = fakeAddon();
    const search = createTerminalSearch({ host, addon: fake.addon });

    expect(search.element.hidden).toBe(true);
    search.open();
    expect(search.element.hidden).toBe(false);
    expect(document.activeElement).toBe(search.input);

    search.input.value = "error";
    search.input.dispatchEvent(new Event("input"));
    expect(fake.calls).toContainEqual({ direction: "next", term: "error" });

    fake.calls.length = 0;
    search.input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    expect(fake.calls).toEqual([{ direction: "next", term: "error" }]);
    search.input.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        shiftKey: true,
        bubbles: true,
      }),
    );
    expect(fake.calls).toEqual([
      { direction: "next", term: "error" },
      { direction: "previous", term: "error" },
    ]);
  });

  it("closes with Escape or the close button", () => {
    const host = document.createElement("div");
    document.body.append(host);
    const fake = fakeAddon();
    const onClose = vi.fn();
    const search = createTerminalSearch({
      host,
      addon: fake.addon,
      onClose,
    });
    search.open();

    search.input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(search.element.hidden).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);

    search.open();
    search.closeButton.click();
    expect(search.element.hidden).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("handles Enter and Escape while a search button has focus", () => {
    const host = document.createElement("div");
    document.body.append(host);
    const fake = fakeAddon();
    const onClose = vi.fn();
    const search = createTerminalSearch({
      host,
      addon: fake.addon,
      onClose,
    });
    search.open();
    search.input.value = "term";

    const previous = search.element.querySelector<HTMLButtonElement>(
      '[aria-label="上一个匹配"]',
    )!;
    previous.focus();
    previous.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    expect(fake.calls).toEqual([{ direction: "next", term: "term" }]);

    search.closeButton.focus();
    search.closeButton.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        shiftKey: true,
        bubbles: true,
      }),
    );
    expect(fake.calls).toEqual([
      { direction: "next", term: "term" },
      { direction: "previous", term: "term" },
    ]);

    search.closeButton.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(search.element.hidden).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("clears search decorations and selection when closing", () => {
    const host = document.createElement("div");
    document.body.append(host);
    const fake = fakeAddon();
    const clearSelection = vi.fn();
    const search = createTerminalSearch({
      host,
      addon: fake.addon,
      clearSelection,
    });
    search.open();

    search.closeButton.click();

    expect(fake.clearDecorations).toHaveBeenCalledTimes(1);
    expect(clearSelection).toHaveBeenCalledTimes(1);
  });

  it("disposes the panel", () => {
    const host = document.createElement("div");
    document.body.append(host);
    const fake = fakeAddon();
    const search = createTerminalSearch({ host, addon: fake.addon });

    expect(host.contains(search.element)).toBe(true);

    search.dispose();

    expect(host.contains(search.element)).toBe(false);
  });
});
