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
    confirmed?: boolean;
    confirmImpl?: () => Promise<boolean>;
    destroyImpl?: () => Promise<void>;
    disposeImpl?: () => void;
    flushImpl?: () => Promise<void>;
  }) {
    const destroy = vi.fn(options.destroyImpl ?? (async () => {}));
    const dispose = vi.fn(options.disposeImpl ?? (() => {}));
    const flushLogs = vi.fn(options.flushImpl ?? (async () => {}));
    const confirm = vi.fn(
      options.confirmImpl ?? (async () => options.confirmed ?? true),
    );
    const onError = vi.fn();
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
      flushLogs,
      confirm,
      onError,
    });

    if (!handler) {
      throw new Error("close handler was not registered");
    }
    const invoke = async (closeEvent = event()) => {
      await handler!(closeEvent);
      return closeEvent;
    };
    return { destroy, dispose, flushLogs, confirm, onError, invoke };
  }

  it("leaves a close with no live terminals to Tauri", async () => {
    const guard = await setup({
      tabs: [tab("exited")],
      confirmClose: true,
      confirmed: true,
    });
    const closeEvent = await guard.invoke();

    expect(closeEvent.prevented).toBe(false);
    expect(guard.confirm).not.toHaveBeenCalled();
    expect(guard.dispose).not.toHaveBeenCalled();
    expect(guard.destroy).not.toHaveBeenCalled();
  });

  it("stays open when the user cancels, then prompts again next time", async () => {
    const guard = await setup({
      tabs: [tab("connected")],
      confirmClose: true,
      confirmed: false,
    });
    const first = await guard.invoke();
    const second = await guard.invoke();

    expect(first.prevented).toBe(true);
    expect(second.prevented).toBe(true);
    expect(guard.confirm).toHaveBeenCalledTimes(2);
    expect(guard.dispose).not.toHaveBeenCalled();
    expect(guard.destroy).not.toHaveBeenCalled();
  });

  it("flushes session logs before destroying even without a confirmation prompt", async () => {
    const guard = await setup({
      tabs: [tab("connected")],
      confirmClose: false,
      confirmed: true,
    });

    const closeEvent = await guard.invoke();

    expect(closeEvent.prevented).toBe(true);
    expect(guard.confirm).not.toHaveBeenCalled();
    expect(guard.flushLogs).toHaveBeenCalledTimes(1);
    expect(guard.flushLogs.mock.invocationCallOrder[0]).toBeLessThan(
      guard.destroy.mock.invocationCallOrder[0],
    );
    expect(guard.destroy).toHaveBeenCalledTimes(1);
  });

  it("still destroys the window when flushing logs fails", async () => {
    const guard = await setup({
      tabs: [tab("connected")],
      confirmClose: false,
      confirmed: true,
      flushImpl: async () => {
        throw new Error("flush failed");
      },
    });

    const closeEvent = await guard.invoke();

    expect(closeEvent.prevented).toBe(true);
    expect(guard.onError).toHaveBeenCalledTimes(1);
    expect(guard.destroy).toHaveBeenCalledTimes(1);
  });

  it("disposes the controller and destroys the window after confirmation", async () => {
    const guard = await setup({
      tabs: [tab("connecting")],
      confirmClose: true,
      confirmed: true,
    });
    const closeEvent = await guard.invoke();

    expect(closeEvent.prevented).toBe(true);
    expect(guard.dispose).toHaveBeenCalledTimes(1);
    expect(guard.dispose.mock.invocationCallOrder[0]).toBeLessThan(
      guard.destroy.mock.invocationCallOrder[0],
    );
    expect(guard.destroy).toHaveBeenCalledTimes(1);
  });

  it("prevents a second close while the confirmation dialog is pending", async () => {
    let resolveConfirm: ((value: boolean) => void) | null = null;
    const pending = new Promise<boolean>((resolve) => {
      resolveConfirm = resolve;
    });
    const guard = await setup({
      tabs: [tab("connected")],
      confirmClose: true,
      confirmImpl: () => pending,
    });

    const first = guard.invoke();
    const second = await guard.invoke();

    expect(second.prevented).toBe(true);
    expect(guard.confirm).toHaveBeenCalledTimes(1);
    expect(guard.destroy).not.toHaveBeenCalled();

    resolveConfirm!(true);
    const firstEvent = await first;
    expect(firstEvent.prevented).toBe(true);
    expect(guard.destroy).toHaveBeenCalledTimes(1);
  });

  it("ignores a second close request while the confirmed exit is running", async () => {
    const guard = await setup({
      tabs: [tab("connected")],
      confirmClose: true,
      confirmed: true,
    });
    await guard.invoke();
    const second = await guard.invoke();

    expect(second.prevented).toBe(false);
    expect(guard.confirm).toHaveBeenCalledTimes(1);
    expect(guard.destroy).toHaveBeenCalledTimes(1);
  });

  it("still destroys the window when dispose throws", async () => {
    const guard = await setup({
      tabs: [tab("connected")],
      confirmClose: true,
      confirmed: true,
      disposeImpl: () => {
        throw new Error("dispose failed");
      },
    });

    const closeEvent = await guard.invoke();

    expect(closeEvent.prevented).toBe(true);
    expect(guard.dispose).toHaveBeenCalledTimes(1);
    expect(guard.onError).toHaveBeenCalledTimes(1);
    expect(guard.destroy).toHaveBeenCalledTimes(1);
  });

  it("resets after destroy fails and reports the error", async () => {
    let attempts = 0;
    const guard = await setup({
      tabs: [tab("connected")],
      confirmClose: true,
      confirmed: true,
      destroyImpl: async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error("destroy failed");
        }
      },
    });

    const first = await guard.invoke();
    expect(first.prevented).toBe(true);
    expect(guard.onError).toHaveBeenCalledTimes(1);
    expect(guard.onError.mock.calls[0][0]).toBeInstanceOf(Error);

    const second = await guard.invoke();
    expect(second.prevented).toBe(true);
    expect(guard.confirm).toHaveBeenCalledTimes(2);
    expect(guard.destroy).toHaveBeenCalledTimes(2);
  });

  it("resets after confirmation itself fails", async () => {
    let attempts = 0;
    const guard = await setup({
      tabs: [tab("connected")],
      confirmClose: true,
      confirmImpl: async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error("confirm failed");
        }
        return true;
      },
    });

    await guard.invoke();
    expect(guard.onError).toHaveBeenCalledTimes(1);
    expect(guard.destroy).not.toHaveBeenCalled();

    await guard.invoke();
    expect(guard.confirm).toHaveBeenCalledTimes(2);
    expect(guard.destroy).toHaveBeenCalledTimes(1);
  });
});
