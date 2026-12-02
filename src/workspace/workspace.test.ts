import { afterEach, describe, expect, it, vi } from "vitest";
import { renderShell } from "../app";
import type { Session } from "../ipc/types";
import { el } from "../lib/dom";
import { SftpPanel } from "../sftp/panel";
import { AppStore } from "../store/app-store";
import { WorkspaceStore, type WorkspaceTab } from "./store";
import {
  createWorkspaceView,
  type SftpPanelLike,
  type SplitLogPaneLike,
  type SplitPaneCallbacks,
  type WorkspaceSessionSource,
  type WorkspaceViewOptions,
} from "./workspace";

function session(overrides: Partial<Session> & { id: string }): Session {
  return {
    id: overrides.id,
    name: overrides.name ?? "生产服务器",
    folderId: null,
    host: overrides.host ?? "10.0.0.8",
    port: overrides.port ?? 2222,
    user: overrides.user ?? "deploy",
    authType: overrides.authType ?? "key",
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
    logEnabled: overrides.logEnabled ?? false,
    tags: [],
    note: null,
    color: "blue",
    favorite: false,
    lastConnectedAt: null,
    createdAt: "2026-11-24T00:00:00Z",
    updatedAt: "2026-11-24T00:00:00Z",
    forwards: [],
    credentialState: "present",
    proxyCredentialState: "not_required",
  };
}

function tab(overrides: Partial<WorkspaceTab> & Pick<WorkspaceTab, "id" | "sessionId">): WorkspaceTab {
  return {
    id: overrides.id,
    sessionId: overrides.sessionId,
    terminalId: overrides.terminalId ?? null,
    title: overrides.title ?? "生产服务器",
    status: overrides.status ?? "connected",
    cols: overrides.cols ?? 120,
    rows: overrides.rows ?? 32,
    autoReconnect: false,
    reconnectAttempt: overrides.reconnectAttempt ?? 0,
    closeCause: overrides.closeCause ?? null,
    exitStatus: overrides.exitStatus ?? null,
    closeReason: overrides.closeReason ?? null,
    logIntent: overrides.logIntent ?? null,
  };
}

function source(sessions: Session[]): WorkspaceSessionSource {
  return {
    snapshot: () => ({ sessions }),
    subscribe: () => () => {},
  };
}

function mount(
  options: WorkspaceViewOptions = {},
  sessions: Session[] = [session({ id: "s1" })],
) {
  const root = el("div", "qs-app");
  document.body.append(root);
  const appStore = new AppStore();
  const workspaceStore = new WorkspaceStore();
  const home = el("div", "qs-home");
  const view = createWorkspaceView(workspaceStore, source(sessions), options);
  renderShell(root, home, view, appStore, workspaceStore);
  return { root, home, view, workspaceStore };
}

interface FakeSftpPanel {
  element: HTMLElement;
  open: ReturnType<typeof vi.fn>;
  rebind: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  setCollapsed: ReturnType<typeof vi.fn>;
  setPlacement: ReturnType<typeof vi.fn>;
  followCwd: ReturnType<typeof vi.fn>;
  selectedPath: ReturnType<typeof vi.fn>;
  currentPath: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
}

function fakeSftpPanel(): FakeSftpPanel {
  return {
    element: el("div", "fake-sftp-panel"),
    open: vi.fn(),
    rebind: vi.fn(),
    close: vi.fn(),
    setCollapsed: vi.fn(),
    setPlacement: vi.fn(),
    followCwd: vi.fn(),
    selectedPath: vi.fn(() => null),
    currentPath: vi.fn(() => null),
    dispose: vi.fn(),
  };
}

function mountWithSftp(
  options: WorkspaceViewOptions = {},
  sessions: Session[] = [session({ id: "s1" })],
) {
  const panels: FakeSftpPanel[] = [];
  const mounted = mount(
    {
      ...options,
      createSftpPanel: () => {
        const panel = fakeSftpPanel();
        panels.push(panel);
        return panel as unknown as SftpPanelLike;
      },
    },
    sessions,
  );
  return { ...mounted, panels };
}

afterEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
});

describe("workspace view", () => {
  it("renders a fixed home tab and the empty workspace state", () => {
    const { root, home, view } = mount();

    const homeTab = root.querySelector<HTMLElement>(".qs-tab-home");
    expect(homeTab?.textContent).toContain("会话管理");
    expect(homeTab?.querySelector(".qs-tab-close")).toBeNull();
    expect(view.element.classList.contains("is-home")).toBe(true);
    expect(home.hidden).toBe(false);
    expect(view.element.textContent).toContain("打开一个会话开始");
    expect(view.statusbar.textContent).not.toContain("ms");
    expect(root.querySelector(".qs-topbar")?.textContent).not.toContain(
      "快速连接",
    );
  });

  it("shows the session log state in the status bar", () => {
    const { view, workspaceStore } = mount({}, [
      session({ id: "s1", logEnabled: true }),
    ]);
    workspaceStore.addTab(tab({ id: "t1", sessionId: "s1" }));

    expect(view.statusbar.textContent).toContain("日志");
    expect(view.statusbar.textContent).toContain("记录中");
    expect(view.statusbar.querySelector('use[href="#i-log"]')).not.toBeNull();

    workspaceStore.setLogIntent("t1", false);
    expect(view.statusbar.textContent).toContain("已暂停");

    workspaceStore.setStatus("t1", "disconnected");
    workspaceStore.setLogIntent("t1", null);
    expect(view.statusbar.textContent).toContain("已启用");
  });

  it("activates a tab, hides home, and shows session details in the status bar", () => {
    const { home, view, workspaceStore } = mount();

    workspaceStore.addTab(tab({ id: "t1", sessionId: "s1" }));

    expect(home.hidden).toBe(true);
    expect(view.element.classList.contains("is-home")).toBe(false);
    expect(view.element.querySelector<HTMLElement>(".qs-workspace-empty")?.hidden).toBe(true);

    const terminalTab = view.element.querySelector<HTMLElement>(".qs-tab-terminal");
    expect(terminalTab?.textContent).toContain("生产服务器");
    expect(terminalTab?.querySelector(".qs-tab-close")).not.toBeNull();
    expect(terminalTab?.classList.contains("is-active")).toBe(true);

    const status = view.statusbar.textContent ?? "";
    expect(status).toContain("生产服务器");
    expect(status).toContain("deploy@10.0.0.8:2222");
    expect(status).toContain("密钥认证");
    expect(status).toContain("已连接");
    expect(status).toContain("120 × 32");
    expect(status).not.toContain("ms");
  });

  it("returns home when the home tab is clicked", () => {
    const { root, home, view, workspaceStore } = mount();
    workspaceStore.addTab(tab({ id: "t1", sessionId: "s1" }));

    root.querySelector<HTMLElement>(".qs-tab-home")!.click();

    expect(workspaceStore.snapshot().activeTabId).toBe("home");
    expect(home.hidden).toBe(false);
    expect(view.element.classList.contains("is-home")).toBe(true);
    expect(root.querySelector(".qs-home")).toBe(home);
  });

  it("uses a lock icon for password auth in the status bar", () => {
    const { view, workspaceStore } = mount({}, [
      session({ id: "s1", authType: "password" }),
    ]);
    workspaceStore.addTab(tab({ id: "t1", sessionId: "s1" }));

    expect(view.statusbar.textContent).toContain("密码认证");
    expect(
      view.statusbar.querySelector('use[href="#i-lock"]'),
    ).not.toBeNull();
    expect(view.statusbar.querySelector('use[href="#i-key"]')).toBeNull();
  });

  it("closes a tab from its close button and falls back to home", () => {
    const { root, home, view, workspaceStore } = mount();
    workspaceStore.addTab(tab({ id: "t1", sessionId: "s1" }));

    root.querySelector<HTMLButtonElement>(".qs-tab-terminal .qs-tab-close")!.click();

    expect(workspaceStore.snapshot().tabs).toHaveLength(0);
    expect(workspaceStore.snapshot().activeTabId).toBe("home");
    expect(home.hidden).toBe(false);
    expect(view.element.querySelector(".qs-tab-terminal")).toBeNull();
    expect(view.element.querySelector<HTMLElement>(".qs-workspace-empty")?.hidden).toBe(false);
    expect(view.element.textContent).toContain("打开一个会话开始");
  });

  it("renders status dots and sizes for store updates", () => {
    const { view, workspaceStore } = mount();
    workspaceStore.addTab(tab({ id: "t1", sessionId: "s1", status: "connecting" }));
    workspaceStore.setSize("t1", 132, 43);

    expect(view.element.querySelector(".qs-tab-terminal .qs-status-dot.is-connecting")).not.toBeNull();
    expect(view.statusbar.textContent).toContain("132 × 43");

    workspaceStore.setStatus("t1", "disconnected");
    expect(view.element.querySelector(".qs-tab-terminal .qs-status-dot.is-disconnected")).not.toBeNull();
    expect(view.statusbar.textContent).toContain("已断开");
  });

  it("shows a localized disconnect banner and reconnects from its action", () => {
    const onReconnectTab = vi.fn();
    const { view, workspaceStore } = mount({ onReconnectTab });
    workspaceStore.addTab(
      tab({
        id: "t1",
        sessionId: "s1",
        status: "disconnected",
        closeCause: "network",
        closeReason: "connection reset",
        reconnectAttempt: 2,
      }),
    );

    const banner = view
      .paneFor("t1")!
      .querySelector<HTMLElement>(".qs-terminal-banner");
    expect(banner).not.toBeNull();
    expect(banner?.classList.contains("is-disconnected")).toBe(true);
    expect(banner?.textContent).toContain("连接已断开");
    expect(banner?.textContent).toContain("网络连接中断");
    expect(banner?.textContent).toContain("connection reset");
    expect(banner?.textContent).toContain("自动重连 2/3");

    const action = banner!.querySelector<HTMLButtonElement>("button")!;
    expect(action.textContent).toContain("重新连接");
    action.click();
    expect(onReconnectTab).toHaveBeenCalledWith("t1");
  });

  it("labels an exited terminal with 重新打开 and its exit code", () => {
    const { view, workspaceStore } = mount();
    workspaceStore.addTab(
      tab({
        id: "t1",
        sessionId: "s1",
        status: "exited",
        closeCause: "remote_exit",
        exitStatus: 0,
      }),
    );

    const banner = view.paneFor("t1")!.querySelector(".qs-terminal-banner");
    expect(banner?.classList.contains("is-exited")).toBe(true);
    expect(banner?.textContent).toContain("终端已退出");
    expect(banner?.textContent).toContain("退出码 0");
    expect(banner?.querySelector("button")?.textContent).toContain("重新打开");
  });

  it("labels error banners with 重试 and hides banners while connecting/connected", () => {
    const { view, workspaceStore } = mount();
    workspaceStore.addTab(
      tab({
        id: "t1",
        sessionId: "s1",
        status: "error",
        closeCause: "unknown",
        closeReason: "boom",
      }),
    );

    const pane = view.paneFor("t1")!;
    const banner = pane.querySelector(".qs-terminal-banner");
    expect(banner?.classList.contains("is-error")).toBe(true);
    expect(banner?.textContent).toContain("终端出错");
    expect(banner?.textContent).toContain("boom");
    expect(banner?.querySelector("button")?.textContent).toContain("重试");

    workspaceStore.setStatus("t1", "connecting");
    expect(pane.querySelector(".qs-terminal-banner")).toBeNull();

    workspaceStore.setStatus("t1", "connected");
    expect(pane.querySelector(".qs-terminal-banner")).toBeNull();

    workspaceStore.setStatus("t1", "disconnected");
    expect(pane.querySelector(".qs-terminal-banner")).not.toBeNull();
  });

  it("keeps tab nodes when only the status changes", () => {
    const { view, workspaceStore } = mount();
    workspaceStore.addTab(tab({ id: "t1", sessionId: "s1" }));

    const before = view.element.querySelector<HTMLElement>(
      ".qs-tab-terminal",
    );
    workspaceStore.setStatus("t1", "disconnected");
    const after = view.element.querySelector<HTMLElement>(".qs-tab-terminal");

    expect(after).toBe(before);
    expect(after?.querySelector(".qs-status-dot.is-disconnected")).not.toBeNull();
  });

  it("routes close button and middle click through onCloseTab", () => {
    const onCloseTab = vi.fn();
    const { root, workspaceStore } = mount({ onCloseTab });
    workspaceStore.addTab(tab({ id: "t1", sessionId: "s1" }));

    root.querySelector<HTMLButtonElement>(".qs-tab-terminal .qs-tab-close")!.click();
    expect(onCloseTab).toHaveBeenCalledWith("t1");
    // The callback owns teardown; the view must not remove the tab itself.
    expect(workspaceStore.tabForId("t1")).toBeDefined();

    const tabNode = root.querySelector<HTMLElement>(".qs-tab-terminal")!;
    tabNode.dispatchEvent(new MouseEvent("auxclick", { button: 1, bubbles: true }));
    expect(onCloseTab).toHaveBeenCalledTimes(2);
    expect(onCloseTab).toHaveBeenLastCalledWith("t1");
  });

  it("offers close, bulk close, and duplicate actions on a tab menu", () => {
    const onCloseTab = vi.fn();
    const onCloseTabs = vi.fn();
    const onDuplicateTab = vi.fn();
    const { root, workspaceStore } = mount({
      onCloseTab,
      onCloseTabs,
      onDuplicateTab,
    });
    workspaceStore.addTab(tab({ id: "t1", sessionId: "s1" }));
    workspaceStore.addTab(tab({ id: "t2", sessionId: "s2" }));
    workspaceStore.addTab(tab({ id: "t3", sessionId: "s3" }));
    workspaceStore.focusTab("t2");
    const tabNode = root.querySelectorAll<HTMLElement>(".qs-tab-terminal")[1];

    const openMenu = (): HTMLButtonElement[] => {
      const event = new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 40,
        clientY: 60,
      });
      tabNode.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      return Array.from(document.querySelectorAll(".qs-menu__item"));
    };

    let items = openMenu();
    expect(items.map((item) => item.textContent)).toEqual([
      "向右分屏查看日志",
      "向下分屏查看日志",
      "关闭",
      "关闭左侧全部",
      "关闭右侧全部",
      "关闭其他选项卡",
      "复制新会话",
    ]);

    const item = (label: string): HTMLButtonElement =>
      items.find((entry) => entry.textContent === label)!;

    item("关闭").click();
    expect(onCloseTab).toHaveBeenCalledWith("t2");

    items = openMenu();
    item("关闭左侧全部").click();
    expect(onCloseTabs).toHaveBeenLastCalledWith(["t1"]);

    items = openMenu();
    item("关闭右侧全部").click();
    expect(onCloseTabs).toHaveBeenLastCalledWith(["t3"]);

    items = openMenu();
    item("关闭其他选项卡").click();
    expect(onCloseTabs).toHaveBeenLastCalledWith(["t1", "t3"]);

    items = openMenu();
    item("复制新会话").click();
    expect(onDuplicateTab).toHaveBeenCalledWith("t2");
  });

  it("does not hijack keyboard activation of a tab's close button", () => {
    const { root, workspaceStore } = mount();
    workspaceStore.addTab(tab({ id: "t1", sessionId: "s1" }));
    const close = root.querySelector<HTMLButtonElement>(
      ".qs-tab-terminal .qs-tab-close",
    )!;

    const enter = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    close.dispatchEvent(enter);

    expect(enter.defaultPrevented).toBe(false);
  });

  it("exposes the stable pane created for each tab", () => {
    const { view, workspaceStore } = mount();
    expect(view.paneFor("t1")).toBeNull();

    workspaceStore.addTab(tab({ id: "t1", sessionId: "s1" }));

    const pane = view.paneFor("t1");
    expect(pane).not.toBeNull();
    expect(pane?.dataset.tabId).toBe("t1");
    expect(view.paneFor("missing")).toBeNull();
  });
});

describe("workspace sftp layout", () => {
  it("places a 25% file panel left of the terminal slot inside each pane", () => {
    const { view, workspaceStore, panels } = mountWithSftp();
    workspaceStore.addTab(tab({ id: "t1", sessionId: "s1" }));

    const pane = view.element.querySelector<HTMLElement>(".qs-workspace-pane")!;
    const host = pane.querySelector<HTMLElement>(".qs-pane-sftp")!;
    const slot = view.paneFor("t1")!;

    expect(host.hidden).toBe(false);
    expect(host.style.flexBasis).toBe("25%");
    expect(host.contains(panels[0].element)).toBe(true);
    expect(pane.querySelector(".qs-pane-resizer")).not.toBeNull();
    expect(slot).not.toBe(pane);
    expect(slot.classList.contains("qs-workspace-terminal")).toBe(true);
    expect(slot.dataset.tabId).toBe("t1");
    expect(pane.contains(slot)).toBe(true);
  });

  it("exposes the mounted SFTP panel for the active-tab drag router", () => {
    const { view, workspaceStore, panels } = mountWithSftp(
      {},
      [session({ id: "s1" }), session({ id: "s2" })],
    );
    workspaceStore.addTab(tab({ id: "t1", sessionId: "s1" }));
    workspaceStore.addTab(tab({ id: "t2", sessionId: "s2" }));

    expect(view.sftpPanelFor("t1")).toBe(panels[0]);
    expect(view.sftpPanelFor("t2")).toBe(panels[1]);
    expect(view.sftpPanelFor("missing")).toBeNull();
  });

  it("clamps resizer widths to 18%-40% and applies them to the panel", () => {
    const { view, workspaceStore } = mountWithSftp();
    workspaceStore.addTab(tab({ id: "t1", sessionId: "s1" }));
    const host = view.element.querySelector<HTMLElement>(".qs-pane-sftp")!;

    expect(view.sftpWidthPercent).toBe(25);
    expect(view.setSftpWidth(5)).toBe(18);
    expect(host.style.flexBasis).toBe("18%");
    expect(view.setSftpWidth(90)).toBe(40);
    expect(host.style.flexBasis).toBe("40%");
    expect(view.setSftpWidth(31.4)).toBe(31.4);
    expect(host.style.flexBasis).toBe("31.4%");
  });

  it("collapses the file panel and restores it from the slim rail", () => {
    const { view, workspaceStore, panels } = mountWithSftp();
    workspaceStore.addTab(tab({ id: "t1", sessionId: "s1" }));
    const pane = view.element.querySelector<HTMLElement>(".qs-workspace-pane")!;
    const host = pane.querySelector<HTMLElement>(".qs-pane-sftp")!;
    const rail = pane.querySelector<HTMLElement>(".qs-pane-sftp-expand")!;

    view.setSftpCollapsed("t1", true);
    expect(host.hidden).toBe(true);
    expect(rail.hidden).toBe(false);
    expect(panels[0].setCollapsed).toHaveBeenLastCalledWith(true);
    expect(view.isSftpCollapsed("t1")).toBe(true);

    rail.querySelector<HTMLButtonElement>("button")!.click();
    expect(host.hidden).toBe(false);
    expect(rail.hidden).toBe(true);
    expect(panels[0].setCollapsed).toHaveBeenLastCalledWith(false);
  });

  it("binds, rebinds and closes the panel through the terminal lifecycle hooks", () => {
    const { view, workspaceStore, panels } = mountWithSftp();
    workspaceStore.addTab(tab({ id: "t1", sessionId: "s1" }));

    view.bindTabSftp("t1", "term-1", "/srv/app");
    expect(panels[0].open).toHaveBeenCalledWith("term-1", "/srv/app");

    view.bindTabSftp("t1", "term-2", "/srv/app");
    expect(panels[0].rebind).toHaveBeenCalledWith("term-2");

    view.unbindTabSftp("t1", "term-2");
    expect(panels[0].close).toHaveBeenCalledWith("term-2");
  });

  it("routes OSC 7 cwd to the matching tab's panel", () => {
    const { view, workspaceStore, panels } = mountWithSftp();
    workspaceStore.addTab(tab({ id: "t1", sessionId: "s1" }));

    view.followTabCwd("t1", "/srv/app");
    expect(panels[0].followCwd).toHaveBeenCalledWith("/srv/app");

    view.followTabCwd("missing", "/nowhere");
    expect(panels[0].followCwd).toHaveBeenCalledTimes(1);
  });

  it("keeps the same terminal slot and file panel when switching tabs", () => {
    const { view, workspaceStore, panels } = mountWithSftp(
      {},
      [session({ id: "s1" }), session({ id: "s2" })],
    );
    workspaceStore.addTab(tab({ id: "t1", sessionId: "s1" }));
    const slot = view.paneFor("t1");
    workspaceStore.addTab(tab({ id: "t2", sessionId: "s2" }));

    workspaceStore.focusTab("t1");

    expect(view.paneFor("t1")).toBe(slot);
    expect(slot?.isConnected).toBe(true);
    expect(panels).toHaveLength(2);
    expect(panels[0].element.isConnected).toBe(true);
  });

  it("tears down the file panel when its tab closes", () => {
    const { view, workspaceStore, panels } = mountWithSftp();
    workspaceStore.addTab(tab({ id: "t1", sessionId: "s1" }));

    workspaceStore.removeTab("t1");

    expect(panels[0].dispose).toHaveBeenCalled();
    expect(view.paneFor("t1")).toBeNull();
  });

  it("adjusts the divider with arrow keys and exposes its ARIA range", () => {
    const { view, workspaceStore } = mountWithSftp();
    workspaceStore.addTab(tab({ id: "t1", sessionId: "s1" }));
    const resizer = view.element.querySelector<HTMLElement>(".qs-pane-resizer")!;
    const host = view.element.querySelector<HTMLElement>(".qs-pane-sftp")!;

    expect(resizer.tabIndex).toBe(0);
    expect(resizer.getAttribute("aria-valuemin")).toBe("18");
    expect(resizer.getAttribute("aria-valuemax")).toBe("40");
    expect(resizer.getAttribute("aria-valuenow")).toBe("25");

    resizer.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "ArrowRight",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(view.sftpWidthPercent).toBe(27);
    expect(resizer.getAttribute("aria-valuenow")).toBe("27");
    expect(host.style.flexBasis).toBe("27%");

    resizer.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "ArrowLeft",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(view.sftpWidthPercent).toBe(25);
  });

  it("restores and clamps the persisted panel width", () => {
    const first = mountWithSftp();
    first.workspaceStore.addTab(tab({ id: "t1", sessionId: "s1" }));
    expect(first.view.setSftpWidth(33)).toBe(33);

    const second = mountWithSftp();
    second.workspaceStore.addTab(tab({ id: "t2", sessionId: "s1" }));
    expect(second.view.sftpWidthPercent).toBe(33);
    expect(
      second.view.element.querySelector<HTMLElement>(".qs-pane-sftp")!.style
        .flexBasis,
    ).toBe("33%");

    localStorage.setItem("quickshell.sftp.width", "5");
    const third = mountWithSftp();
    third.workspaceStore.addTab(tab({ id: "t3", sessionId: "s1" }));
    expect(third.view.sftpWidthPercent).toBe(18);
  });

  it("collapses and restores a real panel through the toolbar and rail", () => {
    const api = {
      sftpList: vi.fn(async () => ({ entries: [], hiddenNonUtf8: 0 })),
      sftpCanonicalize: vi.fn(async () => "/home/qs"),
      sftpClose: vi.fn(async () => undefined),
    };
    const panels: SftpPanel[] = [];
    let mounted: ReturnType<typeof mount>;
    mounted = mount({
      createSftpPanel: (tabId) => {
        const panel = new SftpPanel({
          api,
          onCollapseChange: (collapsed) =>
            mounted.view.setSftpCollapsed(tabId, collapsed),
        });
        panels.push(panel);
        return panel;
      },
    });
    mounted.workspaceStore.addTab(tab({ id: "t1", sessionId: "s1" }));

    const pane = mounted.view.element.querySelector<HTMLElement>(
      ".qs-workspace-pane",
    )!;
    const host = pane.querySelector<HTMLElement>(".qs-pane-sftp")!;
    const rail = pane.querySelector<HTMLElement>(".qs-pane-sftp-expand")!;
    const slot = mounted.view.paneFor("t1")!;
    const panel = panels[0];

    panel.element
      .querySelector<HTMLButtonElement>(".qs-sftp-collapse")!
      .click();

    expect(host.hidden).toBe(true);
    expect(rail.hidden).toBe(false);
    expect(slot.hidden).toBe(false);
    expect(pane.classList.contains("is-sftp-collapsed")).toBe(true);
    expect(panel.collapsed).toBe(true);
    expect(panel.element.querySelector<HTMLElement>(".qs-sftp-body")?.hidden).toBe(
      true,
    );

    rail.querySelector<HTMLButtonElement>("button")!.click();

    expect(host.hidden).toBe(false);
    expect(rail.hidden).toBe(true);
    expect(pane.classList.contains("is-sftp-collapsed")).toBe(false);
    expect(panel.collapsed).toBe(false);
    expect(panel.element.querySelector<HTMLElement>(".qs-sftp-body")?.hidden).toBe(
      false,
    );
  });

  it("switches the file panel below the terminal and restores it left", () => {
    const { view, workspaceStore, panels } = mountWithSftp();
    workspaceStore.addTab(tab({ id: "t1", sessionId: "s1" }));
    const pane = view.element.querySelector<HTMLElement>(".qs-workspace-pane")!;
    const host = pane.querySelector<HTMLElement>(".qs-pane-sftp")!;
    const resizer = pane.querySelector<HTMLElement>(".qs-pane-resizer")!;

    expect(view.sftpPlacement).toBe("left");
    expect(pane.classList.contains("is-sftp-bottom")).toBe(false);

    expect(view.setSftpPlacement("bottom")).toBe("bottom");
    expect(pane.classList.contains("is-sftp-bottom")).toBe(true);
    expect(host.style.flexBasis).toBe("35%");
    expect(resizer.getAttribute("aria-orientation")).toBe("horizontal");
    expect(resizer.getAttribute("aria-label")).toBe("调整文件区高度");
    expect(panels[0].setPlacement).toHaveBeenLastCalledWith("bottom");

    expect(view.setSftpPlacement("left")).toBe("left");
    expect(pane.classList.contains("is-sftp-bottom")).toBe(false);
    expect(host.style.flexBasis).toBe("25%");
    expect(resizer.getAttribute("aria-orientation")).toBe("vertical");
  });

  it("clamps and restores the persisted bottom height", () => {
    const first = mountWithSftp();
    first.workspaceStore.addTab(tab({ id: "t1", sessionId: "s1" }));
    first.view.setSftpPlacement("bottom");
    expect(first.view.setSftpHeight(90)).toBe(55);
    expect(first.view.setSftpHeight(5)).toBe(22);
    expect(first.view.setSftpHeight(41)).toBe(41);

    const second = mountWithSftp();
    second.workspaceStore.addTab(tab({ id: "t2", sessionId: "s1" }));
    expect(second.view.sftpPlacement).toBe("bottom");
    expect(second.view.sftpHeightPercent).toBe(41);
    expect(
      second.view.element.querySelector<HTMLElement>(".qs-pane-sftp")!.style
        .flexBasis,
    ).toBe("41%");

    localStorage.setItem("quickshell.sftp.height", "90");
    const third = mountWithSftp();
    third.workspaceStore.addTab(tab({ id: "t3", sessionId: "s1" }));
    expect(third.view.sftpHeightPercent).toBe(55);

    localStorage.setItem("quickshell.sftp.placement", "right");
    const fourth = mountWithSftp();
    fourth.workspaceStore.addTab(tab({ id: "t4", sessionId: "s1" }));
    expect(fourth.view.sftpPlacement).toBe("left");
  });

  it("drags the bottom divider by clientY and clamps it", () => {
    const { view, workspaceStore } = mountWithSftp();
    workspaceStore.addTab(tab({ id: "t1", sessionId: "s1" }));
    const pane = view.element.querySelector<HTMLElement>(".qs-workspace-pane")!;
    const resizer = pane.querySelector<HTMLElement>(".qs-pane-resizer")!;
    view.setSftpPlacement("bottom");
    vi.spyOn(pane, "getBoundingClientRect").mockReturnValue({
      top: 0,
      bottom: 1000,
      height: 1000,
      left: 0,
      right: 1000,
      width: 1000,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);

    resizer.dispatchEvent(
      new MouseEvent("mousedown", { button: 0, clientY: 650, bubbles: true }),
    );
    window.dispatchEvent(new MouseEvent("mousemove", { clientY: 700 }));
    expect(view.sftpHeightPercent).toBe(30);
    window.dispatchEvent(new MouseEvent("mousemove", { clientY: 990 }));
    expect(view.sftpHeightPercent).toBe(22);
    window.dispatchEvent(new MouseEvent("mouseup"));
    expect(resizer.getAttribute("aria-valuenow")).toBe("22");
  });

  it("resizes the bottom panel with ArrowUp/ArrowDown", () => {
    const { view, workspaceStore } = mountWithSftp();
    workspaceStore.addTab(tab({ id: "t1", sessionId: "s1" }));
    const resizer = view.element.querySelector<HTMLElement>(
      ".qs-pane-resizer",
    )!;
    view.setSftpPlacement("bottom");

    resizer.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "ArrowUp",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(view.sftpHeightPercent).toBe(37);
    resizer.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "ArrowDown",
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(view.sftpHeightPercent).toBe(32);
  });

  it("collapses the bottom panel to the rail and restores its height", () => {
    const { view, workspaceStore } = mountWithSftp();
    workspaceStore.addTab(tab({ id: "t1", sessionId: "s1" }));
    const pane = view.element.querySelector<HTMLElement>(".qs-workspace-pane")!;
    const host = pane.querySelector<HTMLElement>(".qs-pane-sftp")!;
    const rail = pane.querySelector<HTMLElement>(".qs-pane-sftp-expand")!;
    view.setSftpPlacement("bottom");
    view.setSftpHeight(40);

    view.setSftpCollapsed("t1", true);
    expect(host.hidden).toBe(true);
    expect(rail.hidden).toBe(false);
    expect(pane.classList.contains("is-sftp-bottom")).toBe(true);

    rail.querySelector<HTMLButtonElement>("button")!.click();
    expect(host.hidden).toBe(false);
    expect(host.style.flexBasis).toBe("40%");
  });

  it("keeps the panel state when switching placement through the real toolbar", async () => {
    const api = {
      sftpList: vi.fn(async () => ({
        entries: [
          {
            name: "a.txt",
            path: "/home/qs/a.txt",
            kind: "file" as const,
            size: 1,
            modified: null,
            mode: 0o644,
          },
        ],
        hiddenNonUtf8: 0,
      })),
      sftpCanonicalize: vi.fn(async () => "/home/qs"),
      sftpClose: vi.fn(async () => undefined),
    };
    const panels: SftpPanel[] = [];
    let mounted: ReturnType<typeof mount>;
    mounted = mount({
      createSftpPanel: () => {
        const panel = new SftpPanel({
          api,
          onTogglePlacement: () =>
            mounted.view.setSftpPlacement(
              mounted.view.sftpPlacement === "left" ? "bottom" : "left",
            ),
        });
        panels.push(panel);
        return panel;
      },
    });
    mounted.workspaceStore.addTab(tab({ id: "t1", sessionId: "s1" }));
    await panels[0].open("term-1", "/home/qs");

    panels[0].element
      .querySelector<HTMLButtonElement>(".qs-sftp-placement")!
      .click();

    expect(mounted.view.sftpPlacement).toBe("bottom");
    expect(panels[0].element.classList.contains("is-placement-bottom")).toBe(
      true,
    );
    expect(panels[0].store.snapshot().path).toBe("/home/qs");
    expect(panels[0].element.querySelectorAll(".qs-sftp-row")).toHaveLength(1);
  });
});

describe("workspace agent panel", () => {
  function fakeAgentPanel() {
    return {
      element: el("div", "fake-agent-panel"),
      setVisible: vi.fn(),
    };
  }

  it("mounts the agent panel beside the workspace main column", () => {
    const panel = fakeAgentPanel();
    const { view } = mount({ agentPanel: panel });

    const body = view.element.querySelector<HTMLElement>(
      ".qs-workspace-body",
    )!;
    expect(body.children[0].classList.contains("qs-workspace-main")).toBe(
      true,
    );
    expect(body.children[1]).toBe(panel.element);
  });

  it("hides the agent panel on the home tab", () => {
    const panel = fakeAgentPanel();
    const { view, workspaceStore } = mount({ agentPanel: panel });

    expect(panel.setVisible).toHaveBeenLastCalledWith(false);

    workspaceStore.addTab(tab({ id: "t1", sessionId: "s1" }));
    expect(panel.setVisible).toHaveBeenLastCalledWith(true);

    view.showHome();
    expect(panel.setVisible).toHaveBeenLastCalledWith(false);
  });

  it("keeps the status bar inside the main column", () => {
    const { view } = mount({ agentPanel: fakeAgentPanel() });

    expect(
      view.statusbar.parentElement?.classList.contains("qs-workspace-main"),
    ).toBe(true);
  });

  it("docks the agent composer inside the terminal column", () => {
    const composer = el("form", "fake-agent-composer");
    const { view, workspaceStore } = mount({
      agentPanel: fakeAgentPanel(),
      agentComposer: composer,
    });

    expect(composer.hidden).toBe(true);

    workspaceStore.addTab(tab({ id: "t1", sessionId: "s1" }));
    const slot = view.paneFor("t1")!;
    const column = slot.parentElement!;
    expect(column.classList.contains("qs-workspace-terminal-col")).toBe(true);
    expect(composer.parentElement).toBe(column);
    expect(composer.hidden).toBe(false);

    view.showHome();
    expect(composer.hidden).toBe(true);
  });
});

interface FakeSplitPane {
  element: HTMLElement;
  start: ReturnType<typeof vi.fn>;
  setDirection: ReturnType<typeof vi.fn>;
  setActive: ReturnType<typeof vi.fn>;
  setConnection: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
}

function mountWithSplit(
  options: WorkspaceViewOptions = {},
  selectedPath: string | null = "/srv/app.log",
  currentPath: string | null = "/srv/app",
) {
  const splitPanes: FakeSplitPane[] = [];
  const callbacks: SplitPaneCallbacks[] = [];
  const panels: FakeSftpPanel[] = [];
  const mounted = mount(
    {
      ...options,
      createSftpPanel: () => {
        const panel = fakeSftpPanel();
        panel.selectedPath.mockReturnValue(selectedPath);
        panel.currentPath.mockReturnValue(currentPath);
        panels.push(panel);
        return panel as unknown as SftpPanelLike;
      },
      createSplitPane: (paneCallbacks) => {
        const element = el("div", "fake-split-log");
        const pane: FakeSplitPane = {
          element,
          start: vi.fn(async () => undefined),
          setDirection: vi.fn(),
          setActive: vi.fn((visible: boolean) => {
            if (visible) {
              expect(
                element
                  .closest(".qs-workspace-pane")
                  ?.hasAttribute("hidden"),
              ).toBe(false);
            }
          }),
          setConnection: vi.fn(),
          close: vi.fn(),
          dispose: vi.fn(() => element.remove()),
        };
        splitPanes.push(pane);
        callbacks.push(paneCallbacks);
        return pane as unknown as SplitLogPaneLike;
      },
    },
    [session({ id: "s1" })],
  );
  return { ...mounted, splitPanes, callbacks, panels };
}

afterEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
});

describe("workspace split log", () => {
  it("opens a vertical split from the selected SFTP file without prompting", async () => {
    const promptSplitPath = vi.fn(async () => null);
    const { view, workspaceStore, splitPanes } = mountWithSplit({
      promptSplitPath,
    });
    workspaceStore.addTab(tab({ id: "t1", sessionId: "s1", terminalId: "term-1" }));

    await view.openSplitForTab("t1", "vertical");

    expect(promptSplitPath).not.toHaveBeenCalled();
    expect(splitPanes).toHaveLength(1);
    expect(splitPanes[0].start).toHaveBeenCalledWith("term-1", "/srv/app.log");
    const slot = view.paneFor("t1")!;
    expect(slot.classList.contains("is-split-vertical")).toBe(true);
    expect(slot.contains(splitPanes[0].element)).toBe(true);
    expect(slot.querySelector(".qs-split-resizer")).not.toBeNull();
    expect(splitPanes[0].setActive).toHaveBeenLastCalledWith(true);
    const resizer = slot.querySelector<HTMLElement>(".qs-split-resizer")!;
    expect(resizer.getAttribute("aria-orientation")).toBe("vertical");
    expect(resizer.getAttribute("aria-valuenow")).toBe("50");
    expect(view.isSplitOpen("t1")).toBe(true);
  });

  it("prompts with the current directory when nothing is selected", async () => {
    const promptSplitPath = vi.fn(async () => "/var/log/nginx/error.log");
    const { view, workspaceStore, splitPanes } = mountWithSplit(
      { promptSplitPath },
      null,
      "/var/log",
    );
    workspaceStore.addTab(tab({ id: "t1", sessionId: "s1", terminalId: "term-1" }));

    await view.openSplitForTab("t1", "horizontal");

    expect(promptSplitPath).toHaveBeenCalledWith("/var/log/");
    expect(splitPanes[0].start).toHaveBeenCalledWith(
      "term-1",
      "/var/log/nginx/error.log",
    );
    expect(
      view.paneFor("t1")!.classList.contains("is-split-horizontal"),
    ).toBe(true);
  });

  it("falls back to /var/log/ and cancels without creating a pane", async () => {
    const promptSplitPath = vi.fn(async () => null);
    const { view, workspaceStore, splitPanes } = mountWithSplit(
      { promptSplitPath },
      null,
      null,
    );
    workspaceStore.addTab(tab({ id: "t1", sessionId: "s1", terminalId: "term-1" }));

    await view.openSplitForTab("t1", "vertical");

    expect(promptSplitPath).toHaveBeenCalledWith("/var/log/");
    expect(splitPanes).toHaveLength(0);
    expect(view.isSplitOpen("t1")).toBe(false);
    expect(view.paneFor("t1")!.classList.contains("is-split-vertical")).toBe(false);
  });

  it("switches direction without restarting the tail", async () => {
    const { view, workspaceStore, splitPanes } = mountWithSplit();
    workspaceStore.addTab(tab({ id: "t1", sessionId: "s1", terminalId: "term-1" }));
    await view.openSplitForTab("t1", "vertical");

    await view.openSplitForTab("t1", "horizontal");

    expect(splitPanes).toHaveLength(1);
    expect(splitPanes[0].start).toHaveBeenCalledTimes(1);
    expect(splitPanes[0].setDirection).toHaveBeenLastCalledWith("horizontal");
    const slot = view.paneFor("t1")!;
    expect(slot.classList.contains("is-split-horizontal")).toBe(true);
    expect(slot.classList.contains("is-split-vertical")).toBe(false);
  });

  it("closes the split from its own close callback", async () => {
    const { view, workspaceStore, splitPanes, callbacks } = mountWithSplit();
    workspaceStore.addTab(tab({ id: "t1", sessionId: "s1", terminalId: "term-1" }));
    await view.openSplitForTab("t1", "vertical");

    callbacks[0].onClose();

    expect(view.isSplitOpen("t1")).toBe(false);
    expect(splitPanes[0].dispose).toHaveBeenCalledTimes(1);
    expect(view.paneFor("t1")!.querySelector(".qs-split-resizer")).toBeNull();
    expect(view.paneFor("t1")!.contains(splitPanes[0].element)).toBe(false);
    expect(view.paneFor("t1")!.classList.contains("is-split-vertical")).toBe(false);
  });

  it("drags the divider, persists the ratio, and supports arrow keys", async () => {
    const { view, workspaceStore } = mountWithSplit();
    workspaceStore.addTab(tab({ id: "t1", sessionId: "s1", terminalId: "term-1" }));
    await view.openSplitForTab("t1", "vertical");
    const slot = view.paneFor("t1")!;
    vi.spyOn(slot, "getBoundingClientRect").mockReturnValue({
      left: 0,
      right: 400,
      width: 400,
      top: 0,
      bottom: 300,
      height: 300,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);
    const resizer = slot.querySelector<HTMLElement>(".qs-split-resizer")!;

    resizer.dispatchEvent(
      new MouseEvent("mousedown", { button: 0, bubbles: true, cancelable: true }),
    );
    window.dispatchEvent(new MouseEvent("mousemove", { clientX: 100 }));
    window.dispatchEvent(new MouseEvent("mouseup"));

    expect(view.splitRatioPercent).toBe(75);
    expect(slot.style.getPropertyValue("--qs-split-size")).toBe("75%");
    expect(localStorage.getItem("qs.split.ratio")).toBe("75");
    expect(resizer.getAttribute("aria-valuenow")).toBe("75");

    resizer.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
    );
    expect(view.splitRatioPercent).toBe(70);
  });

  it("clamps the ratio to 20%-80% and persists it", async () => {
    const { view, workspaceStore } = mountWithSplit();
    workspaceStore.addTab(tab({ id: "t1", sessionId: "s1", terminalId: "term-1" }));
    await view.openSplitForTab("t1", "vertical");

    expect(view.setSplitRatio(1)).toBe(20);
    expect(view.setSplitRatio(99)).toBe(80);
    expect(localStorage.getItem("qs.split.ratio")).toBe("80");
    expect(
      view.paneFor("t1")!.style.getPropertyValue("--qs-split-size"),
    ).toBe("80%");
  });

  it("forwards disconnect and reconnect to the pane", async () => {
    const { view, workspaceStore, splitPanes } = mountWithSplit();
    workspaceStore.addTab(tab({ id: "t1", sessionId: "s1", terminalId: "term-1" }));
    await view.openSplitForTab("t1", "vertical");

    workspaceStore.setStatus("t1", "disconnected");
    expect(splitPanes[0].setConnection).toHaveBeenLastCalledWith(null, false);

    workspaceStore.setTerminalId("t1", "term-2");
    workspaceStore.setStatus("t1", "connected");
    expect(splitPanes[0].setConnection).toHaveBeenLastCalledWith("term-2", true);
  });

  it("offers split actions in the tab menu and close-split only while open", async () => {
    const { root, view, workspaceStore } = mountWithSplit();
    workspaceStore.addTab(
      tab({ id: "t1", sessionId: "s1", terminalId: "term-1" }),
    );
    const tabNode = root.querySelector<HTMLElement>(".qs-tab-terminal")!;
    const openMenu = (): HTMLButtonElement[] => {
      document.body.dispatchEvent(
        new Event("pointerdown", { bubbles: true }),
      );
      tabNode.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 20,
          clientY: 20,
        }),
      );
      return Array.from(
        document.querySelectorAll<HTMLButtonElement>(".qs-menu__item"),
      );
    };
    const labels = (items: HTMLButtonElement[]): string[] =>
      items.map((item) => item.textContent ?? "");
    const item = (items: HTMLButtonElement[], label: string): HTMLButtonElement =>
      items.find((entry) => entry.textContent === label)!;

    let items = openMenu();
    expect(labels(items)).toEqual([
      "向右分屏查看日志",
      "向下分屏查看日志",
      "关闭",
    ]);
    expect(item(items, "向右分屏查看日志").disabled).toBe(false);
    item(items, "向右分屏查看日志").click();
    expect(view.isSplitOpen("t1")).toBe(true);

    items = openMenu();
    expect(labels(items)[2]).toBe("关闭分屏");
    workspaceStore.setStatus("t1", "disconnected");

    items = openMenu();
    expect(labels(items)).toEqual(["关闭分屏", "关闭"]);
    item(items, "关闭分屏").click();
    expect(view.isSplitOpen("t1")).toBe(false);

    items = openMenu();
    expect(labels(items)).toEqual([
      "向右分屏查看日志",
      "向下分屏查看日志",
      "关闭",
    ]);
    expect(item(items, "向右分屏查看日志").disabled).toBe(true);
    expect(item(items, "向下分屏查看日志").disabled).toBe(true);
  });

  it("marks the split inactive while another tab is focused", async () => {
    const { view, workspaceStore, splitPanes } = mountWithSplit();
    workspaceStore.addTab(
      tab({ id: "t1", sessionId: "s1", terminalId: "term-1" }),
    );
    workspaceStore.addTab(
      tab({ id: "t2", sessionId: "s1", terminalId: "term-2" }),
    );
    await view.openSplitForTab("t1", "vertical");
    expect(splitPanes[0].setActive).toHaveBeenLastCalledWith(false);

    workspaceStore.focusTab("t1");
    expect(splitPanes[0].setActive).toHaveBeenLastCalledWith(true);
  });

  it("disposes the split when the tab is removed", async () => {
    const { view, workspaceStore, splitPanes } = mountWithSplit();
    workspaceStore.addTab(tab({ id: "t1", sessionId: "s1", terminalId: "term-1" }));
    await view.openSplitForTab("t1", "vertical");

    workspaceStore.removeTab("t1");

    expect(splitPanes[0].dispose).toHaveBeenCalledTimes(1);
    expect(view.isSplitOpen("t1")).toBe(false);
  });

  it("reports a failed start and removes the split", async () => {
    const onSplitError = vi.fn();
    const pane = {
      element: el("div", "fake-split-log"),
      start: vi.fn(async () => {
        throw new Error("tail: cannot open");
      }),
      setDirection: vi.fn(),
      setActive: vi.fn(),
      setConnection: vi.fn(),
      close: vi.fn(),
      dispose: vi.fn(),
    };
    const { view, workspaceStore } = mount({
      onSplitError,
      createSftpPanel: () => {
        const panel = fakeSftpPanel();
        panel.selectedPath.mockReturnValue("/srv/app.log");
        return panel as unknown as SftpPanelLike;
      },
      createSplitPane: (callbacks) => {
        pane.start = vi.fn(async () => {
          callbacks.onError("tail: cannot open");
          throw new Error("tail: cannot open");
        });
        return pane as unknown as SplitLogPaneLike;
      },
    });
    workspaceStore.addTab(tab({ id: "t1", sessionId: "s1", terminalId: "term-1" }));

    await view.openSplitForTab("t1", "vertical");

    expect(onSplitError).toHaveBeenCalledWith("tail: cannot open");
    expect(view.isSplitOpen("t1")).toBe(false);
    expect(pane.dispose).toHaveBeenCalledTimes(1);
    expect(view.paneFor("t1")!.querySelector(".qs-split-resizer")).toBeNull();
  });
});
