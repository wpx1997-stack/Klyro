import { describe, expect, it, vi } from "vitest";
import {
  hasLiveTerminal,
  installWindowCloseGuard,
  shouldConfirmWindowClose,
  type CloseRequestedEventLike,
  type WindowCloseTab,
} from "./window-close";

function tab(status: WindowCloseTab["status"]): WindowCloseTab {
  return { status };
}

function event(): CloseRequestedEventLike & { prevented: boolean } {
  let prevented = false;
  return {
    get prevented() {
      return prevented;
    },
    preventDefault() {
      prevented = true;
    },
  };
}

describe("shouldConfirmWindowClose", () => {
  it("confirms only when enabled and a terminal is live", () => {
    expect(shouldConfirmWindowClose([tab("connected")], { confirmClose: true })).toBe(
      true,
    );
    expect(shouldConfirmWindowClose([tab("connecting")], { confirmClose: true })).toBe(
      true,
    );
    expect(shouldConfirmWindowClose([tab("connected")], { confirmClose: false })).toBe(
      false,
    );
  });

  it("does not confirm for inactive tabs, no tabs or missing settings", () => {
    for (const status of ["disconnected", "exited", "error"] as const) {
      expect(shouldConfirmWindowClose([tab(status)], { confirmClose: true })).toBe(
        false,
      );
    }
    expect(shouldConfirmWindowClose([], { confirmClose: true })).toBe(false);
    expect(shouldConfirmWindowClose([tab("connected")], null)).toBe(false);
    expect(shouldConfirmWindowClose([tab("connected")], undefined)).toBe(false);
  });

  it("hasLiveTerminal ignores states without an owned connection", () => {
    expect(hasLiveTerminal([tab("exited"), tab("disconnected")])).toBe(false);
    expect(hasLiveTerminal([tab("error"), tab("connected")])).toBe(true);
  });
});

describe("installWindowCloseGuard", () => {
  async function setup(options: {
    tabs: WindowCloseTab[];
    confirmClose: boolean;
    confirmed: boolean;
  }) {
    const closeEvent = event();
    const destroy = vi.fn(async () => {});
    const dispose = vi.fn();
    const confirm = vi.fn(async () => options.confirmed);
    let handler: ((event: CloseRequestedEventLike) => void | Promise<void>) | null =
      null;
    const onCloseRequested = vi.fn(
      async (next: (event: CloseRequestedEventLike) => void | Promise<void>) => {
        handler = next;
        return () => {};
      },
    );

    await installWindowCloseGuard({
      getTabs: () => options.tabs,
      getSettings: () => ({ confirmClose: options.confirmClose }),
      onCloseRequested,
      destroy,
      dispose,
      confirm,
    });

    if (!handler) {
      throw new Error("close handler was not registered");
    }
    const invoke = async () => {
      await handler!(closeEvent);
    };
    return { closeEvent, destroy, dispose, confirm, invoke };
  }

  it("leaves a close with no live terminals to Tauri", async () => {
    const guard = await setup({
      tabs: [tab("exited")],
      confirmClose: true,
      confirmed: true,
    });
    await guard.invoke();

    expect(guard.closeEvent.prevented).toBe(false);
    expect(guard.confirm).not.toHaveBeenCalled();
    expect(guard.dispose).not.toHaveBeenCalled();
    expect(guard.destroy).not.toHaveBeenCalled();
  });

  it("stays open when the user cancels", async () => {
    const guard = await setup({
      tabs: [tab("connected")],
      confirmClose: true,
      confirmed: false,
    });
    await guard.invoke();

    expect(guard.closeEvent.prevented).toBe(true);
    expect(guard.confirm).toHaveBeenCalledTimes(1);
    expect(guard.dispose).not.toHaveBeenCalled();
    expect(guard.destroy).not.toHaveBeenCalled();
  });

  it("disposes the controller and destroys the window after confirmation", async () => {
    const guard = await setup({
      tabs: [tab("connecting")],
      confirmClose: true,
      confirmed: true,
    });
    await guard.invoke();

    expect(guard.closeEvent.prevented).toBe(true);
    expect(guard.dispose).toHaveBeenCalledTimes(1);
    expect(guard.dispose.mock.invocationCallOrder[0]).toBeLessThan(
      guard.destroy.mock.invocationCallOrder[0],
    );
    expect(guard.destroy).toHaveBeenCalledTimes(1);
  });

  it("ignores a second close request while the confirmed exit is running", async () => {
    const guard = await setup({
      tabs: [tab("connected")],
      confirmClose: true,
      confirmed: true,
    });
    await guard.invoke();
    await guard.invoke();

    expect(guard.confirm).toHaveBeenCalledTimes(1);
    expect(guard.destroy).toHaveBeenCalledTimes(1);
  });
});
