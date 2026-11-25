import { afterEach, describe, expect, it } from "vitest";
import { resolveDropTarget } from "./drop-target";

afterEach(() => {
  document.body.replaceChildren();
});

function treeWithRows(): {
  tree: HTMLElement;
  dirRow: HTMLElement;
  fileRow: HTMLElement;
  blank: HTMLElement;
  rootFileRow: HTMLElement;
} {
  const tree = document.createElement("div");
  const dirRow = document.createElement("div");
  dirRow.className = "qs-sftp-row is-dir";
  dirRow.dataset.path = "/home/qs/docs";
  dirRow.dataset.kind = "dir";
  const dirIcon = document.createElement("span");
  dirRow.append(dirIcon);

  const fileRow = document.createElement("div");
  fileRow.className = "qs-sftp-row is-file";
  fileRow.dataset.path = "/home/qs/README.md";
  fileRow.dataset.kind = "file";
  const fileName = document.createElement("span");
  fileRow.append(fileName);

  const rootFileRow = document.createElement("div");
  rootFileRow.className = "qs-sftp-row is-file";
  rootFileRow.dataset.path = "/authorized_keys";
  rootFileRow.dataset.kind = "file";

  const blank = document.createElement("div");
  blank.className = "qs-sftp-list";

  tree.append(blank, dirRow, fileRow, rootFileRow);
  return { tree, dirRow, fileRow, blank, rootFileRow };
}

describe("resolveDropTarget", () => {
  it("maps a directory row (or one of its children) to that directory", () => {
    const { tree, dirRow } = treeWithRows();
    expect(resolveDropTarget(dirRow, tree, "/home/qs")).toEqual({
      kind: "directory",
      path: "/home/qs/docs",
    });
    expect(resolveDropTarget(dirRow.firstElementChild, tree, "/home/qs")).toEqual(
      { kind: "directory", path: "/home/qs/docs" },
    );
  });

  it("maps a file row to its parent directory", () => {
    const { tree, fileRow } = treeWithRows();
    expect(resolveDropTarget(fileRow, tree, "/home/qs")).toEqual({
      kind: "file-parent",
      path: "/home/qs",
    });
    expect(
      resolveDropTarget(fileRow.firstElementChild, tree, "/home/qs"),
    ).toEqual({ kind: "file-parent", path: "/home/qs" });
  });

  it("maps a root-level file row to the root directory", () => {
    const { tree, rootFileRow } = treeWithRows();
    expect(resolveDropTarget(rootFileRow, tree, "/home/qs")).toEqual({
      kind: "file-parent",
      path: "/",
    });
  });

  it("maps blank file-tree space to the current directory", () => {
    const { tree, blank } = treeWithRows();
    expect(resolveDropTarget(blank, tree, "/home/qs")).toEqual({
      kind: "current",
      path: "/home/qs",
    });
    expect(resolveDropTarget(tree, tree, "/srv/app")).toEqual({
      kind: "current",
      path: "/srv/app",
    });
  });

  it("rejects terminal/outside targets, null targets and unbound panels", () => {
    const { tree, fileRow } = treeWithRows();
    const terminal = document.createElement("div");
    terminal.className = "qs-workspace-terminal";
    document.body.append(terminal);

    expect(resolveDropTarget(terminal, tree, "/home/qs")).toEqual({
      kind: "none",
    });
    expect(resolveDropTarget(null, tree, "/home/qs")).toEqual({ kind: "none" });
    expect(resolveDropTarget(fileRow, tree, "")).toEqual({ kind: "none" });
    expect(resolveDropTarget(document.createElement("span"), tree, "/")).toEqual(
      { kind: "none" },
    );
  });

  it("rejects rows without a path instead of guessing", () => {
    const tree = document.createElement("div");
    const row = document.createElement("div");
    row.className = "qs-sftp-row";
    row.dataset.kind = "file";
    tree.append(row);

    expect(resolveDropTarget(row, tree, "/home/qs")).toEqual({ kind: "none" });
  });
});
