/**
 * Resolves where a native file drop lands inside the SFTP file tree.
 *
 * Tauri reports physical webview coordinates; the caller converts them to
 * logical/CSS pixels, picks the element under the cursor with
 * `document.elementFromPoint` and passes it here together with the file-tree
 * container. The rules mirror design §3.2:
 *
 * - directory row → upload into that directory;
 * - file row → upload into its parent directory;
 * - blank file-tree space → upload into the current directory;
 * - anything else (terminal, toolbar, outside the webview, unbound panel) →
 *   no target.
 *
 * Symbolic links and other non-directory entries are treated like files: the
 * link itself is not an upload destination.
 */

export type DropTargetKind = "directory" | "file-parent" | "current" | "none";

export interface DropTarget {
  kind: DropTargetKind;
  path?: string;
}

const NONE: DropTarget = { kind: "none" };

/** Parent directory of an absolute remote path, or null at the root. */
function remoteParent(path: string): string | null {
  const trimmed = path.replace(/\/+$/, "");
  if (trimmed === "" || trimmed === "/") {
    return null;
  }
  const index = trimmed.lastIndexOf("/");
  return index <= 0 ? "/" : trimmed.slice(0, index);
}

/**
 * Maps one drop position to a remote upload directory.
 *
 * `tree` must be the scrollable file list (or its empty/error state) — not the
 * whole panel — so drops on the toolbar, breadcrumb, filter or transfer panel
 * are rejected rather than silently uploading to the current directory.
 */
export function resolveDropTarget(
  target: Element | null,
  tree: HTMLElement,
  currentPath: string,
): DropTarget {
  if (!currentPath) {
    return NONE;
  }
  if (!target || !tree.contains(target)) {
    return NONE;
  }

  const row = target.closest<HTMLElement>(".qs-sftp-row");
  if (row && tree.contains(row)) {
    const path = row.dataset.path;
    if (!path) {
      return NONE;
    }
    if (row.dataset.kind === "dir") {
      return { kind: "directory", path };
    }
    const parent = remoteParent(path);
    return parent ? { kind: "file-parent", path: parent } : NONE;
  }

  // Any other point inside the list/state area is blank file-tree space.
  return { kind: "current", path: currentPath };
}
