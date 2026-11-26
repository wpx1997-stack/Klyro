import { describe, expect, it } from "vitest";
import type { Snippet } from "../ipc/types";
import { fromBuiltinSnippet, fromUserSnippet } from "./quick-command";

const snippet: Snippet = {
  id: "s-1",
  name: "查看磁盘",
  command: "df -h",
  category: "系统",
  description: "水位",
  lastUsedAt: null,
  createdAt: "2026-11-26T00:00:00.000Z",
  updatedAt: "2026-11-26T00:00:00.000Z",
};

describe("QuickCommand mapping", () => {
  it("maps a user snippet to a user command", () => {
    expect(fromUserSnippet(snippet)).toEqual({
      id: "s-1",
      name: "查看磁盘",
      command: "df -h",
      category: "系统",
      description: "水位",
      source: "user",
      requiresInput: false,
    });
  });

  it("detects placeholders in user snippets without flagging redirection", () => {
    expect(
      fromUserSnippet({
        ...snippet,
        command: "docker logs -t -f --tail 10 <容器名>",
      }).requiresInput,
    ).toBe(true);
    expect(
      fromUserSnippet({
        ...snippet,
        command: "cat < input.txt",
      }).requiresInput,
    ).toBe(false);
  });

  it("maps a built-in and keeps its placeholder flag", () => {
    expect(
      fromBuiltinSnippet({
        id: "builtin-1",
        name: "Docker 日志",
        command: "docker logs <容器名>",
        category: "Docker",
        description: "日志",
        requiresInput: true,
      }),
    ).toMatchObject({
      id: "builtin-1",
      source: "builtin",
      requiresInput: true,
    });
  });
});
