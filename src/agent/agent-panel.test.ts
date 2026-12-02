import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentChatApi } from "../ipc/commands";
import type {
  AgentChatEvent,
  AgentMessage,
  AgentMode,
  AgentSession,
  AppSettings,
} from "../ipc/types";
import { DEFAULT_SETTINGS } from "../lib/settings-draft";
import { createAgentPanel } from "./agent-panel";

function message(
  id: string,
  role: AgentMessage["role"],
  content: string,
  overrides: Partial<AgentMessage> = {},
): AgentMessage {
  return {
    id,
    sessionId: "s-1",
    seq: 1,
    role,
    content,
    payload: null,
    createdAt: "t",
    ...overrides,
  };
}

function session(
  id: string,
  overrides: Partial<AgentSession> = {},
): AgentSession {
  return {
    id,
    title: id,
    chatMode: "auto",
    terminalSessionId: null,
    createdAt: "t",
    updatedAt: "2026-12-02T10:00:00Z",
    ...overrides,
  };
}

function makeApi(overrides: Partial<AgentChatApi> = {}): AgentChatApi {
  return {
    agentListSessions: vi.fn(async () => []),
    agentCreateSession: vi.fn(async () => session("s-1")),
    agentDeleteSession: vi.fn(async () => {}),
    agentSessionMessages: vi.fn(async () => []),
    agentSetSessionMode: vi.fn(async (id: string, mode: AgentMode) =>
      session(id, { chatMode: mode }),
    ),
    agentChat: vi.fn(async () => ({ runId: "r-1" })),
    agentChatStop: vi.fn(async () => ({ stopped: true })),
    agentApiKeyState: vi.fn(async () => "present" as const),
    ...overrides,
  };
}

const settings = (): AppSettings => DEFAULT_SETTINGS;

function mount(
  overrides: {
    api?: AgentChatApi;
    currentSession?: () => { sessionId: string; title: string } | null;
    getSettings?: () => AppSettings | null;
    openSettings?: () => void;
  } = {},
) {
  const api = overrides.api ?? makeApi();
  const openSettings = overrides.openSettings ?? vi.fn();
  const panel = createAgentPanel({
    api,
    currentSession: overrides.currentSession ?? (() => null),
    getSettings: overrides.getSettings ?? settings,
    openSettings,
  });
  document.body.append(panel.element, panel.composer);
  return { panel, api, openSettings };
}

/** Lets the chained async loads settle before asserting DOM state. */
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function started(
  userMessage = message("u-1", "user", "你好"),
  sessionId = "s-1",
): AgentChatEvent {
  return { type: "started", payload: { runId: "r-1", sessionId, userMessage } };
}

function done(sessionId = "s-1"): AgentChatEvent {
  return {
    type: "done",
    payload: {
      runId: "r-1",
      sessionId,
      message: message("a-1", "assistant", "你好"),
    },
  };
}

function stopped(sessionId = "s-1"): AgentChatEvent {
  return {
    type: "stopped",
    payload: {
      runId: "r-1",
      sessionId,
      message: message("a-1", "assistant", "半截", {
        payload: JSON.stringify({ status: "stopped" }),
      }),
      reason: "已停止生成",
    },
  };
}

afterEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
});

describe("AgentPanel", () => {
  it("shows the empty state and starter cards", async () => {
    const { panel } = mount();
    await flush();

    expect(panel.element.querySelector(".qs-agent-empty")).not.toBeNull();
    expect(panel.element.querySelectorAll(".qs-agent-starter")).toHaveLength(3);
  });

  it("clicking a starter fills the composer without sending", async () => {
    const { panel, api } = mount();
    await flush();

    panel.element
      .querySelectorAll<HTMLButtonElement>(".qs-agent-starter")[0]
      .click();

    const textarea = panel.composer.querySelector("textarea")!;
    expect(textarea.value).toBe("磁盘快满了，帮我看看");
    expect(api.agentChat).not.toHaveBeenCalled();
  });

  it("sends with Enter and sends Shift+Enter as a newline", async () => {
    const api = makeApi({ agentListSessions: vi.fn(async () => [session("s-1")]) });
    const { panel } = mount({ api });
    await flush();

    const textarea = panel.composer.querySelector("textarea")!;
    textarea.value = "你好";
    const enter = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    textarea.dispatchEvent(enter);
    await flush();

    expect(enter.defaultPrevented).toBe(true);
    expect(api.agentChat).toHaveBeenCalledTimes(1);
    expect(api.agentChat).toHaveBeenCalledWith(
      "s-1",
      "你好",
      expect.any(Function),
    );

    textarea.value = "a";
    const shiftEnter = new KeyboardEvent("keydown", {
      key: "Enter",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    textarea.dispatchEvent(shiftEnter);
    await flush();

    expect(shiftEnter.defaultPrevented).toBe(false);
    expect(api.agentChat).toHaveBeenCalledTimes(1);
  });

  it("creates a session on the first send when none exists", async () => {
    const api = makeApi();
    const { panel } = mount({ api });
    await flush();

    const textarea = panel.composer.querySelector("textarea")!;
    textarea.value = "你好";
    textarea.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
    await flush();

    expect(api.agentCreateSession).toHaveBeenCalledTimes(1);
    expect(api.agentChat).toHaveBeenCalledWith(
      "s-1",
      "你好",
      expect.any(Function),
    );
  });

  it("switching the chat mode updates the composer label", async () => {
    const api = makeApi({
      agentListSessions: vi.fn(async () => [session("s-1")]),
    });
    const { panel } = mount({ api });
    await flush();

    const button =
      panel.composer.querySelector<HTMLButtonElement>(".qs-agent-cmode-btn")!;
    expect(button.textContent).toContain("自动识别");

    button.click();
    panel.composer
      .querySelector<HTMLButtonElement>('[data-chat-mode="plan"]')!
      .click();
    await flush();

    expect(api.agentSetSessionMode).toHaveBeenCalledWith("s-1", "plan");
    expect(button.dataset.mode).toBe("plan");
    expect(button.textContent).toContain("先计划后执行");
  });

  it("shows the stop button only while streaming", async () => {
    let emit!: (event: AgentChatEvent) => void;
    const api = makeApi({
      agentListSessions: vi.fn(async () => [session("s-1")]),
      agentChat: vi.fn(
        async (
          _sessionId: string,
          _content: string,
          onEvent: (event: AgentChatEvent) => void,
        ) => {
          emit = onEvent;
          return { runId: "r-1" };
        },
      ),
    });
    const { panel } = mount({ api });
    await flush();

    const textarea = panel.composer.querySelector("textarea")!;
    const stopButton =
      panel.composer.querySelector<HTMLButtonElement>('[data-action="stop"]')!;
    textarea.value = "你好";
    textarea.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
    await flush();
    // 分类阶段也可以停止，避免用户等待首 token 时无法中断。
    expect(stopButton.hidden).toBe(false);

    emit(started());
    expect(stopButton.hidden).toBe(false);

    emit(done());
    expect(stopButton.hidden).toBe(true);
  });

  it("stop calls agentChatStop once", async () => {
    let emit!: (event: AgentChatEvent) => void;
    const api = makeApi({
      agentListSessions: vi.fn(async () => [session("s-1")]),
      agentChat: vi.fn(
        async (
          _sessionId: string,
          _content: string,
          onEvent: (event: AgentChatEvent) => void,
        ) => {
          emit = onEvent;
          return { runId: "r-1" };
        },
      ),
    });
    const { panel } = mount({ api });
    await flush();

    const textarea = panel.composer.querySelector("textarea")!;
    textarea.value = "你好";
    textarea.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
    await flush();
    emit(started());

    const stopButton =
      panel.composer.querySelector<HTMLButtonElement>('[data-action="stop"]')!;
    stopButton.click();
    await flush();

    expect(api.agentChatStop).toHaveBeenCalledTimes(1);
    expect(api.agentChatStop).toHaveBeenCalledWith("s-1");
    emit(stopped());
  });

  it("scrolls to the latest message after loading a session", async () => {
    const api = makeApi({
      agentListSessions: vi.fn(async () => [session("s-1")]),
      agentSessionMessages: vi.fn(async () => [
        message("a-1", "assistant", "第一条"),
        message("a-2", "assistant", "第二条"),
      ]),
    });
    const { panel } = mount({ api });
    const scroll =
      panel.element.querySelector<HTMLElement>(".qs-agent-scroll")!;
    Object.defineProperty(scroll, "scrollHeight", {
      configurable: true,
      value: 500,
    });

    await flush();

    expect(scroll.scrollTop).toBe(500);
  });

  it("does not follow streaming output after the user scrolls up", async () => {
    let emit!: (event: AgentChatEvent) => void;
    const api = makeApi({
      agentListSessions: vi.fn(async () => [session("s-1")]),
      agentChat: vi.fn(
        async (
          _sessionId: string,
          _content: string,
          onEvent: (event: AgentChatEvent) => void,
        ) => {
          emit = onEvent;
          return { runId: "r-1" };
        },
      ),
    });
    const { panel } = mount({ api });
    const scroll =
      panel.element.querySelector<HTMLElement>(".qs-agent-scroll")!;
    Object.defineProperty(scroll, "scrollHeight", {
      configurable: true,
      value: 500,
    });
    await flush();

    const textarea = panel.composer.querySelector("textarea")!;
    textarea.value = "你好";
    textarea.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
    await flush();
    emit(started());

    // 用户上滚后，后续流式增量不应把视口拉回底部。
    scroll.scrollTop = 0;
    scroll.dispatchEvent(new Event("scroll"));
    emit({
      type: "delta",
      payload: { runId: "r-1", sessionId: "s-1", text: "你" },
    });
    expect(scroll.scrollTop).toBe(0);
  });

  it("locks other sessions while a reply is streaming", async () => {
    let emit!: (event: AgentChatEvent) => void;
    const api = makeApi({
      agentListSessions: vi.fn(async () => [
        session("s-1", { title: "当前会话" }),
        session("s-2", { title: "另一个会话" }),
      ]),
      agentChat: vi.fn(
        async (
          _sessionId: string,
          _content: string,
          onEvent: (event: AgentChatEvent) => void,
        ) => {
          emit = onEvent;
          return { runId: "r-1" };
        },
      ),
    });
    const { panel } = mount({ api });
    await flush();

    const textarea = panel.composer.querySelector("textarea")!;
    textarea.value = "你好";
    textarea.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
    await flush();
    emit(started());

    panel.element
      .querySelector<HTMLButtonElement>('[data-tab="history"]')!
      .click();
    const locked = Array.from(
      panel.element.querySelectorAll<HTMLElement>(".qs-agent-session"),
    ).find((item) => item.dataset.sessionId === "s-2")!;
    expect(locked.classList.contains("is-locked")).toBe(true);
    expect(locked.getAttribute("aria-disabled")).toBe("true");

    const loads = vi.mocked(api.agentSessionMessages).mock.calls.length;
    locked.click();
    await flush();
    expect(vi.mocked(api.agentSessionMessages).mock.calls).toHaveLength(loads);
    expect(
      panel.element
        .querySelector('[data-tab="session"]')!
        .getAttribute("aria-selected"),
    ).toBe("false");
  });

  it("renders the missing-key banner and opens the Agent settings tab", async () => {
    const api = makeApi({
      agentApiKeyState: vi.fn(async () => "missing" as const),
    });
    const openSettings = vi.fn();
    const { panel } = mount({ api, openSettings });
    await flush();

    const banner =
      panel.element.querySelector<HTMLElement>(".qs-agent-banner")!;
    expect(banner.hidden).toBe(false);
    expect(banner.textContent).toContain("尚未保存 API Key");

    banner
      .querySelector<HTMLButtonElement>('[data-action="open-settings"]')!
      .click();
    expect(openSettings).toHaveBeenCalledTimes(1);
  });

  it("re-checks configuration after the user returns from settings", async () => {
    let credential: "missing" | "present" = "missing";
    const api = makeApi({
      agentApiKeyState: vi.fn(async () => credential),
    });
    const { panel } = mount({ api });
    await flush();

    const banner =
      panel.element.querySelector<HTMLElement>(".qs-agent-banner")!;
    expect(banner.hidden).toBe(false);

    credential = "present";
    banner
      .querySelector<HTMLButtonElement>('[data-action="recheck"]')!
      .click();
    await flush();

    expect(banner.hidden).toBe(true);
  });

  it("renders assistant messages as markdown", async () => {
    const api = makeApi({
      agentListSessions: vi.fn(async () => [session("s-1")]),
      agentSessionMessages: vi.fn(async () => [
        message("a-1", "assistant", "**重要**\n\n- 一\n- 二"),
      ]),
    });
    const { panel } = mount({ api });
    await flush();

    expect(
      panel.element.querySelector(".qs-agent-md strong")?.textContent,
    ).toBe("重要");
    expect(panel.element.querySelectorAll(".qs-agent-md li")).toHaveLength(2);
  });

  it("renders stopped and failed messages with status meta", async () => {
    const api = makeApi({
      agentListSessions: vi.fn(async () => [session("s-1")]),
      agentSessionMessages: vi.fn(async () => [
        message("a-1", "assistant", "半截", {
          payload: JSON.stringify({ status: "stopped" }),
        }),
        message("a-2", "assistant", "出错了", {
          payload: JSON.stringify({ status: "error", kind: "network" }),
        }),
      ]),
    });
    const { panel } = mount({ api });
    await flush();

    const meta = Array.from(
      panel.element.querySelectorAll(".qs-agent-meta"),
    ).map((item) => item.textContent ?? "");
    expect(meta.some((text) => text.includes("已停止"))).toBe(true);
    expect(meta.some((text) => text.includes("出错"))).toBe(true);
  });

  it("lists saved sessions in the history tab", async () => {
    const api = makeApi({
      agentListSessions: vi.fn(async () => [
        session("s-1", { title: "磁盘排查" }),
        session("s-2", { title: "nginx 5xx" }),
      ]),
    });
    const { panel } = mount({ api });
    await flush();

    panel.element
      .querySelector<HTMLButtonElement>('[data-tab="history"]')!
      .click();

    expect(panel.element.querySelectorAll(".qs-agent-session")).toHaveLength(2);
    expect(panel.element.textContent).toContain("磁盘排查");
  });

  it("collapses to a rail and restores the saved width", async () => {
    localStorage.setItem("klyro.agent.collapsed", "1");
    localStorage.setItem("klyro.agent.width", "360");
    const { panel } = mount();
    await flush();

    const resizer = panel.element.querySelector<HTMLElement>(".qs-agent-resizer")!;
    const rail = panel.element.querySelector<HTMLElement>(".qs-agent-rail")!;

    expect(panel.element.classList.contains("is-collapsed")).toBe(true);
    expect(resizer.hidden).toBe(true);
    expect(rail.hidden).toBe(false);
    expect(
      panel.element.style.getPropertyValue("--qs-agent-width"),
    ).toBe("360px");

    rail.querySelector<HTMLButtonElement>("button")!.click();

    expect(panel.element.classList.contains("is-collapsed")).toBe(false);
    expect(resizer.hidden).toBe(false);
    expect(localStorage.getItem("klyro.agent.collapsed")).toBe("0");
  });

  it("clamps a dragged width and hides the resizer when collapsed", async () => {
    localStorage.setItem("klyro.agent.width", "360");
    const { panel } = mount();
    await flush();

    const resizer = panel.element.querySelector<HTMLElement>(".qs-agent-resizer")!;
    const width = (): string =>
      panel.element.style.getPropertyValue("--qs-agent-width");

    resizer.dispatchEvent(
      new MouseEvent("mousedown", { button: 0, clientX: 500, bubbles: true }),
    );
    window.dispatchEvent(new MouseEvent("mousemove", { clientX: 300 }));
    expect(width()).toBe("480px");

    window.dispatchEvent(new MouseEvent("mousemove", { clientX: 900 }));
    expect(width()).toBe("280px");
    window.dispatchEvent(new MouseEvent("mouseup"));

    expect(resizer.getAttribute("aria-valuenow")).toBe("280");

    panel.element
      .querySelector<HTMLButtonElement>('[data-action="collapse"]')!
      .click();
    expect(resizer.hidden).toBe(true);
  });
});
