import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Snippet, SnippetForm } from "../ipc/types";
import type { BuiltinSnippet } from "./builtin-snippets";
import { SnippetPopover } from "./snippet-popover";
import { SnippetStore, type SnippetApi } from "./snippet-store";

function snippet(
  id: string,
  name: string,
  overrides: Partial<Snippet> = {},
): Snippet {
  return {
    id,
    name,
    command: `echo ${id}`,
    category: "系统",
    description: "",
    lastUsedAt: null,
    createdAt: "2026-11-26T00:00:00.000Z",
    updatedAt: "2026-11-26T00:00:00.000Z",
    ...overrides,
  };
}

const defaults = [
  snippet("a", "查看磁盘", {
    command: "df -h",
    category: "系统",
    description: "磁盘水位",
  }),
  snippet("b", "Docker 容器", {
    command: "docker ps",
    category: "Docker",
    description: "查看运行中的容器",
  }),
];

function builtin(
  id: string,
  name: string,
  overrides: Partial<BuiltinSnippet> = {},
): BuiltinSnippet {
  return {
    id,
    name,
    command: `echo ${id}`,
    category: "其他",
    description: "",
    requiresInput: false,
    ...overrides,
  };
}

const builtins = [
  builtin("builtin-logs", "Docker 日志", {
    command: "docker logs <容器名>",
    category: "Docker",
    description: "跟踪容器日志",
    requiresInput: true,
  }),
  builtin("builtin-df", "磁盘占用", {
    command: "df -h",
    category: "系统",
    description: "查看磁盘",
  }),
  builtin("builtin-ping", "连通性", {
    command: "ping -c 4 <主机>",
    category: "网络",
    description: "测试连通性",
    requiresInput: true,
  }),
];

function fakeApi(initial: Snippet[] = defaults) {
  let created = 0;
  const listSnippets = vi.fn(async () => initial);
  const createSnippet = vi.fn(async (form: SnippetForm) =>
    snippet(`new-${++created}`, form.name, {
      command: form.command,
      category: form.category || "其他",
      description: form.description,
    }),
  );
  const updateSnippet = vi.fn(async (id: string, form: SnippetForm) =>
    snippet(id, form.name, {
      command: form.command,
      category: form.category || "其他",
      description: form.description,
    }),
  );
  const deleteSnippet = vi.fn(async () => undefined);
  const markSnippetUsed = vi.fn(async (id: string) =>
    snippet(id, "used", { lastUsedAt: "2026-11-26T02:00:00.000Z" }),
  );
  const api: SnippetApi = {
    listSnippets,
    createSnippet,
    updateSnippet,
    deleteSnippet,
    markSnippetUsed,
  };
  return {
    api,
    listSnippets,
    createSnippet,
    updateSnippet,
    deleteSnippet,
    markSnippetUsed,
  };
}

async function mount(
  initial?: Snippet[],
  catalog: readonly BuiltinSnippet[] = builtins,
) {
  const fake = fakeApi(initial);
  const store = new SnippetStore(fake.api);
  await store.load();
  const actions = { insert: vi.fn(), run: vi.fn() };
  const onError = vi.fn();
  const popover = new SnippetPopover({
    store,
    actions,
    onError,
    builtins: catalog,
  });
  document.body.append(popover.button, popover.element);
  return { popover, store, actions, onError, ...fake };
}

function openMine(popover: SnippetPopover): void {
  popover.element
    .querySelector<HTMLButtonElement>('.qs-snippet-tab[data-tab="mine"]')!
    .click();
}

async function flush(times = 8): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await Promise.resolve();
  }
}

function type(input: HTMLInputElement, value: string): void {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function cardByText(popover: SnippetPopover, name: string): HTMLElement {
  const card = Array.from(
    popover.element.querySelectorAll<HTMLElement>(".qs-snippet-card"),
  ).find((item) => item.textContent?.includes(name));
  if (!card) {
    throw new Error(`missing card: ${name}`);
  }
  return card;
}

function searchInput(popover: SnippetPopover): HTMLInputElement {
  return popover.element.querySelector<HTMLInputElement>(
    ".qs-snippet-search-input",
  )!;
}

afterEach(() => document.body.replaceChildren());

describe("SnippetPopover", () => {
  it("opens from the topbar button and closes on Escape, outside click and the close button", async () => {
    const { popover } = await mount();

    popover.button.click();
    expect(popover.element.hidden).toBe(false);
    expect(popover.button.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(searchInput(popover));

    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(popover.element.hidden).toBe(true);
    expect(document.activeElement).toBe(popover.button);

    popover.button.click();
    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(popover.element.hidden).toBe(true);

    popover.button.click();
    popover.element
      .querySelector<HTMLButtonElement>(".qs-snippet-close")!
      .click();
    expect(popover.element.hidden).toBe(true);

    popover.open();
    popover.close();
    expect(popover.element.hidden).toBe(true);
  });

  it("renders cards and filters by name, command, category and description", async () => {
    const { popover } = await mount();
    popover.button.click();
    openMine(popover);

    expect(
      popover.element.querySelectorAll(".qs-snippet-card"),
    ).toHaveLength(2);
    expect(popover.element.textContent).toContain("查看磁盘");
    expect(popover.element.textContent).toContain("df -h");

    type(searchInput(popover), "磁盘");
    expect(
      popover.element.querySelectorAll(".qs-snippet-card"),
    ).toHaveLength(1);

    type(searchInput(popover), "df");
    expect(
      popover.element.querySelectorAll(".qs-snippet-card"),
    ).toHaveLength(1);
    expect(popover.element.textContent).toContain("查看磁盘");

    type(searchInput(popover), "Docker");
    expect(
      popover.element.querySelectorAll(".qs-snippet-card"),
    ).toHaveLength(1);
    expect(popover.element.textContent).toContain("Docker 容器");

    type(searchInput(popover), "容器");
    expect(
      popover.element.querySelectorAll(".qs-snippet-card"),
    ).toHaveLength(1);
    expect(popover.element.textContent).toContain("Docker 容器");
  });

  it("filters with category chips", async () => {
    const { popover } = await mount();
    popover.button.click();
    openMine(popover);

    const chips = Array.from(
      popover.element.querySelectorAll<HTMLButtonElement>(".qs-snippet-chip"),
    );
    expect(chips.map((chip) => chip.textContent)).toEqual([
      "全部",
      "系统",
      "Docker",
    ]);
    expect(chips[0].getAttribute("aria-pressed")).toBe("true");

    popover.element
      .querySelector<HTMLButtonElement>(".qs-snippet-chip:nth-child(2)")!
      .click();
    expect(
      popover.element.querySelectorAll(".qs-snippet-card"),
    ).toHaveLength(1);
    expect(popover.element.textContent).toContain("查看磁盘");

    popover.element
      .querySelector<HTMLButtonElement>(".qs-snippet-chip:nth-child(3)")!
      .click();
    expect(
      popover.element.querySelectorAll(".qs-snippet-card"),
    ).toHaveLength(1);
    expect(popover.element.textContent).toContain("Docker 容器");
  });

  it("inserts a command on card click without running it", async () => {
    const { popover, actions } = await mount();
    popover.button.click();
    openMine(popover);

    cardByText(popover, "查看磁盘").click();

    expect(actions.insert).toHaveBeenCalledWith(
      expect.objectContaining({ id: "a", command: "df -h", source: "user" }),
    );
    expect(actions.run).not.toHaveBeenCalled();
    expect(popover.element.hidden).toBe(true);
  });

  it("runs a command only from the play button", async () => {
    const { popover, actions } = await mount();
    popover.button.click();
    openMine(popover);

    cardByText(popover, "查看磁盘")
      .querySelector<HTMLButtonElement>(".qs-snippet-play")!
      .click();

    expect(actions.run).toHaveBeenCalledWith(
      expect.objectContaining({ id: "a", command: "df -h", source: "user" }),
    );
    expect(actions.insert).not.toHaveBeenCalled();
    expect(popover.element.hidden).toBe(true);
  });

  it("creates a snippet from the add dialog and refreshes the list", async () => {
    const { popover, createSnippet } = await mount();
    popover.button.click();
    openMine(popover);

    popover.element
      .querySelector<HTMLButtonElement>(".qs-snippet-add")!
      .click();
    const dialog = document.querySelector<HTMLElement>(".qs-dialog")!;
    expect(dialog.textContent).toContain("新建快捷命令");

    dialog.querySelector<HTMLInputElement>("#snippet-name")!.value = "Nginx 日志";
    dialog.querySelector<HTMLInputElement>("#snippet-category")!.value = "Nginx";
    dialog.querySelector<HTMLTextAreaElement>("#snippet-command")!.value =
      "tail -f /var/log/nginx/access.log";
    dialog.querySelector<HTMLInputElement>("#snippet-description")!.value =
      "实时日志";
    dialog.querySelector<HTMLButtonElement>(".qs-snippet-save")!.click();
    await flush();

    expect(createSnippet).toHaveBeenCalledWith({
      name: "Nginx 日志",
      category: "Nginx",
      command: "tail -f /var/log/nginx/access.log",
      description: "实时日志",
    });
    expect(document.querySelector(".qs-dialog")).toBeNull();
    expect(popover.element.textContent).toContain("Nginx 日志");
  });

  it("validates the form and keeps the dialog open on failure", async () => {
    const { popover, createSnippet } = await mount();
    popover.button.click();
    openMine(popover);
    popover.element
      .querySelector<HTMLButtonElement>(".qs-snippet-add")!
      .click();
    const dialog = document.querySelector<HTMLElement>(".qs-dialog")!;

    dialog.querySelector<HTMLInputElement>("#snippet-name")!.value = "  ";
    dialog.querySelector<HTMLTextAreaElement>("#snippet-command")!.value =
      "echo a\necho b";
    dialog.querySelector<HTMLButtonElement>(".qs-snippet-save")!.click();
    await flush();

    expect(createSnippet).not.toHaveBeenCalled();
    const error = dialog.querySelector<HTMLElement>(".qs-snippet-form-error")!;
    expect(error.hidden).toBe(false);
    expect(error.textContent).toContain("名称");
    expect(document.body.contains(dialog)).toBe(true);
  });

  it("edits a snippet with the prefilled form", async () => {
    const { popover, updateSnippet } = await mount();
    popover.button.click();
    openMine(popover);

    cardByText(popover, "查看磁盘")
      .querySelector<HTMLButtonElement>(".qs-snippet-edit")!
      .click();
    const dialog = document.querySelector<HTMLElement>(".qs-dialog")!;
    expect(dialog.textContent).toContain("编辑快捷命令");
    const name = dialog.querySelector<HTMLInputElement>("#snippet-name")!;
    expect(name.value).toBe("查看磁盘");

    name.value = "磁盘使用率";
    dialog.querySelector<HTMLTextAreaElement>("#snippet-command")!.value =
      "df -hT";
    dialog.querySelector<HTMLButtonElement>(".qs-snippet-save")!.click();
    await flush();

    expect(updateSnippet).toHaveBeenCalledWith("a", {
      name: "磁盘使用率",
      category: "系统",
      command: "df -hT",
      description: "磁盘水位",
    });
    expect(popover.element.textContent).toContain("磁盘使用率");
    expect(popover.element.textContent).toContain("df -hT");
  });

  it("deletes only after confirmation", async () => {
    const { popover, deleteSnippet } = await mount();
    popover.button.click();
    openMine(popover);

    cardByText(popover, "查看磁盘")
      .querySelector<HTMLButtonElement>(".qs-snippet-delete")!
      .click();
    await flush(2);

    const dialog = document.querySelector<HTMLElement>(".qs-dialog")!;
    expect(dialog.textContent).toContain("删除快捷命令");
    expect(dialog.textContent).toContain("查看磁盘");
    expect(deleteSnippet).not.toHaveBeenCalled();

    dialog.querySelector<HTMLButtonElement>(".qs-btn-danger")!.click();
    await flush();

    expect(deleteSnippet).toHaveBeenCalledWith("a");
    expect(popover.element.textContent).not.toContain("查看磁盘");
  });

  it("inserts from the keyboard on the insert action", async () => {
    const { popover, actions } = await mount();
    popover.button.click();
    openMine(popover);

    cardByText(popover, "查看磁盘")
      .querySelector<HTMLButtonElement>(".qs-snippet-insert")!
      .dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );

    expect(actions.insert).toHaveBeenCalledWith(
      expect.objectContaining({ id: "a", command: "df -h", source: "user" }),
    );
    expect(actions.run).not.toHaveBeenCalled();
    expect(popover.element.hidden).toBe(true);
  });

  it("routes keyboard activation to the focused action button", async () => {
    const { popover, actions, deleteSnippet } = await mount();
    popover.button.click();
    openMine(popover);

    cardByText(popover, "查看磁盘")
      .querySelector<HTMLButtonElement>(".qs-snippet-play")!
      .dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
    expect(actions.run).toHaveBeenCalledTimes(1);
    expect(actions.insert).not.toHaveBeenCalled();

    popover.button.click();
    cardByText(popover, "查看磁盘")
      .querySelector<HTMLButtonElement>(".qs-snippet-edit")!
      .dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
    expect(document.querySelector(".qs-dialog")?.textContent).toContain(
      "编辑快捷命令",
    );
    expect(actions.insert).not.toHaveBeenCalled();
    document.querySelector<HTMLButtonElement>(".qs-dialog-close")!.click();
    await flush(2);

    popover.button.click();
    cardByText(popover, "查看磁盘")
      .querySelector<HTMLButtonElement>(".qs-snippet-delete")!
      .dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
    await flush(2);
    expect(document.querySelector(".qs-dialog")?.textContent).toContain(
      "删除快捷命令",
    );
    expect(deleteSnippet).not.toHaveBeenCalled();
    expect(actions.insert).not.toHaveBeenCalled();
  });

  it("opens on the built-in tab with read-only cards", async () => {
    const { popover } = await mount();
    popover.button.click();

    const builtinTab = popover.element.querySelector<HTMLElement>(
      '.qs-snippet-tab[data-tab="builtin"]',
    )!;
    expect(builtinTab.getAttribute("aria-selected")).toBe("true");
    expect(popover.element.querySelector(".qs-snippet-count")?.textContent).toBe(
      "3",
    );
    expect(popover.element.querySelectorAll(".qs-snippet-card")).toHaveLength(3);
    expect(popover.element.textContent).toContain("内置");
    expect(popover.element.querySelector(".qs-snippet-edit")).toBeNull();
    expect(popover.element.querySelector(".qs-snippet-delete")).toBeNull();
    expect(popover.element.querySelectorAll(".qs-snippet-copy")).toHaveLength(3);
  });

  it("keeps each tab's search and category independent", async () => {
    const { popover } = await mount();
    popover.button.click();

    type(searchInput(popover), "docker");
    popover.element
      .querySelector<HTMLButtonElement>(
        '.qs-snippet-chip[data-category="Docker"]',
      )!
      .click();
    expect(popover.element.querySelectorAll(".qs-snippet-card")).toHaveLength(1);

    openMine(popover);
    expect(searchInput(popover).value).toBe("");
    expect(popover.element.querySelector(".qs-snippet-count")?.textContent).toBe(
      "2",
    );
    expect(
      popover.element
        .querySelector<HTMLElement>('.qs-snippet-chip[data-category="全部"]')!
        .getAttribute("aria-pressed"),
    ).toBe("true");

    type(searchInput(popover), "磁盘");
    popover.element
      .querySelector<HTMLButtonElement>('.qs-snippet-chip[data-category="系统"]')!
      .click();
    expect(popover.element.querySelectorAll(".qs-snippet-card")).toHaveLength(1);

    popover.element
      .querySelector<HTMLButtonElement>('.qs-snippet-tab[data-tab="builtin"]')!
      .click();
    expect(searchInput(popover).value).toBe("docker");
    expect(
      popover.element
        .querySelector<HTMLElement>('.qs-snippet-chip[data-category="Docker"]')!
        .getAttribute("aria-pressed"),
    ).toBe("true");
    expect(popover.element.querySelectorAll(".qs-snippet-card")).toHaveLength(1);
  });

  it("disables run for built-ins that need input but still inserts them", async () => {
    const { popover, actions } = await mount();
    popover.button.click();

    const logs = cardByText(popover, "Docker 日志");
    const play = logs.querySelector<HTMLButtonElement>(".qs-snippet-play")!;
    expect(play.disabled).toBe(true);
    play.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(actions.run).not.toHaveBeenCalled();

    logs.click();
    expect(actions.insert).toHaveBeenCalledWith(
      expect.objectContaining({ id: "builtin-logs", source: "builtin" }),
    );
    expect(actions.run).not.toHaveBeenCalled();
    expect(popover.element.hidden).toBe(true);
  });

  it("runs built-ins without placeholders", async () => {
    const { popover, actions } = await mount();
    popover.button.click();

    cardByText(popover, "磁盘占用")
      .querySelector<HTMLButtonElement>(".qs-snippet-play")!
      .click();
    expect(actions.run).toHaveBeenCalledWith(
      expect.objectContaining({ id: "builtin-df", source: "builtin" }),
    );
    expect(actions.insert).not.toHaveBeenCalled();
  });

  it("copies a built-in into my commands with a prefilled dialog", async () => {
    const { popover, createSnippet } = await mount();
    popover.button.click();

    cardByText(popover, "Docker 日志")
      .querySelector<HTMLButtonElement>(".qs-snippet-copy")!
      .click();
    const dialog = document.querySelector<HTMLElement>(".qs-dialog")!;
    expect(dialog.textContent).toContain("复制为我的快捷命令");
    expect(
      dialog.querySelector<HTMLInputElement>("#snippet-name")!.value,
    ).toBe("Docker 日志（副本）");
    expect(
      dialog.querySelector<HTMLInputElement>("#snippet-category")!.value,
    ).toBe("Docker");
    expect(
      dialog.querySelector<HTMLTextAreaElement>("#snippet-command")!.value,
    ).toBe("docker logs <容器名>");
    expect(
      dialog.querySelector<HTMLInputElement>("#snippet-description")!.value,
    ).toBe("跟踪容器日志");

    dialog.querySelector<HTMLButtonElement>(".qs-snippet-save")!.click();
    await flush();

    expect(createSnippet).toHaveBeenCalledTimes(1);
    expect(createSnippet).toHaveBeenCalledWith({
      name: "Docker 日志（副本）",
      category: "Docker",
      command: "docker logs <容器名>",
      description: "跟踪容器日志",
    });
    expect(
      popover.element
        .querySelector<HTMLElement>('.qs-snippet-tab[data-tab="mine"]')!
        .getAttribute("aria-selected"),
    ).toBe("true");
    expect(popover.element.textContent).toContain("Docker 日志（副本）");
    expect(
      cardByText(popover, "Docker 日志（副本）").querySelector<HTMLButtonElement>(
        ".qs-snippet-play",
      )!.disabled,
    ).toBe(true);

    popover.element
      .querySelector<HTMLButtonElement>('.qs-snippet-tab[data-tab="builtin"]')!
      .click();
    expect(popover.element.textContent).toContain("Docker 日志");
    expect(popover.element.querySelector(".qs-snippet-edit")).toBeNull();
  });

  it("does not create anything when the copy dialog is cancelled", async () => {
    const { popover, createSnippet } = await mount();
    popover.button.click();

    cardByText(popover, "Docker 日志")
      .querySelector<HTMLButtonElement>(".qs-snippet-copy")!
      .click();
    document.querySelector<HTMLButtonElement>(".qs-snippet-cancel")!.click();
    await flush(2);

    expect(createSnippet).not.toHaveBeenCalled();
    expect(document.querySelector(".qs-dialog")).toBeNull();
    expect(
      popover.element
        .querySelector<HTMLElement>('.qs-snippet-tab[data-tab="builtin"]')!
        .getAttribute("aria-selected"),
    ).toBe("true");
  });

  it("keeps the copy dialog open when saving fails", async () => {
    const { popover, createSnippet } = await mount();
    createSnippet.mockRejectedValueOnce({
      code: "database",
      message: "写入失败",
    });
    popover.button.click();

    cardByText(popover, "Docker 日志")
      .querySelector<HTMLButtonElement>(".qs-snippet-copy")!
      .click();
    const dialog = document.querySelector<HTMLElement>(".qs-dialog")!;
    dialog.querySelector<HTMLButtonElement>(".qs-snippet-save")!.click();
    await flush();

    expect(createSnippet).toHaveBeenCalledTimes(1);
    expect(document.body.contains(dialog)).toBe(true);
    expect(
      dialog.querySelector<HTMLElement>(".qs-snippet-form-error")?.textContent,
    ).toContain("写入失败");
  });

  it("can copy the same built-in twice", async () => {
    const { popover, createSnippet } = await mount();
    popover.button.click();

    const copyOnce = async (): Promise<void> => {
      cardByText(popover, "Docker 日志")
        .querySelector<HTMLButtonElement>(".qs-snippet-copy")!
        .click();
      document.querySelector<HTMLButtonElement>(".qs-snippet-save")!.click();
      await flush();
    };

    await copyOnce();
    expect(createSnippet).toHaveBeenCalledTimes(1);

    popover.element
      .querySelector<HTMLButtonElement>('.qs-snippet-tab[data-tab="builtin"]')!
      .click();
    await copyOnce();

    expect(createSnippet).toHaveBeenCalledTimes(2);
    const copies = Array.from(
      popover.element.querySelectorAll<HTMLElement>(".qs-snippet-card"),
    ).filter((card) => card.textContent?.includes("Docker 日志（副本）"));
    expect(copies).toHaveLength(2);
  });

  it("uses icon ids that resolve to sprite symbols", async () => {
    const { popover } = await mount();
    popover.button.click();
    const sprite = readFileSync(resolve(process.cwd(), "index.html"), "utf8");
    const collect = (): string[] =>
      Array.from(popover.element.querySelectorAll("use"))
        .map((use) => use.getAttribute("href")?.slice(1) ?? "")
        .filter(Boolean);
    const ids = collect();
    openMine(popover);
    ids.push(...collect());
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) {
      expect(sprite, `missing sprite symbol ${id}`).toContain(`id="${id}"`);
    }
  });

  it("shows an empty state", async () => {
    const { popover } = await mount([]);
    popover.button.click();
    openMine(popover);
    const empty = popover.element.querySelector(".qs-snippet-empty")!;
    expect(empty.textContent).toContain("还没有自己的快捷命令");
    expect(empty.textContent).toContain("从“内置”复制一条");
  });

  it("styles the popover as a fixed, right-aligned, bounded panel", () => {
    const css = readFileSync(
      resolve(process.cwd(), "src/styles/views/snippets.css"),
      "utf8",
    );
    const rule = /\.qs-snippet-popover\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toContain("position: fixed");
    expect(rule).toContain("width: min(520px, calc(100vw - 24px))");
    expect(rule).toContain("max-height: min(64vh, 560px)");
    expect(rule).toContain("z-index: var(--qs-z-popover)");
  });
});
