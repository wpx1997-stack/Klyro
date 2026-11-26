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
    proxyUsername: null,
    jumpHost: null,
    jumpSessions: [],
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
    proxyCredentialState: "not_required",
    ...overrides,
  };
}

afterEach(() => {
  document.body.replaceChildren();
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
});

describe("session card terminal entry", () => {
  it("opens the terminal on double-click instead of editing", () => {
    const onOpen = vi.fn();
    const onEdit = vi.fn();
    const card = createSessionCard(session(), { onOpen, onEdit });
    document.body.append(card);

    expect(card.textContent).not.toContain("打开终端");
    card.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));

    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen.mock.calls[0][0]).toMatchObject({ id: "s1" });
    expect(onEdit).not.toHaveBeenCalled();
  });

  it("opens the terminal with the keyboard Enter key", () => {
    const onOpen = vi.fn();
    const onEdit = vi.fn();
    const card = createSessionCard(session(), { onOpen, onEdit });
    document.body.append(card);

    card.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );

    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onEdit).not.toHaveBeenCalled();
  });

  it("marks the card busy while the session is connecting", () => {
    const onOpen = vi.fn();
    const card = createSessionCard(session(), {
      onOpen,
      isSessionConnecting: () => true,
    });
    document.body.append(card);

    expect(card.classList.contains("is-connecting")).toBe(true);
    expect(card.getAttribute("aria-busy")).toBe("true");
    expect(card.textContent).toContain("连接中");
    card.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("marks sessions with session logging enabled", () => {
    const card = createSessionCard(session({ logEnabled: true }));
    const row = createSessionRow(session({ logEnabled: true }));
    const plain = createSessionCard(session({ logEnabled: false }));

    for (const element of [card, row]) {
      const badge = element.querySelector(".qs-session-card-log");
      expect(badge).not.toBeNull();
      expect(badge?.textContent).toContain("日志");
      expect(badge?.querySelector('use[href="#i-log"]')).not.toBeNull();
    }
    expect(plain.querySelector(".qs-session-card-log")).toBeNull();
  });

  it("shows the note instead of the auth method", () => {
    const current = session({
      authType: "password",
      note: "生产环境，勿重启",
    });
    const card = createSessionCard(current, { onOpen: () => {} });
    const row = createSessionRow(current, { onOpen: () => {} });

    for (const element of [card, row]) {
      expect(element.textContent).toContain("生产环境，勿重启");
      expect(element.textContent).not.toContain("密码");
      expect(element.querySelector('[title="生产环境，勿重启"]')).not.toBeNull();
    }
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

  it("opens a row terminal on double-click without a separate button", () => {
    const onOpen = vi.fn();
    const row = createSessionRow(session(), { onOpen });

    expect(row.querySelector('[aria-label="测试连接"]')).toBeNull();
    expect(row.textContent).not.toContain("打开终端");
    row.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });
});
