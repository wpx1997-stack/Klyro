import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  SessionLogContent,
  SessionLogFile,
  SessionLogStatus,
} from "../ipc/types";
import type { SessionLogApi } from "./api";
import {
  SessionLogDialog,
  type SessionLogTab,
  type SessionLogTabs,
} from "./dialog";

const logA: SessionLogFile = {
  name: "20261126-164512-a1b2c3d4.log",
  size: 12_000,
  modifiedAt: "2026-11-26T16:45:12+08:00",
  active: true,
  truncated: false,
};
const logB: SessionLogFile = {
  name: "20261125-090000-b2c3d4e5.log",
  size: 20 * 1024 * 1024,
  modifiedAt: "2026-11-25T09:00:00+08:00",
  active: false,
  truncated: true,
};

function tab(overrides: Partial<SessionLogTab> = {}): SessionLogTab {
  return {
    tabId: "tab-1",
    sessionId: "s-1",
    title: "生产服务器",
    status: "connected",
    terminalId: "term-1",
    ...overrides,
  };
}

function status(overrides: Partial<SessionLogStatus> = {}): SessionLogStatus {
  return {
    state: "recording",
    fileName: logA.name,
    message: null,
    ...overrides,
  };
}

function setup(options: {
  tab?: SessionLogTab | null;
  files?: SessionLogFile[];
  initialStatus?: SessionLogStatus;
  preview?: SessionLogContent;
  pauseStatus?: SessionLogStatus;
  startStatus?: SessionLogStatus;
  pickExportPath?: (defaultName: string) => Promise<string | null>;
} = {}) {
  let active = options.tab === undefined ? tab() : options.tab;
  const listeners = new Set<() => void>();
  const tabs: SessionLogTabs = {
    activeTab: () => active,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };

  let files = [...(options.files ?? [logA, logB])];
  const listSessionLogs = vi.fn(async () => files);
  const readSessionLog = vi.fn(
    async () => options.preview ?? { content: "hello\n", truncated: false },
  );
  const exportSessionLog = vi.fn(async () => undefined);
  const deleteSessionLog = vi.fn(async (_sessionId: string, name: string) => {
    files = files.filter((file) => file.name !== name);
  });
  const pauseSessionLog = vi.fn(
    async () => options.pauseStatus ?? status({ state: "paused" }),
  );
  const startSessionLog = vi.fn(
    async () => options.startStatus ?? status({ state: "recording" }),
  );
  const sessionLogStatus = vi.fn(
    async () => options.initialStatus ?? status(),
  );
  const openSessionLogsFolder = vi.fn(async () => undefined);

  const api: SessionLogApi = {
    listSessionLogs,
    readSessionLog,
    exportSessionLog,
    deleteSessionLog,
    pauseSessionLog,
    startSessionLog,
    sessionLogStatus,
    openSessionLogsFolder,
  };

  const onLogIntent = vi.fn();
  const onError = vi.fn();
  const pickExportPath = vi.fn(
    options.pickExportPath ?? (async () => "C:/out.log"),
  );
  const dialog = new SessionLogDialog({
    api,
    tabs,
    pickExportPath,
    onLogIntent,
    onError,
  });
  document.body.append(dialog.button);

  return {
    dialog,
    api,
    onLogIntent,
    onError,
    pickExportPath,
    listSessionLogs,
    readSessionLog,
    exportSessionLog,
    deleteSessionLog,
    pauseSessionLog,
    startSessionLog,
    sessionLogStatus,
    openSessionLogsFolder,
    setActive(next: SessionLogTab | null) {
      active = next;
      for (const listener of listeners) {
        listener();
      }
    },
  };
}

async function flush(times = 10): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await Promise.resolve();
  }
}

function dialogElement(): HTMLElement {
  return document.querySelector<HTMLElement>(".qs-dialog")!;
}

afterEach(() => document.body.replaceChildren());

describe("SessionLogDialog", () => {
  it("enables the button only for a session tab and opens the dialog", async () => {
    const ctx = setup({ tab: null });
    expect(ctx.dialog.button.disabled).toBe(true);

    ctx.setActive(tab());
    expect(ctx.dialog.button.disabled).toBe(false);

    ctx.dialog.button.click();
    await flush();

    expect(dialogElement().textContent).toContain("会话日志 · 生产服务器");
    expect(dialogElement().textContent).toContain("记录中");
    expect(ctx.sessionLogStatus).toHaveBeenCalledWith("term-1");
  });

  it("lists files, marks active/truncated and previews the first file", async () => {
    const ctx = setup();
    ctx.dialog.button.click();
    await flush();

    const files = dialogElement().querySelectorAll(".qs-session-log-file");
    expect(files).toHaveLength(2);
    expect(files[0].classList.contains("is-active")).toBe(true);
    expect(files[0].querySelector(".qs-session-log-active")).not.toBeNull();
    expect(files[1].querySelector(".qs-session-log-truncated")).not.toBeNull();
    expect(ctx.readSessionLog).toHaveBeenCalledWith("s-1", logA.name);
    expect(
      dialogElement().querySelector(".qs-session-log-preview")?.textContent,
    ).toContain("hello");
  });

  it("shows an empty state when there are no logs", async () => {
    setup({ files: [], initialStatus: status({ state: "idle", fileName: null }) })
      .dialog.button.click();
    await flush();

    expect(dialogElement().textContent).toContain("还没有会话日志");
  });

  it("pauses and resumes recording and reports the intent", async () => {
    const ctx = setup();
    ctx.dialog.button.click();
    await flush();

    dialogElement().querySelector<HTMLButtonElement>(".qs-session-log-toggle")!
      .click();
    await flush();
    expect(ctx.pauseSessionLog).toHaveBeenCalledWith("term-1");
    expect(ctx.onLogIntent).toHaveBeenCalledWith("tab-1", false);
    expect(dialogElement().textContent).toContain("已暂停");

    dialogElement().querySelector<HTMLButtonElement>(".qs-session-log-toggle")!
      .click();
    await flush();
    expect(ctx.startSessionLog).toHaveBeenCalledWith("term-1", "s-1");
    expect(ctx.onLogIntent).toHaveBeenCalledWith("tab-1", true);
  });

  it("keeps old logs available but disables recording when disconnected", async () => {
    setup({ tab: tab({ status: "disconnected", terminalId: null }) })
      .dialog.button.click();
    await flush();

    const toggle = dialogElement().querySelector<HTMLButtonElement>(
      ".qs-session-log-toggle",
    )!;
    expect(toggle.disabled).toBe(true);
    expect(dialogElement().querySelectorAll(".qs-session-log-file")).toHaveLength(
      2,
    );
  });

  it("exports the selected file and ignores a cancelled picker", async () => {
    const ctx = setup();
    ctx.dialog.button.click();
    await flush();

    dialogElement().querySelector<HTMLButtonElement>(".qs-session-log-export")!
      .click();
    await flush();
    expect(ctx.exportSessionLog).toHaveBeenCalledWith(
      "s-1",
      logA.name,
      "C:/out.log",
    );

    const cancelled = setup({ pickExportPath: async () => null });
    cancelled.dialog.button.click();
    await flush();
    dialogElement().querySelector<HTMLButtonElement>(".qs-session-log-export")!
      .click();
    await flush();
    expect(cancelled.exportSessionLog).not.toHaveBeenCalled();
  });

  it("deletes after confirmation but never the active file", async () => {
    const ctx = setup();
    ctx.dialog.button.click();
    await flush();

    const exportButton = dialogElement().querySelector<HTMLButtonElement>(
      ".qs-session-log-delete",
    )!;
    // Active file selected: delete disabled.
    expect(exportButton.disabled).toBe(true);

    dialogElement()
      .querySelectorAll<HTMLButtonElement>(".qs-session-log-file")[1]
      .click();
    await flush();
    expect(exportButton.disabled).toBe(false);

    exportButton.click();
    await flush(2);
    const dialogs = document.querySelectorAll<HTMLElement>(".qs-dialog");
    const confirm = dialogs[dialogs.length - 1];
    expect(confirm.textContent).toContain("删除会话日志");
    confirm.querySelector<HTMLButtonElement>(".qs-btn-danger")!.click();
    await flush();

    expect(ctx.deleteSessionLog).toHaveBeenCalledWith("s-1", logB.name);
  });

  it("reports load failures and keeps the dialog open", async () => {
    const ctx = setup();
    ctx.listSessionLogs.mockRejectedValueOnce({
      code: "io",
      message: "读取失败",
    });
    ctx.dialog.button.click();
    await flush();

    expect(ctx.onError).toHaveBeenCalledWith("读取失败");
    expect(document.querySelector(".qs-dialog")).not.toBeNull();
  });

  it("refreshes against a reconnected terminal on the same tab", async () => {
    const ctx = setup();
    ctx.dialog.button.click();
    await flush();
    expect(ctx.sessionLogStatus).toHaveBeenLastCalledWith("term-1");

    ctx.setActive(tab({ terminalId: "term-2", status: "connecting" }));
    await flush();

    expect(ctx.sessionLogStatus).toHaveBeenLastCalledWith("term-2");
    expect(dialogElement().textContent).toContain("未连接");
  });

  it("remembers a pause that finishes after the dialog closes", async () => {
    let resolvePause!: (value: SessionLogStatus) => void;
    const ctx = setup();
    ctx.pauseSessionLog.mockReturnValueOnce(
      new Promise((resolve) => {
        resolvePause = resolve;
      }),
    );
    ctx.dialog.button.click();
    await flush();

    dialogElement().querySelector<HTMLButtonElement>(".qs-session-log-toggle")!
      .click();
    await flush(2);
    ctx.setActive(null);
    resolvePause(status({ state: "paused" }));
    await flush();

    expect(ctx.onLogIntent).toHaveBeenCalledWith("tab-1", false);
  });

  it("closes when the active tab changes", async () => {
    const ctx = setup();
    ctx.dialog.button.click();
    await flush();
    expect(document.querySelector(".qs-dialog")).not.toBeNull();

    ctx.setActive(tab({ tabId: "tab-2", title: "测试" }));
    expect(document.querySelector(".qs-dialog")).toBeNull();
  });

  it("shows the tail notice when a preview is truncated", async () => {
    setup({ preview: { content: "tail", truncated: true } }).dialog.button.click();
    await flush();

    expect(
      dialogElement().querySelector(".qs-session-log-notice")?.textContent,
    ).toContain("仅显示末尾部分");
  });
});
