/**
 * Topbar performance button and popover.
 *
 * Shows one read-only snapshot of the active SSH host: CPU, memory, swap,
 * load, uptime, root disk and network throughput. It polls only while open and
 * keeps nothing afterwards; network rate is a two-sample delta, not history.
 */

import { toIpcError } from "../ipc/errors";
import type { ServerPerf } from "../ipc/types";
import { el, icon } from "../lib/dom";

export interface PerfTarget {
  terminalId: string;
  /** Tab title, used as the host name in the popover header. */
  title: string;
  /** Saved session host; empty when it cannot be resolved. */
  host: string;
}

export interface PerfPopoverTabs {
  /** The active tab when it has a live terminal, otherwise `null`. */
  activeTarget(): PerfTarget | null;
  subscribe(listener: () => void): () => void;
}

export interface PerfPopoverOptions {
  api: { getServerPerf(terminalId: string): Promise<ServerPerf> };
  tabs: PerfPopoverTabs;
  intervalMs?: number;
}

const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB", "PB"];

/** Splits a byte count into a short display value and unit. */
export function splitBytes(bytes: number): { value: string; unit: string } {
  let value = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  let unit = 0;
  while (value >= 1024 && unit < BYTE_UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = unit === 0 ? 0 : value >= 100 ? 0 : 1;
  return { value: value.toFixed(digits), unit: BYTE_UNITS[unit] };
}

export function formatBytes(bytes: number): string {
  const { value, unit } = splitBytes(bytes);
  return `${value} ${unit}`;
}

export function formatRate(bytesPerSecond: number): string {
  return `${formatBytes(bytesPerSecond)}/s`;
}

export function formatUptime(seconds: number): string {
  const total = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3_600);
  const minutes = Math.floor((total % 3_600) / 60);
  if (days > 0) {
    return `${days} 天 ${hours} 小时`;
  }
  if (hours > 0) {
    return minutes > 0 ? `${hours} 小时 ${minutes} 分` : `${hours} 小时`;
  }
  return `${minutes} 分`;
}

/** Returns `used / total` as a 0–100 value, or `null` when total is unknown. */
export function percentOf(used: number, total: number): number | null {
  if (!Number.isFinite(used) || !Number.isFinite(total) || total <= 0) {
    return null;
  }
  return Math.min(100, Math.max(0, (used / total) * 100));
}

let sequence = 0;

export class PerfPopover {
  readonly button: HTMLButtonElement;
  readonly element: HTMLElement;

  private readonly options: PerfPopoverOptions;
  private readonly popoverId: string;
  private readonly unsubscribeTabs: () => void;
  private perf: ServerPerf | null = null;
  private error: string | null = null;
  private loadedAt: Date | null = null;
  private targetTerminalId: string | null = null;
  private previousNetwork: {
    terminalId: string;
    rx: number;
    tx: number;
    at: number;
  } | null = null;
  private rxRate: number | null = null;
  private txRate: number | null = null;
  private opened = false;
  private hadFocus = false;
  private pollId: number | null = null;
  private generation = 0;
  private refreshing = false;
  private pendingRefresh = false;
  private readonly body: HTMLElement;
  private readonly footer: HTMLElement;
  private readonly footerTime: HTMLElement;
  private readonly hostDot: HTMLElement;
  private readonly hostName: HTMLElement;
  private readonly hostAddr: HTMLElement;
  private readonly hostPill: HTMLElement;

  constructor(options: PerfPopoverOptions) {
    this.options = options;
    this.popoverId = `qs-perf-popover-${++sequence}`;

    this.button = el("button", "qs-icon-btn qs-topbar-perf", [icon("i-cpu")]);
    this.button.type = "button";
    this.button.setAttribute("aria-haspopup", "dialog");
    this.button.setAttribute("aria-controls", this.popoverId);
    this.button.addEventListener("click", () => this.toggle());

    this.element = el("section", "qs-perf-popover");
    this.element.id = this.popoverId;
    this.element.hidden = true;
    this.element.tabIndex = -1;
    this.element.setAttribute("role", "dialog");
    this.element.setAttribute("aria-modal", "false");
    this.element.setAttribute("aria-label", "性能监控");
    this.element.addEventListener("focusin", () => {
      this.hadFocus = true;
    });

    // The chrome is built once. Polling only updates values, so a click never
    // lands on a node that is about to be replaced.
    this.hostDot = el("span", "qs-perf-dot");
    this.hostName = el("span", "qs-perf-host-name");
    this.hostAddr = el("span", "qs-perf-host-addr");
    this.hostPill = el("span", "qs-perf-pill");
    const host = el("div", "qs-perf-host", [
      this.hostDot,
      this.hostName,
      this.hostAddr,
      this.hostPill,
    ]);
    this.body = el("div", "qs-perf-body");
    this.footerTime = el("span", "qs-perf-live");
    this.footer = el("footer", "qs-perf-foot", [
      this.footerTime,
      el("span", "qs-perf-interval", ["每 3 秒刷新"]),
    ]);
    this.footer.hidden = true;

    const head = el("header", "qs-perf-head", [
      el("div", "qs-perf-title", [icon("i-cpu"), "性能监控"]),
    ]);
    const actions = el("div", "qs-perf-actions");
    actions.append(
      this.iconButton("i-refresh", "立即刷新", () => this.requestRefresh()),
      this.iconButton("i-x", "关闭性能监控", () => this.close()),
    );
    head.append(actions);
    this.element.append(head, host, this.body, this.footer);

    this.unsubscribeTabs = options.tabs.subscribe(() => {
      const available = this.syncAvailability();
      if (!this.opened) {
        return;
      }
      if (!available) {
        this.close(false);
        return;
      }
      this.render();
      void this.refresh();
    });
    this.syncAvailability();
  }

  dispose(): void {
    this.unsubscribeTabs();
    this.stopPolling();
    this.close(false);
    this.element.remove();
    this.button.remove();
  }

  open(): void {
    this.show();
  }

  close(restoreFocus = true): void {
    if (!this.opened) {
      this.hadFocus = false;
      return;
    }
    const restore = restoreFocus && this.hadFocus && !this.button.disabled;
    this.opened = false;
    this.hadFocus = false;
    this.stopPolling();
    // Drop the rate baseline: reopening after a pause must not average the
    // closed window into the first sample.
    this.previousNetwork = null;
    this.rxRate = null;
    this.txRate = null;
    this.element.hidden = true;
    this.pendingRefresh = false;
    this.button.classList.remove("is-active");
    this.button.setAttribute("aria-expanded", "false");
    document.removeEventListener("pointerdown", this.onPointerDown, true);
    document.removeEventListener("keydown", this.onKeyDown);
    if (restore) {
      this.button.focus();
    }
  }

  private toggle(): void {
    if (this.opened) {
      this.close();
    } else {
      this.show();
    }
  }

  private show(): void {
    if (this.opened || !this.syncAvailability()) {
      return;
    }
    this.opened = true;
    this.hadFocus = true;
    this.element.hidden = false;
    this.button.classList.add("is-active");
    this.button.setAttribute("aria-expanded", "true");
    document.addEventListener("pointerdown", this.onPointerDown, true);
    document.addEventListener("keydown", this.onKeyDown);
    this.render();
    void this.refresh();
    this.startPolling();
    this.element.focus();
  }

  /** Disables the button when no live terminal is active. Returns availability. */
  private syncAvailability(): boolean {
    const target = this.options.tabs.activeTarget();
    const available = target !== null;
    this.button.disabled = !available;
    const label = available ? `性能监控：${target.title}` : "性能监控（当前无已连接会话）";
    this.button.title = label;
    this.button.setAttribute("aria-label", label);
    return available;
  }

  private startPolling(): void {
    this.stopPolling();
    this.pollId = window.setInterval(() => {
      void this.refresh();
    }, this.options.intervalMs ?? 3000);
  }

  private stopPolling(): void {
    if (this.pollId !== null) {
      window.clearInterval(this.pollId);
      this.pollId = null;
    }
  }

  private readonly onPointerDown = (event: PointerEvent): void => {
    const target = event.target;
    if (!(target instanceof Node)) {
      return;
    }
    if (this.element.contains(target) || this.button.contains(target)) {
      return;
    }
    this.close(false);
  };

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === "Escape") {
      event.preventDefault();
      this.close();
    }
  };

  private async refresh(): Promise<void> {
    if (!this.opened || this.refreshing) {
      return;
    }
    const target = this.options.tabs.activeTarget();
    if (!target) {
      this.close(false);
      return;
    }
    if (this.targetTerminalId !== target.terminalId) {
      this.targetTerminalId = target.terminalId;
      this.perf = null;
      this.error = null;
      this.loadedAt = null;
      this.previousNetwork = null;
      this.rxRate = null;
      this.txRate = null;
      this.render();
    }

    this.refreshing = true;
    const generation = ++this.generation;
    try {
      const perf = await this.options.api.getServerPerf(target.terminalId);
      if (generation !== this.generation || !this.opened) {
        return;
      }
      this.applyNetworkRate(target.terminalId, perf);
      this.perf = perf;
      this.error = null;
      this.loadedAt = new Date();
      this.render();
    } catch (error) {
      if (generation !== this.generation) {
        return;
      }
      const ipc = toIpcError(error);
      this.error = ipc.code === "not_found" ? "终端已断开" : ipc.message;
      this.render();
    } finally {
      this.refreshing = false;
      if (this.pendingRefresh && this.opened) {
        this.pendingRefresh = false;
        void this.refresh();
      }
    }
  }

  /** Manual refresh: queue it instead of dropping clicks during a poll. */
  private requestRefresh(): void {
    if (this.refreshing) {
      this.pendingRefresh = true;
      return;
    }
    void this.refresh();
  }

  /** Derives the network rate from the previous cumulative counters. */
  private applyNetworkRate(terminalId: string, perf: ServerPerf): void {
    const now = performance.now();
    const previous = this.previousNetwork;
    if (
      previous &&
      previous.terminalId === terminalId &&
      now > previous.at &&
      perf.networkRxBytes >= previous.rx &&
      perf.networkTxBytes >= previous.tx
    ) {
      const seconds = (now - previous.at) / 1000;
      this.rxRate = (perf.networkRxBytes - previous.rx) / seconds;
      this.txRate = (perf.networkTxBytes - previous.tx) / seconds;
    } else {
      this.rxRate = null;
      this.txRate = null;
    }
    this.previousNetwork = {
      terminalId,
      rx: perf.networkRxBytes,
      tx: perf.networkTxBytes,
      at: now,
    };
  }

  private render(): void {
    const target = this.options.tabs.activeTarget();
    this.hostName.textContent = target?.title ?? "无活动会话";
    this.hostAddr.textContent = target?.host ?? "";
    this.hostAddr.hidden = !target?.host;
    this.hostDot.className = `qs-perf-dot${target ? " is-connected" : ""}`;
    this.hostPill.textContent = target ? "已连接" : "未连接";

    this.body.replaceChildren();
    if (this.perf) {
      this.body.append(this.renderMetrics(this.perf));
    } else if (this.error) {
      this.body.append(this.renderError(this.error));
    } else {
      this.body.append(this.renderLoading());
    }

    const showFooter = this.perf !== null && this.loadedAt !== null;
    this.footer.hidden = !showFooter;
    if (this.loadedAt) {
      this.footerTime.textContent = `更新于 ${this.loadedAt.toLocaleTimeString("zh-CN", {
        hour12: false,
      })}`;
    }
  }

  private iconButton(
    iconId: string,
    label: string,
    onClick: () => void,
  ): HTMLButtonElement {
    const button = el("button", "qs-icon-btn qs-perf-action", [icon(iconId)]);
    button.type = "button";
    button.title = label;
    button.setAttribute("aria-label", label);
    button.addEventListener("click", onClick);
    return button;
  }

  private renderLoading(): HTMLElement {
    return el("div", "qs-perf-skeleton", [
      el("div", "qs-perf-skeleton-tile"),
      el("div", "qs-perf-skeleton-tile"),
      el("div", "qs-perf-skeleton-row"),
      el("div", "qs-perf-skeleton-row"),
      el("div", "qs-perf-skeleton-hint", ["正在读取主机指标…"]),
    ]);
  }

  private renderError(message: string): HTMLElement {
    const retry = el("button", "qs-btn qs-btn-secondary qs-btn-sm", ["重试"]);
    retry.type = "button";
    retry.addEventListener("click", () => {
      this.error = null;
      this.render();
      this.requestRefresh();
    });
    return el("div", "qs-perf-state", [
      icon("i-alert-circle"),
      el("div", "qs-perf-state-text", [message]),
      retry,
    ]);
  }

  private renderMetrics(perf: ServerPerf): HTMLElement {
    const cpuPercent = perf.cpuUsagePercent;
    const memoryPercent = percentOf(perf.memoryUsedBytes, perf.memoryTotalBytes);
    const memory = splitBytes(perf.memoryUsedBytes);
    const swapEnabled = perf.swapTotalBytes > 0;
    const diskPercent = percentOf(perf.diskUsedBytes, perf.diskTotalBytes);

    const cpuTile = el("div", "qs-perf-tile is-primary", [
      el("div", "qs-perf-tile-head", [
        el("span", "qs-perf-tile-label", ["CPU"]),
        el("span", "qs-perf-tile-meta", [
          perf.cpuCores > 0 ? `${perf.cpuCores} 核` : "—",
        ]),
      ]),
      el("div", "qs-perf-kpi", [
        cpuPercent === null ? "—" : String(Math.round(cpuPercent)),
        ...(cpuPercent === null ? [] : [el("span", "qs-perf-unit", ["%"])]),
      ]),
      this.progress(cpuPercent),
    ]);

    const memoryTile = el("div", "qs-perf-tile", [
      el("div", "qs-perf-tile-head", [
        el("span", "qs-perf-tile-label", ["内存"]),
        el("span", "qs-perf-tile-meta", [
          perf.memoryTotalBytes > 0
            ? `共 ${formatBytes(perf.memoryTotalBytes)}`
            : "—",
        ]),
      ]),
      el("div", "qs-perf-kpi", [
        memory.value,
        el("span", "qs-perf-unit", [memory.unit]),
      ]),
      this.progress(memoryPercent),
      el("div", "qs-perf-tile-sub", [
        swapEnabled
          ? `${memoryPercent === null ? "—" : `${Math.round(memoryPercent)}%`} · Swap ${formatBytes(perf.swapUsedBytes)} / ${formatBytes(perf.swapTotalBytes)}`
          : `${memoryPercent === null ? "—" : `${Math.round(memoryPercent)}%`} · 未启用 Swap`,
      ]),
    ]);

    const grid = el("div", "qs-perf-grid", [
      this.stat(
        "系统负载（1 / 5 / 15 分钟）",
        `${perf.load1.toFixed(2)} / ${perf.load5.toFixed(2)} / ${perf.load15.toFixed(2)}`,
        true,
      ),
      this.stat("运行时长", formatUptime(perf.uptimeSeconds)),
      this.stat(
        "根分区 /",
        diskPercent === null
          ? "—"
          : `${formatBytes(perf.diskUsedBytes)} / ${formatBytes(perf.diskTotalBytes)}（${Math.round(diskPercent)}%）`,
        true,
      ),
      this.statElement("网络（当前速率）", this.renderNetwork()),
    ]);

    return el("div", "qs-perf-metrics", [
      el("div", "qs-perf-tiles", [cpuTile, memoryTile]),
      grid,
    ]);
  }

  private stat(label: string, value: string, mono = false): HTMLElement {
    return this.statElement(
      label,
      el("span", `qs-perf-stat-value${mono ? " is-mono" : ""}`, [value]),
    );
  }

  private statElement(label: string, value: HTMLElement): HTMLElement {
    return el("div", "qs-perf-stat", [
      el("span", "qs-perf-stat-label", [label]),
      value,
    ]);
  }

  private renderNetwork(): HTMLElement {
    return el("span", "qs-perf-stat-value is-mono qs-perf-net", [
      el("span", "qs-perf-net-down", ["↓ "]),
      this.rxRate === null ? "—" : formatRate(this.rxRate),
      "　",
      el("span", "qs-perf-net-up", ["↑ "]),
      this.txRate === null ? "—" : formatRate(this.txRate),
    ]);
  }

  private progress(percent: number | null): HTMLElement {
    const bar = el("div", "qs-perf-bar");
    const fill = el("div", `qs-perf-bar-fill${percent === null ? " is-unknown" : ""}`);
    if (percent !== null) {
      fill.style.width = `${Math.max(0, Math.min(100, percent)).toFixed(1)}%`;
    }
    bar.append(fill);
    return bar;
  }
}
