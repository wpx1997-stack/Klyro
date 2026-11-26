/**
 * Topbar network button and popover.
 *
 * Lists every live session's forwarding rules with their runtime state. The
 * popover refreshes when it opens and polls while open; tab changes refresh the
 * badge even when the panel is closed.
 */

import type { AppApi } from "../ipc/commands";
import { toIpcError } from "../ipc/errors";
import type {
  ForwardRuntime,
  ForwardRuntimeState,
  ForwardType,
  NetworkSession,
} from "../ipc/types";
import { el, icon } from "../lib/dom";

export interface NetworkPopoverTabs {
  activeSessionId(): string | null;
  subscribe(listener: () => void): () => void;
}

export interface NetworkPopoverOptions {
  api: Pick<AppApi, "listNetworkStatus" | "startForward" | "stopForward">;
  tabs: NetworkPopoverTabs;
  onError?: (message: string) => void;
  intervalMs?: number;
}

export function orderNetworkSessions(
  sessions: readonly NetworkSession[],
  activeSessionId: string | null,
): NetworkSession[] {
  return [...sessions].sort((left, right) => {
    if (left.sessionId === activeSessionId && right.sessionId !== activeSessionId) {
      return -1;
    }
    if (right.sessionId === activeSessionId && left.sessionId !== activeSessionId) {
      return 1;
    }
    return left.sessionName.localeCompare(right.sessionName, "zh-CN");
  });
}

export function networkBadge(sessions: readonly NetworkSession[]): {
  running: number;
  errors: number;
} {
  let running = 0;
  let errors = 0;
  for (const session of sessions) {
    for (const forward of session.forwards) {
      if (forward.state === "running") {
        running += 1;
      } else if (forward.state === "error") {
        errors += 1;
      }
    }
  }
  return { running, errors };
}

export function forwardStateLabel(state: ForwardRuntimeState): string {
  switch (state) {
    case "running":
      return "运行中";
    case "starting":
      return "启动中";
    case "stopping":
      return "停止中";
    case "error":
      return "失败";
    case "offline":
      return "未连接";
    default:
      return "已停止";
  }
}

export function forwardSummary(forward: ForwardRuntime): string {
  const listen = `${forward.bind}:${forward.localPort}`;
  switch (forward.type) {
    case "remote":
      return `远程 ${listen} → 本机 ${forward.remoteHost}:${forward.remotePort}`;
    case "socks5":
      return `SOCKS5 ${listen}`;
    default:
      return `本地 ${listen} → ${forward.remoteHost}:${forward.remotePort}`;
  }
}

function canStop(forward: ForwardRuntime): boolean {
  return forward.state === "running" || forward.state === "starting";
}

function canStart(forward: ForwardRuntime): boolean {
  return forward.state === "stopped" || forward.state === "error";
}

let sequence = 0;

export class NetworkPopover {
  readonly button: HTMLButtonElement;
  readonly element: HTMLElement;

  private readonly options: NetworkPopoverOptions;
  private readonly badge: HTMLElement;
  private readonly popoverId: string;
  private readonly unsubscribeTabs: () => void;
  private sessions: NetworkSession[] = [];
  private opened = false;
  private hadFocus = false;
  private pollId: number | null = null;
  private generation = 0;
  private refreshing = false;
  private lastSnapshot = "";
  private readonly busy = new Set<string>();

  constructor(options: NetworkPopoverOptions) {
    this.options = options;
    this.popoverId = `qs-network-popover-${++sequence}`;

    this.button = el("button", "qs-icon-btn qs-topbar-network", [icon("i-network")]);
    this.button.type = "button";
    this.button.setAttribute("aria-haspopup", "dialog");
    this.button.setAttribute("aria-controls", this.popoverId);
    this.badge = el("span", "qs-network-badge");
    this.badge.hidden = true;
    this.button.append(this.badge);
    this.button.addEventListener("click", () => this.toggle());

    this.element = el("section", "qs-network-popover");
    this.element.id = this.popoverId;
    this.element.hidden = true;
    this.element.tabIndex = -1;
    this.element.setAttribute("role", "dialog");
    this.element.setAttribute("aria-modal", "false");
    this.element.setAttribute("aria-label", "网络与转发");
    this.element.addEventListener("focusin", () => {
      this.hadFocus = true;
    });

    this.unsubscribeTabs = options.tabs.subscribe(() => {
      if (this.opened) {
        this.render();
      }
      void this.refresh();
    });
    void this.refresh();
  }

  dispose(): void {
    this.unsubscribeTabs();
    this.stopPolling();
    this.close(false);
    this.element.remove();
    this.button.remove();
  }

  open(): void {
    this.show();
  }

  close(restoreFocus = true): void {
    if (!this.opened) {
      this.hadFocus = false;
      return;
    }
    const restore = restoreFocus && this.hadFocus && !this.button.disabled;
    this.opened = false;
    this.hadFocus = false;
    this.stopPolling();
    this.element.hidden = true;
    this.button.setAttribute("aria-expanded", "false");
    document.removeEventListener("pointerdown", this.onPointerDown, true);
    document.removeEventListener("keydown", this.onKeyDown);
    if (restore) {
      this.button.focus();
    }
  }

  private toggle(): void {
    if (this.opened) {
      this.close();
    } else {
      this.show();
    }
  }

  private show(): void {
    if (this.opened) {
      return;
    }
    this.opened = true;
    this.hadFocus = true;
    this.element.hidden = false;
    this.button.setAttribute("aria-expanded", "true");
    document.addEventListener("pointerdown", this.onPointerDown, true);
    document.addEventListener("keydown", this.onKeyDown);
    this.render();
    void this.refresh();
    this.startPolling();
    this.element.focus();
  }

  private startPolling(): void {
    this.stopPolling();
    const interval = this.options.intervalMs ?? 2000;
    this.pollId = window.setInterval(() => {
      void this.refresh();
    }, interval);
  }

  private stopPolling(): void {
    if (this.pollId !== null) {
      window.clearInterval(this.pollId);
      this.pollId = null;
    }
  }

  private readonly onPointerDown = (event: PointerEvent): void => {
    const target = event.target;
    if (!(target instanceof Node)) {
      return;
    }
    if (this.element.contains(target) || this.button.contains(target)) {
      return;
    }
    this.close(false);
  };

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === "Escape") {
      event.preventDefault();
      this.close();
    }
  };

  private async refresh(): Promise<void> {
    if (this.refreshing) {
      return;
    }
    this.refreshing = true;
    const generation = ++this.generation;
    try {
      const sessions = await this.options.api.listNetworkStatus();
      if (generation !== this.generation) {
        return;
      }
      const snapshot = JSON.stringify(sessions);
      const changed = snapshot !== this.lastSnapshot;
      this.sessions = sessions;
      this.lastSnapshot = snapshot;
      this.updateBadge();
      if (this.opened && changed) {
        this.render();
      }
    } catch {
      // Polling failures must not spam toasts; the next poll retries.
    } finally {
      this.refreshing = false;
    }
  }

  private updateBadge(): void {
    const { running, errors } = networkBadge(this.sessions);
    const showError = running === 0 && errors > 0;
    this.badge.textContent = showError ? "!" : String(running);
    this.badge.hidden = running === 0 && errors === 0;
    this.badge.classList.toggle("is-error", showError);
    this.button.classList.toggle("is-active", running > 0);
    const parts: string[] = [];
    if (running > 0) {
      parts.push(`${running} 个运行中`);
    }
    if (errors > 0) {
      parts.push(`${errors} 个失败`);
    }
    const label = parts.length > 0 ? `网络（${parts.join("，")}）` : "网络";
    this.button.title = label;
    this.button.setAttribute("aria-label", label);
    this.button.setAttribute("aria-expanded", String(this.opened));
  }

  private render(): void {
    const focusedRule =
      this.element.querySelector<HTMLElement>(
        ".qs-network-rule-action[data-rule-key]:focus",
      )?.dataset.ruleKey ?? null;
    const head = el("header", "qs-network-head", [
      el("div", "qs-network-title", [icon("i-network"), "网络与转发"]),
    ]);
    const closeButton = el("button", "qs-icon-btn", [icon("i-x")]);
    closeButton.type = "button";
    closeButton.setAttribute("aria-label", "关闭网络面板");
    closeButton.addEventListener("click", () => this.close());
    head.append(closeButton);

    const body = el("div", "qs-network-body");
    if (this.sessions.length === 0) {
      body.append(
        el("div", "qs-network-empty", ["打开会话后可管理转发"]),
      );
    } else {
      const active = this.options.tabs.activeSessionId();
      for (const session of orderNetworkSessions(this.sessions, active)) {
        body.append(this.renderSession(session));
      }
    }
    this.element.replaceChildren(head, body);
    if (focusedRule) {
      const next = [...this.element.querySelectorAll<HTMLElement>(
        ".qs-network-rule-action[data-rule-key]",
      )].find((button) => button.dataset.ruleKey === focusedRule);
      next?.focus();
    }
  }

  private renderSession(session: NetworkSession): HTMLElement {
    const section = el("section", "qs-network-session");
    section.append(
      el("header", "qs-network-session-head", [
        el("span", "qs-network-session-name", [session.sessionName]),
        el("span", "qs-network-session-state", [
          session.connected ? "已连接" : "未连接",
        ]),
      ]),
    );
    if (session.forwards.length === 0) {
      section.append(el("div", "qs-network-empty", ["此会话没有转发规则"]));
      return section;
    }
    for (const forward of session.forwards) {
      section.append(this.renderForward(session, forward));
    }
    return section;
  }

  private renderForward(
    session: NetworkSession,
    forward: ForwardRuntime,
  ): HTMLElement {
    const key = `${session.sessionId}:${forward.id}`;
    const busy = this.busy.has(key);
    const stateLabel = forwardStateLabel(forward.state);
    const stateClass = `is-${forward.state}`;
    const row = el("div", "qs-network-rule", [
      el("div", "qs-network-rule-main", [
        el("div", "qs-network-rule-title", [forwardSummary(forward)]),
        el("div", "qs-network-rule-meta", [
          el("span", `qs-network-pill ${stateClass}`, [stateLabel]),
          ...(forward.enabled
            ? []
            : [el("span", "qs-network-auto-off", ["不自动启动"])]),
        ]),
      ]),
    ]);
    if (forward.message) {
      row.append(
        el("div", "qs-network-rule-message", [forward.message]),
      );
    }

    const action = el("button", "qs-icon-btn qs-network-rule-action", []);
    action.type = "button";
    action.dataset.ruleKey = key;
    action.disabled = busy || forward.state === "stopping";
    if (canStop(forward)) {
      action.title = "停止转发";
      action.setAttribute("aria-label", `停止转发：${forwardSummary(forward)}`);
      action.append(icon("i-square"));
      action.addEventListener("click", () => {
        void this.toggleForward(session, forward, "stop");
      });
    } else {
      action.title = "启动转发";
      action.setAttribute("aria-label", `启动转发：${forwardSummary(forward)}`);
      action.append(icon("i-play"));
      action.disabled = busy || !canStart(forward);
      action.addEventListener("click", () => {
        void this.toggleForward(session, forward, "start");
      });
    }
    row.append(action);
    return row;
  }

  private async toggleForward(
    session: NetworkSession,
    forward: ForwardRuntime,
    action: "start" | "stop",
  ): Promise<void> {
    const key = `${session.sessionId}:${forward.id}`;
    if (this.busy.has(key)) {
      return;
    }
    this.busy.add(key);
    this.render();
    try {
      if (action === "start") {
        await this.options.api.startForward(session.sessionId, forward.id);
      } else {
        await this.options.api.stopForward(session.sessionId, forward.id);
      }
    } catch (error) {
      this.options.onError?.(toIpcError(error).message);
    } finally {
      this.busy.delete(key);
      if (this.opened) {
        this.render();
      }
      await this.refresh();
    }
  }
}

/** Exported for tests that build a rule summary without a full session. */
export function summaryForType(
  type: ForwardType,
  bind: string,
  localPort: number,
  remoteHost: string | null,
  remotePort: number | null,
): string {
  return forwardSummary({
    id: "",
    type,
    bind,
    localPort,
    remoteHost,
    remotePort,
    enabled: true,
    state: "stopped",
    message: null,
  });
}
