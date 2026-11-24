/**
 * Centered confirmation dialog built on the shared dialog component.
 *
 * Returns `true` only when the user presses the confirm button; Escape,
 * backdrop clicks, the close button and cancel all resolve `false`. Callers
 * must never fall back to the browser `confirm()`.
 */

import { el, icon } from "../lib/dom";
import { openDialog, type DialogFocusTarget } from "./dialog";

export interface ConfirmDialogOptions {
  title: string;
  message: string;
  /** Optional secondary explanation, rendered in a muted hint block. */
  detail?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Renders a danger-toned confirm button and warning icon. */
  danger?: boolean;
  iconId?: string;
  returnFocus?: DialogFocusTarget;
}

/** Opens a confirmation dialog and resolves once the user chooses. */
export function confirmDialog(options: ConfirmDialogOptions): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const settle = (value: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(value);
    };

    const message = el("div", "qs-confirm__message", [options.message]);
    const bodyChildren: Node[] = [message];
    if (options.detail) {
      const detail = el("div", "qs-confirm__detail", [
        icon("i-info", "qs-icon"),
        el("span", undefined, [options.detail]),
      ]);
      bodyChildren.push(detail);
    }
    const body = el("div", "qs-confirm", bodyChildren);

    const cancelButton = el("button", "qs-btn qs-btn-secondary", [
      options.cancelLabel ?? "取消",
    ]);
    cancelButton.type = "button";

    const confirmButton = el(
      "button",
      options.danger ? "qs-btn qs-btn-danger" : "qs-btn qs-btn-primary",
      [options.confirmLabel ?? "确认"],
    );
    confirmButton.type = "button";

    const footer = el("div", "qs-dialog-foot qs-confirm__foot", [
      cancelButton,
      confirmButton,
    ]);

    const dialog = openDialog({
      title: options.title,
      iconId: options.iconId ?? (options.danger ? "i-alert-triangle" : "i-info"),
      body,
      footer,
      initialFocus: cancelButton,
      returnFocus: options.returnFocus,
      onClose: () => settle(false),
    });

    cancelButton.addEventListener("click", () => {
      settle(false);
      dialog.close();
    });
    confirmButton.addEventListener("click", () => {
      settle(true);
      dialog.close();
    });
  });
}
