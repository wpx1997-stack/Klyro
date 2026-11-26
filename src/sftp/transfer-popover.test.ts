import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { TransferEvent } from "../ipc/types";
import { TransferPopover } from "./transfer-popover";
import { TransferStore, type TransferApi } from "./transfer-store";

function queued(taskId: string, totalFiles = 1): TransferEvent {
  return {
    type: "taskQueued",
    payload: {
      taskId,
      direction: "upload",
      totalFiles,
      totalBytes: totalFiles * 1000,
    },
  };
}

function tabSource(initial: string | null) {
  let active = initial;
  const listeners = new Set<() => void>();
  return {
    source: {
      activeTabId: () => active,
      titleFor: (id: string) =>
        id === "t1" ? "生产" : id === "t2" ? "测试" : "",
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    setActive(id: string | null) {
      active = id;
      for (const listener of listeners) {
        listener();
      }
    },
  };
}

function mount() {
  const t1 = new TransferStore({} as TransferApi);
  const t2 = new TransferStore({} as TransferApi);
  const { source, setActive } = tabSource("t1");
  const popover = new TransferPopover({
    storeForTab: (id) => (id === "t1" ? t1 : id === "t2" ? t2 : null),
    tabs: source,
  });
  document.body.append(popover.button, popover.element);
  return { popover, t1, t2, setActive };
}

afterEach(() => document.body.replaceChildren());

describe("TransferPopover", () => {
  it("opens with the active tab title and closes from the button", () => {
    const { popover, t1 } = mount();
    t1.applyEvent(queued("task-1"));

    popover.button.click();
    expect(popover.element.hidden).toBe(false);
    expect(popover.button.getAttribute("aria-expanded")).toBe("true");
    expect(popover.element.textContent).toContain("传输 · 生产");
    expect(popover.element.textContent).toContain("0/1");
    expect(document.activeElement).toBe(popover.element);

    popover.button.click();
    expect(popover.element.hidden).toBe(true);
    expect(popover.button.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(popover.button);
  });

  it("closes on Escape, outside pointerdown and the panel close button", () => {
    const { popover, t1 } = mount();
    t1.applyEvent(queued("task-1"));

    popover.button.click();
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(popover.element.hidden).toBe(true);

    popover.button.click();
    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(popover.element.hidden).toBe(true);

    popover.button.click();
    popover.element
      .querySelector<HTMLButtonElement>(".qs-transfer-close")!
      .click();
    expect(popover.element.hidden).toBe(true);
  });

  it("does not close on a pointerdown inside the popover", () => {
    const { popover, t1 } = mount();
    t1.applyEvent(queued("task-1"));
    popover.button.click();
    popover.element.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(popover.element.hidden).toBe(false);
  });

  it("switches content and badge with the active tab", () => {
    const { popover, t1, t2, setActive } = mount();
    t1.applyEvent(queued("task-1", 1));
    t2.applyEvent(queued("task-2", 3));
    const badge = popover.button.querySelector<HTMLElement>(
      ".qs-transfer-badge",
    )!;

    expect(badge.textContent).toBe("1");
    popover.button.click();
    expect(popover.element.textContent).toContain("传输 · 生产");
    expect(popover.element.textContent).toContain("0/1");

    setActive("t2");
    expect(popover.element.hidden).toBe(false);
    expect(popover.element.textContent).toContain("传输 · 测试");
    expect(popover.element.textContent).toContain("0/3");

    t2.applyEvent({
      type: "taskDone",
      payload: { taskId: "task-2", files: 0, skipped: 0, failed: 0 },
    });
    expect(badge.hidden).toBe(true);
  });

  it("closes and disables when the active tab has no transfer store", () => {
    const { popover, t1, setActive } = mount();
    t1.applyEvent(queued("task-1"));
    popover.button.click();
    expect(popover.element.hidden).toBe(false);

    setActive("home");
    expect(popover.element.hidden).toBe(true);
    expect(popover.button.disabled).toBe(true);

    setActive("t1");
    expect(popover.button.disabled).toBe(false);
  });

  it("shows an empty state when the active store has no tasks", () => {
    const { popover } = mount();
    popover.button.click();
    expect(popover.element.querySelector(".qs-transfer-empty")?.textContent).toBe(
      "暂无传输任务",
    );
  });

  it("styles the popover as a fixed, right-aligned, bounded panel", () => {
    const sftpCss = readFileSync(
      resolve(process.cwd(), "src/styles/views/sftp.css"),
      "utf8",
    );
    const tokensCss = readFileSync(
      resolve(process.cwd(), "src/styles/tokens.css"),
      "utf8",
    );
    const rule = /\.qs-transfer-popover\s*\{([^}]*)\}/.exec(sftpCss)?.[1] ?? "";
    expect(rule).toContain("position: fixed");
    expect(rule).toContain("width: min(420px, calc(100vw - 24px))");
    expect(rule).toContain("max-height: min(60vh, 520px)");
    expect(rule).toContain("z-index: var(--qs-z-popover)");
    expect(tokensCss).toContain("--qs-z-popover: 100;");
  });
});
