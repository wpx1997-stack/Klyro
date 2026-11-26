import { describe, expect, it } from "vitest";
import { WorkspaceStore, type WorkspaceTab } from "./store";

function tab(
  partial: Partial<WorkspaceTab> & Pick<WorkspaceTab, "id" | "sessionId">,
): WorkspaceTab {
  return {
    id: partial.id,
    sessionId: partial.sessionId,
    terminalId: partial.terminalId ?? null,
    title: partial.title ?? partial.sessionId,
    status: partial.status ?? "connected",
    cols: partial.cols ?? 80,
    rows: partial.rows ?? 24,
    autoReconnect: partial.autoReconnect ?? false,
    reconnectAttempt: partial.reconnectAttempt ?? 0,
    closeCause: partial.closeCause ?? null,
    exitStatus: partial.exitStatus ?? null,
    closeReason: partial.closeReason ?? null,
    logIntent: partial.logIntent ?? null,
  };
}

describe("WorkspaceStore", () => {
  it("keeps home fixed and focuses an existing session tab", () => {
    const store = new WorkspaceStore();
    store.addTab(tab({ id: "t1", sessionId: "s1" }));
    store.addTab(tab({ id: "t2", sessionId: "s2" }));
    store.focusTab("t1");
    expect(store.snapshot().activeTabId).toBe("t1");
    expect(store.tabForSession("s1")?.id).toBe("t1");
  });

  it("stores per-tab session log intent", () => {
    const store = new WorkspaceStore();
    store.addTab(tab({ id: "t1", sessionId: "s1" }));

    store.setLogIntent("t1", true);
    expect(store.tabForId("t1")?.logIntent).toBe(true);

    store.setLogIntent("t1", false);
    expect(store.tabForId("t1")?.logIntent).toBe(false);

    store.setLogIntent("t1", null);
    expect(store.tabForId("t1")?.logIntent).toBeNull();
  });

  it("cannot close or replace the fixed home tab", () => {
    const store = new WorkspaceStore();
    store.addTab(tab({ id: "t1", sessionId: "s1" }));
    store.focusTab("home");

    expect(store.snapshot().activeTabId).toBe("home");
    expect(store.removeTab("home")).toBeNull();
    expect(store.snapshot().activeTabId).toBe("home");
    expect(store.snapshot().tabs).toHaveLength(1);
    expect(() => store.addTab(tab({ id: "home", sessionId: "s2" }))).toThrow(
      /reserved/,
    );
  });

  it("allows multiple terminal tabs for the same saved session", () => {
    const store = new WorkspaceStore();
    store.addTab(tab({ id: "t1", sessionId: "s1" }));
    store.addTab(tab({ id: "t2", sessionId: "s2" }));
    const second = store.addTab(tab({ id: "t3", sessionId: "s1" }));

    expect(second.id).toBe("t3");
    expect(store.snapshot().tabs.map((item) => item.id)).toEqual([
      "t1",
      "t2",
      "t3",
    ]);
    expect(store.snapshot().activeTabId).toBe("t3");
    expect(store.tabForSession("s1")?.id).toBe("t1");
    expect(store.tabsForSession("s1").map((item) => item.id)).toEqual([
      "t1",
      "t3",
    ]);
  });

  it("closes active tab and falls back to home", () => {
    const store = new WorkspaceStore();
    store.addTab(tab({ id: "t1", sessionId: "s1" }));
    store.focusTab("t1");
    store.removeTab("t1");
    expect(store.snapshot().activeTabId).toBe("home");
    expect(store.snapshot().tabs).toHaveLength(0);
  });

  it("falls back to the previous tab when closing an active middle tab", () => {
    const store = new WorkspaceStore();
    store.addTab(tab({ id: "t1", sessionId: "s1" }));
    store.addTab(tab({ id: "t2", sessionId: "s2" }));
    store.addTab(tab({ id: "t3", sessionId: "s3" }));
    store.focusTab("t2");

    store.removeTab("t2");

    expect(store.snapshot().activeTabId).toBe("t1");
    expect(store.snapshot().tabs.map((item) => item.id)).toEqual(["t1", "t3"]);
  });

  it("keeps the active tab when closing an inactive tab", () => {
    const store = new WorkspaceStore();
    store.addTab(tab({ id: "t1", sessionId: "s1" }));
    store.addTab(tab({ id: "t2", sessionId: "s2" }));
    store.focusTab("t2");

    store.removeTab("t1");

    expect(store.snapshot().activeTabId).toBe("t2");
    expect(store.snapshot().tabs).toHaveLength(1);
  });

  it("tracks connecting sessions outside tabs", () => {
    const store = new WorkspaceStore();
    store.beginConnect("s1");
    expect(store.snapshot().connectingSessions.has("s1")).toBe(true);
    store.endConnect("s1");
    expect(store.snapshot().connectingSessions.has("s1")).toBe(false);
  });

  it("updates tab status, terminal id and size immutably", () => {
    const store = new WorkspaceStore();
    store.addTab(tab({ id: "t1", sessionId: "s1", status: "connecting" }));
    const before = store.snapshot().tabs[0];

    store.setStatus("t1", "connected");
    store.setTerminalId("t1", "term-1");
    store.setSize("t1", 132, 43);

    const after = store.snapshot().tabs[0];
    expect(after).not.toBe(before);
    expect(after.status).toBe("connected");
    expect(after.terminalId).toBe("term-1");
    expect(after.cols).toBe(132);
    expect(after.rows).toBe(43);
  });

  it("stores and clears structured close information", () => {
    const store = new WorkspaceStore();
    store.addTab(tab({ id: "t1", sessionId: "s1" }));

    store.setCloseInfo("t1", {
      cause: "network",
      exitStatus: 255,
      reason: "connection reset",
    });

    expect(store.tabForId("t1")).toMatchObject({
      closeCause: "network",
      exitStatus: 255,
      closeReason: "connection reset",
    });

    store.clearCloseInfo("t1");

    expect(store.tabForId("t1")).toMatchObject({
      closeCause: null,
      exitStatus: null,
      closeReason: null,
    });
  });

  it("notifies subscribers on changes and supports unsubscribe", () => {
    const store = new WorkspaceStore();
    let calls = 0;
    const unsubscribe = store.subscribe(() => {
      calls += 1;
    });

    store.addTab(tab({ id: "t1", sessionId: "s1" }));
    store.setStatus("t1", "disconnected");
    unsubscribe();
    store.setStatus("t1", "connected");

    expect(calls).toBe(2);
  });
});
