import { describe, expect, it, vi } from "vitest";
import type { Session } from "../ipc/types";
import type { SftpPlacement } from "../sftp/placement";
import type { WorkspaceTab } from "../workspace/store";
import {
  buildAppCommands,
  type AppCommandActions,
  type AppCommandInput,
} from "./app-commands";

function session(id: string, name: string, host: string): Session {
  return {
    id,
    name,
    folderId: null,
    host,
    port: 22,
    user: "root",
    authType: "password",
    keyPath: null,
    proxyType: "none",
    proxyHost: null,
    proxyPort: null,
    proxyUsername: null,
    jumpHost: null,
    jumpSessions: [],
    keepalive: 30,
    timeout: 10,
    autoReconnect: false,
    defaultPath: null,
    startCommand: null,
    logEnabled: false,
    tags: [name],
    note: null,
    color: "",
    favorite: false,
    lastConnectedAt: null,
    createdAt: "2026-11-26T00:00:00Z",
    updatedAt: "2026-11-26T00:00:00Z",
    forwards: [],
    credentialState: "present",
    proxyCredentialState: "not_required",
  };
}

function tab(id: string, sessionId: string, title: string): WorkspaceTab {
  return {
    id,
    sessionId,
    terminalId: `term-${id}`,
    title,
    status: "connected",
    cols: 120,
    rows: 32,
    autoReconnect: false,
    reconnectAttempt: 0,
    closeCause: null,
    exitStatus: null,
    closeReason: null,
    logIntent: null,
  };
}

function actions(): AppCommandActions {
  return {
    focusTab: vi.fn(),
    openSession: vi.fn(),
    showHome: vi.fn(),
    createSession: vi.fn(),
    openSettings: vi.fn(),
    reconnect: vi.fn(),
    closeTab: vi.fn(),
    setSftpCollapsed: vi.fn(),
    setSftpPlacement: vi.fn(),
    openTransfers: vi.fn(),
    openSessionLog: vi.fn(),
    openSplit: vi.fn(),
    closeSplit: vi.fn(),
  };
}

function appInput(
  overrides: {
    collapsed?: boolean;
    placement?: SftpPlacement;
    activeTabId?: string;
    splitOpen?: boolean;
  } = {},
): AppCommandInput {
  const sessions = [
    session("s1", "生产服务器", "10.0.0.8"),
    session("s2", "测试服务器", "10.0.0.9"),
  ];
  const tabs = [
    tab("t1", "s1", "生产服务器"),
    tab("t2", "s2", "测试服务器"),
  ];
  return {
    sessions,
    tabs,
    activeTabId: overrides.activeTabId ?? "t1",
    isSftpCollapsed: () => overrides.collapsed ?? false,
    isSplitOpen: () => overrides.splitOpen ?? false,
    placement: overrides.placement ?? "left",
    tabForSession: (sessionId) => (sessionId === "s1" ? "t1" : null),
    actions: actions(),
  };
}

describe("buildAppCommands", () => {
  it("builds actions, current-tab commands, tabs and sessions in group order", () => {
    const commands = buildAppCommands(appInput());
    expect(commands.map((command) => command.group)).toEqual([
      "操作",
      "操作",
      "操作",
      "当前标签页",
      "当前标签页",
      "当前标签页",
      "当前标签页",
      "当前标签页",
      "当前标签页",
      "当前标签页",
      "当前标签页",
      "标签页",
      "标签页",
      "会话",
      "会话",
    ]);
    const titles = commands.map((command) => command.title);
    expect(titles).toContain("返回会话管理");
    expect(titles).toContain("新建会话");
    expect(titles).toContain("打开设置");
    expect(titles).toContain("重新连接");
    expect(titles).toContain("隐藏文件树");
    expect(titles).toContain("文件区移到下方");
    expect(titles).toContain("打开传输面板");
    expect(titles).toContain("打开会话日志");
    expect(titles).not.toContain("快速连接");
  });

  it("opens session logs from the active tab command", () => {
    const input = appInput();
    buildAppCommands(input)
      .find((command) => command.id === "open-session-log")!
      .run();
    expect(input.actions.openSessionLog).toHaveBeenCalledTimes(1);
  });

  it("opens both split directions from the palette", () => {
    const input = appInput();
    const commands = buildAppCommands(input);

    commands.find((command) => command.id === "split-log-right")!.run();
    commands.find((command) => command.id === "split-log-down")!.run();

    expect(input.actions.openSplit).toHaveBeenNthCalledWith(1, "vertical");
    expect(input.actions.openSplit).toHaveBeenNthCalledWith(2, "horizontal");
  });

  it("only offers close-split while a split is open", () => {
    const closed = buildAppCommands(appInput());
    expect(
      closed.some((command) => command.id === "close-split-log"),
    ).toBe(false);

    const input = appInput({ splitOpen: true });
    const open = buildAppCommands(input);
    open.find((command) => command.id === "close-split-log")!.run();
    expect(input.actions.closeSplit).toHaveBeenCalledWith("t1");
  });

  it("focuses an already-open session instead of opening a second connection", () => {
    const input = appInput();
    const sessionCommand = buildAppCommands(input).find(
      (command) => command.id === "session-s1",
    )!;
    sessionCommand.run();
    expect(input.actions.focusTab).toHaveBeenCalledWith("t1");
    expect(input.actions.openSession).not.toHaveBeenCalled();
  });

  it("opens a closed session through the open action", () => {
    const input = appInput();
    const sessionCommand = buildAppCommands(input).find(
      (command) => command.id === "session-s2",
    )!;
    sessionCommand.run();
    expect(input.actions.openSession).toHaveBeenCalledWith(
      expect.objectContaining({ id: "s2" }),
    );
    expect(input.actions.focusTab).not.toHaveBeenCalled();
  });

  it("labels file-tree and placement commands from current state", () => {
    const hidden = buildAppCommands(
      appInput({ collapsed: true, placement: "bottom" }),
    );
    expect(
      hidden.find((command) => command.id === "toggle-files")?.title,
    ).toBe("显示文件树");
    expect(
      hidden.find((command) => command.id === "toggle-placement")?.title,
    ).toBe("文件区移到左侧");

    const shown = buildAppCommands(
      appInput({ collapsed: false, placement: "left" }),
    );
    expect(
      shown.find((command) => command.id === "toggle-files")?.title,
    ).toBe("隐藏文件树");
    expect(
      shown.find((command) => command.id === "toggle-placement")?.title,
    ).toBe("文件区移到下方");
  });

  it("omits current-tab commands on the home tab", () => {
    const commands = buildAppCommands(appInput({ activeTabId: "home" }));
    expect(
      commands.some((command) => command.group === "当前标签页"),
    ).toBe(false);
  });

  it("adds host, port and tag keywords to session commands", () => {
    const command = buildAppCommands(appInput()).find(
      (item) => item.id === "session-s1",
    )!;
    expect(command.subtitle).toContain("root@10.0.0.8:22");
    expect(command.subtitle).toContain("已打开");
    expect(command.keywords).toContain("10.0.0.8");
    expect(command.keywords).toContain("生产服务器");
  });
});
