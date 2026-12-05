import { afterEach, describe, expect, it, vi } from "vitest";
import { openMenu, type MenuHandle } from "./menu";

let menu: MenuHandle | null = null;

afterEach(() => {
  menu?.close();
  menu = null;
  document.body.replaceChildren();
});

function anchor(): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = "anchor";
  document.body.append(button);
  return button;
}

function activeItem(): HTMLButtonElement {
  return document.activeElement as HTMLButtonElement;
}

function press(key: string): void {
  document.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
}

describe("openMenu", () => {
  it("opens a role=menu focused as a whole, without preselecting an item", () => {
    const trigger = anchor();
    menu = openMenu({
      entries: [
        { label: "编辑", iconId: "i-pencil", onSelect: vi.fn() },
        { separator: true },
        { label: "删除", danger: true, disabled: true },
      ],
      anchor: trigger,
      ariaLabel: "会话操作",
      returnFocus: () => trigger,
    });

    const root = document.querySelector<HTMLElement>(".qs-menu");
    expect(root).not.toBeNull();
    expect(root?.getAttribute("role")).toBe("menu");
    expect(root?.getAttribute("aria-label")).toBe("会话操作");
    expect(root?.querySelector('[role="separator"]')).not.toBeNull();

    const items = root!.querySelectorAll<HTMLButtonElement>('[role="menuitem"]');
    expect(items).toHaveLength(2);
    expect(items[0].textContent).toContain("编辑");
    expect(items[1].textContent).toContain("删除");
    expect(items[1].disabled).toBe(true);

    // The menu owns focus, so no row looks selected until the user navigates.
    expect(document.activeElement).toBe(root);
  });

  it("runs the selected action, closes, and restores focus", () => {
    const trigger = anchor();
    const onSelect = vi.fn();
    menu = openMenu({
      entries: [{ label: "编辑", onSelect }],
      anchor: trigger,
      returnFocus: () => trigger,
    });

    document.querySelector<HTMLButtonElement>(".qs-menu__item")!.click();

    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".qs-menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("closes on Escape and restores focus to the trigger", () => {
    const trigger = anchor();
    trigger.focus();
    menu = openMenu({
      entries: [{ label: "编辑" }],
      anchor: trigger,
      returnFocus: () => trigger,
    });

    press("Escape");

    expect(menu.root.isConnected).toBe(false);
    expect(document.querySelector(".qs-menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("resolves returnFocus at close time so a re-rendered trigger is used", () => {
    const trigger = anchor();
    trigger.focus();
    let replacement: HTMLButtonElement | null = null;
    const resolver = vi.fn(() => replacement);
    menu = openMenu({
      entries: [{ label: "编辑" }],
      anchor: trigger,
      returnFocus: resolver,
    });

    trigger.remove();
    replacement = anchor();
    press("Escape");

    expect(resolver).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(replacement);
  });

  it("wraps ArrowDown and ArrowUp focus across enabled items", () => {
    const trigger = anchor();
    menu = openMenu({
      entries: [{ label: "一" }, { label: "二" }, { label: "三" }],
      anchor: trigger,
    });
    const items = [
      ...document.querySelectorAll<HTMLButtonElement>(".qs-menu__item"),
    ];

    expect(document.activeElement).toBe(menu.root);
    press("ArrowDown");
    expect(activeItem()).toBe(items[0]);
    press("ArrowDown");
    expect(activeItem()).toBe(items[1]);
    press("ArrowDown");
    expect(activeItem()).toBe(items[2]);
    press("ArrowDown");
    expect(activeItem()).toBe(items[0]);
    press("ArrowUp");
    expect(activeItem()).toBe(items[2]);
  });

  it("closes on an outside pointerdown", () => {
    const trigger = anchor();
    menu = openMenu({
      entries: [{ label: "编辑" }],
      anchor: trigger,
    });
    const outside = document.createElement("div");
    document.body.append(outside);

    outside.dispatchEvent(new Event("pointerdown", { bubbles: true }));

    expect(document.querySelector(".qs-menu")).toBeNull();
  });

  it("keeps labels aligned when only some items have icons", () => {
    menu = openMenu({
      entries: [
        { label: "复制", iconId: "i-copy" },
        { label: "粘贴" },
      ],
    });
    const items = [
      ...document.querySelectorAll<HTMLButtonElement>(".qs-menu__item"),
    ];

    expect(items[0].querySelector(".qs-menu__icon-gap")).toBeNull();
    expect(items[1].querySelector(".qs-menu__icon-gap")).not.toBeNull();
  });

  it("adds no icon gutter when the menu has no icons at all", () => {
    menu = openMenu({
      entries: [{ label: "一" }, { label: "二" }],
    });
    const items = [
      ...document.querySelectorAll<HTMLButtonElement>(".qs-menu__item"),
    ];

    expect(items[0].querySelector(".qs-menu__icon-gap")).toBeNull();
    expect(items[1].querySelector(".qs-menu__icon-gap")).toBeNull();
  });

  it("opens at explicit context-menu coordinates", () => {
    menu = openMenu({
      entries: [{ label: "编辑" }],
      x: 120,
      y: 240,
    });

    expect(menu.root.style.left).toBe("120px");
    expect(menu.root.style.top).toBe("240px");
  });
});
