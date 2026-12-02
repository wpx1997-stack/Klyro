/**
 * Agent 对话状态：会话列表、当前会话消息、流式缓冲与状态机。
 *
 * 事件先于 invoke resolve 到达是正常时序，因此 `send` 只记录 runId，
 * 不得用 promise 结果覆盖事件已经推进到的状态。
 */

import type { AgentChatApi } from "../ipc/commands";
import { toIpcError } from "../ipc/errors";
import type {
  AgentChatEvent,
  AgentIntentKind,
  AgentMessage,
  AgentMode,
  AgentSession,
} from "../ipc/types";

export type AgentStatus =
  | "idle"
  | "loading"
  | "ready"
  | "sending"
  | "streaming"
  | "stopping";

export interface AgentStreaming {
  runId: string | null;
  intent: AgentIntentKind | null;
  text: string;
}

export interface AgentState {
  sessions: AgentSession[];
  activeId: string | null;
  messages: AgentMessage[];
  status: AgentStatus;
  streaming: AgentStreaming | null;
  error: { kind: string; message: string } | null;
}

/** 终止事件丢失时，停止请求后等待终止的最长时间。 */
const STOP_FALLBACK_MS = 2_000;
/** 后端尚未登记 run 时，补发停止请求的延迟。 */
const STOP_RETRY_MS = 300;

export class AgentStore {
  private state: AgentState;
  private readonly listeners = new Set<() => void>();
  private readonly api: AgentChatApi;
  private stopFallback: ReturnType<typeof setTimeout> | null = null;
  private stopRetry: ReturnType<typeof setTimeout> | null = null;

  constructor(api: AgentChatApi) {
    this.api = api;
    this.state = {
      sessions: [],
      activeId: null,
      messages: [],
      status: "idle",
      streaming: null,
      error: null,
    };
  }

  snapshot(): Readonly<AgentState> {
    return this.state;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** 刷新会话列表；失败时保留旧列表并记录错误。 */
  async loadSessions(): Promise<void> {
    const initial = this.state.status === "idle";
    if (initial) {
      this.patch({ status: "loading" });
    }
    try {
      const sessions = await this.api.agentListSessions();
      this.patch({ sessions, error: null, status: initial ? "ready" : this.state.status });
    } catch (error) {
      const mapped = toIpcError(error);
      this.patch({
        error: { kind: mapped.code, message: mapped.message },
        status: initial ? "ready" : this.state.status,
      });
    }
  }

  /** 切换会话；生成中直接返回，避免界面与后台流错位。 */
  async selectSession(id: string): Promise<void> {
    if (this.isBusy() || id === this.state.activeId) {
      return;
    }
    this.patch({
      activeId: id,
      messages: [],
      status: "loading",
      streaming: null,
      error: null,
    });
    try {
      const messages = await this.api.agentSessionMessages(id);
      if (this.state.activeId !== id) {
        return;
      }
      this.patch({ messages, status: "ready" });
    } catch (error) {
      if (this.state.activeId !== id) {
        return;
      }
      const mapped = toIpcError(error);
      this.patch({
        status: "ready",
        error: { kind: mapped.code, message: mapped.message },
      });
    }
  }

  /** 新建会话；标题固定「新对话」，由后端在首条消息后自动改名。 */
  async createSession(terminalSessionId: string | null): Promise<AgentSession> {
    try {
      const session = await this.api.agentCreateSession({
        terminalSessionId,
        title: null,
      });
      this.patch({
        sessions: [session, ...this.state.sessions],
        activeId: session.id,
        messages: [],
        status: "ready",
        streaming: null,
        error: null,
      });
      return session;
    } catch (error) {
      const mapped = toIpcError(error);
      this.patch({ error: { kind: mapped.code, message: mapped.message } });
      throw mapped;
    }
  }

  /**
   * 删除会话：先清空活动会话（让迟到的终止事件按「非活动」丢弃），
   * 再停止后台运行，最后删除。只有删除的是活动会话时才自动选中下一条，
   * 删除其他会话不应把当前正在看的会话切走。
   */
  async deleteSession(id: string): Promise<void> {
    const wasActive = id === this.state.activeId;
    if (wasActive) {
      this.patch({
        activeId: null,
        messages: [],
        streaming: null,
        status: "ready",
        error: null,
      });
    }
    try {
      await this.api.agentChatStop(id);
      await this.api.agentDeleteSession(id);
    } catch (error) {
      const mapped = toIpcError(error);
      this.patch({ error: { kind: mapped.code, message: mapped.message } });
      throw mapped;
    }
    const sessions = this.state.sessions.filter((session) => session.id !== id);
    this.patch({ sessions });
    if (!wasActive) {
      return;
    }
    const next = sessions[0];
    if (next) {
      await this.selectSession(next.id);
    }
  }

  async setMode(mode: AgentMode): Promise<void> {
    const id = this.state.activeId;
    if (!id) {
      return;
    }
    try {
      const session = await this.api.agentSetSessionMode(id, mode);
      this.patch({
        sessions: this.state.sessions.map((item) =>
          item.id === session.id ? session : item,
        ),
      });
    } catch (error) {
      const mapped = toIpcError(error);
      this.patch({ error: { kind: mapped.code, message: mapped.message } });
      throw mapped;
    }
  }

  /**
   * 发送一条消息。返回 false 表示未发送（无活动会话、空内容或生成中）；
   * invoke 被拒绝时写错误并回到 ready，同样返回 false。
   */
  async send(content: string): Promise<boolean> {
    const text = content.trim();
    const sessionId = this.state.activeId;
    if (!sessionId || !text || this.isBusy()) {
      return false;
    }
    this.patch({
      status: "sending",
      streaming: { runId: null, intent: null, text: "" },
      error: null,
    });
    try {
      const accepted = await this.api.agentChat(sessionId, text, (event) =>
        this.applyEvent(event),
      );
      const streaming = this.state.streaming;
      if (streaming && streaming.runId === null) {
        this.patch({ streaming: { ...streaming, runId: accepted.runId } });
      }
      return true;
    } catch (error) {
      const mapped = toIpcError(error);
      this.patch({
        status: "ready",
        streaming: null,
        error: { kind: mapped.code, message: mapped.message },
      });
      return false;
    }
  }

  /** 请求停止；终止事件到达前保持 stopping，2 s 未到达则回退拉取消息。 */
  async stop(): Promise<void> {
    const sessionId = this.state.activeId;
    if (!sessionId || !this.isBusy()) {
      return;
    }
    this.patch({ status: "stopping" });
    try {
      const result = await this.api.agentChatStop(sessionId);
      // 无论后端是否立即承认停止，都要安排兜底，避免永久停在 stopping。
      this.scheduleStopFallback(sessionId);
      if (!result.stopped) {
        // 发送瞬间点停止时 run 可能尚未登记，稍后补发一次停止请求。
        this.scheduleStopRetry(sessionId);
      }
    } catch (error) {
      const mapped = toIpcError(error);
      this.patch({
        status: "ready",
        streaming: null,
        error: { kind: mapped.code, message: mapped.message },
      });
    }
  }

  /** 应用后端流式事件；非活动会话与过期 run 的事件一律丢弃。 */
  applyEvent(event: AgentChatEvent): void {
    if (event.payload.sessionId !== this.state.activeId) {
      return;
    }
    switch (event.type) {
      case "started": {
        const payload = event.payload;
        const messages = appendUnique(this.state.messages, payload.userMessage);
        this.patch({
          messages,
          status: "streaming",
          streaming: { runId: payload.runId, intent: null, text: "" },
          error: null,
        });
        return;
      }
      case "intent": {
        const payload = event.payload;
        const streaming = this.state.streaming;
        if (!streaming || !sameRun(streaming, payload.runId)) {
          return;
        }
        this.patch({
          streaming: { ...streaming, intent: payload.kind },
        });
        return;
      }
      case "delta": {
        const payload = event.payload;
        const streaming = this.state.streaming;
        if (!streaming || !sameRun(streaming, payload.runId)) {
          return;
        }
        this.patch({
          status: "streaming",
          streaming: { ...streaming, text: streaming.text + payload.text },
        });
        return;
      }
      case "done": {
        const payload = event.payload;
        this.clearStopFallback();
        this.patch({
          messages: appendUnique(this.state.messages, payload.message),
          status: "ready",
          streaming: null,
        });
        void this.refreshSessions();
        return;
      }
      case "stopped": {
        const payload = event.payload;
        this.clearStopFallback();
        this.patch({
          messages: payload.message
            ? appendUnique(this.state.messages, payload.message)
            : this.state.messages,
          status: "ready",
          streaming: null,
        });
        void this.refreshSessions();
        return;
      }
      case "error": {
        const payload = event.payload;
        this.clearStopFallback();
        this.patch({
          messages: payload.partial
            ? appendUnique(this.state.messages, payload.partial)
            : this.state.messages,
          status: "ready",
          streaming: null,
          error: { kind: payload.kind, message: payload.message },
        });
        void this.refreshSessions();
        return;
      }
    }
  }

  private isBusy(): boolean {
    const status = this.state.status;
    return status === "sending" || status === "streaming" || status === "stopping";
  }

  private scheduleStopFallback(sessionId: string): void {
    this.clearStopFallback();
    this.stopFallback = setTimeout(() => {
      this.stopFallback = null;
      if (this.state.activeId !== sessionId || !this.isBusy()) {
        return;
      }
      void this.recoverFromLostTerminal(sessionId);
    }, STOP_FALLBACK_MS);
  }

  private scheduleStopRetry(sessionId: string): void {
    this.stopRetry = setTimeout(() => {
      this.stopRetry = null;
      if (this.state.activeId !== sessionId || !this.isBusy()) {
        return;
      }
      void this.api.agentChatStop(sessionId).catch(() => {
        // 补发失败由兜底逻辑处理，避免重复报错。
      });
    }, STOP_RETRY_MS);
  }

  private clearStopFallback(): void {
    if (this.stopFallback !== null) {
      clearTimeout(this.stopFallback);
      this.stopFallback = null;
    }
    if (this.stopRetry !== null) {
      clearTimeout(this.stopRetry);
      this.stopRetry = null;
    }
  }

  /** 终止事件丢失：以落库消息为准重建，避免永久卡在 stopping。 */
  private async recoverFromLostTerminal(sessionId: string): Promise<void> {
    try {
      const messages = await this.api.agentSessionMessages(sessionId);
      if (this.state.activeId !== sessionId) {
        return;
      }
      this.patch({ messages, status: "ready", streaming: null });
    } catch {
      this.patch({ status: "ready", streaming: null });
    }
  }

  private async refreshSessions(): Promise<void> {
    try {
      const sessions = await this.api.agentListSessions();
      this.patch({ sessions });
    } catch {
      // 刷新标题失败不影响本轮回复。
    }
  }

  private patch(partial: Partial<AgentState>): void {
    this.state = { ...this.state, ...partial };
    for (const listener of this.listeners) {
      listener();
    }
  }
}

function appendUnique(messages: AgentMessage[], message: AgentMessage): AgentMessage[] {
  if (messages.some((item) => item.id === message.id)) {
    return messages;
  }
  return [...messages, message];
}

function sameRun(streaming: AgentStreaming, runId: string): boolean {
  return streaming.runId === null || streaming.runId === runId;
}
