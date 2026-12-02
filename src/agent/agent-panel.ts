/**
 * Agent 对话面板 + 输入区（按 prototype/v2 的设计还原）。
 *
 * 结构：右侧面板只负责会话历史与对话流；输入区位于工作区主列底部，
 * 与终端上下排列。两者共享同一个 `AgentStore`，流式事件只进入 store。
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
import { renderMarkdown } from "./markdown";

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
  /** 右侧面板本体（含折叠 rail、对话区）。 */
  readonly element: HTMLElement;
  /** 终端列底部的输入区；由工作区插入到当前标签的终端下方。 */
  readonly composer: HTMLElement;
  /** 首页隐藏面板；不销毁 DOM。 */
  setVisible(visible: boolean): void;
  dispose(): void;
}

type AgentTab = "session" | "history";

const COLLAPSED_KEY = "klyro.agent.collapsed";
const WIDTH_KEY = "klyro.agent.width";
const MIN_WIDTH = 280;
const MAX_WIDTH = 480;
const DEFAULT_WIDTH = 360;
const WIDTH_STEP = 8;
const WIDTH_STEP_FAST = 24;

const MODES: ReadonlyArray<{
  value: AgentMode;
  label: string;
  desc: string;
  icon: string;
  note: string;
}> = [
  {
    value: "auto",
    label: "自动识别",
    desc: "识别为任务后直接执行；问句直接回答",
    icon: "i-zap",
    note: "识别任务后直接执行，问题直接回答",
  },
  {
    value: "plan",
    label: "先计划后执行",
    desc: "只生成计划；确认后才运行命令",
    icon: "i-file-text",
    note: "只生成计划，确认后才运行命令",
  },
  {
    value: "flow",
    label: "边执行边观察",
    desc: "不出计划；一次一条命令，按结果判断",
    icon: "i-activity",
    note: "一次一条命令，按结果判断",
  },
];

const STARTERS: ReadonlyArray<{
  title: string;
  desc: string;
  icon: string;
  prompt: string;
}> = [
  {
    title: "磁盘快满了，帮我看看",
    desc: "先生成计划，删除前单独确认",
    icon: "i-cpu",
    prompt: "磁盘快满了，帮我看看",
  },
  {
    title: "nginx 最近有 5xx 吗？",
    desc: "只读排查，不会修改配置",
    icon: "i-search",
    prompt: "nginx 最近有 5xx 吗？",
  },
  {
    title: "做一次只读巡检",
    desc: "检查负载、磁盘和失败服务",
    icon: "i-activity",
    prompt: "做一次只读巡检",
  },
];

const COMPOSER_SUGGESTS: ReadonlyArray<{ text: string; icon: string }> = [
  { text: "清理旧日志并验证 nginx", icon: "i-zap" },
  { text: "排查 nginx 最近的 5xx", icon: "i-search" },
  { text: "找出最占空间的目录（只读）", icon: "i-cpu" },
];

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

/** 助手消息的状态 meta：已停止 / 出错 / token 用量。 */
function messageMeta(message: AgentMessage): { text: string; tone: string } | null {
  if (message.role !== "assistant") {
    return null;
  }
  const payload = parsePayload(message);
  if (!payload) {
    return null;
  }
  if (payload.status === "stopped") {
    return { text: "已停止", tone: "is-stop" };
  }
  if (payload.status === "error") {
    const kind = typeof payload.kind === "string" ? payload.kind : "";
    return { text: kind ? `出错 · ${kind}` : "出错", tone: "is-error" };
  }
  const usage = payload.usage;
  if (typeof usage === "object" && usage !== null) {
    const record = usage as Record<string, unknown>;
    const prompt = Number(record.promptTokens);
    const completion = Number(record.completionTokens);
    if (Number.isFinite(prompt) && Number.isFinite(completion)) {
      return { text: `${prompt} + ${completion} tokens`, tone: "is-usage" };
    }
  }
  return null;
}

function modeInfo(mode: AgentMode) {
  return MODES.find((item) => item.value === mode) ?? MODES[0];
}

/** 助手消息按 Markdown 渲染；用户消息保持纯文本。 */
function markdownText(content: string): HTMLElement {
  const container = el("div", "qs-agent-text qs-agent-md");
  container.append(renderMarkdown(content));
  return container;
}

function formatUpdated(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  const clock = date.toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
  });
  return sameDay
    ? `今天 ${clock}`
    : `${date.getMonth() + 1} 月 ${date.getDate()} 日 ${clock}`;
}

export function createAgentPanel(options: AgentPanelOptions): AgentPanelView {
  const store = new AgentStore(options.api);

  let width = readStoredWidth();
  let collapsed = readStoredCollapsed();
  let tab: AgentTab = "session";
  let configBanner: string | null = null;
  let disposed = false;
  let shown = true;
  /** 用户是否停在底部；上滚后暂停跟随，避免流式输出把视口拉走。 */
  let stickBottom = true;
  /** 下一次渲染强制滚到底：切会话、发送、面板重新出现时使用。 */
  let forceScroll = true;
  let renderedActiveId: string | null = null;

  // ---- 折叠 rail ----
  const railButton = el("button", "qs-agent-rail-btn", [icon("i-star")]);
  railButton.type = "button";
  railButton.setAttribute("aria-label", "展开 Agent 面板");
  railButton.title = "展开 Klyro Agent";
  railButton.addEventListener("click", () => setCollapsed(false));
  const rail = el("div", "qs-agent-rail", [railButton]);
  rail.hidden = true;

  const resizer = el("div", "qs-agent-resizer");
  resizer.tabIndex = 0;
  resizer.setAttribute("role", "separator");
  resizer.setAttribute("aria-orientation", "vertical");
  resizer.setAttribute("aria-label", "调整 Agent 面板宽度");
  resizer.setAttribute("aria-valuemin", String(MIN_WIDTH));
  resizer.setAttribute("aria-valuemax", String(MAX_WIDTH));
  resizer.setAttribute("aria-valuenow", String(width));
  resizer.setAttribute("aria-valuetext", `${width}px`);

  // ---- Header ----
  const headOrb = el("span", "qs-agent-orb", [icon("i-star")]);
  const headName = el("span", "qs-agent-name", ["Klyro Agent"]);
  const headPill = el("span", "qs-agent-pill", ["2.0"]);
  const headTitle = el("div", "qs-agent-title", [headOrb, headName, headPill]);

  const statusPill = el("span", "qs-agent-status-pill", [
    el("i", "qs-agent-status-dot"),
    el("span", "qs-agent-status-text", ["就绪"]),
  ]);
  const collapseButton = el("button", "qs-icon-btn", [icon("i-x")]);
  collapseButton.type = "button";
  collapseButton.setAttribute("aria-label", "折叠 Agent 面板");
  collapseButton.title = "收起面板";
  collapseButton.dataset.action = "collapse";
  collapseButton.addEventListener("click", () => setCollapsed(true));
  const headRight = el("div", "qs-agent-head-right", [
    statusPill,
    collapseButton,
  ]);
  const head = el("header", "qs-agent-head", [headTitle, headRight]);

  // ---- Modebar ----
  const sessionTabButton = el("button", "qs-agent-mode-btn is-active", ["会话"]);
  sessionTabButton.type = "button";
  sessionTabButton.setAttribute("role", "tab");
  sessionTabButton.setAttribute("aria-selected", "true");
  sessionTabButton.dataset.tab = "session";
  sessionTabButton.addEventListener("click", () => selectTab("session"));

  const historyTabButton = el("button", "qs-agent-mode-btn", ["历史"]);
  historyTabButton.type = "button";
  historyTabButton.setAttribute("role", "tab");
  historyTabButton.setAttribute("aria-selected", "false");
  historyTabButton.dataset.tab = "history";
  historyTabButton.addEventListener("click", () => selectTab("history"));

  const modeSwitch = el("div", "qs-agent-switch", [
    sessionTabButton,
    historyTabButton,
  ]);
  modeSwitch.setAttribute("role", "tablist");
  modeSwitch.setAttribute("aria-label", "Agent 视图");
  const modeCaption = el("span", "qs-agent-caption", ["一个会话 · 任务多轮"]);
  const modebar = el("div", "qs-agent-modebar", [modeSwitch, modeCaption]);

  // ---- 配置引导 ----
  const bannerText = el("span", "qs-agent-banner-text", [""]);
  const recheckButton = el("button", "qs-agent-banner-btn", ["重新检查"]);
  recheckButton.type = "button";
  recheckButton.dataset.action = "recheck";
  recheckButton.addEventListener("click", () => {
    void checkConfiguration();
  });
  const settingsButton = el("button", "qs-agent-banner-btn is-primary", [
    "打开设置",
  ]);
  settingsButton.type = "button";
  settingsButton.dataset.action = "open-settings";
  settingsButton.addEventListener("click", () => options.openSettings());
  const banner = el("div", "qs-agent-banner", [
    icon("i-alert-circle"),
    bannerText,
    recheckButton,
    settingsButton,
  ]);
  banner.hidden = true;

  // ---- Body ----
  const errorEl = el("div", "qs-agent-error");
  errorEl.hidden = true;
  const body = el("div", "qs-agent-body");
  const scrollEl = el("div", "qs-agent-scroll", [errorEl, body]);
  scrollEl.addEventListener("scroll", () => {
    stickBottom = isNearBottom(scrollEl);
  });

  // ---- Composer（面板底部） ----
  const composerOrb = el("span", "qs-agent-composer-orb", [icon("i-star")]);
  const textarea = document.createElement("textarea");
  textarea.setAttribute("aria-label", "Agent 输入");
  textarea.rows = 1;
  textarea.placeholder = "描述目标，例如：磁盘快满了，帮我看看";
  textarea.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && isBusy(store.snapshot())) {
      event.preventDefault();
      void store.stop();
      return;
    }
    if (event.key !== "Enter" || event.shiftKey || event.isComposing) {
      return;
    }
    event.preventDefault();
    void submit();
  });
  textarea.addEventListener("input", () => {
    textarea.style.height = "auto";
    textarea.style.height = `${Math.min(118, textarea.scrollHeight)}px`;
  });

  const sendButton = el("button", "qs-agent-send", [
    el("span", "", ["发送"]),
    el("kbd", "", ["↵"]),
  ]);
  sendButton.type = "submit";

  const mainRow = el("div", "qs-agent-composer-main", [
    composerOrb,
    textarea,
    sendButton,
  ]);

  const modeLabel = el("span", "qs-agent-cmode-label", ["自动识别"]);
  const modeButton = el("button", "qs-agent-cmode-btn", [
    el("span", "qs-agent-cmode-dot"),
    modeLabel,
    icon("i-chevron-down", "qs-agent-cmode-chev"),
  ]);
  modeButton.type = "button";
  modeButton.setAttribute("aria-haspopup", "listbox");
  modeButton.setAttribute("aria-expanded", "false");
  modeButton.dataset.mode = "auto";

  const modePop = el("div", "qs-agent-cmode-pop");
  modePop.setAttribute("role", "listbox");
  modePop.hidden = true;
  modePop.append(el("div", "qs-agent-cmode-head", ["本轮处理方式"]));
  for (const mode of MODES) {
    const option = el("button", "qs-agent-cmode-opt", [
      el("span", "qs-agent-cmode-ico", [icon(mode.icon)]),
      el("span", "qs-agent-cmode-main", [
        el("strong", "", [mode.label]),
        el("small", "", [mode.desc]),
      ]),
      icon("i-check", "qs-agent-cmode-check"),
    ]);
    option.type = "button";
    option.setAttribute("role", "option");
    option.setAttribute("aria-selected", String(mode.value === "auto"));
    option.dataset.chatMode = mode.value;
    option.addEventListener("click", () => {
      closeModePop();
      void store.setMode(mode.value).catch(() => {
        // 错误由 store 写入，渲染层统一展示。
      });
    });
    modePop.append(option);
  }
  modePop.append(
    el("div", "qs-agent-cmode-foot", ["模式只影响本轮处理方式，会话与历史不变。"]),
  );

  const modeWrap = el("div", "qs-agent-cmode", [modeButton, modePop]);
  modeButton.addEventListener("click", () => {
    if (modePop.hidden) {
      openModePop();
    } else {
      closeModePop();
    }
  });
  const onDocumentClick = (event: MouseEvent): void => {
    if (!modePop.hidden && !modeWrap.contains(event.target as Node)) {
      closeModePop();
    }
  };
  document.addEventListener("click", onDocumentClick);

  const stopButton = el("button", "qs-agent-stop", ["停止"]);
  stopButton.type = "button";
  stopButton.dataset.action = "stop";
  stopButton.hidden = true;
  stopButton.addEventListener("click", () => {
    void store.stop();
  });

  const modeNote = el("span", "qs-agent-mode-note", [
    "识别任务后直接执行，问题直接回答",
  ]);
  const toolsRow = el("div", "qs-agent-composer-tools", [
    modeWrap,
    modeNote,
    stopButton,
  ]);

  const composerBox = el("div", "qs-agent-composer-box", [mainRow, toolsRow]);

  const suggestRow = el("div", "qs-agent-suggests");
  for (const suggest of COMPOSER_SUGGESTS) {
    const chip = el("button", "qs-agent-suggest", [
      icon(suggest.icon),
      suggest.text,
    ]);
    chip.type = "button";
    chip.addEventListener("click", () => {
      fillComposer(suggest.text);
    });
    suggestRow.append(chip);
  }

  const composerFoot = el("div", "qs-agent-composer-foot", [
    el("span", "", ["会话不会结束：任务完成、失败或停止后，都可以接着处理下一件事。"]),
    el("span", "qs-agent-esc-hint", [el("kbd", "", ["Esc"]), " 中断运行"]),
  ]);

  const composer = el("form", "qs-agent-composer", [
    composerBox,
    suggestRow,
    composerFoot,
  ]);
  composer.addEventListener("submit", (event) => {
    event.preventDefault();
    void submit();
  });

  const shell = el("div", "qs-agent-shell", [
    head,
    modebar,
    banner,
    scrollEl,
  ]);
  const element = el("aside", "qs-agent-panel", [resizer, rail, shell]);
  element.setAttribute("aria-label", "Klyro Agent");
  element.style.setProperty("--qs-agent-width", `${width}px`);

  const unsubscribe = store.subscribe(() => render());
  applyCollapsedState();
  render();
  void loadInitial();
  void checkConfiguration();

  function selectTab(next: AgentTab): void {
    tab = next;
    if (next === "session") {
      forceScroll = true;
    }
    sessionTabButton.classList.toggle("is-active", tab === "session");
    historyTabButton.classList.toggle("is-active", tab === "history");
    sessionTabButton.setAttribute("aria-selected", String(tab === "session"));
    historyTabButton.setAttribute("aria-selected", String(tab === "history"));
    modeCaption.textContent =
      tab === "session" ? "一个会话 · 任务多轮" : "会话自动保存 · 可随时继续";
    render();
  }

  function applyCollapsedState(): void {
    element.classList.toggle("is-collapsed", collapsed);
    rail.hidden = !collapsed;
    shell.hidden = collapsed;
    resizer.hidden = collapsed;
    element.setAttribute("aria-expanded", String(!collapsed));
  }

  function setCollapsed(next: boolean): void {
    collapsed = next;
    applyCollapsedState();
    storeCollapsed(collapsed);
    render();
  }

  function applyWidth(next: number): void {
    width = clampWidth(next);
    element.style.setProperty("--qs-agent-width", `${width}px`);
    resizer.setAttribute("aria-valuenow", String(width));
    resizer.setAttribute("aria-valuetext", `${width}px`);
    storeWidth(width);
  }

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
    applyWidth(width + (event.key === "ArrowLeft" ? step : -step));
  });

  function openModePop(): void {
    modePop.hidden = false;
    modeButton.setAttribute("aria-expanded", "true");
  }

  function closeModePop(): void {
    modePop.hidden = true;
    modeButton.setAttribute("aria-expanded", "false");
  }

  function fillComposer(text: string): void {
    textarea.value = text;
    textarea.focus();
    textarea.dispatchEvent(new Event("input"));
  }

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
      selectTab("session");
      textarea.focus();
    } catch (error) {
      toIpcError(error);
    }
  }

  async function deleteSession(id: string): Promise<void> {
    if (!window.confirm("删除该会话及其消息？")) {
      return;
    }
    try {
      await store.deleteSession(id);
    } catch (error) {
      toIpcError(error);
    }
  }

  async function submit(): Promise<void> {
    const text = textarea.value.trim();
    if (!text) {
      return;
    }
    if (store.snapshot().activeId === null) {
      try {
        await store.createSession(
          options.currentSession()?.sessionId ?? null,
        );
      } catch (error) {
        toIpcError(error);
        return;
      }
    }
    forceScroll = true;
    const sent = await store.send(text);
    if (sent) {
      textarea.value = "";
      textarea.style.height = "auto";
    }
  }

  /** 挂载时与「重新检查」时执行；结果写入 banner。 */
  async function checkConfiguration(): Promise<void> {
    const settings = options.getSettings();
    if (!settings) {
      configBanner = "Agent 配置读取失败";
      render();
      return;
    }
    if (!settings.agent.enabled) {
      configBanner = "Agent 未启用";
      render();
      return;
    }
    const profile = settings.agent.profiles.find(
      (item) => item.id === settings.agent.activeProfileId,
    );
    if (!profile) {
      configBanner = "Agent 配置不存在";
      render();
      return;
    }
    try {
      const state = await options.api.agentApiKeyState(profile.id);
      if (disposed) {
        return;
      }
      if (state === "unavailable") {
        configBanner = "系统凭据库不可用";
      } else if (state !== "present") {
        configBanner = "尚未保存 API Key，配置后即可开始对话";
      } else {
        configBanner = null;
      }
    } catch {
      configBanner = "系统凭据库不可用";
    }
    render();
  }

  function render(): void {
    if (disposed) {
      return;
    }
    const state = store.snapshot();
    const busy = isBusy(state);
    const active = activeSession(state);

    renderStatus(state);
    banner.hidden = configBanner === null;
    bannerText.textContent = configBanner ?? "";

    const errorHint = state.error ? state.error.message : null;
    errorEl.hidden = errorHint === null;
    errorEl.textContent = errorHint ?? "";

    renderComposer(state, active, busy);
    renderBody(state, busy, active);
  }

  function renderStatus(state: Readonly<AgentState>): void {
    const pill = statusPill;
    pill.classList.remove("is-live", "is-wait", "is-done", "is-error");
    let text = "就绪";
    if (state.status === "loading") {
      text = "加载中";
      pill.classList.add("is-live");
    } else if (state.status === "sending") {
      text = "发送中";
      pill.classList.add("is-live");
    } else if (state.status === "streaming") {
      text = "生成中";
      pill.classList.add("is-live");
    } else if (state.status === "stopping") {
      text = "停止中";
      pill.classList.add("is-wait");
    } else if (state.error) {
      text = "出错";
      pill.classList.add("is-error");
    }
    (pill.querySelector(".qs-agent-status-text") as HTMLElement).textContent =
      text;
    headOrb.classList.toggle("is-live", isBusy(state));
  }

  function renderComposer(
    state: Readonly<AgentState>,
    active: AgentSession | null,
    busy: boolean,
  ): void {
    const mode = modeInfo(active?.chatMode ?? "auto");
    modeButton.dataset.mode = mode.value;
    modeButton.disabled = active === null;
    modeButton.title = `本轮处理方式：${mode.label}`;
    modeLabel.textContent = mode.label;
    modeNote.textContent = mode.note;
    modePop
      .querySelectorAll<HTMLElement>(".qs-agent-cmode-opt")
      .forEach((option) => {
        option.setAttribute(
          "aria-selected",
          String(option.dataset.chatMode === mode.value),
        );
      });
    sendButton.disabled = busy;
    stopButton.hidden =
      state.status !== "sending" &&
      state.status !== "streaming" &&
      state.status !== "stopping";
    suggestRow.hidden = state.messages.length > 0;
  }

  function renderBody(
    state: Readonly<AgentState>,
    busy: boolean,
    active: AgentSession | null,
  ): void {
    if (state.activeId !== renderedActiveId) {
      renderedActiveId = state.activeId;
      forceScroll = true;
    }
    // 每次重建后内容高度都会变化，不能用当前的 isNearBottom 判断；
    // 以用户此前的滚动意图（跟随/上滚）和强制标记为准。
    const stick = forceScroll || stickBottom || isNearBottom(scrollEl);
    body.replaceChildren(
      ...(tab === "history"
        ? historyNodes(state, active, busy)
        : sessionNodes(state, active, busy)),
    );
    if (stick) {
      scrollEl.scrollTop = scrollEl.scrollHeight;
      stickBottom = true;
    }
    forceScroll = false;
  }

  function sessionNodes(
    state: Readonly<AgentState>,
    _active: AgentSession | null,
    busy: boolean,
  ): HTMLElement[] {
    const hasContent =
      state.messages.length > 0 || state.streaming !== null;
    if (!hasContent) {
      return [emptyState()];
    }
    const toolbar = el("div", "qs-agent-toolbar", [
      el("span", "qs-agent-note", [
        icon("i-history"),
        "会话自动保存 · 任务可跨轮继续",
      ]),
      newSessionButton(busy),
    ]);
    const thread = el("div", "qs-agent-thread");
    for (const message of state.messages) {
      thread.append(messageNode(message));
    }
    if (state.streaming) {
      thread.append(streamingNode(state.streaming.text));
    }
    return [toolbar, thread];
  }

  function emptyState(): HTMLElement {
    const head = el("div", "qs-agent-empty-head", [
      el("span", "qs-agent-orb-big", [icon("i-star")]),
      el("div", "qs-agent-empty-copy", [
        el("h2", "", ["一个会话，任务可以多轮推进"]),
        el("p", "", [
          "Klyro 会把目标变成计划；每一步的结果都会反过来修改计划。失败、暂停、调整都留在同一条会话里。",
        ]),
      ]),
    ]);
    const starters = el("div", "qs-agent-starters");
    for (const starter of STARTERS) {
      starters.append(starterButton(starter));
    }
    return el("div", "qs-agent-empty", [head, starters]);
  }

  function starterButton(starter: (typeof STARTERS)[number]): HTMLElement {
    const button = el("button", "qs-agent-starter", [
      el("span", "qs-agent-starter-icon", [icon(starter.icon)]),
      el("span", "qs-agent-starter-main", [
        el("span", "qs-agent-starter-title", [starter.title]),
        el("span", "qs-agent-starter-desc", [starter.desc]),
      ]),
      icon("i-arrow-right", "qs-agent-starter-arrow"),
    ]);
    button.type = "button";
    button.addEventListener("click", () => fillComposer(starter.prompt));
    return button;
  }

  function messageNode(message: AgentMessage): HTMLElement {
    const meta = messageMeta(message);
    if (message.role === "user") {
      return el("div", "qs-agent-msg is-user", [
        el("div", "qs-agent-bubble", [
          el("div", "qs-agent-text", [message.content]),
        ]),
      ]);
    }
    const bubble = el("div", "qs-agent-bubble", [markdownText(message.content)]);
    if (meta) {
      bubble.append(
        el("span", `qs-agent-meta ${meta.tone}`, [meta.text]),
      );
    }
    return el("div", "qs-agent-msg is-assistant", [
      el("div", "qs-agent-avatar", [icon("i-star")]),
      bubble,
    ]);
  }

  function streamingNode(text: string): HTMLElement {
    const bubble = el("div", "qs-agent-bubble");
    if (text) {
      bubble.append(markdownText(text));
    } else {
      bubble.classList.add("is-typing");
      for (let index = 0; index < 3; index += 1) {
        bubble.append(el("span", "qs-agent-typing-dot"));
      }
    }
    return el("div", "qs-agent-msg is-assistant", [
      el("div", "qs-agent-avatar", [icon("i-star")]),
      bubble,
    ]);
  }

  function historyNodes(
    state: Readonly<AgentState>,
    active: AgentSession | null,
    busy: boolean,
  ): HTMLElement[] {
    const head = el("div", "qs-agent-history-head", [
      el("div", "", [
        el("h2", "", ["会话历史"]),
        el("p", "", ["每个会话都会自动保存；打开后可以接着聊。"]),
      ]),
      newSessionButton(busy),
    ]);
    if (state.sessions.length === 0) {
      return [
        head,
        el("div", "qs-agent-history-empty", [
          icon("i-history"),
          el("strong", "", ["还没有会话"]),
          el("span", "", ["回到「会话」开始第一个问题。"]),
        ]),
      ];
    }
    const list = el("div", "qs-agent-session-list");
    for (const session of state.sessions) {
      list.append(sessionItem(session, session.id === active?.id, busy));
    }
    return [
      head,
      list,
      el("div", "qs-agent-history-foot", [
        icon("i-lock"),
        "会话与消息只保存在本机",
      ]),
    ];
  }

  function sessionItem(
    session: AgentSession,
    isActive: boolean,
    busy: boolean,
  ): HTMLElement {
    const item = el(
      "div",
      `qs-agent-session${isActive ? " is-active" : ""}`,
    );
    // 生成中切换会话会让流式输出与界面错位，这里禁用并给出原因。
    const locked = busy && !isActive;
    if (locked) {
      item.classList.add("is-locked");
      item.setAttribute("aria-disabled", "true");
      item.title = "生成中，结束后可切换会话";
    } else {
      item.tabIndex = 0;
    }
    item.setAttribute("role", "button");
    item.dataset.sessionId = session.id;
    item.addEventListener("click", () => {
      if (locked) {
        return;
      }
      selectTab("session");
      void store.selectSession(session.id);
    });
    item.addEventListener("keydown", (event) => {
      if (locked) {
        return;
      }
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        selectTab("session");
        void store.selectSession(session.id);
      }
    });

    const main = el("div", "qs-agent-session-main", [
      el("div", "qs-agent-session-top", [
        el("span", "qs-agent-session-title", [session.title]),
        el("span", "qs-agent-session-time", [formatUpdated(session.updatedAt)]),
      ]),
      el("div", "qs-agent-session-sub", [
        session.terminalSessionId ? "绑定 SSH 会话" : "未绑定 SSH 会话",
        session.chatMode === "auto"
          ? " · 自动识别"
          : session.chatMode === "plan"
            ? " · 先计划后执行"
            : " · 边执行边观察",
      ]),
    ]);

    const remove = el("button", "qs-agent-session-del", [icon("i-trash")]);
    remove.type = "button";
    remove.title = "删除会话";
    remove.setAttribute("aria-label", "删除会话");
    remove.disabled = busy;
    remove.addEventListener("click", (event) => {
      event.stopPropagation();
      void deleteSession(session.id);
    });

    item.append(
      el("span", "qs-agent-session-ico", [icon("i-history")]),
      main,
      remove,
    );
    return item;
  }

  function newSessionButton(busy: boolean): HTMLElement {
    const button = el("button", "qs-agent-new-btn", ["＋ 新会话"]);
    button.type = "button";
    button.dataset.action = "new";
    button.disabled = busy;
    button.addEventListener("click", () => {
      void createSession();
    });
    return button;
  }

  function activeSession(state: Readonly<AgentState>): AgentSession | null {
    return (
      state.sessions.find((session) => session.id === state.activeId) ?? null
    );
  }

  return {
    element,
    composer,
    setVisible(next: boolean): void {
      element.hidden = !next;
      // 工作区每次渲染都会调用 setVisible；只在重新出现时检查一次配置，
      // 避免每次状态变化都触发一次凭据库 IPC。
      if (next && !shown) {
        void checkConfiguration();
        // 隐藏期间无法测量高度，重新出现时直接对齐到最新消息。
        stickBottom = true;
        scrollEl.scrollTop = scrollEl.scrollHeight;
      }
      shown = next;
    },
    dispose(): void {
      disposed = true;
      unsubscribe();
      document.removeEventListener("click", onDocumentClick);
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
