import { afterEach, describe, expect, it } from "vitest";
import { renderShell } from "./app";
import { el } from "./lib/dom";
import { AppStore } from "./store/app-store";
import { WorkspaceStore } from "./workspace/store";
import type { WorkspaceView } from "./workspace/workspace";

afterEach(() => document.body.replaceChildren());

describe("renderShell", () => {
  it("inserts extra topbar actions before settings", () => {
    const root = el("div", "qs-app");
    document.body.append(root);
    const transfer = el("button", "fake-transfer");
    const view = {
      element: el("div", "fake-workspace"),
    } as unknown as WorkspaceView;

    renderShell(
      root,
      el("div", "fake-home"),
      view,
      new AppStore(),
      new WorkspaceStore(),
      [transfer],
    );

    const actions = root.querySelector(".qs-topbar-actions")!;
    expect(actions.firstElementChild).toBe(transfer);
    expect(actions.querySelector("[aria-label='设置']")).not.toBeNull();
  });
});
