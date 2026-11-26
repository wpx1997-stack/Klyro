import { afterEach, describe, expect, it, vi } from "vitest";
import type { TailEvent } from "../ipc/types";
import { SplitLogPane, type TailApi } from "./split-log";

function setup() {
  let emit: ((event: TailEvent) => void) | null = null;
  const startLogTail = vi.fn(
    async (
      _terminalId: string,
      _path: string,
      onEvent: (event: TailEvent) => void,
    ) => {
      emit = onEvent;
      return "tail-1";
    },
  );
  const stopLogTail = vi.fn(async () => undefined);
  const api: TailApi = { startLogTail, stopLogTail };
  const onClose = vi.fn();
  const onError = vi.fn();
  const pane = new SplitLogPane({ api, onClose, onError });
  document.body.append(pane.element);
  return {
    pane,
    api,
    startLogTail,
    stopLogTail,
    onClose,
    onError,
    emit: (event: TailEvent) => emit?.(event),
  };
}

async function flush(times = 10): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await Promise.resolve();
  }
}

function lines(pane: SplitLogPane): string[] {
  return Array.from(
    pane.element.querySelectorAll<HTMLElement>(".qs-split-log-line"),
  ).map((line) => line.textContent ?? "");
}

function button(pane: SplitLogPane, className: string): HTMLButtonElement {
  return pane.element.querySelector<HTMLButtonElement>(`.${className}`)!;
}

afterEach(() => document.body.replaceChildren());

describe("SplitLogPane", () => {
  it("starts a tail, shows LIVE and appends lines", async () => {
    const ctx = setup();
    await ctx.pane.start("term-1", "/var/log/a.log");
    await flush();

    expect(ctx.startLogTail).toHaveBeenCalledWith(
      "term-1",
      "/var/log/a.log",
      expect.any(Function),
    );
    expect(ctx.pane.element.textContent).toContain("LIVE");
    expect(ctx.pane.element.textContent).toContain("a.log");

    ctx.emit({ type: "lines", payload: { lines: ["one", "two"] } });
    expect(lines(ctx.pane)).toEqual(["one", "two"]);
  });

  it("keeps only the newest 500 lines", async () => {
    const ctx = setup();
    await ctx.pane.start("term-1", "/var/log/a.log");
    await flush();

    ctx.emit({
      type: "lines",
      payload: { lines: Array.from({ length: 505 }, (_, i) => `line ${i}`) },
    });

    const rendered = lines(ctx.pane);
    expect(rendered).toHaveLength(500);
    expect(rendered[0]).toBe("line 5");
    expect(rendered[499]).toBe("line 504");
  });

  it("keeps the reader position when scrolled up and follows at the bottom", async () => {
    const ctx = setup();
    await ctx.pane.start("term-1", "/var/log/a.log");
    await flush();
    const body = ctx.pane.element.querySelector<HTMLElement>(
      ".qs-split-log-body",
    )!;
    Object.defineProperty(body, "scrollHeight", {
      value: 1000,
      configurable: true,
    });
    Object.defineProperty(body, "clientHeight", {
      value: 100,
      configurable: true,
    });

    body.scrollTop = 500;
    ctx.emit({ type: "lines", payload: { lines: ["scrolled"] } });
    expect(body.scrollTop).toBe(500);

    body.scrollTop = 900;
    ctx.emit({ type: "lines", payload: { lines: ["bottom"] } });
    expect(body.scrollTop).toBe(1000);
  });

  it("keeps the newest 500 buffered lines while paused", async () => {
    const ctx = setup();
    await ctx.pane.start("term-1", "/var/log/a.log");
    await flush();

    button(ctx.pane, "qs-split-log-pause").click();
    ctx.emit({
      type: "lines",
      payload: { lines: Array.from({ length: 505 }, (_, i) => `line ${i}`) },
    });
    button(ctx.pane, "qs-split-log-pause").click();

    const rendered = lines(ctx.pane);
    expect(rendered).toHaveLength(500);
    expect(rendered[0]).toBe("line 5");
    expect(rendered[499]).toBe("line 504");
  });

  it("ignores events from a replaced tail", async () => {
    const ctx = setup();
    const emitters: Array<(event: TailEvent) => void> = [];
    ctx.startLogTail.mockImplementation(
      async (
        _terminalId: string,
        _path: string,
        onEvent: (event: TailEvent) => void,
      ) => {
        emitters.push(onEvent);
        return `tail-${emitters.length}`;
      },
    );
    await ctx.pane.start("term-1", "/var/log/a.log");
    await flush();
    await ctx.pane.start("term-2", "/var/log/a.log");
    await flush();

    emitters[0]({ type: "lines", payload: { lines: ["stale"] } });
    emitters[1]({ type: "lines", payload: { lines: ["fresh"] } });

    expect(lines(ctx.pane)).toEqual(["fresh"]);
  });

  it("catches up on activation when the tab was hidden", async () => {
    const ctx = setup();
    await ctx.pane.start("term-1", "/var/log/a.log");
    await flush();
    const body = ctx.pane.element.querySelector<HTMLElement>(
      ".qs-split-log-body",
    )!;
    let scrollHeight = 0;
    Object.defineProperty(body, "scrollHeight", {
      get: () => scrollHeight,
      configurable: true,
    });
    Object.defineProperty(body, "clientHeight", {
      value: 100,
      configurable: true,
    });

    ctx.pane.setActive(false);
    ctx.emit({ type: "lines", payload: { lines: ["hidden 1", "hidden 2"] } });
    expect(body.scrollTop).toBe(0);

    scrollHeight = 1000;
    ctx.pane.setActive(true);
    expect(body.scrollTop).toBe(1000);
  });

  it("restores a scrolled-up position after the tab is shown again", async () => {
    const ctx = setup();
    await ctx.pane.start("term-1", "/var/log/a.log");
    await flush();
    const body = ctx.pane.element.querySelector<HTMLElement>(
      ".qs-split-log-body",
    )!;
    Object.defineProperty(body, "scrollHeight", {
      value: 1000,
      configurable: true,
    });
    Object.defineProperty(body, "clientHeight", {
      value: 100,
      configurable: true,
    });

    body.scrollTop = 200;
    body.dispatchEvent(new Event("scroll"));
    ctx.pane.setActive(false);
    ctx.emit({ type: "lines", payload: { lines: ["hidden"] } });
    ctx.pane.setActive(true);

    expect(body.scrollTop).toBe(200);
  });

  it("buffers lines while paused and flushes them on resume", async () => {
    const ctx = setup();
    await ctx.pane.start("term-1", "/var/log/a.log");
    await flush();

    button(ctx.pane, "qs-split-log-pause").click();
    ctx.emit({ type: "lines", payload: { lines: ["paused 1"] } });
    expect(lines(ctx.pane)).toEqual([]);
    expect(ctx.pane.element.textContent).toContain("已暂停");

    button(ctx.pane, "qs-split-log-pause").click();
    expect(lines(ctx.pane)).toEqual(["paused 1"]);
  });

  it("clears rendered and pending lines", async () => {
    const ctx = setup();
    await ctx.pane.start("term-1", "/var/log/a.log");
    await flush();
    ctx.emit({ type: "lines", payload: { lines: ["one"] } });

    button(ctx.pane, "qs-split-log-pause").click();
    ctx.emit({ type: "lines", payload: { lines: ["pending"] } });
    button(ctx.pane, "qs-split-log-clear").click();

    expect(lines(ctx.pane)).toEqual([]);
    button(ctx.pane, "qs-split-log-pause").click();
    expect(lines(ctx.pane)).toEqual([]);
  });

  it("keeps the last error and shows a closed reason", async () => {
    const ctx = setup();
    await ctx.pane.start("term-1", "/var/log/a.log");
    await flush();

    ctx.emit({ type: "error", payload: { message: "tail: cannot open" } });
    ctx.emit({ type: "closed", payload: { reason: "tail 已退出（1）" } });

    expect(ctx.pane.element.textContent).toContain("tail: cannot open");
    expect(ctx.pane.element.textContent).toContain("重试");
  });

  it("shows disconnected and restarts on a new terminal", async () => {
    const ctx = setup();
    await ctx.pane.start("term-1", "/var/log/a.log");
    await flush();

    ctx.pane.setConnection(null, false);
    expect(ctx.pane.element.textContent).toContain("连接已断开");
    expect(ctx.stopLogTail).toHaveBeenCalledWith("tail-1");

    ctx.pane.setConnection("term-2", true);
    await flush();
    expect(ctx.startLogTail).toHaveBeenLastCalledWith(
      "term-2",
      "/var/log/a.log",
      expect.any(Function),
    );
  });

  it("reports start failures inline and through onError", async () => {
    const ctx = setup();
    ctx.startLogTail.mockRejectedValueOnce({
      code: "not_found",
      message: "终端已断开",
    });

    await expect(
      ctx.pane.start("term-1", "/var/log/a.log"),
    ).rejects.toMatchObject({ message: "终端已断开" });
    await flush();

    expect(ctx.onError).toHaveBeenCalledWith("终端已断开");
    expect(ctx.pane.element.textContent).toContain("终端已断开");
  });

  it("closes the tail and notifies the workspace", async () => {
    const ctx = setup();
    await ctx.pane.start("term-1", "/var/log/a.log");
    await flush();

    button(ctx.pane, "qs-split-log-close").click();
    await flush();

    expect(ctx.stopLogTail).toHaveBeenCalledWith("tail-1");
    expect(ctx.onClose).toHaveBeenCalledTimes(1);
  });

  it("retries after a closed stream", async () => {
    const ctx = setup();
    await ctx.pane.start("term-1", "/var/log/a.log");
    await flush();
    ctx.emit({ type: "closed", payload: { reason: "结束" } });

    ctx.startLogTail.mockResolvedValueOnce("tail-2");
    button(ctx.pane, "qs-split-log-retry").click();
    await flush();

    expect(ctx.startLogTail).toHaveBeenCalledTimes(2);
  });
});
