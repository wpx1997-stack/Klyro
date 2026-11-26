import { afterEach, describe, expect, it, vi } from "vitest";
import { createShortcutEditor } from "./shortcuts-section";

function setup(initial: Record<string, string> = {}) {
  let overrides = { ...initial };
  const setShortcuts = vi.fn((next: Record<string, string>) => {
    overrides = { ...next };
    editor.refresh();
  });
  const confirmReset = vi.fn(async () => true);
  const editor = createShortcutEditor({
    getShortcuts: () => overrides,
    setShortcuts,
    confirmReset,
  });
  document.body.append(editor.element);
  return { editor, setShortcuts, confirmReset, overrides: () => overrides };
}

function keyButton(action: string): HTMLButtonElement {
  return document.querySelector<HTMLButtonElement>(
    `[data-shortcut-action="${action}"] .qs-shortcut-key`,
  )!;
}

function resetButton(action: string): HTMLButtonElement {
  return document.querySelector<HTMLButtonElement>(
    `[data-shortcut-action="${action}"] .qs-shortcut-reset`,
  )!;
}

function press(
  target: HTMLElement,
  key: string,
  init: Partial<KeyboardEvent> = {},
): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    key,
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  target.dispatchEvent(event);
  return event;
}

afterEach(() => {
  document.body.replaceChildren();
});

describe("createShortcutEditor", () => {
  it("renders every action with its default chord", () => {
    setup();
    expect(keyButton("palette").textContent).toBe("Ctrl+K");
    expect(keyButton("search").textContent).toBe("Ctrl+F");
    expect(resetButton("palette").disabled).toBe(true);
  });

  it("captures a free chord and reports the override", () => {
    const ctx = setup();
    keyButton("palette").click();

    press(keyButton("palette"), "P", { shiftKey: true });

    expect(ctx.setShortcuts).toHaveBeenCalledWith({ palette: "Mod+Shift+P" });
    expect(keyButton("palette").textContent).toBe("Ctrl+Shift+P");
    expect(resetButton("palette").disabled).toBe(false);
  });

  it("does not keep an override that equals the default", () => {
    const ctx = setup();
    keyButton("palette").click();
    press(keyButton("palette"), "k");

    expect(ctx.setShortcuts).toHaveBeenLastCalledWith({});
    expect(keyButton("palette").textContent).toBe("Ctrl+K");
    expect(resetButton("palette").disabled).toBe(true);
  });

  it("rejects conflicts and reserved keys with inline errors", () => {
    const ctx = setup();
    keyButton("palette").click();
    press(keyButton("palette"), "C", { shiftKey: true });

    expect(ctx.setShortcuts).not.toHaveBeenCalled();
    expect(
      document.querySelector(".qs-shortcut-error")?.textContent,
    ).toContain("复制终端选区");

    press(keyButton("palette"), "v");
    expect(
      document.querySelector(".qs-shortcut-error")?.textContent,
    ).toContain("文件区");
  });

  it("cancels capture with Escape", () => {
    const ctx = setup();
    keyButton("palette").click();
    expect(keyButton("palette").textContent).toBe("按下组合键…");

    press(keyButton("palette"), "Escape");

    expect(keyButton("palette").textContent).toBe("Ctrl+K");
    expect(ctx.setShortcuts).not.toHaveBeenCalled();
  });

  it("resets one action or all actions", async () => {
    const ctx = setup({ palette: "Mod+Shift+P", search: "Mod+Shift+F" });
    expect(keyButton("palette").textContent).toBe("Ctrl+Shift+P");

    resetButton("palette").click();
    expect(ctx.setShortcuts).toHaveBeenLastCalledWith({
      search: "Mod+Shift+F",
    });
    expect(keyButton("palette").textContent).toBe("Ctrl+K");

    ctx.confirmReset.mockResolvedValueOnce(false);
    document.querySelector<HTMLButtonElement>(".qs-shortcut-reset-all")!.click();
    await Promise.resolve();
    expect(ctx.setShortcuts).toHaveBeenCalledTimes(1);

    ctx.confirmReset.mockResolvedValueOnce(true);
    document.querySelector<HTMLButtonElement>(".qs-shortcut-reset-all")!.click();
    await Promise.resolve();
    expect(ctx.setShortcuts).toHaveBeenLastCalledWith({});
    expect(keyButton("search").textContent).toBe("Ctrl+F");
  });

  it("ignores an override that would displace an un-freed default", () => {
    setup({ palette: "Mod+F" });
    expect(keyButton("palette").textContent).toBe("Ctrl+K");
    expect(keyButton("search").textContent).toBe("Ctrl+F");
    expect(resetButton("palette").disabled).toBe(false);
  });
});
