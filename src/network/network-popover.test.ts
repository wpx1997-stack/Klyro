import { afterEach, describe, expect, it, vi } from "vitest";
import type { NetworkSession } from "../ipc/types";
import {
  NetworkPopover,
  forwardStateLabel,
  forwardSummary,
  networkBadge,
  orderNetworkSessions,
} from "./network-popover";

function forward(overrides: Partial<NetworkSession["forwards"][number]> = {}) {
  return {
    id: "f-1",
    type: "local" as const,
    bind: "127.0.0.1",
    localPort: 3306,
    remoteHost: "db.internal",
    remotePort: 3306,
    enabled: true,
    state: "running" as const,
    message: null,
    ...overrides,
  };
}

function session(overrides: Partial<NetworkSession> = {}): NetworkSession {
  return {
    sessionId: "s-1",
    sessionName: "web",
    connected: true,
    forwards: [forward()],
    ...overrides,
  };
}

function fakeApi(sessions: NetworkSession[]) {
  return {
    listNetworkStatus: vi.fn(async () => sessions),
    startForward: vi.fn(async () => undefined),
    stopForward: vi.fn(async () => undefined),
  };
}

const popovers: NetworkPopover[] = [];

function setup(sessions: NetworkSession[], active: string | null = "s-1") {
  const listeners = new Set<() => void>();
  const api = fakeApi(sessions);
  const popover = new NetworkPopover({
    api,
    tabs: {
      activeSessionId: () => active,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    intervalMs: 20,
  });
  document.body.append(popover.element, popover.button);
  popovers.push(popover);
  return { api, popover, listeners };
}

async function waitFor(condition: () => boolean, timeout = 1000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error("timed out");
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

afterEach(() => {
  for (const popover of popovers.splice(0)) {
    popover.dispose();
  }
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe("network model helpers", () => {
  it("orders the active session first and counts running/error rules", () => {
    const sessions = [
      session({ sessionId: "s-1", sessionName: "a" }),
      session({
        sessionId: "s-2",
        sessionName: "b",
        forwards: [forward({ id: "f-2", state: "error" })],
      }),
    ];
    expect(orderNetworkSessions(sessions, "s-2").map((item) => item.sessionId)).toEqual([
      "s-2",
      "s-1",
    ]);
    expect(networkBadge(sessions)).toEqual({ running: 1, errors: 1 });
    expect(forwardStateLabel("running")).toBe("运行中");
    expect(forwardSummary(forward())).toBe("本地 127.0.0.1:3306 → db.internal:3306");
    expect(forwardSummary(forward({ type: "socks5", remoteHost: null, remotePort: null }))).toBe(
      "SOCKS5 127.0.0.1:3306",
    );
  });
});

describe("NetworkPopover", () => {
  it("opens, polls while open, and stops polling after close", async () => {
    const { api, popover } = setup([session()]);
    await waitFor(() => api.listNetworkStatus.mock.calls.length >= 1);
    popover.open();
    await waitFor(() => api.listNetworkStatus.mock.calls.length >= 2);
    await new Promise((resolve) => setTimeout(resolve, 55));
    const whileOpen = api.listNetworkStatus.mock.calls.length;
    expect(whileOpen).toBeGreaterThanOrEqual(3);
    popover.close();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(api.listNetworkStatus.mock.calls.length).toBe(whileOpen);
  });

  it("renders rule summaries, states and the badge", async () => {
    const { api, popover } = setup([session()]);
    await waitFor(() => api.listNetworkStatus.mock.calls.length >= 1);
    popover.open();
    const badge = popover.button.querySelector(".qs-network-badge");
    expect(badge?.textContent).toBe("1");
    expect(badge?.hasAttribute("hidden")).toBe(false);
    expect(popover.element.textContent).toContain("本地 127.0.0.1:3306 → db.internal:3306");
    expect(popover.element.textContent).toContain("运行中");
  });

  it("shows the empty state and an error badge when no rule runs", async () => {
    const { api, popover } = setup([
      session({ forwards: [forward({ state: "error", message: "端口占用" })] }),
    ]);
    await waitFor(() => api.listNetworkStatus.mock.calls.length >= 1);
    expect(popover.button.querySelector(".qs-network-badge")?.textContent).toBe("!");
    popover.open();
    expect(popover.element.textContent).toContain("端口占用");

    const empty = setup([]);
    await waitFor(() => empty.api.listNetworkStatus.mock.calls.length >= 1);
    empty.popover.open();
    expect(empty.popover.element.textContent).toContain("打开会话后可管理转发");
  });

  it("calls stop for a running rule and start for a stopped rule", async () => {
    const running = session();
    const { api, popover } = setup([running]);
    await waitFor(() => api.listNetworkStatus.mock.calls.length >= 1);
    popover.open();
    const stopButton = popover.element.querySelector<HTMLButtonElement>(
      ".qs-network-rule-action",
    );
    expect(stopButton?.getAttribute("aria-label")).toContain("停止转发");
    stopButton?.click();
    await waitFor(() => api.stopForward.mock.calls.length === 1);
    expect(api.stopForward).toHaveBeenCalledWith("s-1", "f-1");

    popover.close();
    document.body.replaceChildren();
    const stopped = session({ forwards: [forward({ state: "stopped" })] });
    const second = setup([stopped]);
    await waitFor(() => second.api.listNetworkStatus.mock.calls.length >= 1);
    second.popover.open();
    const startButton = second.popover.element.querySelector<HTMLButtonElement>(
      ".qs-network-rule-action",
    );
    expect(startButton?.getAttribute("aria-label")).toContain("启动转发");
    startButton?.click();
    await waitFor(() => second.api.startForward.mock.calls.length === 1);
    expect(second.api.startForward).toHaveBeenCalledWith("s-1", "f-1");
  });

  it("re-enables the action after a failed start", async () => {
    const { api, popover } = setup([session({ forwards: [forward({ state: "stopped" })] })]);
    api.startForward.mockRejectedValueOnce(new Error("boom"));
    await waitFor(() => api.listNetworkStatus.mock.calls.length >= 1);
    popover.open();
    const button = popover.element.querySelector<HTMLButtonElement>(
      ".qs-network-rule-action",
    );
    button?.click();
    await waitFor(() => api.startForward.mock.calls.length === 1);
    await waitFor(
      () =>
        popover.element.querySelector<HTMLButtonElement>(".qs-network-rule-action")
          ?.disabled === false,
    );
  });

  it("does not rebuild identical rows or steal focus on polling ticks", async () => {
    const { api, popover } = setup([session()]);
    await waitFor(() => api.listNetworkStatus.mock.calls.length >= 1);
    popover.open();
    const button = popover.element.querySelector<HTMLButtonElement>(
      ".qs-network-rule-action",
    );
    button?.focus();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(button?.isConnected).toBe(true);
    expect(document.activeElement).toBe(button);
  });

  it("closes on Escape and outside pointerdown", async () => {
    const { api, popover } = setup([session()]);
    await waitFor(() => api.listNetworkStatus.mock.calls.length >= 1);
    popover.open();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(popover.element.hidden).toBe(true);

    popover.open();
    document.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, composed: true }),
    );
    expect(popover.element.hidden).toBe(true);
  });
});
