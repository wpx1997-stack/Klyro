/**
 * Centered modal dialog component.
 *
 * Handles the overlay, header, scrollable body, fixed footer, Escape/overlay
 * dismissal, focus trapping and focus restoration. The caller owns the body
 * and footer content; the dialog only manages structure and lifecycle.
 */

import { el, icon } from "../lib/dom";

export type DialogFocusTarget =
  | HTMLElement
  | (() => HTMLElement | null)
  | null;

export interface DialogOptions {
  title: string;
  description?: string;
  /** Sprite icon id shown in the header badge. */
  iconId?: string;
  /** Uses the wide 860px × 760px editor size. */
  wide?: boolean;
  body: HTMLElement;
  footer?: HTMLElement;
  /** Element focused after opening; defaults to the first focusable node. */
  initialFocus?: HTMLElement;
  /**
   * Element (or resolver evaluated at close time) that should receive focus
   * after the dialog closes. Resolvers let callers find an element that was
   * re-rendered while the dialog was open. `<body>` is never focused.
   */
  returnFocus?: DialogFocusTarget;
  onClose?: () => void;
}

export interface DialogHandle {
  readonly layer: HTMLElement;
  readonly dialog: HTMLElement;
  readonly body: HTMLElement;
  close(): void;
  setDescription(text: string): void;
  /**
   * Installs a guard consulted before any close request (Escape, overlay,
   * close button). Returning false keeps the dialog open.
   */
  setBeforeClose(guard: (() => boolean) | null): void;
}

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), ' +
  'textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function focusableWithin(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (node) =>
      !node.hasAttribute("hidden") &&
      node.closest("[hidden]") === null &&
      node.getAttribute("aria-hidden") !== "true",
  );
}

/** True when an element can safely receive focus after the dialog closes. */
function isUsableFocusTarget(target: HTMLElement | null): target is HTMLElement {
  return (
    target !== null &&
    target !== document.body &&
    target !== document.documentElement &&
    target.isConnected
  );
}

function resolveFocusTarget(target: DialogFocusTarget | undefined): HTMLElement | null {
  const candidate = typeof target === "function" ? target() : target;
  if (candidate && isUsableFocusTarget(candidate)) {
    return candidate;
  }
  return null;
}

/** Opens a centered dialog and returns a handle for closing it. */
export function openDialog(options: DialogOptions): DialogHandle {
  const titleId = `qs-dialog-title-${Math.random().toString(36).slice(2, 9)}`;
  const descriptionId = `${titleId}-desc`;
  const previouslyFocused =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;

  let beforeClose: (() => boolean) | null = null;
  let closed = false;

  const title = el("div", "qs-dialog-title", [options.title]);
  title.id = titleId;

  const description = el("div", "qs-dialog-desc", [options.description ?? ""]);
  description.id = descriptionId;
  description.hidden = !options.description;

  const headMain = el("div", "qs-dialog-head-main", [title, description]);

  const closeButton = el("button", "qs-icon-btn qs-dialog-close", [icon("i-x")]);
  closeButton.type = "button";
  closeButton.setAttribute("aria-label", "关闭");
  closeButton.addEventListener("click", () => close());

  const headChildren: Node[] = [];
  if (options.iconId) {
    headChildren.push(el("div", "qs-dialog-icon", [icon(options.iconId)]));
  }
  headChildren.push(headMain, closeButton);
  const head = el("div", "qs-dialog-head", headChildren);

  const body = el("div", "qs-dialog-body", [options.body]);
  const children: Node[] = [head, body];
  if (options.footer) {
    children.push(options.footer);
  }

  const dialog = el(
    "div",
    options.wide ? "qs-dialog is-wide" : "qs-dialog",
    children,
  );
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "true");
  dialog.setAttribute("aria-labelledby", titleId);
  if (options.description) {
    dialog.setAttribute("aria-describedby", descriptionId);
  }

  const backdrop = el("div", "qs-dialog-backdrop");
  backdrop.addEventListener("click", () => close());

  const layer = el("div", "qs-dialog-layer", [backdrop, dialog]);
  layer.addEventListener("keydown", onKeydown);

  document.body.append(layer);

  const autoFocus =
    options.initialFocus ??
    dialog.querySelector<HTMLElement>("[data-autofocus]") ??
    focusableWithin(dialog)[0] ??
    null;
  autoFocus?.focus();

  function onKeydown(event: KeyboardEvent): void {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.key !== "Tab") {
      return;
    }
    const focusable = focusableWithin(dialog);
    if (focusable.length === 0) {
      event.preventDefault();
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = document.activeElement;
    if (event.shiftKey && (active === first || !dialog.contains(active))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || !dialog.contains(active))) {
      event.preventDefault();
      first.focus();
    }
  }

  function close(): void {
    if (closed || (beforeClose && !beforeClose())) {
      return;
    }
    closed = true;
    layer.removeEventListener("keydown", onKeydown);
    layer.remove();
    // Resolve after removal: callers may point at an element re-rendered while
    // the dialog was open. Fall back to the pre-open focus target, but never
    // leave focus on <body> when a usable target exists.
    const explicit = resolveFocusTarget(options.returnFocus);
    const fallback = isUsableFocusTarget(previouslyFocused) ? previouslyFocused : null;
    (explicit ?? fallback)?.focus();
    options.onClose?.();
  }

  return {
    layer,
    dialog,
    body,
    close,
    setDescription(text: string): void {
      description.textContent = text;
      description.hidden = text === "";
      if (text === "") {
        dialog.removeAttribute("aria-describedby");
      } else {
        dialog.setAttribute("aria-describedby", descriptionId);
      }
    },
    setBeforeClose(guard: (() => boolean) | null): void {
      beforeClose = guard;
    },
  };
}
