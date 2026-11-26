import { describe, expect, it, vi } from "vitest";
import type { QuickCommand } from "./quick-command";
import { sendSnippet, type SnippetSendTab } from "./send-snippet";

const command: QuickCommand = {
  id: "a",
  name: "查看磁盘",
  command: "df -h",
  category: "系统",
  description: "",
  source: "user",
  requiresInput: false,
};

function setup(options: {
  tabId?: string | null;
  tab?: SnippetSendTab | null;
  controller?: { write: (id: string, data: string) => void; focus: (id: string) => void } | null;
  execute?: boolean;
  source?: "builtin" | "user";
} = {}) {
  const write = vi.fn();
  const focus = vi.fn();
  const onUnavailable = vi.fn();
  const onUsed = vi.fn();
  const controller =
    options.controller === undefined
      ? { write, focus }
      : options.controller;
  const activeTabId =
    options.tabId === undefined ? "tab-1" : options.tabId;
  const tab =
    options.tab === undefined ? { status: "connected" } : options.tab;

  const sent = sendSnippet({
    command: { ...command, source: options.source ?? "user" },
    execute: options.execute ?? false,
    workspace: {
      activeTabId: () => activeTabId,
      tabForId: () => tab,
    },
    controller: () => controller,
    onUnavailable,
    onUsed,
  });

  return { sent, write, focus, onUnavailable, onUsed };
}

describe("sendSnippet", () => {
  it("inserts without Enter and focuses the terminal", () => {
    const { sent, write, focus, onUnavailable, onUsed } = setup();

    expect(sent).toBe(true);
    expect(write).toHaveBeenCalledWith("tab-1", "df -h");
    expect(focus).toHaveBeenCalledWith("tab-1");
    expect(onUsed).toHaveBeenCalledWith("a");
    expect(onUnavailable).not.toHaveBeenCalled();
  });

  it("runs with a carriage return", () => {
    const { write } = setup({ execute: true });
    expect(write).toHaveBeenCalledWith("tab-1", "df -h\r");
  });

  it("does not record a built-in command as used", () => {
    const { write, onUsed } = setup({ source: "builtin" });

    expect(write).toHaveBeenCalledWith("tab-1", "df -h");
    expect(onUsed).not.toHaveBeenCalled();
  });

  it.each([
    ["no active tab", { tabId: null }],
    ["the home tab", { tabId: "home", tab: null }],
    ["a connecting tab", { tab: { status: "connecting" } }],
    ["a disconnected tab", { tab: { status: "disconnected" } }],
    ["no controller", { controller: null }],
  ])("reports %s instead of writing", (_label, options) => {
    const { sent, write, focus, onUnavailable, onUsed } = setup(options);

    expect(sent).toBe(false);
    expect(write).not.toHaveBeenCalled();
    expect(focus).not.toHaveBeenCalled();
    expect(onUsed).not.toHaveBeenCalled();
    expect(onUnavailable).toHaveBeenCalledTimes(1);
  });
});
