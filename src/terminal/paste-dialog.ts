/**
 * Risk confirmation for terminal paste. The dialog never edits the text; it
 * only shows why the paste is risky and returns the user's decision.
 */

import { openDialog } from "../components/dialog";
import { el } from "../lib/dom";
import type { PasteRisk, PasteRiskReason } from "./paste-guard";

const REASON_LABELS: Record<PasteRiskReason, string> = {
  multiline: "包含多行文本，可能被逐行执行",
  control: "包含不可见控制字符，可能触发终端操作",
  large: "文本过大，可能导致终端卡顿",
};

/** Opens the risk dialog; resolves true only when the user still pastes. */
export function confirmPasteRisk(risk: PasteRisk): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const settle = (value: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(value);
    };

    const reasons = el(
      "ul",
      "qs-paste-reasons",
      risk.reasons.map((reason) =>
        el("li", "qs-paste-reason", [REASON_LABELS[reason]]),
      ),
    );
    const meta = el("div", "qs-paste-meta", [
      `${risk.lines} 行 · ${risk.chars} 个字符`,
    ]);
    const preview = el("pre", "qs-paste-preview", [risk.preview]);
    const body = el("div", "qs-paste-dialog", [
      el("div", "qs-paste-warning", [
        "粘贴内容可能直接执行命令或改变终端状态。内容不会被修改。",
      ]),
      reasons,
      meta,
      preview,
    ]);

    const cancelButton = el("button", "qs-btn qs-btn-secondary qs-paste-cancel", [
      "取消",
    ]);
    cancelButton.type = "button";
    const confirmButton = el(
      "button",
      "qs-btn qs-btn-primary qs-paste-confirm",
      ["仍要粘贴"],
    );
    confirmButton.type = "button";
    const footer = el("div", "qs-dialog-foot", [cancelButton, confirmButton]);

    const dialog = openDialog({
      title: "确认粘贴",
      iconId: "i-alert-triangle",
      body,
      footer,
      initialFocus: cancelButton,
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
