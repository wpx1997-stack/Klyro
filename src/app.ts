/**
 * QuickShell application shell.
 *
 * Renders the static session-manager shell (topbar, tabbar, sidebar, main
 * area with empty state). Data loading and IPC are intentionally out of scope
 * here (see Task 8); placeholder actions surface a "即将接入" toast.
 */

type ToastKind = "info" | "success" | "warning" | "error";

/** Creates an element with an optional class name and children. */
function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  children?: Array<Node | string>,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) {
    node.className = className;
  }
  if (children) {
    node.append(...children);
  }
  return node;
}

/** Creates an SVG icon referencing the global sprite. */
function icon(id: string, className = "qs-icon"): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", className);
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#${id}`);
  svg.appendChild(use);
  return svg;
}

const TOAST_ICONS: Record<ToastKind, string> = {
  info: "i-info",
  success: "i-check",
  warning: "i-alert-triangle",
  error: "i-alert-circle",
};

/** Displays a transient toast in `#toast-root`. */
function showToast(kind: ToastKind, title: string, desc?: string): void {
  const root = document.getElementById("toast-root");
  if (!root) {
    return;
  }
  const toast = el("div", `qs-toast is-${kind}`);
  const iconWrap = el("div", "qs-toast-icon", [icon(TOAST_ICONS[kind])]);
  const main = el("div", "qs-toast-main", [el("div", "qs-toast-title", [title])]);
  if (desc) {
    main.append(el("div", "qs-toast-desc", [desc]));
  }
  toast.append(iconWrap, main);
  root.append(toast);
  window.setTimeout(() => toast.remove(), 3200);
}

/** Creates a button that reports "即将接入" (wired up in a later task). */
function pendingButton(
  label: string,
  iconId: string,
  variant: "primary" | "secondary" | "ghost" = "secondary",
): HTMLButtonElement {
  const button = el("button", `qs-btn qs-btn-${variant}`, [
    icon(iconId, "qs-icon"),
    document.createTextNode(label),
  ]);
  button.type = "button";
  button.addEventListener("click", () => showToast("info", label, "即将接入"));
  return button;
}

/** Creates an icon-only button that reports "即将接入". */
function pendingIconButton(iconId: string, label: string): HTMLButtonElement {
  const button = el("button", "qs-icon-btn", [icon(iconId)]);
  button.type = "button";
  button.setAttribute("aria-label", label);
  button.addEventListener("click", () => showToast("info", label, "即将接入"));
  return button;
}

/** Builds the topbar: brand, search trigger, quick-connect, settings. */
function buildTopbar(): HTMLElement {
  const brand = el("div", "qs-brand", [
    el("div", "qs-brand-mark", ["Q"]),
    el("div", "qs-brand-name", ["QuickShell", el("span", "qs-brand-badge", ["M1"])]),
  ]);

  const commandTrigger = el("button", "qs-command-trigger", [
    icon("i-search"),
    el("span", "qs-command-label", ["搜索会话…"]),
    el("span", "qs-kbd", ["Ctrl K"]),
  ]);
  commandTrigger.type = "button";
  commandTrigger.addEventListener("click", () => showToast("info", "命令面板", "即将接入"));

  const actions = el("div", "qs-topbar-actions", [
    pendingButton("快速连接", "i-zap"),
    el("div", "qs-topbar-divider"),
    pendingIconButton("i-settings", "设置"),
  ]);

  return el("header", "qs-topbar", [el("div", "qs-topbar-inner", [brand, commandTrigger, actions])]);
}

/** Builds the tabbar with the single fixed "会话管理" tab. */
function buildTabbar(): HTMLElement {
  const tab = el("button", "qs-tab qs-tab-home is-active", [icon("i-home"), "会话管理"]);
  tab.type = "button";
  const inner = el("div", "qs-tabbar-inner", [tab, el("div", "qs-tabbar-spacer")]);
  const nav = el("nav", "qs-tabbar", [inner]);
  nav.setAttribute("aria-label", "会话标签");
  return nav;
}

interface TreeItemOptions {
  active?: boolean;
  count?: string;
}

function buildTreeItem(label: string, iconId: string, options: TreeItemOptions = {}): HTMLElement {
  const className = options.active ? "qs-tree-item is-active" : "qs-tree-item";
  const item = el("div", className, [
    icon(iconId, "qs-icon qs-tree-item-icon"),
    el("span", "qs-tree-item-label", [label]),
  ]);
  if (options.count !== undefined) {
    item.append(el("span", "qs-tree-item-count", [options.count]));
  }
  return item;
}

/** Builds the 260px sidebar with tree placeholders and the local-mode note. */
function buildSidebar(): HTMLElement {
  const head = el("div", "qs-sidebar-head", [el("span", "qs-sidebar-title", ["会话"])]);
  head.append(pendingIconButton("i-folder-plus", "新建分组"));

  const scroll = el("div", "qs-sidebar-scroll", [
    buildTreeItem("全部会话", "i-layers", { active: true, count: "0" }),
    buildTreeItem("最近连接", "i-clock"),
    buildTreeItem("收藏", "i-star"),
    el("div", "qs-tree-divider"),
    buildTreeItem("未分组", "i-folder", { count: "0" }),
  ]);

  const footer = el("div", "qs-sidebar-footer", [
    el("div", "qs-local-note", [
      icon("i-shield-check", "qs-icon"),
      el("div", undefined, [
        el("div", "qs-local-note-title", ["本地模式"]),
        el("div", "qs-local-note-sub", ["凭据仅保存在本机，不向任何服务器上传"]),
      ]),
    ]),
  ]);

  return el("aside", "qs-sidebar", [head, scroll, footer]);
}

/** Builds the main area: title, stats, search, view toggle, new session, empty state. */
function buildMain(): HTMLElement {
  const heading = el("div", "qs-main-heading", [
    el("h1", "qs-main-title", ["会话管理"]),
    el("div", "qs-main-subtitle", ["0 个会话 · 未连接"]),
  ]);

  const searchInput = document.createElement("input");
  searchInput.type = "text";
  searchInput.placeholder = "搜索会话…";
  searchInput.setAttribute("aria-label", "搜索会话");
  const search = el("div", "qs-search-field", [icon("i-search"), searchInput]);

  const gridButton = el("button", "qs-icon-btn is-active", [icon("i-grid")]);
  gridButton.type = "button";
  gridButton.setAttribute("aria-label", "网格视图");
  const listButton = el("button", "qs-icon-btn", [icon("i-list")]);
  listButton.type = "button";
  listButton.setAttribute("aria-label", "列表视图");
  const viewToggle = el("div", "qs-view-toggle", [gridButton, listButton]);

  const actions = el("div", "qs-main-actions", [
    search,
    viewToggle,
    pendingButton("新建会话", "i-plus", "primary"),
  ]);

  const emptyState = el("div", "qs-empty-state", [
    el("div", "qs-empty-art", [icon("i-server")]),
    el("div", "qs-empty-title", ["还没有会话"]),
    el("div", "qs-empty-desc", ["创建第一个 SSH 会话，或使用快速连接建立临时连接。"]),
    el("div", "qs-empty-actions", [
      pendingButton("新建会话", "i-plus", "primary"),
      pendingButton("快速连接", "i-zap"),
    ]),
  ]);

  const header = el("div", "qs-main-header", [heading, actions]);
  const scroll = el("div", "qs-main-scroll", [emptyState]);

  return el("main", "qs-main", [header, scroll]);
}

/** Renders the QuickShell session-manager shell into `root`. */
export function renderShell(root: HTMLElement): void {
  root.replaceChildren(buildTopbar(), buildTabbar(), el("div", "qs-home", [buildSidebar(), buildMain()]));
}

/** Renders a fatal boot error into `root`. */
export function renderBootError(root: HTMLElement, message: string): void {
  root.replaceChildren(
    el("div", "qs-boot-error", [
      el("div", "qs-boot-error-icon", [icon("i-alert-circle")]),
      el("div", "qs-boot-error-title", ["QuickShell 启动失败"]),
      el("div", "qs-boot-error-message", [message]),
    ]),
  );
}
