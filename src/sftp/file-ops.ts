/**
 * SFTP file operations: create, rename, remove and chmod.
 *
 * The permission editor is a 3×3 checkbox grid (owner/group/other × read/
 * write/execute). Special bits (setuid/setgid/sticky) are intentionally not
 * exposed. Folders may apply the selected bits recursively, which always asks
 * for a second confirmation before calling the backend.
 *
 * All dialogs reuse the shared dialog/field/menu components and only use
 * semantic CSS tokens. Backend commands own path validation, root protection
 * and conflict errors; this module never retries over an error.
 */

import { confirmDialog } from "../components/confirm-dialog";
import { openDialog, type DialogFocusTarget } from "../components/dialog";
import { createField } from "../components/field";
import { openMenu, type MenuEntry, type MenuHandle } from "../components/menu";
import { el } from "../lib/dom";
import { toIpcError } from "../ipc/errors";
import type { SftpFileOpsApi } from "../ipc/commands";
import type { RemoteEntry } from "../ipc/types";
import type { SplitDirection } from "../workspace/split-log";

export type PermissionScope = "owner" | "group" | "other";
export type PermissionBit = "read" | "write" | "exec";

export interface PermissionTriple {
  read: boolean;
  write: boolean;
  exec: boolean;
}

/** The nine user-visible permission checkboxes. */
export interface PermissionFlags {
  owner: PermissionTriple;
  group: PermissionTriple;
  other: PermissionTriple;
}

export const PERMISSION_SCOPES: ReadonlyArray<{
  scope: PermissionScope;
  label: string;
  shift: number;
}> = [
  { scope: "owner", label: "所有者", shift: 6 },
  { scope: "group", label: "组", shift: 3 },
  { scope: "other", label: "其他", shift: 0 },
];

export const PERMISSION_BITS: ReadonlyArray<{
  bit: PermissionBit;
  label: string;
  mask: number;
}> = [
  { bit: "read", label: "读", mask: 0o4 },
  { bit: "write", label: "写", mask: 0o2 },
  { bit: "exec", label: "执行", mask: 0o1 },
];

const MODE_LIMIT = 0o7777;
const PERMISSION_MASK = 0o777;

function assertMode(mode: number): number {
  if (!Number.isInteger(mode) || mode < 0 || mode > MODE_LIMIT) {
    throw new RangeError("无效的权限模式");
  }
  return mode & PERMISSION_MASK;
}

/**
 * Converts a Unix mode (`0o7777` at most) to the nine checkboxes.
 *
 * Special bits are accepted but ignored: the editor only exposes the 0o777
 * permission bits, so opening a setuid file shows its ordinary permissions.
 */
export function modeToFlags(mode: number): PermissionFlags {
  const masked = assertMode(mode);
  const read = (shift: number): PermissionTriple => {
    const bits = (masked >> shift) & 0o7;
    return {
      read: (bits & 0o4) !== 0,
      write: (bits & 0o2) !== 0,
      exec: (bits & 0o1) !== 0,
    };
  };
  return {
    owner: read(6),
    group: read(3),
    other: read(0),
  };
}

/** Converts the nine checkboxes to the numeric permission bits (0–0o777). */
export function flagsToMode(flags: PermissionFlags): number {
  const part = (triple: PermissionTriple, shift: number): number => {
    const bits =
      (triple.read ? 0o4 : 0) |
      (triple.write ? 0o2 : 0) |
      (triple.exec ? 0o1 : 0);
    return bits << shift;
  };
  return (
    part(flags.owner, 6) | part(flags.group, 3) | part(flags.other, 0)
  ) & PERMISSION_MASK;
}

/** Renders the permission bits as a three-digit octal string. */
export function formatPermissionMode(mode: number): string {
  return assertMode(mode).toString(8).padStart(3, "0");
}

/** Returns a user-facing error for an invalid entry name, or `null`. */
export function validateEntryName(name: string): string | null {
  if (name.trim() === "") {
    return "名称不能为空";
  }
  if (name.includes("/")) {
    return "名称不能包含 /";
  }
  if (name.includes("\u0000")) {
    return "名称不能包含 NUL";
  }
  if (name === "." || name === "..") {
    return "名称不能为 . 或 ..";
  }
  return null;
}

/** Joins a normalized remote directory and a single entry name. */
export function joinRemotePath(directory: string, name: string): string {
  const base = directory.replace(/\/+$/, "");
  return base === "" ? `/${name}` : `${base}/${name}`;
}

/** Parent directory of an entry (the root is its own parent). */
export function remoteParent(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  const index = trimmed.lastIndexOf("/");
  return index <= 0 ? "/" : trimmed.slice(0, index);
}

export interface NamePromptOptions {
  title: string;
  label: string;
  confirmLabel: string;
  initial?: string;
  hint?: string;
  iconId?: string;
  returnFocus?: DialogFocusTarget;
}

let nameDialogSequence = 0;

/**
 * Opens the centered single-field dialog used by new-file/folder and rename.
 * Empty, `/`, NUL, `.` and `..` names never close the dialog.
 */
export function promptEntryName(
  options: NamePromptOptions,
): Promise<string | null> {
  return new Promise<string | null>((resolve) => {
    let settled = false;
    const settle = (value: string | null): void => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(value);
    };

    const input = el("input", "qs-input qs-sftp-name-input");
    input.type = "text";
    input.id = `qs-sftp-name-${++nameDialogSequence}`;
    input.value = options.initial ?? "";
    input.autocomplete = "off";
    input.spellcheck = false;

    const field = createField({
      label: options.label,
      control: input,
      required: true,
      hint: options.hint,
    });

    const body = el("div", "qs-sftp-name-dialog", [field.root]);

    const cancelButton = el("button", "qs-btn qs-btn-secondary", ["取消"]);
    cancelButton.type = "button";
    const saveButton = el("button", "qs-btn qs-btn-primary qs-sftp-name-save", [
      options.confirmLabel,
    ]);
    saveButton.type = "button";
    const footer = el("div", "qs-dialog-foot qs-sftp-name-foot", [
      cancelButton,
      saveButton,
    ]);

    const dialog = openDialog({
      title: options.title,
      iconId: options.iconId,
      body,
      footer,
      initialFocus: input,
      returnFocus: options.returnFocus,
      onClose: () => settle(null),
    });

    const submit = (): void => {
      const message = validateEntryName(input.value);
      if (message) {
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
    saveButton.addEventListener("click", submit);

    input.focus();
    input.select();
  });
}

export interface DeleteConfirmationOptions {
  returnFocus?: DialogFocusTarget;
}

/** Confirms one remote deletion; folders explicitly warn about recursion. */
export function confirmDelete(
  entry: RemoteEntry,
  options: DeleteConfirmationOptions = {},
): Promise<boolean> {
  const isFolder = entry.kind === "dir";
  return confirmDialog({
    title: isFolder ? "删除文件夹" : "删除文件",
    iconId: "i-trash",
    message: isFolder
      ? `确定删除文件夹“${entry.name}”及其全部内容吗？`
      : `确定删除文件“${entry.name}”吗？`,
    detail: isFolder
      ? "文件夹将被递归删除，且不可恢复。"
      : "此操作不可恢复。",
    confirmLabel: "删除",
    danger: true,
    returnFocus: options.returnFocus,
  });
}

export interface FileOperationDependencies {
  api: SftpFileOpsApi;
  terminalId: string;
  /** Current remote directory used as the target parent. */
  currentDir: string;
  returnFocus?: DialogFocusTarget;
}

/**
 * Creates an empty file or folder in the current directory.
 *
 * Returns the new absolute path on success and `null` when the user cancels.
 * Backend errors (for example an existing target) reject for the caller to
 * report; nothing is retried or guessed.
 */
export async function createEntry(
  kind: "file" | "dir",
  deps: FileOperationDependencies,
): Promise<string | null> {
  const isFile = kind === "file";
  const name = await promptEntryName({
    title: isFile ? "新建文件" : "新建文件夹",
    label: isFile ? "文件名" : "文件夹名称",
    confirmLabel: "创建",
    iconId: isFile ? "i-file" : "i-folder-plus",
    hint: isFile ? "将创建一个空文件，可随后双击编辑。" : undefined,
    returnFocus: deps.returnFocus,
  });
  if (name === null) {
    return null;
  }

  const target = joinRemotePath(deps.currentDir, name);
  if (isFile) {
    await deps.api.sftpCreateFile(deps.terminalId, target);
  } else {
    await deps.api.sftpMkdir(deps.terminalId, target);
  }
  return target;
}

/** Renames one entry inside its current directory; returns the new path. */
export async function renameEntry(
  entry: RemoteEntry,
  deps: Omit<FileOperationDependencies, "currentDir">,
): Promise<string | null> {
  const name = await promptEntryName({
    title: "重命名",
    label: "新名称",
    confirmLabel: "重命名",
    initial: entry.name,
    hint: `位于 ${remoteParent(entry.path)}`,
    iconId: "i-pencil",
    returnFocus: deps.returnFocus,
  });
  if (name === null) {
    return null;
  }

  const target = joinRemotePath(remoteParent(entry.path), name);
  if (target === entry.path) {
    return null;
  }
  await deps.api.sftpRename(deps.terminalId, entry.path, target);
  return target;
}

/**
 * Confirms and deletes one entry.
 *
 * A folder always calls the backend with `recursive = true`; a file, symlink or
 * special entry uses `false`. Returns `false` without touching the backend
 * when the confirmation is declined.
 */
export async function deleteEntry(
  entry: RemoteEntry,
  deps: Omit<FileOperationDependencies, "currentDir">,
): Promise<boolean> {
  const confirmed = await confirmDelete(entry, {
    returnFocus: deps.returnFocus,
  });
  if (!confirmed) {
    return false;
  }
  await deps.api.sftpRemove(
    deps.terminalId,
    entry.path,
    entry.kind === "dir",
  );
  return true;
}

export interface PermissionDependencies {
  api: SftpFileOpsApi;
  terminalId: string;
  returnFocus?: DialogFocusTarget;
  /** Called on a backend failure; the dialog stays open for a retry. */
  onError?: (message: string) => void;
}

interface PermissionGridHandle {
  root: HTMLTableElement;
  read(): PermissionFlags;
  setDisabled(disabled: boolean): void;
}

function buildPermissionGrid(initial: PermissionFlags): PermissionGridHandle {
  const table = el("table", "qs-sftp-perm-grid");
  table.setAttribute("role", "group");
  table.setAttribute("aria-label", "权限");

  const head = el("thead", "qs-sftp-perm-head");
  const headRow = el("tr");
  headRow.append(el("th", "qs-sftp-perm-corner"));
  for (const column of PERMISSION_BITS) {
    headRow.append(el("th", "qs-sftp-perm-col", [column.label]));
  }
  head.append(headRow);
  table.append(head);

  const tbody = el("tbody");
  const inputs = new Map<string, HTMLInputElement>();
  for (const rowDefinition of PERMISSION_SCOPES) {
    const row = el("tr");
    row.append(el("th", "qs-sftp-perm-row", [rowDefinition.label]));
    for (const column of PERMISSION_BITS) {
      const input = document.createElement("input");
      input.type = "checkbox";
      input.className = "qs-sftp-perm-checkbox";
      input.dataset.scope = rowDefinition.scope;
      input.dataset.bit = column.bit;
      input.checked = initial[rowDefinition.scope][column.bit];
      input.setAttribute(
        "aria-label",
        `${rowDefinition.label}${column.label}`,
      );
      inputs.set(`${rowDefinition.scope}.${column.bit}`, input);

      const cell = el("td", "qs-sftp-perm-cell", [input]);
      row.append(cell);
    }
    tbody.append(row);
  }
  table.append(tbody);

  const read = (): PermissionFlags => {
    const scope = (key: PermissionScope): PermissionTriple => {
      const get = (bit: PermissionBit): boolean =>
        inputs.get(`${key}.${bit}`)?.checked ?? false;
      return { read: get("read"), write: get("write"), exec: get("exec") };
    };
    return { owner: scope("owner"), group: scope("group"), other: scope("other") };
  };

  return {
    root: table,
    read,
    setDisabled(disabled: boolean): void {
      for (const input of inputs.values()) {
        input.disabled = disabled;
      }
    },
  };
}

/**
 * Opens the 3×3 permission editor for one file or folder.
 *
 * Saving converts the checkboxes to a numeric mode. A folder additionally
 * offers "递归应用到子项"; checking it opens a second confirmation and only
 * then calls `sftp_chmod` with `recursive = true`. Backend failures keep the
 * dialog open with an inline message so the user can retry or cancel.
 */
export function changePermissions(
  entry: RemoteEntry,
  deps: PermissionDependencies,
): Promise<boolean> {
  if (entry.kind !== "file" && entry.kind !== "dir") {
    return Promise.resolve(false);
  }

  return new Promise<boolean>((resolve) => {
    let settled = false;
    let saving = false;
    const settle = (value: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(value);
    };

    // A missing mode is common for special entries. Never present a fake mode
    // as the current one: use a safe default only as a starting point and keep
    // saving disabled until the user edits a checkbox.
    const unknownMode = entry.mode === null;
    const initialMode = entry.mode ?? (entry.kind === "dir" ? 0o755 : 0o644);
    let dirty = !unknownMode;
    const grid = buildPermissionGrid(modeToFlags(initialMode));

    const recursiveInput = document.createElement("input");
    recursiveInput.type = "checkbox";
    recursiveInput.className = "qs-sftp-perm-recursive-input";
    const recursiveLabel = el("label", "qs-sftp-perm-recursive", [
      recursiveInput,
      el("span", "qs-sftp-perm-recursive-text", [
        "递归应用到子项",
        el("small", undefined, [
          "同时修改该文件夹内所有文件与子文件夹的权限",
        ]),
      ]),
    ]);
    const note = el("div", "qs-sftp-perm-note", [
      "特殊权限位（setuid、setgid、sticky）不在支持范围内。",
    ]);

    const error = el("div", "qs-sftp-perm-error");
    error.setAttribute("role", "alert");
    error.hidden = true;

    const bodyChildren: Node[] = [
      el("div", "qs-sftp-perm-path", [entry.path]),
      grid.root,
    ];
    if (unknownMode) {
      bodyChildren.push(
        el("div", "qs-sftp-perm-note qs-sftp-perm-unknown", [
          `无法读取当前权限，已按 ${formatPermissionMode(initialMode)} 预设。勾选任一权限后才能保存，保存会覆盖远端原有权限。`,
        ]),
      );
    }
    if (entry.kind === "dir") {
      bodyChildren.push(recursiveLabel);
    }
    bodyChildren.push(note, error);
    const body = el("div", "qs-sftp-perm", bodyChildren);

    const cancelButton = el("button", "qs-btn qs-btn-secondary", ["取消"]);
    cancelButton.type = "button";
    const saveButton = el("button", "qs-btn qs-btn-primary qs-sftp-perm-save", [
      "保存权限",
    ]);
    saveButton.type = "button";
    if (!dirty) {
      saveButton.disabled = true;
    }
    grid.root.addEventListener("change", () => {
      dirty = true;
      if (!saving) {
        saveButton.disabled = false;
      }
    });
    const footer = el("div", "qs-dialog-foot qs-sftp-perm-foot", [
      cancelButton,
      saveButton,
    ]);

    const dialog = openDialog({
      title: "修改权限",
      description: entry.name,
      iconId: "i-lock",
      body,
      footer,
      initialFocus: saveButton,
      returnFocus: deps.returnFocus,
      onClose: () => settle(false),
    });
    // Escape, the header X and the backdrop must not claim "not saved" while
    // the backend request is in flight; a successful chmod closes explicitly.
    dialog.setBeforeClose(() => settled || !saving);

    const save = async (): Promise<void> => {
      if (saving) {
        return;
      }
      const flags = grid.read();
      const mode = flagsToMode(flags);
      const recursive = entry.kind === "dir" && recursiveInput.checked;

      if (recursive) {
        const confirmed = await confirmDialog({
          title: "递归修改权限",
          iconId: "i-alert-triangle",
          message: `将把权限 ${formatPermissionMode(mode)} 递归应用到“${
            entry.name
          }”下的所有子项吗？`,
          detail: "子项原有的权限会被覆盖，且无法撤销。",
          confirmLabel: "递归应用",
          danger: true,
          returnFocus: saveButton,
        });
        if (!confirmed) {
          return;
        }
      }

      saving = true;
      saveButton.disabled = true;
      cancelButton.disabled = true;
      grid.setDisabled(true);
      recursiveInput.disabled = true;
      error.hidden = true;
      try {
        await deps.api.sftpChmod(
          deps.terminalId,
          entry.path,
          mode,
          recursive,
        );
        settle(true);
        dialog.close();
      } catch (failure) {
        const message = toIpcError(failure).message;
        error.textContent = `保存权限失败：${message}`;
        error.hidden = false;
        deps.onError?.(message);
      } finally {
        saving = false;
        if (!settled) {
          saveButton.disabled = !dirty;
          cancelButton.disabled = false;
          grid.setDisabled(false);
          recursiveInput.disabled = false;
        }
      }
    };

    cancelButton.addEventListener("click", () => dialog.close());
    saveButton.addEventListener("click", () => void save());
  });
}

export interface FileOpsMenuActions {
  download: () => void;
  rename: () => void;
  delete: () => void;
  permissions: () => void;
  newFile: () => void;
  newFolder: () => void;
  refresh: () => void;
  /** Opens a read-only log split; only rendered for regular files. */
  openLogSplit?: (direction: SplitDirection) => void;
}

export interface FileOpsMenuOptions {
  /** Entry for a row menu; `null` renders the blank-area menu. */
  entry: RemoteEntry | null;
  /** Enabled only when a transfer store and download picker are available. */
  canDownload: boolean;
  x?: number;
  y?: number;
  anchor?: HTMLElement;
  returnFocus?: () => HTMLElement | null;
  actions: FileOpsMenuActions;
}

/** Opens the row or blank-area context menu used by the file tree. */
export function openFileOpsMenu(options: FileOpsMenuOptions): MenuHandle {
  const { entry, actions } = options;
  let entries: MenuEntry[];

  if (entry) {
    const canChangeMode = entry.kind === "file" || entry.kind === "dir";
    const splitEntries: MenuEntry[] =
      entry.kind === "file" && actions.openLogSplit
        ? [
            {
              label: "向右分屏查看日志",
              iconId: "i-columns",
              onSelect: () => actions.openLogSplit?.("vertical"),
            },
            {
              label: "向下分屏查看日志",
              iconId: "i-rows",
              onSelect: () => actions.openLogSplit?.("horizontal"),
            },
            { separator: true },
          ]
        : [];
    entries = [
      ...splitEntries,
      {
        label: "下载",
        iconId: "i-download",
        disabled: !options.canDownload,
        onSelect: actions.download,
      },
      { label: "重命名", iconId: "i-pencil", onSelect: actions.rename },
      {
        label: "删除",
        iconId: "i-trash",
        danger: true,
        onSelect: actions.delete,
      },
      {
        label: "权限",
        iconId: "i-lock",
        disabled: !canChangeMode,
        onSelect: actions.permissions,
      },
    ];
  } else {
    entries = [
      { label: "新建文件", iconId: "i-file", onSelect: actions.newFile },
      {
        label: "新建文件夹",
        iconId: "i-folder-plus",
        onSelect: actions.newFolder,
      },
      { separator: true },
      { label: "刷新", iconId: "i-refresh", onSelect: actions.refresh },
    ];
  }

  return openMenu({
    entries,
    x: options.x,
    y: options.y,
    anchor: options.anchor,
    align: options.anchor ? "start" : undefined,
    ariaLabel: entry ? "文件操作" : "目录操作",
    returnFocus: options.returnFocus,
  });
}
