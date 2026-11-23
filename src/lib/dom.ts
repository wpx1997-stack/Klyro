/**
 * QuickShell — small DOM construction helpers shared by shell, views and
 * components. No framework, no colors: all styling lives in CSS.
 */

/** Creates an element with an optional class name and children. */
export function el<K extends keyof HTMLElementTagNameMap>(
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
export function icon(id: string, className = "qs-icon"): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", className);
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#${id}`);
  svg.appendChild(use);
  return svg;
}

export type ToastKind = "info" | "success" | "warning" | "error";

const TOAST_ICONS: Record<ToastKind, string> = {
  info: "i-info",
  success: "i-check",
  warning: "i-alert-triangle",
  error: "i-alert-circle",
};

/** Displays a transient toast in `#toast-root`. */
export function showToast(kind: ToastKind, title: string, desc?: string): void {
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
