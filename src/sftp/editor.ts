/**
 * Remote text editor modal.
 *
 * Opens a wide centered dialog over the workspace (the terminal is never
 * replaced), reads the file through `sftp_read_text` and writes it back with
 * `sftp_write_text` after the user presses Ctrl/Cmd+S or confirms a dirty
 * close. Every dirty save asks once; closing with unsaved changes offers
 * 保存 / 放弃 / 取消, and 保存 from that prompt skips the separate save
 * confirmation. Save conflicts offer 重新加载 / 覆盖 / 取消 with a second
 * confirmation before forcing an overwrite.
 *
 * The terminal id may change while the editor is open (reconnect). Callers
 * therefore pass a resolver, evaluated at every read/write, instead of a
 * frozen id.
 */

import { confirmDialog } from "../components/confirm-dialog";
import { openDialog, type DialogFocusTarget } from "../components/dialog";
import type { SftpApi } from "../ipc/commands";
import { toIpcError, type IpcError } from "../ipc/errors";
import type {
  SftpTextEncoding,
  SftpTextFile,
  SftpWriteTextRequest,
} from "../ipc/types";
import { el, showToast } from "../lib/dom";
import { formatChord } from "../shortcuts/keymap";

/** The two commands the editor needs; tests inject a small fake. */
export type EditorApi = Pick<SftpApi, "sftpReadText" | "sftpWriteText">;

/** Live editor state exposed to callers (used by tests and `main.ts`). */
export interface EditorState {
  path: string;
  content: string;
  savedContent: string;
  encoding: SftpTextEncoding;
  hadBom: boolean;
  sha256: string;
  dirty: boolean;
}

export interface EditorOptions {
  api: EditorApi;
  /**
   * Current SFTP terminal id, or a resolver read at save/reload time so a
   * reconnect never makes the editor write through a stale session.
   */
  terminalId: string | (() => string | null);
  path: string;
  /** Reports read failures (defaults to a toast). */
  onError?: (message: string) => void;
  returnFocus?: DialogFocusTarget;
}

export interface EditorHandle {
  readonly layer: HTMLElement;
  readonly dialog: HTMLElement;
  readonly state: EditorState;
  close(): void;
}

type SaveOutcome = "saved" | "conflict" | "failed";
type CloseChoice = "save" | "discard" | "cancel";
type ConflictChoice = "reload" | "overwrite" | "cancel";
type LineEnding = "\r\n" | "\r" | "\n";

const ENCODING_LABELS: Record<SftpTextEncoding, string> = {
  utf8: "UTF-8",
  gbk: "GBK",
};

/**
 * Picks the dominant line ending of a remote file. A native textarea always
 * exposes `\n`, so the editor keeps this style and restores it on save.
 */
export function detectLineEnding(content: string): LineEnding {
  if (content.includes("\r\n")) {
    return "\r\n";
  }
  if (content.includes("\r")) {
    return "\r";
  }
  return "\n";
}

/** Converts raw file text to the LF-only form a textarea can hold. */
export function normalizeLineEndings(content: string): string {
  return content.replace(/\r\n|\r/g, "\n");
}

/** Restores the file's original line ending before writing. */
export function restoreLineEndings(content: string, eol: LineEnding): string {
  return eol === "\n" ? content : content.replace(/\n/g, eol);
}

function resolveTerminalId(
  source: string | (() => string | null),
): string | null {
  const value = typeof source === "function" ? source() : source;
  return value ? value : null;
}

/** Human-readable message for a failed text read. */
export function describeReadError(error: IpcError): string {
  switch (error.code) {
    case "sftp_too_large":
      return "文件超过 2 MB，无法在编辑器中打开";
    case "sftp_binary":
      return "文件包含二进制内容，无法编辑";
    case "sftp_encoding":
      return "无法识别文件编码，仅支持 UTF-8 或 GBK";
    case "sftp_permission":
      return `没有权限读取该文件：${error.message}`;
    default:
      return error.message;
  }
}

/**
 * Reads a remote text file and opens the editor. Read failures (too large,
 * binary, unknown encoding, disconnected session) resolve to `null` after
 * reporting an error; no modal is created.
 */
export async function openEditor(
  options: EditorOptions,
): Promise<EditorHandle | null> {
  const terminalId = resolveTerminalId(options.terminalId);
  if (!terminalId) {
    reportOpenError(options, "SFTP 连接不可用，无法打开文件");
    return null;
  }

  let file: SftpTextFile;
  try {
    file = await options.api.sftpReadText(terminalId, options.path);
  } catch (error) {
    reportOpenError(options, describeReadError(toIpcError(error)));
    return null;
  }

  return createEditor(options, file);
}

function reportOpenError(options: EditorOptions, message: string): void {
  if (options.onError) {
    options.onError(message);
    return;
  }
  showToast("error", "无法打开文件", message);
}

/** Builds the dialog once the file has been read successfully. */
function createEditor(
  options: EditorOptions,
  file: SftpTextFile,
): EditorHandle {
  const state: EditorState = {
    path: options.path,
    content: normalizeLineEndings(file.content),
    savedContent: normalizeLineEndings(file.content),
    encoding: file.encoding,
    hadBom: file.hadBom,
    sha256: file.sha256,
    dirty: false,
  };
  let lineEnding = detectLineEnding(file.content);

  let allowClose = false;
  let saving = false;
  let reloading = false;
  let closePromptOpen = false;
  let encodingBusy = false;
  let reloadGeneration = 0;

  const pathLabel = el("div", "qs-editor-path", [options.path]);
  pathLabel.title = options.path;

  const dirtyBadge = el("span", "qs-editor-dirty", ["● 未保存"]);
  dirtyBadge.hidden = true;
  dirtyBadge.setAttribute("aria-live", "polite");

  const encodingSelect = el(
    "select",
    "qs-select qs-editor-encoding-select",
  );
  for (const [value, label] of Object.entries(ENCODING_LABELS) as Array<
    [SftpTextEncoding, string]
  >) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    encodingSelect.append(option);
  }
  encodingSelect.value = state.encoding;
  encodingSelect.setAttribute("aria-label", "文件编码");

  const encodingField = el("label", "qs-editor-encoding", [
    "编码",
    encodingSelect,
  ]);

  const bar = el("div", "qs-editor-bar", [
    pathLabel,
    dirtyBadge,
    el("div", "qs-editor-spacer"),
    encodingField,
  ]);

  const errorBox = el("div", "qs-editor-error");
  errorBox.hidden = true;

  const textarea = el("textarea", "qs-textarea qs-editor-text");
  textarea.value = state.content;
  textarea.spellcheck = false;
  textarea.setAttribute("wrap", "off");
  textarea.setAttribute("aria-label", "文件内容");

  const body = el("div", "qs-editor", [bar, errorBox, textarea]);

  const footer = el("div", "qs-dialog-foot qs-editor-foot", [
    el("span", "qs-editor-hint", [`${formatChord("Mod+S")} 保存`]),
  ]);

  const dialog = openDialog({
    title: "编辑文件",
    iconId: "i-file-text",
    wide: true,
    body,
    footer,
    initialFocus: textarea,
    returnFocus: options.returnFocus,
  });
  dialog.dialog.classList.add("qs-editor-dialog");

  function resolveCurrentTerminalId(): string | null {
    return resolveTerminalId(options.terminalId);
  }

  function showInlineError(message: string): void {
    errorBox.textContent = message;
    errorBox.hidden = false;
  }

  function clearInlineError(): void {
    errorBox.textContent = "";
    errorBox.hidden = true;
  }

  function syncDirty(): void {
    state.content = textarea.value;
    state.dirty = textarea.value !== state.savedContent;
    dirtyBadge.hidden = !state.dirty;
    dialog.dialog.classList.toggle("is-dirty", state.dirty);
  }

  function applyFile(
    fresh: SftpTextFile,
    encoding: SftpTextEncoding,
  ): void {
    const normalized = normalizeLineEndings(fresh.content);
    state.content = normalized;
    state.savedContent = normalized;
    state.encoding = encoding;
    state.hadBom = fresh.hadBom;
    state.sha256 = fresh.sha256;
    lineEnding = detectLineEnding(fresh.content);
    textarea.value = normalized;
    encodingSelect.value = encoding;
    clearInlineError();
    syncDirty();
  }

  async function reloadFile(
    encoding: SftpTextEncoding | "fresh",
  ): Promise<boolean> {
    const terminalId = resolveCurrentTerminalId();
    if (!terminalId) {
      showInlineError("SFTP 连接不可用，无法读取文件");
      return false;
    }
    const generation = ++reloadGeneration;
    try {
      const fresh = await options.api.sftpReadText(terminalId, state.path);
      if (generation !== reloadGeneration) {
        return false;
      }
      applyFile(fresh, encoding === "fresh" ? fresh.encoding : encoding);
      return true;
    } catch (error) {
      if (generation === reloadGeneration) {
        showInlineError(`读取失败：${describeReadError(toIpcError(error))}`);
      }
      return false;
    }
  }

  function updateBusyUi(): void {
    const busy = saving || reloading || encodingBusy;
    textarea.readOnly = busy;
    encodingSelect.disabled = busy;
    dialog.dialog.classList.toggle("is-saving", saving);
    dialog.dialog.classList.toggle("is-reloading", reloading);
  }

  function setBusy(busy: boolean): void {
    saving = busy;
    updateBusyUi();
  }

  /**
   * One write attempt. Returns `conflict` for `sftp_conflict` so the caller
   * can show 重新加载 / 覆盖 / 取消 outside the busy state.
   */
  async function writeOnce(force: boolean): Promise<SaveOutcome> {
    const terminalId = resolveCurrentTerminalId();
    if (!terminalId) {
      showInlineError("SFTP 连接不可用，无法保存");
      return "failed";
    }

    const snapshot = textarea.value;
    const content = restoreLineEndings(snapshot, lineEnding);
    const encoding = state.encoding;
    const request: SftpWriteTextRequest = {
      terminalId,
      path: state.path,
      content,
      encoding,
      hadBom: state.hadBom,
      expectedSha256: state.sha256,
      force,
    };

    setBusy(true);
    try {
      try {
        await options.api.sftpWriteText(request);
      } catch (error) {
        const ipc = toIpcError(error);
        if (ipc.code === "sftp_conflict" && !force) {
          return "conflict";
        }
        showInlineError(`保存失败：${ipc.message}`);
        return "failed";
      }

      // There is no write response payload; the written content is the new
      // baseline and a fresh read refreshes the SHA-256 for the next save.
      state.savedContent = snapshot;
      syncDirty();
      clearInlineError();
      try {
        const readId = resolveCurrentTerminalId();
        if (readId) {
          const fresh = await options.api.sftpReadText(readId, state.path);
          if (fresh.content === content) {
            // Only adopt the fresh baseline when the remote still holds what
            // this editor just wrote; otherwise keep the old SHA so the next
            // save surfaces a conflict instead of silently overwriting.
            state.savedContent = normalizeLineEndings(fresh.content);
            state.hadBom = fresh.hadBom;
            state.sha256 = fresh.sha256;
            // Keep the user's selected encoding, even when the fresh detection
            // differs (for example after deliberately converting the file).
            state.encoding = encoding;
            encodingSelect.value = encoding;
            syncDirty();
          } else {
            showToast(
              "warning",
              "保存后文件发生变化",
              "文件已保存，但远端内容随后被修改；下次保存会再次提示冲突。",
            );
          }
        }
      } catch {
        showToast(
          "warning",
          "保存基线刷新失败",
          "文件已保存，但下次保存可能需要重新加载。",
        );
      }
      return "saved";
    } finally {
      setBusy(false);
    }
  }

  async function resolveConflict(): Promise<boolean> {
    const choice = await promptConflict(state.path);
    if (choice === "reload") {
      reloading = true;
      updateBusyUi();
      try {
        await reloadFile("fresh");
      } finally {
        reloading = false;
        updateBusyUi();
      }
      return false;
    }
    if (choice === "overwrite") {
      const confirmed = await confirmDialog({
        title: "覆盖远端文件",
        message: `确定用当前内容覆盖 “${state.path}” 吗？`,
        detail: "远端文件已被其他程序修改，覆盖后这些修改将丢失。",
        confirmLabel: "覆盖",
        danger: true,
      });
      if (!confirmed) {
        return false;
      }
      return (await writeOnce(true)) === "saved";
    }
    return false;
  }

  async function requestSave(skipSaveConfirm = false): Promise<boolean> {
    if (saving || encodingBusy || reloading) {
      return false;
    }
    syncDirty();
    if (!state.dirty) {
      return false;
    }

    if (!skipSaveConfirm) {
      const confirmed = await confirmDialog({
        title: "保存修改",
        message: `保存修改到 “${state.path}”?`,
        detail: `将按 ${ENCODING_LABELS[state.encoding]} 编码写入远端文件。`,
        confirmLabel: "保存",
      });
      if (!confirmed || saving) {
        return false;
      }
    }

    const outcome = await writeOnce(false);
    if (outcome === "saved") {
      return true;
    }
    if (outcome === "conflict") {
      return resolveConflict();
    }
    return false;
  }

  async function runCloseFlow(): Promise<void> {
    if (closePromptOpen) {
      return;
    }
    closePromptOpen = true;
    try {
      const choice = await promptClose(state.path);
      if (choice === "discard") {
        allowClose = true;
        dialog.close();
        return;
      }
      if (choice !== "save") {
        return;
      }
      // 保存 from the close prompt already is the confirmation; never show
      // the separate save dialog on top of it.
      const saved = await requestSave(true);
      if (saved) {
        allowClose = true;
        dialog.close();
      }
    } finally {
      closePromptOpen = false;
    }
  }

  textarea.addEventListener("input", () => {
    clearInlineError();
    syncDirty();
  });

  dialog.layer.addEventListener("keydown", (event) => {
    if (
      (event.ctrlKey || event.metaKey) &&
      !event.altKey &&
      !event.shiftKey &&
      !event.isComposing &&
      event.key.toLowerCase() === "s"
    ) {
      event.preventDefault();
      event.stopPropagation();
      void requestSave();
    }
  });

  encodingSelect.addEventListener("change", () => {
    void (async () => {
      const chosen = encodingSelect.value as SftpTextEncoding;
      if (chosen === state.encoding) {
        return;
      }
      if (encodingBusy || saving || reloading) {
        encodingSelect.value = state.encoding;
        return;
      }

      syncDirty();
      if (state.dirty) {
        const confirmed = await confirmDialog({
          title: "切换编码",
          message: `切换编码将放弃对 “${state.path}” 的未保存修改，继续吗？`,
          detail: "确认后会按所选编码重新读取文件，当前修改将丢失。",
          confirmLabel: "放弃修改并切换",
          danger: true,
        });
        if (!confirmed) {
          encodingSelect.value = state.encoding;
          return;
        }
      }

      encodingBusy = true;
      updateBusyUi();
      try {
        const reloaded = await reloadFile(chosen);
        if (!reloaded) {
          encodingSelect.value = state.encoding;
        }
      } finally {
        encodingBusy = false;
        updateBusyUi();
      }
    })();
  });

  dialog.setBeforeClose(() => {
    if (allowClose) {
      return true;
    }
    if (saving) {
      showInlineError("正在保存，请稍候。");
      return false;
    }
    if (encodingBusy) {
      showInlineError("正在重新读取文件，请稍候。");
      return false;
    }
    if (reloading) {
      showInlineError("正在重新读取文件，请稍候。");
      return false;
    }
    syncDirty();
    if (!state.dirty) {
      return true;
    }
    void runCloseFlow();
    return false;
  });

  syncDirty();

  return {
    layer: dialog.layer,
    dialog: dialog.dialog,
    state,
    close(): void {
      dialog.close();
    },
  };
}

/** 保存 / 放弃 / 取消 for closing a dirty editor. */
function promptClose(path: string): Promise<CloseChoice> {
  return new Promise<CloseChoice>((resolve) => {
    let settled = false;
    const settle = (choice: CloseChoice): void => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(choice);
    };

    const body = el("div", "qs-confirm", [
      el("div", "qs-confirm__message", [`“${path}” 有未保存的修改。`]),
      el("div", "qs-confirm__detail", [
        "保存会立即写入远端文件；放弃将丢失这些修改。",
      ]),
    ]);

    const cancelButton = el("button", "qs-btn qs-btn-secondary", ["取消"]);
    cancelButton.type = "button";
    cancelButton.dataset.choice = "cancel";

    const discardButton = el("button", "qs-btn qs-btn-danger", ["放弃"]);
    discardButton.type = "button";
    discardButton.dataset.choice = "discard";

    const saveButton = el("button", "qs-btn qs-btn-primary", ["保存"]);
    saveButton.type = "button";
    saveButton.dataset.choice = "save";

    const footer = el("div", "qs-dialog-foot", [
      cancelButton,
      discardButton,
      saveButton,
    ]);

    const dialog = openDialog({
      title: "未保存的修改",
      iconId: "i-alert-triangle",
      body,
      footer,
      initialFocus: cancelButton,
      onClose: () => settle("cancel"),
    });
    dialog.dialog.classList.add("qs-editor-close-prompt");

    cancelButton.addEventListener("click", () => {
      settle("cancel");
      dialog.close();
    });
    discardButton.addEventListener("click", () => {
      settle("discard");
      dialog.close();
    });
    saveButton.addEventListener("click", () => {
      settle("save");
      dialog.close();
    });
  });
}

/** 重新加载 / 覆盖 / 取消 for a save conflict. */
function promptConflict(path: string): Promise<ConflictChoice> {
  return new Promise<ConflictChoice>((resolve) => {
    let settled = false;
    const settle = (choice: ConflictChoice): void => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(choice);
    };

    const body = el("div", "qs-confirm", [
      el("div", "qs-confirm__message", [
        `“${path}” 在服务器上已被修改。`,
      ]),
      el("div", "qs-confirm__detail", [
        "重新加载会读取远端最新内容并丢弃当前修改；覆盖会用当前内容写回远端。",
      ]),
    ]);

    const cancelButton = el("button", "qs-btn qs-btn-secondary", ["取消"]);
    cancelButton.type = "button";
    cancelButton.dataset.choice = "cancel";

    const overwriteButton = el("button", "qs-btn qs-btn-danger", ["覆盖"]);
    overwriteButton.type = "button";
    overwriteButton.dataset.choice = "overwrite";

    const reloadButton = el("button", "qs-btn qs-btn-primary", ["重新加载"]);
    reloadButton.type = "button";
    reloadButton.dataset.choice = "reload";

    const footer = el("div", "qs-dialog-foot", [
      cancelButton,
      overwriteButton,
      reloadButton,
    ]);

    const dialog = openDialog({
      title: "保存冲突",
      iconId: "i-alert-triangle",
      body,
      footer,
      initialFocus: cancelButton,
      onClose: () => settle("cancel"),
    });
    dialog.dialog.classList.add("qs-editor-conflict");

    cancelButton.addEventListener("click", () => {
      settle("cancel");
      dialog.close();
    });
    overwriteButton.addEventListener("click", () => {
      settle("overwrite");
      dialog.close();
    });
    reloadButton.addEventListener("click", () => {
      settle("reload");
      dialog.close();
    });
  });
}
