import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServerPerf } from "../ipc/types";
import {
  formatBytes,
  formatRate,
  formatUptime,
  percentOf,
  PerfPopover,
  splitBytes,
  type PerfTarget,
} from "./perf-popover";

function perf(overrides: Partial<ServerPerf> = {}): ServerPerf {
  return {
    cpuUsagePercent: 37.4,
    cpuCores: 8,
    memoryTotalBytes: 16 * 1024 ** 3,
    memoryUsedBytes: 8.4 * 1024 ** 3,
    swapTotalBytes: 4 * 1024 ** 3,
    swapUsedBytes: 0.2 * 1024 ** 3,
    load1: 0.84,
    load5: 0.61,
    load15: 0.52,
    uptimeSeconds: 1_050_660,
    diskTotalBytes: 100 * 1024 ** 3,
    diskUsedBytes: 42 * 1024 ** 3,
    networkRxBytes: 1024 * 1024,
    networkTxBytes: 240 * 1024,
    ...overrides,
  };
}

const target: PerfTarget = {
  terminalId: "t-1",
  title: "prod-web-01",
  host: "10.0.3.21",
};

const popovers: PerfPopover[] = [];

function setup(initial: PerfTarget | null = target) {
  const listeners = new Set<() => void>();
  let active = initial;
  const api = {
    getServerPerf: vi.fn(async () => perf()),
  };
  const popover = new PerfPopover({
    api,
    tabs: {
      activeTarget: () => active,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    intervalMs: 20,
  });
  document.body.append(popover.element, popover.button);
  popovers.push(popover);
  return {
    api,
    popover,
    setTarget: (next: PerfTarget | null) => {
      active = next;
      for (const listener of listeners) {
        listener();
      }
    },
  };
}

async function waitFor(condition: () => boolean, timeout = 1000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error("timed out");
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

afterEach(() => {
  for (const popover of popovers.splice(0)) {
    popover.dispose();
  }
  document.body.replaceChildren();
});

describe("perf formatting", () => {
  it("splits byte counts into one-decimal values", () => {
    expect(splitBytes(8.4 * 1024 ** 3)).toEqual({ value: "8.4", unit: "GB" });
    expect(formatBytes(0)).toBe("0 B");
    expect(formatRate(1024 * 1024)).toBe("1.0 MB/s");
    expect(formatUptime(1_050_660)).toBe("12 天 3 小时");
    expect(percentOf(50, 100)).toBe(50);
    expect(percentOf(1, 0)).toBeNull();
  });
});

describe("PerfPopover", () => {
  it("disables the button when no live terminal is active", () => {
    const { popover } = setup(null);
    expect(popover.button.disabled).toBe(true);
    expect(popover.button.title).toContain("无已连接会话");
  });

  it("opens on click and renders the active host metrics", async () => {
    const { api, popover } = setup();
    expect(popover.button.disabled).toBe(false);

    popover.button.click();
    await waitFor(() => api.getServerPerf.mock.calls.length > 0);

    expect(popover.element.hidden).toBe(false);
    const text = popover.element.textContent ?? "";
    expect(text).toContain("性能监控");
    expect(text).toContain("prod-web-01");
    expect(text).toContain("10.0.3.21");
    expect(text).toContain("8 核");
    expect(text).toContain("0.84 / 0.61 / 0.52");
    expect(text).toContain("12 天 3 小时");
  });

  it("stops polling after close", async () => {
    const { api, popover } = setup();
    popover.button.click();
    await waitFor(() => api.getServerPerf.mock.calls.length >= 2);

    popover.close(false);
    const callsAtClose = api.getServerPerf.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(api.getServerPerf.mock.calls.length).toBe(callsAtClose);
  });

  it("keeps the manual refresh button enabled after a poll renders", async () => {
    const { api, popover } = setup();
    popover.button.click();
    await waitFor(() => (popover.element.textContent ?? "").includes("8 核"));

    const refresh = [...popover.element.querySelectorAll("button")].find(
      (button) => button.getAttribute("aria-label") === "立即刷新",
    ) as HTMLButtonElement | undefined;
    expect(refresh).toBeTruthy();
    expect(refresh?.disabled).toBe(false);

    const before = api.getServerPerf.mock.calls.length;
    refresh?.click();
    await waitFor(() => api.getServerPerf.mock.calls.length > before);
  });

  it("queues a manual refresh requested while a poll is in flight", async () => {
    const { api, popover } = setup();
    let release: (value: ServerPerf) => void = () => {};
    api.getServerPerf.mockImplementationOnce(
      () =>
        new Promise<ServerPerf>((resolve) => {
          release = resolve;
        }),
    );

    popover.button.click();
    const refresh = [...popover.element.querySelectorAll("button")].find(
      (button) => button.getAttribute("aria-label") === "立即刷新",
    ) as HTMLButtonElement;
    expect(api.getServerPerf.mock.calls.length).toBe(1);

    refresh.click();
    release(perf());
    await waitFor(() => api.getServerPerf.mock.calls.length >= 2);
    await waitFor(() => (popover.element.textContent ?? "").includes("8 核"));
  });

  it("closes itself when the active connection disappears", async () => {
    const { popover, setTarget } = setup();
    popover.button.click();
    await waitFor(() => !popover.element.hidden);

    setTarget(null);
    expect(popover.element.hidden).toBe(true);
    expect(popover.button.disabled).toBe(true);
  });

  it("shows a backend error inside the panel and retries", async () => {
    const { api, popover } = setup();
    api.getServerPerf.mockRejectedValue({
      code: "unsupported",
      message: "当前仅支持 Linux 主机",
    });

    popover.button.click();
    await waitFor(() =>
      (popover.element.textContent ?? "").includes("当前仅支持 Linux 主机"),
    );

    const retry = [...popover.element.querySelectorAll("button")].find(
      (button) => button.textContent === "重试",
    );
    expect(retry).toBeTruthy();
    api.getServerPerf.mockResolvedValue(perf());
    retry?.click();
    await waitFor(() => (popover.element.textContent ?? "").includes("8 核"));
  });
});
