import { afterEach, describe, expect, it, vi } from "vitest";
import { openTerminalContextMenu } from "./context-menu";

function items(): HTMLButtonElement[] {
  return [...document.querySelectorAll<HTMLButtonElement>(".qs-menu__item")];
}

function item(label: string): HTMLButtonElement {
  const match = items().find(
    (button) => button.querySelector(".qs-menu__label")?.textContent === label,
  );
  if (!match) {
    throw new Error(`missing menu item: ${label}`);
  }
  return match;
}

function labels(): string[] {
  return items().map(
    (button) => button.querySelector(".qs-menu__label")?.textContent ?? "",
  );
}

function open(overrides: { hasSelection?: boolean } = {}) {
  const actions = {
    onCopy: vi.fn(),
    onPaste: vi.fn(),
    onPasteSelection: vi.fn(),
    onSearch: vi.fn(),
    onClear: vi.fn(),
    onClose: vi.fn(),
  };
  openTerminalContextMenu({
    x: 10,
    y: 20,
    hasSelection: overrides.hasSelection ?? true,
    hints: { copy: "Ctrl+Shift+C", paste: "Ctrl+Shift+V", search: "Ctrl+F" },
    ...actions,
  });
  return actions;
}

afterEach(() => {
  document.body.replaceChildren();
});

describe("openTerminalContextMenu", () => {
  it("lists the terminal actions in order", () => {
    open();
    expect(labels()).toEqual([
      "复制",
      "粘贴",
      "粘贴选中",
      "查找",
      "清空",
    ]);
  });

  it("shows shortcut hints for copy, paste and search", () => {
    open();
    expect(item("复制").querySelector(".qs-menu__hint")?.textContent).toBe(
      "Ctrl+Shift+C",
    );
    expect(item("粘贴").querySelector(".qs-menu__hint")?.textContent).toBe(
      "Ctrl+Shift+V",
    );
    expect(item("查找").querySelector(".qs-menu__hint")?.textContent).toBe(
      "Ctrl+F",
    );
  });

  it("disables selection actions without a terminal selection", () => {
    open({ hasSelection: false });
    expect(item("复制").disabled).toBe(true);
    expect(item("粘贴选中").disabled).toBe(true);
    expect(item("粘贴").disabled).toBe(false);
    expect(item("查找").disabled).toBe(false);
    expect(item("清空").disabled).toBe(false);
  });

  it("runs the matching action and closes the menu", () => {
    const actions = open();
    item("粘贴选中").click();
    expect(actions.onPasteSelection).toHaveBeenCalledTimes(1);
    expect(actions.onClose).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".qs-menu")).toBeNull();
  });

  it("routes every entry to its action", () => {
    const copy = open();
    item("复制").click();
    expect(copy.onCopy).toHaveBeenCalledTimes(1);

    const paste = open();
    item("粘贴").click();
    expect(paste.onPaste).toHaveBeenCalledTimes(1);

    const search = open();
    item("查找").click();
    expect(search.onSearch).toHaveBeenCalledTimes(1);

    const clear = open();
    item("清空").click();
    expect(clear.onClear).toHaveBeenCalledTimes(1);
  });
});
