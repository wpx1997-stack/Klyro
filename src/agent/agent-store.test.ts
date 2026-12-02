import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentChatApi } from "../ipc/commands";
import type {
  AgentChatEvent,
  AgentMessage,
  AgentMode,
  AgentSession,
} from "../ipc/types";
import { AgentStore } from "./agent-store";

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
    updatedAt: "t",
    ...overrides,
  };
}

function fakeApi(overrides: Partial<AgentChatApi> = {}): AgentChatApi {
  return {
    agentListSessions: vi.fn(async () => []),
    agentCreateSession: vi.fn(async () => session("s-new")),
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

async function readyStore(api: AgentChatApi, sessionId = "s-1"): Promise<AgentStore> {
  const store = new AgentStore(api);
  await store.selectSession(sessionId);
  return store;
}

function started(
  sessionId = "s-1",
  userMessage = message("u-1", "user", "你好"),
): AgentChatEvent {
  return {
    type: "started",
    payload: { runId: "r-1", sessionId, userMessage },
  };
}

function intent(kind: "reply" | "task" | "clarify", sessionId = "s-1"): AgentChatEvent {
  return { type: "intent", payload: { runId: "r-1", sessionId, kind } };
}

function delta(text: string, sessionId = "s-1"): AgentChatEvent {
  return { type: "delta", payload: { runId: "r-1", sessionId, text } };
}

function done(
  assistant: AgentMessage = message("a-1", "assistant", "你好"),
  sessionId = "s-1",
): AgentChatEvent {
  return {
    type: "done",
    payload: { runId: "r-1", sessionId, message: assistant },
  };
}

function stopped(
  assistant: AgentMessage | null = message("a-1", "assistant", "半截"),
  sessionId = "s-1",
): AgentChatEvent {
  return {
    type: "stopped",
    payload: { runId: "r-1", sessionId, message: assistant, reason: "cancelled" },
  };
}

describe("AgentStore", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("applies a reply stream in order", async () => {
    const api = fakeApi();
    const store = await readyStore(api);

    store.applyEvent(started());
    store.applyEvent(intent("reply"));
    store.applyEvent(delta("你"));
    store.applyEvent(delta("好"));
    expect(store.snapshot().streaming?.text).toBe("你好");
    expect(store.snapshot().status).toBe("streaming");

    store.applyEvent(done(message("a-1", "assistant", "你好")));
    expect(store.snapshot().messages.map((item) => item.id)).toEqual([
      "u-1",
      "a-1",
    ]);
    expect(store.snapshot().streaming).toBeNull();
    expect(store.snapshot().status).toBe("ready");
  });

  it("keeps the stopped partial message", async () => {
    const store = await readyStore(fakeApi());

    store.applyEvent(started());
    store.applyEvent(stopped());

    expect(store.snapshot().messages.map((item) => item.id)).toEqual([
      "u-1",
      "a-1",
    ]);
    expect(store.snapshot().status).toBe("ready");
    expect(store.snapshot().streaming).toBeNull();
  });

  it("shows an error without inventing an assistant message", async () => {
    const store = await readyStore(fakeApi());

    store.applyEvent(started());
    store.applyEvent({
      type: "error",
      payload: {
        runId: "r-1",
        sessionId: "s-1",
        kind: "network",
        message: "网络错误",
        partial: null,
      },
    });

    expect(store.snapshot().messages.map((item) => item.id)).toEqual(["u-1"]);
    expect(store.snapshot().status).toBe("ready");
    expect(store.snapshot().error).toEqual({ kind: "network", message: "网络错误" });
  });

  it("ignores events for another session", async () => {
    const store = await readyStore(fakeApi());

    store.applyEvent(started("s-2"));
    store.applyEvent(delta("噪声", "s-2"));

    expect(store.snapshot().messages).toEqual([]);
    expect(store.snapshot().status).toBe("ready");
  });

  it("does not append a duplicate started message", async () => {
    const store = await readyStore(fakeApi());

    store.applyEvent(started());
    store.applyEvent(started());

    expect(store.snapshot().messages).toHaveLength(1);
  });

  it("rejects a second send while streaming", async () => {
    const api = fakeApi();
    let resolveChat!: (value: { runId: string }) => void;
    api.agentChat = vi.fn(
      (_sessionId: string, _content: string, _onEvent: (event: AgentChatEvent) => void) =>
        new Promise<{ runId: string }>((resolve) => {
          resolveChat = resolve;
        }),
    );
    const store = await readyStore(api);

    const first = store.send("你好");
    expect(store.snapshot().status).toBe("sending");
    const second = await store.send("再来一条");
    expect(second).toBe(false);
    expect(api.agentChat).toHaveBeenCalledTimes(1);

    resolveChat({ runId: "r-1" });
    await first;
  });

  it("stop calls the backend and waits for the terminal event", async () => {
    const api = fakeApi();
    api.agentChat = vi.fn(
      async (
        _sessionId: string,
        _content: string,
        onEvent: (event: AgentChatEvent) => void,
      ) => {
        onEvent(started());
        return { runId: "r-1" };
      },
    );
    api.agentChatStop = vi.fn(async () => ({ stopped: true }));
    const store = await readyStore(api);

    await store.send("你好");
    expect(store.snapshot().status).toBe("streaming");

    await store.stop();
    expect(api.agentChatStop).toHaveBeenCalledWith("s-1");
    expect(store.snapshot().status).toBe("stopping");

    store.applyEvent(stopped());
    expect(store.snapshot().status).toBe("ready");
  });

  it("delete stops the run before removing the session", async () => {
    const api = fakeApi();
    const order: string[] = [];
    api.agentChatStop = vi.fn(async () => {
      order.push("stop");
      return { stopped: false };
    });
    api.agentDeleteSession = vi.fn(async () => {
      order.push("delete");
    });
    const store = await readyStore(api);

    await store.deleteSession("s-1");

    expect(order).toEqual(["stop", "delete"]);
    expect(store.snapshot().activeId).toBeNull();
  });

  it("keeps the active session when deleting another one", async () => {
    const api = fakeApi({
      agentListSessions: vi.fn(async () => [session("s-1"), session("s-2")]),
    });
    const store = new AgentStore(api);
    await store.loadSessions();
    await store.selectSession("s-1");
    const loads = vi.mocked(api.agentSessionMessages).mock.calls.length;

    await store.deleteSession("s-2");

    expect(store.snapshot().activeId).toBe("s-1");
    expect(vi.mocked(api.agentSessionMessages).mock.calls).toHaveLength(loads);
  });

  it("retries stop when the backend has not registered the run yet", async () => {
    vi.useFakeTimers();
    const api = fakeApi();
    api.agentChat = vi.fn(
      async (
        _sessionId: string,
        _content: string,
        onEvent: (event: AgentChatEvent) => void,
      ) => {
        onEvent(started());
        return { runId: "r-1" };
      },
    );
    api.agentChatStop = vi.fn(async () => ({ stopped: false }));
    const store = await readyStore(api);
    await store.send("你好");

    await store.stop();
    expect(api.agentChatStop).toHaveBeenCalledTimes(1);
    expect(store.snapshot().status).toBe("stopping");

    await vi.advanceTimersByTimeAsync(300);
    expect(api.agentChatStop).toHaveBeenCalledTimes(2);
    expect(store.snapshot().status).toBe("stopping");

    // 终止事件仍未到达时，兜底以落库消息结束 stopping。
    await vi.advanceTimersByTimeAsync(2_000);
    expect(store.snapshot().status).toBe("ready");
    expect(store.snapshot().streaming).toBeNull();
  });
});
