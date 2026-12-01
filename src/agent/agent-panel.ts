/**
 * Agent 对话面板：会话选择、消息流、输入框、停止按钮与配置引导。
 *
 * 面板只消费 `AgentStore` 的状态；所有流式事件先进入 store，再由订阅统一
 * 渲染，避免组件里保存第二份会话状态。
 */

import type { AgentChatApi } from "../ipc/commands";
import { toIpcError } from "../ipc/errors";
import type {
  AgentMessage,
  AgentMode,
  AgentSession,
  AppSettings,
} from "../ipc/types";
import { el, icon } from "../lib/dom";
import { AgentStore, type AgentState } from "./agent-store";

export interface AgentPanelContext {
  sessionId: string;
  title: string;
}

export interface AgentPanelOptions {
  api: AgentChatApi;
  /** 当前工作区标签对应的保存会话；首页/无标签时为 null。 */
  currentSession: () => AgentPanelContext | null;
  getSettings: () => AppSettings | null;
  openSettings: () => void;
}

export interface AgentPanelView {
  readonly element: HTMLElement;
  /** 首页隐藏；不销毁 DOM。 */
  setVisible(visible: boolean): void;
  dispose(): void;
}

const COLLAPSED_KEY = "klyro.agent.collapsed";
const WIDTH_KEY = "klyro.agent.width";
const MIN_WIDTH = 280;
const MAX_WIDTH = 480;
const DEFAULT_WIDTH = 360;
const WIDTH_STEP = 8;
const WIDTH_STEP_FAST = 24;

const MODES: ReadonlyArray<{ value: AgentMode; label: string }> = [
  { value: "auto", label: "自动识别" },
  { value: "plan", label: "先计划后执行" },
  { value: "flow", label: "边执行边观察" },
];

const SUGGESTIONS = [
  "怎么查看当前磁盘占用？",
  "如何排查 nginx 的 502？",
  "解释 systemctl status 的输出",
];

/** 发送被拒绝时映射到配置引导的 kind。 */
const CONFIG_ERROR_KINDS = new Set(["disabled", "missing_key", "config", "auth"]);

interface BannerState {
  text: string;
}

function clampWidth(width: number): number {
  if (!Number.isFinite(width)) {
    return DEFAULT_WIDTH;
  }
  return Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(width)));
}

function readStoredWidth(): number {
  try {
    const raw = localStorage.getItem(WIDTH_KEY);
    return raw === null ? DEFAULT_WIDTH : clampWidth(Number(raw));
  } catch {
    return DEFAULT_WIDTH;
  }
}

function storeWidth(width: number): void {
  try {
    localStorage.setItem(WIDTH_KEY, String(width));
  } catch {
    // 隐私模式下存储不可用，宽度仍保存在内存里。
  }
}

function readStoredCollapsed(): boolean {
  try {
    return localStorage.getItem(COLLAPSED_KEY) === "1";
  } catch {
    return false;
  }
}

function storeCollapsed(collapsed: boolean): void {
  try {
    localStorage.setItem(COLLAPSED_KEY, collapsed ? "1" : "0");
  } catch {
    // 同上：持久化失败不影响本次会话。
  }
}

function parsePayload(message: AgentMessage): Record<string, unknown> | null {
  if (!message.payload) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(message.payload);
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** 助手消息的状态 chip：已停止 / 出错 / token 用量。 */
function messageChip(message: AgentMessage): string | null {
  if (message.role !== "assistant") {
    return null;
  }
  const payload = parsePayload(message);
  if (!payload) {
    return null;
  }
  if (payload.status === "stopped") {
    return "已停止";
  }
  if (payload.status === "error") {
    const kind = typeof payload.kind === "string" ? payload.kind : "";
    return kind ? `出错 · ${kind}` : "出错";
  }
  const usage = payload.usage;
  if (typeof usage === "object" && usage !== null) {
    const record = usage as Record<string, unknown>;
    const prompt = Number(record.promptTokens);
    const completion = Number(record.completionTokens);
    if (Number.isFinite(prompt) && Number.isFinite(completion)) {
      return `${prompt} + ${completion} tokens`;
    }
  }
  return null;
}

export function createAgentPanel(options: AgentPanelOptions): AgentPanelView {
  const store = new AgentStore(options.api);

  let width = readStoredWidth();
  let collapsed = readStoredCollapsed();
  let configBanner: BannerState | null = null;
  let visible = true;
  let sessionSignature = "";
  let disposed = false;

  // ---- 折叠 rail ----
  const expandButton = el("button", "qs-icon-btn", [icon("i-panel-right")]);
  expandButton.type = "button";
  expandButton.setAttribute("aria-label", "展开 Agent 面板");
  expandButton.title = "展开 Agent";
  expandButton.addEventListener("click", () => setCollapsed(false));
  const rail = el("div", "qs-agent-rail", [expandButton]);
  rail.hidden = true;

  const resizer = el("div", "qs-agent-resizer");
  resizer.tabIndex = 0;
  resizer.setAttribute("role", "separator");
  resizer.setAttribute("aria-orientation", "vertical");
  resizer.setAttribute("aria-label", "调整 Agent 面板宽度");

  // ---- Header ----
  const sessionSelect = document.createElement("select");
  sessionSelect.className = "qs-agent-session";
  sessionSelect.setAttribute("aria-label", "选择 Agent 会话");
  sessionSelect.addEventListener("change", () => {
    const id = sessionSelect.value;
    if (id) {
      void store.selectSession(id);
    }
  });

  const newButton = el("button", "qs-icon-btn", [icon("i-plus")]);
  newButton.type = "button";
  newButton.setAttribute("aria-label", "新建会话");
  newButton.title = "新建会话";
  newButton.dataset.action = "new";
  newButton.addEventListener("click", () => {
    void createSession();
  });

  const deleteButton = el("button", "qs-icon-btn", [icon("i-trash")]);
  deleteButton.type = "button";
  deleteButton.setAttribute("aria-label", "删除会话");
  deleteButton.title = "删除会话";
  deleteButton.dataset.action = "delete";
  deleteButton.addEventListener("click", () => {
    void deleteSession();
  });

  const collapseButton = el("button", "qs-icon-btn", [icon("i-panel-right")]);
  collapseButton.type = "button";
  collapseButton.setAttribute("aria-label", "折叠 Agent 面板");
  collapseButton.title = "折叠";
  collapseButton.dataset.action = "collapse";
  collapseButton.addEventListener("click", () => setCollapsed(true));

  const head = el("header", "qs-agent-head", [
    sessionSelect,
    newButton,
    deleteButton,
    collapseButton,
  ]);

  // ---- 状态与绑定 ----
  const statusLabel = el("span", "qs-agent-status", ["空闲"]);
  const bindingLabel = el("span", "qs-agent-binding", [""]);
  const contextRow = el("div", "qs-agent-context", [
    statusLabel,
    bindingLabel,
  ]);

  // ---- 模式 ----
  const modeSelect = document.createElement("select");
  modeSelect.className = "qs-agent-mode-select";
  modeSelect.setAttribute("aria-label", "对话模式");
  for (const mode of MODES) {
    const option = document.createElement("option");
    option.value = mode.value;
    option.textContent = mode.label;
    modeSelect.append(option);
  }
  modeSelect.addEventListener("change", () => {
    void store.setMode(modeSelect.value as AgentMode).catch(() => {
      // 错误由 store 写入，渲染层统一展示。
    });
  });
  const modeRow = el("div", "qs-agent-mode", [
    el("label", "qs-agent-mode-label", ["模式"]),
    modeSelect,
    el("span", "qs-agent-mode-note", ["模式将在任务执行阶段生效"]),
  ]);

  // ---- 配置引导 ----
  const bannerText = el("span", "qs-agent-banner__text", [""]);
  const recheckButton = el("button", "qs-btn qs-btn-sm qs-btn-secondary", [
    "重新检查",
  ]);
  recheckButton.type = "button";
  recheckButton.dataset.action = "recheck";
  recheckButton.addEventListener("click", () => {
    void checkConfiguration();
  });
  const settingsButton = el("button", "qs-btn qs-btn-sm qs-btn-primary", [
    "打开设置",
  ]);
  settingsButton.type = "button";
  settingsButton.dataset.action = "open-settings";
  settingsButton.addEventListener("click", () => options.openSettings());
  const banner = el("div", "qs-agent-banner", [
    bannerText,
    recheckButton,
    settingsButton,
  ]);
  banner.hidden = true;

  // ---- 消息 ----
  const messagesEl = el("div", "qs-agent-messages");
  messagesEl.setAttribute("role", "log");
  messagesEl.setAttribute("aria-live", "polite");

  const errorEl = el("div", "qs-agent-error");
  errorEl.hidden = true;

  // ---- 空状态 ----
  const suggestionBox = el("div", "qs-agent-suggestions");
  for (const suggestion of SUGGESTIONS) {
    const chip = el("button", "qs-agent-suggestion", [suggestion]);
    chip.type = "button";
    chip.addEventListener("click", () => {
      textarea.value = suggestion;
      textarea.focus();
    });
    suggestionBox.append(chip);
  }
  const emptyEl = el("div", "qs-agent-empty", [
    el("div", "qs-agent-empty__title", ["从一个问题开始"]),
    suggestionBox,
  ]);

  // ---- 输入区 ----
  const textarea = document.createElement("textarea");
  textarea.setAttribute("aria-label", "Agent 输入");
  textarea.placeholder = "问点什么…（Enter 发送，Shift+Enter 换行）";
  textarea.rows = 3;
  textarea.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing) {
      return;
    }
    event.preventDefault();
    void submit();
  });

  const sendButton = el("button", "qs-btn qs-btn-primary", ["发送"]);
  sendButton.type = "submit";
  const stopButton = el("button", "qs-btn qs-btn-secondary", ["停止"]);
  stopButton.type = "button";
  stopButton.dataset.action = "stop";
  stopButton.hidden = true;
  stopButton.addEventListener("click", () => {
    void store.stop();
  });

  const composer = el("form", "qs-agent-composer", [
    textarea,
    el("div", "qs-agent-composer__actions", [sendButton, stopButton]),
  ]);
  composer.addEventListener("submit", (event) => {
    event.preventDefault();
    void submit();
  });

  const body = el("div", "qs-agent-body", [
    head,
    contextRow,
    modeRow,
    banner,
    errorEl,
    messagesEl,
    emptyEl,
    composer,
    el("footer", "qs-agent-footnote", ["对话内容会发送到设置中选择的模型服务。"]),
  ]);

  const element = el("aside", "qs-agent-panel", [resizer, rail, body]);
  element.setAttribute("aria-label", "Agent 对话");
  element.style.setProperty("--qs-agent-width", `${width}px`);

  const unsubscribe = store.subscribe(() => render());
  applyCollapsedState();
  render();
  void loadInitial();
  void checkConfiguration();

  function applyCollapsedState(): void {
    element.classList.toggle("is-collapsed", collapsed);
    rail.hidden = !collapsed;
    body.hidden = collapsed;
    resizer.hidden = collapsed;
    collapseButton.setAttribute("aria-expanded", String(!collapsed));
    element.setAttribute("aria-expanded", String(!collapsed));
  }

  function setCollapsed(next: boolean): void {
    collapsed = next;
    applyCollapsedState();
    storeCollapsed(collapsed);
    render();
  }

  function applyWidth(next: number): number {
    width = clampWidth(next);
    element.style.setProperty("--qs-agent-width", `${width}px`);
    resizer.setAttribute("aria-valuenow", String(width));
    resizer.setAttribute("aria-valuetext", `${width}px`);
    storeWidth(width);
    return width;
  }

  resizer.setAttribute("aria-valuemin", String(MIN_WIDTH));
  resizer.setAttribute("aria-valuemax", String(MAX_WIDTH));
  resizer.setAttribute("aria-valuenow", String(width));
  resizer.setAttribute("aria-valuetext", `${width}px`);

  resizer.addEventListener("mousedown", (event) => {
    if (event.button !== 0 || collapsed) {
      return;
    }
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = width;
    const move = (moveEvent: MouseEvent): void => {
      applyWidth(startWidth + (startX - moveEvent.clientX));
    };
    const stop = (): void => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", stop);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", stop);
  });

  resizer.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") {
      return;
    }
    event.preventDefault();
    const step = event.shiftKey ? WIDTH_STEP_FAST : WIDTH_STEP;
    const delta = event.key === "ArrowLeft" ? step : -step;
    applyWidth(width + delta);
  });

  async function loadInitial(): Promise<void> {
    await store.loadSessions();
    if (disposed) {
      return;
    }
    const first = store.snapshot().sessions[0];
    if (first && store.snapshot().activeId === null) {
      await store.selectSession(first.id);
    }
  }

  async function createSession(): Promise<void> {
    try {
      await store.createSession(options.currentSession()?.sessionId ?? null);
      textarea.focus();
    } catch (error) {
      // 错误由 store 记录；这里只保证没有未处理的 rejection。
      toIpcError(error);
    }
  }

  async function deleteSession(): Promise<void> {
    const activeId = store.snapshot().activeId;
    if (!activeId || store.snapshot().status !== "ready") {
      return;
    }
    if (!window.confirm("删除该会话及其消息？")) {
      return;
    }
    try {
      await store.deleteSession(activeId);
    } catch (error) {
      toIpcError(error);
    }
  }

  async function submit(): Promise<void> {
    const text = textarea.value.trim();
    if (!text) {
      return;
    }
    const sent = await store.send(text);
    if (sent) {
      textarea.value = "";
    }
  }

  /** 挂载时与「重新检查」时执行；结果写入 banner。 */
  async function checkConfiguration(): Promise<void> {
    const settings = options.getSettings();
    if (!settings) {
      configBanner = { text: "Agent 配置读取失败" };
      render();
      return;
    }
    if (!settings.agent.enabled) {
      configBanner = { text: "Agent 未启用" };
      render();
      return;
    }
    const profile = settings.agent.profiles.find(
      (item) => item.id === settings.agent.activeProfileId,
    );
    if (!profile) {
      configBanner = { text: "Agent 配置不存在" };
      render();
      return;
    }
    try {
      const state = await options.api.agentApiKeyState(profile.id);
      if (disposed) {
        return;
      }
      if (state === "unavailable") {
        configBanner = { text: "系统凭据库不可用" };
      } else if (state !== "present") {
        configBanner = { text: "尚未保存 API Key" };
      } else {
        configBanner = null;
      }
    } catch {
      configBanner = { text: "系统凭据库不可用" };
    }
    render();
  }

  function render(): void {
    if (disposed) {
      return;
    }
    const state = store.snapshot();
    const busy = isBusy(state);

    renderSessionSelect(state);
    const active = activeSession(state);
    sessionSelect.disabled = busy;
    newButton.disabled = busy;
    deleteButton.disabled = busy || active === null;
    modeSelect.disabled = busy || active === null;
    modeSelect.value = active?.chatMode ?? "auto";
    sendButton.disabled = busy || active === null;
    stopButton.hidden = state.status !== "streaming" && state.status !== "stopping";
    textarea.disabled = false;

    statusLabel.textContent = statusText(state);
    bindingLabel.textContent = bindingText(active);

    banner.hidden = configBanner === null;
    if (configBanner) {
      bannerText.textContent = configBanner.text;
    }

    const errorHint =
      state.error && CONFIG_ERROR_KINDS.has(state.error.kind)
        ? state.error.message
        : null;
    errorEl.hidden = state.error === null;
    errorEl.textContent = state.error ? errorHint ?? state.error.message : "";

    renderMessages(state);
  }

  function renderSessionSelect(state: Readonly<AgentState>): void {
    const signature = state.sessions.map((session) => session.id).join("\u0000");
    if (signature !== sessionSignature) {
      sessionSignature = signature;
      sessionSelect.replaceChildren(
        ...state.sessions.map((session) => {
          const option = document.createElement("option");
          option.value = session.id;
          option.textContent = session.title;
          return option;
        }),
      );
    }
    if (state.activeId !== null) {
      sessionSelect.value = state.activeId;
    }
    if (state.sessions.length === 0) {
      sessionSelect.replaceChildren();
      sessionSelect.disabled = true;
    }
  }

  function renderMessages(state: Readonly<AgentState>): void {
    const stick = isNearBottom(messagesEl);
    const nodes: HTMLElement[] = state.messages.map(messageNode);
    const streamingText = state.streaming?.text ?? "";
    if (state.streaming) {
      const bubble = el("div", "qs-agent-msg is-assistant is-streaming", [
        streamingText || "…",
      ]);
      nodes.push(bubble);
    }
    messagesEl.replaceChildren(...nodes);
    emptyEl.hidden = nodes.length > 0;
    if (stick) {
      messagesEl.scrollTop = messagesEl.scrollHeight;
    }
  }

  function messageNode(message: AgentMessage): HTMLElement {
    const chip = messageChip(message);
    const bubble = el(
      "div",
      `qs-agent-msg is-${message.role}`,
      [message.content],
    );
    bubble.dataset.messageId = message.id;
    if (chip) {
      if (chip.startsWith("出错")) {
        bubble.classList.add("is-error");
      }
      bubble.append(el("span", "qs-agent-chip", [chip]));
    }
    return bubble;
  }

  function statusText(state: Readonly<AgentState>): string {
    switch (state.status) {
      case "loading":
        return "加载中…";
      case "sending":
        return "发送中…";
      case "streaming":
        return "生成中";
      case "stopping":
        return "正在停止…";
      default:
        break;
    }
    for (let index = state.messages.length - 1; index >= 0; index -= 1) {
      const message = state.messages[index];
      if (message.role !== "assistant") {
        continue;
      }
      const payload = parsePayload(message);
      if (payload?.status === "stopped") {
        return "已停止";
      }
      if (payload?.status === "error") {
        return "出错";
      }
      break;
    }
    return "空闲";
  }

  function bindingText(active: AgentSession | null): string {
    const current = options.currentSession();
    if (!active) {
      return current ? `新会话将关联 ${current.title}` : "未绑定会话";
    }
    if (!active.terminalSessionId) {
      return "未绑定 SSH 会话";
    }
    if (current && active.terminalSessionId === current.sessionId) {
      return `绑定：${current.title}`;
    }
    return "未绑定当前标签页";
  }

  function activeSession(state: Readonly<AgentState>): AgentSession | null {
    return (
      state.sessions.find((session) => session.id === state.activeId) ?? null
    );
  }

  return {
    element,
    setVisible(next: boolean): void {
      visible = next;
      element.hidden = !visible;
      if (visible) {
        void checkConfiguration();
      }
    },
    dispose(): void {
      disposed = true;
      unsubscribe();
    },
  };
}

function isBusy(state: Readonly<AgentState>): boolean {
  return (
    state.status === "sending" ||
    state.status === "streaming" ||
    state.status === "stopping"
  );
}

function isNearBottom(container: HTMLElement): boolean {
  return (
    container.scrollHeight - container.scrollTop - container.clientHeight <= 40
  );
}
