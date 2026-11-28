import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IpcError } from "../ipc/errors";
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

function started(taskId: string): TransferEvent {
  return { type: "taskStarted", payload: { taskId } };
}

function fileStarted(
  taskId: string,
  name = "a.txt",
): TransferEvent {
  return {
    type: "fileStarted",
    payload: {
      taskId,
      fileId: "f1",
      name,
      source: `C:/tmp/${name}`,
      target: `/home/qs/${name}`,
      size: 2000,
    },
  };
}

function taskFailed(taskId: string, message = "权限不足"): TransferEvent {
  return { type: "taskFailed", payload: { taskId, message } };
}

function fileDone(taskId: string): TransferEvent {
  return { type: "fileDone", payload: { taskId, fileId: "f1" } };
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

function mount(options: {
  onError?: (message: string) => void;
  cancelFile?: () => Promise<void>;
} = {}) {
  const api = options.cancelFile
    ? ({ sftpCancelFile: options.cancelFile } as unknown as TransferApi)
    : ({} as TransferApi);
  const t1 = new TransferStore(api);
  const t2 = new TransferStore({} as TransferApi);
  const { source, setActive } = tabSource("t1");
  const popover = new TransferPopover({
    storeForTab: (id) => (id === "t1" ? t1 : id === "t2" ? t2 : null),
    tabs: source,
    onError: options.onError,
  });
  document.body.append(popover.button, popover.element);
  return { popover, t1, t2, setActive };
}

async function flush(times = 8): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await Promise.resolve();
  }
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

  it("opens through the public command-palette entry point", () => {
    const { popover, t1 } = mount();
    t1.applyEvent(queued("task-1"));
    popover.open();
    expect(popover.element.hidden).toBe(false);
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

  it("restores focus after a store update destroys the focused control", () => {
    const { popover, t1 } = mount();
    t1.applyEvent(queued("task-1"));
    t1.applyEvent(started("task-1"));
    t1.applyEvent(fileStarted("task-1"));

    popover.button.click();
    const cancel = popover.element.querySelector<HTMLButtonElement>(
      ".qs-transfer-file-cancel",
    )!;
    cancel.focus();
    expect(document.activeElement).toBe(cancel);

    t1.applyEvent(fileDone("task-1"));
    expect(document.activeElement).not.toBe(cancel);

    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(popover.element.hidden).toBe(true);
    expect(document.activeElement).toBe(popover.button);
  });

  it("signals task failures through onError and a retained error badge", () => {
    const onError = vi.fn();
    const { popover, t1 } = mount({ onError });
    t1.applyEvent(queued("task-1"));
    t1.applyEvent(started("task-1"));
    t1.applyEvent(taskFailed("task-1"));

    const badge = popover.button.querySelector<HTMLElement>(
      ".qs-transfer-badge",
    )!;
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(
      "传输失败，打开传输面板查看详情。",
    );
    expect(badge.hidden).toBe(false);
    expect(badge.textContent).toBe("!");
    expect(badge.classList.contains("is-error")).toBe(true);
    expect(popover.button.getAttribute("aria-label")).toContain("失败");

    t1.dismissFinished();
    expect(badge.hidden).toBe(true);
  });

  it("reports cancel errors through onError", async () => {
    const onError = vi.fn();
    const { popover, t1 } = mount({
      onError,
      cancelFile: async () => {
        throw new IpcError("network", "网络错误");
      },
    });
    t1.applyEvent(queued("task-1"));
    t1.applyEvent(started("task-1"));
    t1.applyEvent(fileStarted("task-1"));

    popover.button.click();
    popover.element
      .querySelector<HTMLButtonElement>(".qs-transfer-file-cancel")!
      .click();
    await flush();
    expect(onError).toHaveBeenCalledWith("网络错误");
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
    expect(rule).toContain("width: min(480px, calc(100vw - 24px))");
    expect(rule).toContain("max-height: min(64vh, 560px)");
    expect(rule).toContain("z-index: var(--qs-z-popover)");
    expect(tokensCss).toContain("--qs-z-popover: 100;");
  });
});
