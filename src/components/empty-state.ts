/**
 * Empty-state component for the session-manager screen. Shows onboarding
 * guidance; actions fall back to "将在下一步接入" notifications until wired.
 */

import { el, icon, showToast } from "../lib/dom";

export interface EmptyStateOptions {
  title?: string;
  desc?: string;
  showActions?: boolean;
  onNewSession?: (trigger: HTMLElement) => void;
}

export function createEmptyState(options: EmptyStateOptions = {}): HTMLElement {
  const title = options.title ?? "还没有会话";
  const desc = options.desc ?? "创建第一个 SSH 会话开始连接。";
  const showActions = options.showActions ?? true;

  const nodes: Array<Node | string> = [
    el("div", "qs-empty-art", [icon("i-server")]),
    el("div", "qs-empty-title", [title]),
    el("div", "qs-empty-desc", [desc]),
  ];

  if (showActions) {
    const newButton = el("button", "qs-btn qs-btn-primary", [icon("i-plus"), "新建会话"]);
    newButton.type = "button";
    newButton.addEventListener("click", () => {
      if (options.onNewSession) {
        options.onNewSession(newButton);
      } else {
        showToast("info", "新建会话", "将在下一步接入");
      }
    });

    nodes.push(el("div", "qs-empty-actions", [newButton]));
  }

  return el("div", "qs-empty-state", nodes);
}
