import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppSettings } from "../ipc/types";
import { DEFAULT_SETTINGS } from "../lib/settings-draft";
import {
  ShortcutManager,
  type ShortcutActionHandlers,
} from "./manager";

function settings(shortcuts: Record<string, string> = {}): AppSettings {
  return { ...DEFAULT_SETTINGS, shortcuts };
}

function actions(): ShortcutActionHandlers {
  return {
    palette: vi.fn(),
    nextTab: vi.fn(),
    previousTab: vi.fn(),
    closeTab: vi.fn(),
    toggleFiles: vi.fn(),
    transfers: vi.fn(),
    sessionLog: vi.fn(),
    splitRight: vi.fn(),
    splitDown: vi.fn(),
  };
}

function press(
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
  document.dispatchEvent(event);
  return event;
}

function manager(
  handlers: ShortcutActionHandlers = actions(),
  shortcuts: Record<string, string> = {},
): ShortcutManager {
  const instance = new ShortcutManager({
    getSettings: () => settings(shortcuts),
    actions: handlers,
  });
  instance.install();
  return instance;
}

afterEach(() => {
  document.body.replaceChildren();
});

describe("ShortcutManager", () => {
  it("dispatches the default palette chord and prevents the browser default", () => {
    const handlers = actions();
    const instance = manager(handlers);

    const event = press("k");

    expect(handlers.palette).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
    instance.dispose();
  });

  it("honors a custom chord and ignores the old one", () => {
    const handlers = actions();
    const instance = manager(handlers, { palette: "Mod+Shift+P" });

    press("k");
    expect(handlers.palette).not.toHaveBeenCalled();
    press("P", { shiftKey: true });
    expect(handlers.palette).toHaveBeenCalledTimes(1);
    instance.dispose();
  });

  it("never fires any action for terminal control keys", () => {
    const handlers = actions();
    const instance = manager(handlers);

    for (const key of ["c", "d", "z"]) {
      press(key);
    }

    for (const handler of Object.values(handlers)) {
      expect(handler).not.toHaveBeenCalled();
    }
    instance.dispose();
  });

  it("is blocked by dialogs, the palette and menus", () => {
    const handlers = actions();
    const instance = manager(handlers);
    const layer = document.createElement("div");
    layer.className = "qs-palette-layer";
    document.body.append(layer);

    press("k");
    expect(handlers.palette).not.toHaveBeenCalled();
    layer.remove();

    const dialog = document.createElement("div");
    dialog.className = "qs-dialog-layer";
    document.body.append(dialog);
    press("k");
    expect(handlers.palette).not.toHaveBeenCalled();
    const menu = document.createElement("div");
    menu.className = "qs-menu";
    document.body.append(menu);
    press("k");
    expect(handlers.palette).not.toHaveBeenCalled();
    instance.dispose();
  });

  it("ignores keys typed inside the terminal search overlay", () => {
    const handlers = actions();
    const instance = manager(handlers, { palette: "Mod+Shift+P" });
    const search = document.createElement("div");
    search.className = "qs-terminal-search";
    const input = document.createElement("input");
    search.append(input);
    document.body.append(search);

    input.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "P",
        ctrlKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );

    expect(handlers.palette).not.toHaveBeenCalled();
    instance.dispose();
  });

  it("dispatches tab cycling and ignores unmatched chords", () => {
    const handlers = actions();
    const instance = manager(handlers);

    press("Tab");
    expect(handlers.nextTab).toHaveBeenCalledTimes(1);
    press("Tab", { shiftKey: true });
    expect(handlers.previousTab).toHaveBeenCalledTimes(1);

    const unmatched = press("q");
    expect(unmatched.defaultPrevented).toBe(false);
    instance.dispose();
  });

  it("stops listening after dispose", () => {
    const handlers = actions();
    const instance = manager(handlers);
    instance.dispose();

    press("k");
    expect(handlers.palette).not.toHaveBeenCalled();
  });
});
