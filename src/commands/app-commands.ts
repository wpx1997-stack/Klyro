/**
 * Builds the topbar command palette entries from the current app state.
 * Pure: all side effects arrive through the injected action callbacks.
 */

import type { Session } from "../ipc/types";
import type { SftpPlacement } from "../sftp/placement";
import type { SplitDirection } from "../workspace/split-log";
import { HOME_TAB_ID, type WorkspaceTab } from "../workspace/store";
import type { PaletteCommand } from "./command-palette";

export interface AppCommandActions {
  focusTab(tabId: string): void;
  openSession(session: Session): void;
  showHome(): void;
  createSession(): void;
  openSettings(): void;
  reconnect(tabId: string): void;
  closeTab(tabId: string): void;
  setSftpCollapsed(tabId: string, collapsed: boolean): void;
  setSftpPlacement(placement: SftpPlacement): void;
  openTransfers(): void;
  openSessionLog(): void;
  openSplit(direction: SplitDirection): void;
  closeSplit(tabId: string): void;
}

export interface AppCommandInput {
  sessions: readonly Session[];
  tabs: readonly WorkspaceTab[];
  activeTabId: string;
  isSftpCollapsed(tabId: string): boolean;
  isSplitOpen(tabId: string): boolean;
  placement: SftpPlacement;
  tabForSession(sessionId: string): string | null;
  actions: AppCommandActions;
}

function sessionForTab(
  sessions: readonly Session[],
  tab: WorkspaceTab,
): Session | undefined {
  return sessions.find((session) => session.id === tab.sessionId);
}

export function buildAppCommands(input: AppCommandInput): PaletteCommand[] {
  const { actions } = input;
  const commands: PaletteCommand[] = [
    {
      id: "home",
      group: "操作",
      title: "返回会话管理",
      subtitle: "查看全部会话与分组",
      keywords: "home 首页 会话 管理",
      iconId: "i-layers",
      run: () => actions.showHome(),
    },
    {
      id: "new-session",
      group: "操作",
      title: "新建会话",
      subtitle: "配置新的 SSH 连接",
      keywords: "new session 新建 会话 连接",
      iconId: "i-plus",
      run: () => actions.createSession(),
    },
    {
      id: "settings",
      group: "操作",
      title: "打开设置",
      subtitle: "外观、终端与快捷键",
      keywords: "settings 设置 配置 主题 字体",
      iconId: "i-settings",
      run: () => actions.openSettings(),
    },
  ];

  const activeTab =
    input.activeTabId === HOME_TAB_ID
      ? undefined
      : input.tabs.find((tab) => tab.id === input.activeTabId);
  if (activeTab) {
    const collapsed = input.isSftpCollapsed(activeTab.id);
    const bottom = input.placement === "bottom";
    commands.push(
      {
        id: "reconnect",
        group: "当前标签页",
        title: "重新连接",
        subtitle: activeTab.title,
        keywords: "reconnect 重连 重新连接",
        iconId: "i-refresh",
        run: () => actions.reconnect(activeTab.id),
      },
      {
        id: "close-tab",
        group: "当前标签页",
        title: "关闭当前标签页",
        subtitle: activeTab.title,
        keywords: "close 关闭 标签页 会话",
        iconId: "i-x",
        run: () => actions.closeTab(activeTab.id),
      },
      {
        id: "toggle-files",
        group: "当前标签页",
        title: collapsed ? "显示文件树" : "隐藏文件树",
        subtitle: activeTab.title,
        keywords: "files 文件树 侧栏 文件区",
        iconId: "i-panel-left",
        run: () => actions.setSftpCollapsed(activeTab.id, !collapsed),
      },
      {
        id: "toggle-placement",
        group: "当前标签页",
        title: bottom ? "文件区移到左侧" : "文件区移到下方",
        subtitle: activeTab.title,
        keywords: "layout 布局 文件区 左侧 底部",
        iconId: bottom ? "i-panel-left" : "i-panel-bottom",
        run: () =>
          actions.setSftpPlacement(bottom ? "left" : "bottom"),
      },
      {
        id: "open-transfers",
        group: "当前标签页",
        title: "打开传输面板",
        subtitle: activeTab.title,
        keywords: "transfer 传输 上传 下载 进度",
        iconId: "i-activity",
        run: () => actions.openTransfers(),
      },
      {
        id: "open-session-log",
        group: "当前标签页",
        title: "打开会话日志",
        subtitle: activeTab.title,
        keywords: "session log 会话 日志 录制 导出",
        iconId: "i-log",
        run: () => actions.openSessionLog(),
      },
    );

    const connected =
      activeTab.status === "connected" && activeTab.terminalId !== null;
    if (connected) {
      commands.push(
        {
          id: "split-log-right",
          group: "当前标签页",
          title: "向右分屏查看日志",
          subtitle: activeTab.title,
          keywords: "split log 分屏 日志 右侧 垂直",
          iconId: "i-columns",
          run: () => actions.openSplit("vertical"),
        },
        {
          id: "split-log-down",
          group: "当前标签页",
          title: "向下分屏查看日志",
          subtitle: activeTab.title,
          keywords: "split log 分屏 日志 下方 水平",
          iconId: "i-rows",
          run: () => actions.openSplit("horizontal"),
        },
      );
    }
    if (input.isSplitOpen(activeTab.id)) {
      commands.push({
        id: "close-split-log",
        group: "当前标签页",
        title: "关闭日志分屏",
        subtitle: activeTab.title,
        keywords: "close split log 关闭 分屏 日志",
        iconId: "i-x",
        run: () => actions.closeSplit(activeTab.id),
      });
    }
  }

  for (const tab of input.tabs) {
    const session = sessionForTab(input.sessions, tab);
    commands.push({
      id: `tab-${tab.id}`,
      group: "标签页",
      title: tab.title,
      subtitle: session
        ? `${session.user}@${session.host}`
        : `状态：${tab.status}`,
      keywords: `tab 标签 ${tab.title} ${session?.host ?? ""}`,
      iconId: "i-terminal",
      run: () => actions.focusTab(tab.id),
    });
  }

  for (const session of input.sessions) {
    const openTabId = input.tabForSession(session.id);
    commands.push({
      id: `session-${session.id}`,
      group: "会话",
      title: session.name,
      subtitle: `${session.user}@${session.host}:${session.port}${
        openTabId ? " · 已打开" : ""
      }`,
      keywords: [
        "connect",
        "连接",
        session.name,
        session.user,
        session.host,
        String(session.port),
        ...session.tags,
      ].join(" "),
      iconId: "i-plug",
      run: () => {
        const tabId = input.tabForSession(session.id);
        if (tabId) {
          actions.focusTab(tabId);
        } else {
          actions.openSession(session);
        }
      },
    });
  }

  return commands;
}
