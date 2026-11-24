/**
 * Unknown-host-key confirmation dialog.
 *
 * Shows the target and SHA256 fingerprint reported by the backend. Only an
 * explicit "信任并重试" accepts the key; cancelling, Escape, the backdrop and
 * the close button all reject. Host-key mismatches never reach this dialog.
 */

import { openDialog, type DialogFocusTarget } from "../components/dialog";
import { el, icon } from "../lib/dom";
import type { HostKeyInfo } from "../lib/connection-flow";

export interface HostKeyDialogOptions extends HostKeyInfo {
  /** Called when the user confirms trust (before the dialog closes). */
  onTrust: () => void;
  /** Called when the dialog closes without trusting. */
  onCancel?: () => void;
  returnFocus?: DialogFocusTarget;
}

/** Opens the fingerprint dialog. */
export function openHostKeyDialog(options: HostKeyDialogOptions): void {
  let trusted = false;

  const target = el("div", "qs-host-key__target", [
    icon("i-server"),
    el("span", "qs-host-key__endpoint", [`${options.host}:${options.port}`]),
  ]);

  const fingerprint = el("div", "qs-host-key__fingerprint", [options.fingerprint]);
  fingerprint.setAttribute("role", "textbox");
  fingerprint.setAttribute("aria-readonly", "true");
  fingerprint.setAttribute("aria-label", "SHA256 主机指纹");

  const warning = el("div", "qs-host-key__warning", [
    icon("i-alert-triangle"),
    el("span", undefined, [
      "只在你确认这是目标服务器时继续。首次信任会把该密钥写入 QuickShell 的 known_hosts。",
    ]),
  ]);

  const body = el("div", "qs-host-key", [
    el("div", "qs-host-key__label", ["主机"]),
    target,
    el("div", "qs-host-key__label", ["SHA256 指纹"]),
    fingerprint,
    warning,
  ]);

  const cancelButton = el("button", "qs-btn qs-btn-secondary", ["取消"]);
  cancelButton.type = "button";
  const trustButton = el("button", "qs-btn qs-btn-primary", [
    icon("i-shield-check"),
    "信任并重试",
  ]);
  trustButton.type = "button";

  const footer = el("div", "qs-dialog-foot qs-host-key__foot", [cancelButton, trustButton]);

  const dialog = openDialog({
    title: "未知主机密钥",
    description: "QuickShell 还没有见过这台服务器的密钥。",
    iconId: "i-shield",
    body,
    footer,
    initialFocus: cancelButton,
    returnFocus: options.returnFocus,
    onClose: () => {
      if (!trusted) {
        options.onCancel?.();
      }
    },
  });

  cancelButton.addEventListener("click", () => dialog.close());
  trustButton.addEventListener("click", () => {
    trusted = true;
    options.onTrust();
    dialog.close();
  });
}

/**
 * Promise wrapper used as `ConnectionTestDeps.confirmHostKey`. Resolves `false`
 * for every dismissal path and `true` only for an explicit trust click.
 */
export function confirmUnknownHostKey(
  info: HostKeyInfo,
  returnFocus?: DialogFocusTarget,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const settle = (value: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(value);
    };

    openHostKeyDialog({
      ...info,
      returnFocus,
      onTrust: () => settle(true),
      onCancel: () => settle(false),
    });
  });
}
