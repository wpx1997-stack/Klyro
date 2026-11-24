import { afterEach, describe, expect, it, vi } from "vitest";
import { renderShell } from "../app";
import type { Session } from "../ipc/types";
import { el } from "../lib/dom";
import { AppStore } from "../store/app-store";
import { WorkspaceStore, type WorkspaceTab } from "./store";
import {
  createWorkspaceView,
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
    jumpHost: null,
    keepalive: 30,
    timeout: 10,
    autoReconnect: false,
    defaultPath: null,
    startCommand: null,
    logEnabled: false,
    tags: [],
    note: null,
    color: "blue",
    favorite: false,
    lastConnectedAt: null,
    createdAt: "2026-11-24T00:00:00Z",
    updatedAt: "2026-11-24T00:00:00Z",
    forwards: [],
    credentialState: "present",
  };
}

function tab(overrides: Partial<WorkspaceTab> & Pick<WorkspaceTab, "id" | "sessionId">): WorkspaceTab {
  return {
    id: overrides.id,
    sessionId: overrides.sessionId,
    terminalId: null,
    title: overrides.title ?? "生产服务器",
    status: overrides.status ?? "connected",
    cols: overrides.cols ?? 120,
    rows: overrides.rows ?? 32,
    autoReconnect: false,
    reconnectAttempt: overrides.reconnectAttempt ?? 0,
    closeCause: overrides.closeCause ?? null,
    exitStatus: overrides.exitStatus ?? null,
    closeReason: overrides.closeReason ?? null,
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

afterEach(() => {
  document.body.replaceChildren();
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
      "关闭",
      "关闭左侧全部",
      "关闭右侧全部",
      "关闭其他选项卡",
      "复制新会话",
    ]);

    items[0].click();
    expect(onCloseTab).toHaveBeenCalledWith("t2");

    items = openMenu();
    items[1].click();
    expect(onCloseTabs).toHaveBeenLastCalledWith(["t1"]);

    items = openMenu();
    items[2].click();
    expect(onCloseTabs).toHaveBeenLastCalledWith(["t3"]);

    items = openMenu();
    items[3].click();
    expect(onCloseTabs).toHaveBeenLastCalledWith(["t1", "t3"]);

    items = openMenu();
    items[4].click();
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
