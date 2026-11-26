/**
 * Editable shortcut table used by the settings dialog.
 *
 * Changes are reported through `setShortcuts` (the dialog keeps them in its
 * draft). Each row can be restored individually; the footer restores every
 * override after confirmation.
 */

import { confirmDialog } from "../components/confirm-dialog";
import { el, icon } from "../lib/dom";
import {
  DEFAULT_SHORTCUTS,
  SHORTCUT_ACTIONS,
  type ShortcutActionId,
} from "../shortcuts/definitions";
import {
  chordFromEvent,
  formatChord,
  resolveShortcuts,
  validateShortcut,
} from "../shortcuts/keymap";

export interface ShortcutEditorOptions {
  getShortcuts(): Record<string, string>;
  setShortcuts(next: Record<string, string>): void;
  /** Injected in tests; defaults to the shared confirm dialog. */
  confirmReset?(): Promise<boolean>;
}

export interface ShortcutEditor {
  readonly element: HTMLElement;
  refresh(): void;
}

interface RowView {
  readonly keyButton: HTMLButtonElement;
  readonly error: HTMLElement;
  readonly reset: HTMLButtonElement;
}

const MODIFIER_KEYS = new Set([
  "Alt",
  "AltGraph",
  "CapsLock",
  "Control",
  "Fn",
  "Meta",
  "NumLock",
  "ScrollLock",
  "Shift",
  "Super",
]);

function defaultConfirmReset(): Promise<boolean> {
  return confirmDialog({
    title: "恢复默认快捷键",
    message: "将所有应用快捷键恢复为默认值？",
    detail: "未保存的设置修改也会被覆盖。",
    confirmLabel: "恢复默认",
  });
}

export function createShortcutEditor(
  options: ShortcutEditorOptions,
): ShortcutEditor {
  const rows = new Map<ShortcutActionId, RowView>();
  let capturing: ShortcutActionId | null = null;
  let error: { id: ShortcutActionId; message: string } | null = null;

  const body = document.createElement("tbody");
  for (const action of SHORTCUT_ACTIONS) {
    const label = el("td", "qs-shortcut-action", [action.label]);

    const keyButton = el("button", "qs-shortcut-key");
    keyButton.type = "button";
    keyButton.setAttribute(
      "aria-label",
      `修改「${action.label}」快捷键`,
    );
    const errorNode = el("div", "qs-shortcut-error");
    errorNode.setAttribute("role", "alert");
    const keyCell = el("td", "qs-shortcut-key-cell", [keyButton, errorNode]);

    const reset = el("button", "qs-icon-btn sm qs-shortcut-reset", [
      icon("i-refresh"),
    ]);
    reset.type = "button";
    reset.setAttribute("aria-label", `恢复「${action.label}」默认快捷键`);
    const resetCell = el("td", "qs-shortcut-reset-cell", [reset]);

    const row = el("tr", "qs-shortcut-row", [label, keyCell, resetCell]);
    row.dataset.shortcutAction = action.id;
    body.append(row);
    rows.set(action.id, { keyButton, error: errorNode, reset });

    keyButton.addEventListener("click", () => beginCapture(action.id));
    keyButton.addEventListener("blur", () => {
      if (capturing === action.id) {
        capturing = null;
        error = null;
        refresh();
      }
    });
    keyButton.addEventListener("keydown", (event) => {
      if (capturing === action.id) {
        handleCaptureKey(action.id, event);
      }
    });
    reset.addEventListener("click", () => {
      const overrides = { ...options.getShortcuts() };
      if (overrides[action.id] === undefined) {
        return;
      }
      delete overrides[action.id];
      options.setShortcuts(overrides);
      capturing = null;
      error = null;
      refresh();
    });
  }

  const headRow = document.createElement("tr");
  for (const label of ["操作", "快捷键", "恢复"]) {
    const cell = document.createElement("th");
    cell.scope = "col";
    cell.textContent = label;
    headRow.append(cell);
  }
  const head = document.createElement("thead");
  head.append(headRow);

  const table = el("table", "qs-settings-table qs-shortcut-table", [head, body]);

  const resetAll = el(
    "button",
    "qs-btn qs-btn-secondary qs-shortcut-reset-all",
    ["全部恢复默认"],
  );
  resetAll.type = "button";
  resetAll.addEventListener("click", () => {
    const overrides = options.getShortcuts();
    if (Object.keys(overrides).length === 0) {
      return;
    }
    const confirm = options.confirmReset ?? defaultConfirmReset;
    void confirm().then((confirmed) => {
      if (confirmed) {
        options.setShortcuts({});
        capturing = null;
        error = null;
        refresh();
      }
    });
  });

  const footer = el("div", "qs-shortcut-footer", [
    el("span", "qs-shortcut-hint", [
      "点击快捷键后按下新的组合键，Esc 取消。",
    ]),
    resetAll,
  ]);
  const element = el("div", "qs-shortcut-editor", [table, footer]);

  function beginCapture(id: ShortcutActionId): void {
    capturing = id;
    error = null;
    refresh();
    rows.get(id)?.keyButton.focus();
  }

  function handleCaptureKey(id: ShortcutActionId, event: KeyboardEvent): void {
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Escape") {
      capturing = null;
      error = null;
      refresh();
      return;
    }
    if (MODIFIER_KEYS.has(event.key)) {
      return;
    }
    const chord = chordFromEvent(event);
    if (chord === null) {
      error = {
        id,
        message: "快捷键需要 Ctrl/Cmd + 一个非修饰键",
      };
      refresh();
      return;
    }
    const message = validateShortcut(chord, id, options.getShortcuts());
    if (message !== null) {
      error = { id, message };
      refresh();
      return;
    }
    const next = { ...options.getShortcuts() };
    if (chord === DEFAULT_SHORTCUTS[id]) {
      delete next[id];
    } else {
      next[id] = chord;
    }
    options.setShortcuts(next);
    capturing = null;
    error = null;
    refresh();
  }

  function refresh(): void {
    const overrides = options.getShortcuts();
    const resolved = resolveShortcuts(overrides);
    for (const action of SHORTCUT_ACTIONS) {
      const view = rows.get(action.id);
      if (!view) {
        continue;
      }
      const chord = resolved[action.id] ?? DEFAULT_SHORTCUTS[action.id];
      const isCapturing = capturing === action.id;
      view.keyButton.textContent = isCapturing
        ? "按下组合键…"
        : formatChord(chord);
      view.keyButton.classList.toggle("is-capturing", isCapturing);
      view.reset.disabled =
        overrides[action.id] === undefined &&
        resolved[action.id] === DEFAULT_SHORTCUTS[action.id];
      view.error.textContent =
        error?.id === action.id ? error.message : "";
    }
    resetAll.disabled = Object.keys(overrides).length === 0;
  }

  refresh();
  return { element, refresh };
}
