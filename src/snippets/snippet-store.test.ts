import { describe, expect, it, vi } from "vitest";
import type { Snippet } from "../ipc/types";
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

function fakeApi(overrides: Partial<SnippetApi> = {}) {
  const listSnippets = vi.fn(async () => [] as Snippet[]);
  const createSnippet = vi.fn(async (form) =>
    snippet("new", form.name, {
      command: form.command,
      category: form.category,
      description: form.description,
    }),
  );
  const updateSnippet = vi.fn(async (id: string, form) =>
    snippet(id, form.name, {
      command: form.command,
      category: form.category,
      description: form.description,
    }),
  );
  const deleteSnippet = vi.fn(async () => undefined);
  const markSnippetUsed = vi.fn(async (id: string) =>
    snippet(id, "Used", { lastUsedAt: "2026-11-26T02:00:00.000Z" }),
  );
  const api: SnippetApi = {
    listSnippets,
    createSnippet,
    updateSnippet,
    deleteSnippet,
    markSnippetUsed,
    ...overrides,
  };
  return {
    api,
    listSnippets: api.listSnippets as unknown as typeof listSnippets,
    createSnippet: api.createSnippet as unknown as typeof createSnippet,
    updateSnippet: api.updateSnippet as unknown as typeof updateSnippet,
    deleteSnippet: api.deleteSnippet as unknown as typeof deleteSnippet,
    markSnippetUsed: api.markSnippetUsed as unknown as typeof markSnippetUsed,
  };
}

describe("SnippetStore", () => {
  it("loads snippets and sorts last-used first", async () => {
    const { api } = fakeApi({
      listSnippets: vi.fn(async () => [
        snippet("b", "Beta"),
        snippet("a", "Alpha", { lastUsedAt: "2026-11-26T01:00:00.000Z" }),
      ]),
    });
    const store = new SnippetStore(api);

    await store.load();

    expect(store.snapshot().loading).toBe(false);
    expect(store.snapshot().snippets.map((item) => item.id)).toEqual(["a", "b"]);
    expect(store.snapshot().error).toBeNull();
  });

  it("creates, updates and removes snippets", async () => {
    const { api, createSnippet, updateSnippet, deleteSnippet } = fakeApi();
    const store = new SnippetStore(api);

    const created = await store.create({
      name: "查看磁盘",
      command: "df -h",
      category: "系统",
      description: "水位",
    });
    expect(created.name).toBe("查看磁盘");
    expect(createSnippet).toHaveBeenCalledWith({
      name: "查看磁盘",
      command: "df -h",
      category: "系统",
      description: "水位",
    });
    expect(store.snapshot().snippets).toHaveLength(1);

    const updated = await store.update("new", {
      name: "磁盘占用",
      command: "df -hT",
      category: "",
      description: "",
    });
    expect(updated.command).toBe("df -hT");
    expect(updateSnippet).toHaveBeenCalledWith("new", {
      name: "磁盘占用",
      command: "df -hT",
      category: "",
      description: "",
    });
    expect(store.snapshot().snippets[0].name).toBe("磁盘占用");

    await store.remove("new");
    expect(deleteSnippet).toHaveBeenCalledWith("new");
    expect(store.snapshot().snippets).toEqual([]);
  });

  it("marks a snippet used locally even if the backend update fails", async () => {
    const { api, markSnippetUsed } = fakeApi({
      listSnippets: vi.fn(async () => [snippet("a", "Alpha")]),
      markSnippetUsed: vi.fn(async () => {
        throw new Error("offline");
      }),
    });
    const store = new SnippetStore(api);
    await store.load();

    await expect(store.markUsed("a")).resolves.toBeUndefined();

    expect(markSnippetUsed).toHaveBeenCalledWith("a");
    expect(store.snapshot().snippets[0].lastUsedAt).toEqual(expect.any(String));
    expect(store.snapshot().error).toBeNull();
  });

  it("surfaces load errors", async () => {
    const { api } = fakeApi({
      listSnippets: vi.fn(async () => {
        throw { code: "database", message: "数据库错误" };
      }),
    });
    const store = new SnippetStore(api);

    await expect(store.load()).rejects.toMatchObject({ code: "database" });

    expect(store.snapshot().loading).toBe(false);
    expect(store.snapshot().error?.message).toBe("数据库错误");
  });
});
