import { afterEach, describe, expect, it, vi } from "vitest";
import type { Session } from "../ipc/types";
import { createSessionCard, createSessionRow } from "./session-card";

function session(overrides: Partial<Session> = {}): Session {
  return {
    id: "s1",
    name: "生产服务器",
    folderId: null,
    host: "10.0.0.8",
    port: 22,
    user: "deploy",
    authType: "password",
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
    ...overrides,
  };
}

afterEach(() => {
  document.body.replaceChildren();
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
});

describe("session card terminal entry", () => {
  it("shows a primary open-terminal button instead of a test button", () => {
    const onOpen = vi.fn();
    const card = createSessionCard(session(), { onOpen });
    document.body.append(card);

    const buttons = Array.from(card.querySelectorAll("button"));
    expect(buttons.some((button) => button.textContent?.includes("测试连接"))).toBe(false);
    const open = buttons.find((button) => button.textContent?.includes("打开终端"));
    expect(open).toBeDefined();
    expect(open?.classList.contains("qs-btn-primary")).toBe(true);

    open!.click();
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen.mock.calls[0][0]).toMatchObject({ id: "s1" });
  });

  it("labels an already open session as 切换", () => {
    const card = createSessionCard(session(), {
      onOpen: () => {},
      isSessionOpen: () => true,
    });

    expect(card.textContent).toContain("切换");
    expect(card.textContent).not.toContain("打开终端");
  });

  it("disables the primary button while the session is connecting", () => {
    const onOpen = vi.fn();
    const card = createSessionCard(session(), {
      onOpen,
      isSessionConnecting: () => true,
    });
    document.body.append(card);

    const open = Array.from(card.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("连接中"),
    );
    expect(open).toBeDefined();
    expect(open?.disabled).toBe(true);
    open!.click();
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("offers 打开终端 at the top of the more menu", () => {
    const onOpen = vi.fn();
    const card = createSessionCard(session(), {
      onOpen,
      onEdit: () => {},
    });
    document.body.append(card);

    card.querySelector<HTMLButtonElement>(".qs-icon-btn.sm")!.click();

    const items = document.querySelectorAll<HTMLButtonElement>(".qs-menu__item");
    expect(items[0].textContent).toContain("打开终端");
    items[0].click();
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it("replaces the row test icon with an open-terminal action", () => {
    const onOpen = vi.fn();
    const row = createSessionRow(session(), { onOpen });

    expect(row.querySelector('[aria-label="测试连接"]')).toBeNull();
    const open = Array.from(row.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("打开终端"),
    );
    open!.click();
    expect(onOpen).toHaveBeenCalledTimes(1);
  });
});
