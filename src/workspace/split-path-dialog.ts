/**
 * Path prompt for opening a remote log split.
 *
 * Prefers the SFTP selection; when there is none the workspace passes the
 * current directory (or `/var/log/`) as a starting point. Absolute paths only:
 * the backend additionally quotes the value before handing it to `tail`.
 */

import { createField } from "../components/field";
import { openDialog } from "../components/dialog";
import { el } from "../lib/dom";

const CONTROL_CHARACTER = /[\u0000-\u001F\u007F-\u009F]/;

/** Returns an inline error message for an invalid split log path. */
export function validateSplitPath(value: string): string | null {
  if (value.length === 0) {
    return "日志路径不能为空";
  }
  if (CONTROL_CHARACTER.test(value)) {
    return "日志路径不能包含控制字符";
  }
  if (!value.startsWith("/")) {
    return "日志路径必须是绝对路径";
  }
  return null;
}

/** Opens the path dialog; resolves the entered path or null on cancel. */
export function promptSplitPath(defaultPath: string): Promise<string | null> {
  return new Promise<string | null>((resolve) => {
    let settled = false;
    const settle = (value: string | null): void => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(value);
    };

    const input = el("input", "qs-input qs-split-path-input");
    input.type = "text";
    input.id = "qs-split-path";
    input.value = defaultPath;
    input.autocomplete = "off";
    input.spellcheck = false;
    input.placeholder = "/var/log/nginx/error.log";

    const field = createField({
      label: "远程日志路径",
      control: input,
      required: true,
      hint: "使用远程绝对路径；支持空格和中文文件名。",
    });
    const body = el("div", "qs-split-path-dialog", [field.root]);

    const cancelButton = el("button", "qs-btn qs-btn-secondary", ["取消"]);
    cancelButton.type = "button";
    const confirmButton = el(
      "button",
      "qs-btn qs-btn-primary qs-split-path-confirm",
      ["打开日志"],
    );
    confirmButton.type = "button";
    const footer = el("div", "qs-dialog-foot", [cancelButton, confirmButton]);

    const dialog = openDialog({
      title: "分屏查看远程日志",
      iconId: "i-log",
      body,
      footer,
      initialFocus: input,
      onClose: () => settle(null),
    });

    const submit = (): void => {
      const message = validateSplitPath(input.value);
      if (message !== null) {
        field.setError(message);
        input.focus();
        return;
      }
      settle(input.value);
      dialog.close();
    };

    input.addEventListener("input", () => field.setError());
    input.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") {
        return;
      }
      event.preventDefault();
      submit();
    });
    cancelButton.addEventListener("click", () => dialog.close());
    confirmButton.addEventListener("click", submit);

    input.focus();
    input.select();
  });
}
