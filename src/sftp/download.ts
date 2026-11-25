/**
 * Download entry flow for the SFTP file tree.
 *
 * A remote file uses the system "Save As" picker and downloads straight to the
 * chosen full path (overwriting is intentional and already confirmed by the
 * native dialog). A remote directory picks a local parent directory, then the
 * backend creates the remote-named folder, merges existing folders and skips
 * same-name files.
 *
 * Every plan is confirmed at most twice and in this order: scale threshold
 * (>50MB or >100 files) and then the single conflict summary. Declining either
 * discards the backend plan through `TransferStore.startDownload`.
 */

import { openDialog, type DialogFocusTarget } from "../components/dialog";
import { el, icon } from "../lib/dom";
import type { RemoteEntry, TransferPlanSummary } from "../ipc/types";
import { confirmTransferSummary, formatBytes } from "./transfer-panel";
import type { TransferStore } from "./transfer-store";

/** Byte size above which a directory download asks for confirmation. */
export const DOWNLOAD_CONFIRM_BYTES = 50 * 1024 * 1024;
/** File count above which a directory download asks for confirmation. */
export const DOWNLOAD_CONFIRM_FILES = 100;

/** True when a recursive download is large enough to need a scale prompt. */
export function needsDownloadConfirm(
  summary: Pick<TransferPlanSummary, "totalBytes" | "totalFiles">,
): boolean {
  return (
    summary.totalBytes > DOWNLOAD_CONFIRM_BYTES ||
    summary.totalFiles > DOWNLOAD_CONFIRM_FILES
  );
}

/** Native dialog picker for downloads; injected so tests avoid Tauri. */
export interface SftpDownloadPicker {
  /** Save-As for one remote file; returns the full local file path. */
  saveFile(defaultName: string): Promise<string | null>;
  /** Folder chooser for a recursive download; returns the parent directory. */
  pickDirectory(): Promise<string | null>;
}

export interface DownloadDependencies {
  terminalId: string;
  transfer: TransferStore;
  picker: SftpDownloadPicker;
  /** Scale confirmation; defaults to the shared modal. Tests may inject. */
  confirmScale?: (summary: TransferPlanSummary) => Promise<boolean>;
  /** Conflict summary; defaults to the shared modal. Tests may inject. */
  confirmConflicts?: (summary: TransferPlanSummary) => Promise<boolean>;
  /** Focus restored after a modal closes (usually the toolbar button). */
  returnFocus?: DialogFocusTarget;
}

/**
 * Shows the exact recursive size/count and asks whether to continue.
 *
 * Both metrics are always shown, even when only one crossed its threshold, so
 * the user sees the real scope instead of guessing from a single reason line.
 */
export function confirmDownloadScale(
  summary: TransferPlanSummary,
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

    const reasons: string[] = [];
    if (summary.totalBytes > DOWNLOAD_CONFIRM_BYTES) {
      reasons.push("总大小超过 50 MB");
    }
    if (summary.totalFiles > DOWNLOAD_CONFIRM_FILES) {
      reasons.push("文件数量超过 100 个");
    }

    const body = el("div", "qs-transfer-summary qs-download-scale", [
      el("div", "qs-download-scale-metrics", [
        el("div", "qs-download-scale-metric", [
          el("span", "qs-download-scale-label", ["文件数量"]),
          el("span", "qs-download-scale-value", [
            `${summary.totalFiles} 个`,
          ]),
        ]),
        el("div", "qs-download-scale-metric", [
          el("span", "qs-download-scale-label", ["总大小"]),
          el("span", "qs-download-scale-value", [
            formatBytes(summary.totalBytes),
          ]),
        ]),
      ]),
      el("div", "qs-download-scale-reason", [reasons.join("，")]),
      el("div", "qs-transfer-summary-note", [
        "下载会保留远端目录结构；本地同名文件夹会合并，同名文件将被跳过。",
      ]),
    ]);

    const cancelButton = el("button", "qs-btn qs-btn-secondary", ["取消"]);
    cancelButton.type = "button";
    const confirmButton = el("button", "qs-btn qs-btn-primary qs-download-scale-confirm", [
      icon("i-download"),
      "继续下载",
    ]);
    confirmButton.type = "button";

    const footer = el("div", "qs-dialog-foot qs-transfer-summary-foot", [
      cancelButton,
      confirmButton,
    ]);

    const dialog = openDialog({
      title: "确认下载规模",
      description: "该文件夹较大，开始前请确认文件数量和总大小。",
      iconId: "i-download",
      body,
      footer,
      initialFocus: cancelButton,
      returnFocus,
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

/**
 * Runs one download: target picker → preflight → scale → conflicts → start.
 *
 * Returns the started task id, or null when the user cancels a dialog, the
 * entry cannot be downloaded, or the tab was rebound mid-flow. Errors from the
 * preflight/start IPC calls are rethrown for the panel to report.
 */
export async function startDownload(
  entry: RemoteEntry,
  deps: DownloadDependencies,
): Promise<string | null> {
  if (entry.kind !== "file" && entry.kind !== "dir") {
    return null;
  }

  const target =
    entry.kind === "file"
      ? await deps.picker.saveFile(entry.name)
      : await deps.picker.pickDirectory();
  if (!target) {
    return null;
  }

  const confirmScale =
    deps.confirmScale ?? ((summary) => confirmDownloadScale(summary, deps.returnFocus));
  const confirmConflicts =
    deps.confirmConflicts ??
    ((summary) => confirmTransferSummary(summary, deps.returnFocus));

  return deps.transfer.startDownload(deps.terminalId, entry.path, target, {
    confirm: async (summary) => {
      if (entry.kind === "file") {
        // Save-As already confirmed the destination; no thresholds or skips
        // apply to a single intentional overwrite.
        return true;
      }
      if (needsDownloadConfirm(summary)) {
        if (!(await confirmScale(summary))) {
          return false;
        }
      }
      // One summary for every conflict; confirming skips them and downloads
      // the rest in the same task.
      if (summary.conflicts.length > 0 || summary.warnings.length > 0) {
        return confirmConflicts(summary);
      }
      return true;
    },
  });
}
