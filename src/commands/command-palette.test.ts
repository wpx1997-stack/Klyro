import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CommandPalette,
  filterPaletteCommands,
  type PaletteCommand,
} from "./command-palette";

function command(
  id: string,
  group: string,
  title: string,
  run = vi.fn(),
  extra: Partial<PaletteCommand> = {},
): PaletteCommand {
  return { id, group, title, run, iconId: "i-zap", ...extra };
}

const palettes: CommandPalette[] = [];

function mount(commands: PaletteCommand[], onError = vi.fn()) {
  const palette = new CommandPalette({
    getCommands: () => commands,
    onError,
  });
  palettes.push(palette);
  return { palette, onError };
}

function keydown(
  target: EventTarget,
  key: string,
  init: KeyboardEventInit = {},
): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  target.dispatchEvent(event);
  return event;
}

afterEach(() => {
  for (const palette of palettes) {
    palette.dispose();
  }
  palettes.length = 0;
  document.body.replaceChildren();
});

describe("CommandPalette", () => {
  it("opens, groups commands and filters by all query terms", () => {
    const commands = [
      command("new", "操作", "新建会话", vi.fn(), {
        subtitle: "配置 SSH",
        keywords: "new session 新建",
      }),
      command("settings", "操作", "打开设置", vi.fn(), {
        subtitle: "外观与终端",
        keywords: "settings 设置",
      }),
      command("prod", "会话", "生产服务器", vi.fn(), {
        subtitle: "root@10.0.0.8",
        keywords: "prod 生产",
      }),
    ];
    const { palette } = mount(commands);
    palette.open();

    expect(document.querySelector(".qs-palette")).not.toBeNull();
    expect(
      Array.from(document.querySelectorAll(".qs-palette-group")).map(
        (node) => node.textContent,
      ),
    ).toEqual(["操作", "会话"]);

    const input = document.querySelector<HTMLInputElement>(".qs-palette-input")!;
    input.value = "new 新建";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(document.querySelectorAll(".qs-palette-item")).toHaveLength(1);
    expect(document.querySelector(".qs-palette-item")?.textContent).toContain(
      "新建会话",
    );
    palette.close();
  });

  it("navigates with arrows, runs on Enter and restores focus", () => {
    const first = vi.fn();
    const second = vi.fn();
    const { palette } = mount([
      command("a", "操作", "第一条", first),
      command("b", "操作", "第二条", second),
    ]);
    const trigger = document.createElement("button");
    document.body.append(trigger);
    trigger.focus();

    palette.open();
    const input = document.querySelector<HTMLInputElement>(".qs-palette-input")!;
    expect(document.activeElement).toBe(input);

    keydown(input, "ArrowDown");
    expect(
      document.querySelector(".qs-palette-item.is-active")?.textContent,
    ).toContain("第二条");
    keydown(input, "Enter");
    expect(second).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();
    expect(document.querySelector(".qs-palette")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("closes on Escape, backdrop and Ctrl+K toggles", () => {
    const { palette } = mount([command("a", "操作", "第一条")]);

    palette.open();
    keydown(document, "Escape");
    expect(document.querySelector(".qs-palette")).toBeNull();

    palette.open();
    document.querySelector<HTMLElement>(".qs-palette-backdrop")!.click();
    expect(document.querySelector(".qs-palette")).toBeNull();

    keydown(document, "k", { ctrlKey: true });
    expect(document.querySelector(".qs-palette")).not.toBeNull();
    keydown(document, "k", { ctrlKey: true });
    expect(document.querySelector(".qs-palette")).toBeNull();
    palette.dispose();
  });

  it("does not open when a modal dialog is open", () => {
    const dialog = document.createElement("div");
    dialog.className = "qs-dialog-layer";
    document.body.append(dialog);
    const { palette } = mount([command("a", "操作", "第一条")]);
    palette.open();
    expect(document.querySelector(".qs-palette")).toBeNull();
    palette.dispose();
  });

  it("keeps Tab in the input, ignores composing Enter and shows an empty state", () => {
    const run = vi.fn();
    const { palette } = mount([command("a", "操作", "第一条", run)]);
    palette.open();
    const input = document.querySelector<HTMLInputElement>(".qs-palette-input")!;

    const tab = keydown(input, "Tab");
    expect(tab.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(input);

    const composing = keydown(input, "Enter", { isComposing: true });
    expect(composing.defaultPrevented).toBe(false);
    expect(run).not.toHaveBeenCalled();

    input.value = "zzz";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(document.querySelector(".qs-palette-empty")?.textContent).toContain(
      "没有匹配的命令",
    );
    palette.close();
  });

  it("executes clicked commands and reports async errors", async () => {
    const onError = vi.fn();
    const fail = vi.fn(async () => {
      throw new Error("boom");
    });
    const { palette } = mount(
      [command("bad", "操作", "会失败", fail)],
      onError,
    );
    palette.open();
    document.querySelector<HTMLElement>(".qs-palette-item")!.click();
    await Promise.resolve();
    expect(fail).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith("boom");
  });

  it("filters commands with every term across title, subtitle and keywords", () => {
    const commands = [
      command("a", "会话", "生产服务器", vi.fn(), {
        subtitle: "root@10.0.0.8",
        keywords: "prod 生产",
      }),
      command("b", "会话", "测试服务器", vi.fn(), {
        subtitle: "deploy@10.0.0.9",
        keywords: "test 测试",
      }),
    ];
    expect(filterPaletteCommands(commands, "10.0.0.8 生产")).toHaveLength(1);
    expect(filterPaletteCommands(commands, "deploy 测试")).toHaveLength(1);
    expect(filterPaletteCommands(commands, "不存在")).toHaveLength(0);
  });

  it("caps the results area at 46vh", () => {
    const css = readFileSync(
      resolve(process.cwd(), "src/styles/views/palette.css"),
      "utf8",
    );
    const rule = /\.qs-palette-results\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toContain("max-height: 46vh");
  });

  it("keeps focus in the input when clicking non-focusable palette content", () => {
    const { palette } = mount([command("a", "操作", "第一条")]);
    palette.open();
    const input = document.querySelector<HTMLInputElement>(".qs-palette-input")!;
    expect(document.activeElement).toBe(input);

    const group = document.querySelector<HTMLElement>(".qs-palette-group")!;
    const mouse = new MouseEvent("mousedown", {
      bubbles: true,
      cancelable: true,
    });
    group.dispatchEvent(mouse);
    expect(mouse.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(input);

    const outside = document.createElement("button");
    document.body.append(outside);
    outside.focus();
    expect(document.activeElement).toBe(input);
    palette.close();
  });
});
