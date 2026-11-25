import { afterEach, describe, expect, it, vi } from "vitest";
import type { SftpApi } from "../ipc/commands";
import type {
  SftpTextFile,
  SftpWriteTextRequest,
} from "../ipc/types";
import { openEditor } from "./editor";

type EditorApi = Pick<SftpApi, "sftpReadText" | "sftpWriteText">;

function textFile(overrides: Partial<SftpTextFile> = {}): SftpTextFile {
  return {
    content: "hello\n",
    encoding: "utf8",
    hadBom: false,
    size: 6,
    sha256: "hash-1",
    mode: 0o644,
    ...overrides,
  };
}

interface FakeApi {
  api: EditorApi;
  readText: ReturnType<typeof vi.fn>;
  writeText: ReturnType<typeof vi.fn>;
  setCurrent(file: SftpTextFile): void;
  applyWrite(request: SftpWriteTextRequest): void;
}

function fakeApi(initial: SftpTextFile = textFile()): FakeApi {
  let current = { ...initial };
  let shaSequence = 1;

  const applyWrite = (request: SftpWriteTextRequest): void => {
    current = {
      ...current,
      content: request.content,
      encoding: request.encoding,
      hadBom: request.hadBom,
      size: request.content.length,
      sha256: `hash-${++shaSequence}`,
    };
  };

  const readText = vi.fn(async (_terminalId: string, _path: string) => ({
    ...current,
  }));
  const writeText = vi.fn(async (request: SftpWriteTextRequest) => {
    applyWrite(request);
  });

  return {
    api: { sftpReadText: readText, sftpWriteText: writeText },
    readText,
    writeText,
    setCurrent: (file) => {
      current = { ...file };
    },
    applyWrite,
  };
}

async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

async function openFor(
  fake: FakeApi,
  terminalId: string | (() => string | null) = "term-1",
) {
  const onError = vi.fn();
  const editor = await openEditor({
    api: fake.api,
    terminalId,
    path: "/srv/app.conf",
    onError,
  });
  return { editor, onError };
}

function dialogCount(): number {
  return document.querySelectorAll(".qs-dialog").length;
}

function editorDialog(): HTMLElement {
  return document.querySelector<HTMLElement>(".qs-editor-dialog")!;
}

function editorTextarea(): HTMLTextAreaElement {
  return editorDialog().querySelector<HTMLTextAreaElement>(".qs-editor-text")!;
}

function encodingSelect(): HTMLSelectElement {
  return editorDialog().querySelector<HTMLSelectElement>(
    ".qs-editor-encoding-select",
  )!;
}

function typeInto(value: string): void {
  const textarea = editorTextarea();
  textarea.value = value;
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

function pressSave(meta = false): void {
  editorTextarea().dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "s",
      ctrlKey: !meta,
      metaKey: meta,
      bubbles: true,
    }),
  );
}

function topDialog(): HTMLElement {
  return document.querySelector<HTMLElement>(
    ".qs-dialog-layer:last-of-type .qs-dialog",
  )!;
}

function clickChoice(choice: string): void {
  topDialog()
    .querySelector<HTMLButtonElement>(`[data-choice="${choice}"]`)!
    .click();
}

function confirmTop(): void {
  topDialog().querySelector<HTMLButtonElement>(".qs-btn-primary")!.click();
}

afterEach(() => {
  document.body.replaceChildren();
});

describe("openEditor", () => {
  it("opens with the remote content and tracks dirty transitions", async () => {
    const fake = fakeApi();
    const { editor } = await openFor(fake);
    expect(editor).not.toBeNull();
    const handle = editor!;

    expect(editorDialog()).not.toBeNull();
    expect(editorTextarea().value).toBe("hello\n");
    expect(handle.state).toMatchObject({
      path: "/srv/app.conf",
      content: "hello\n",
      savedContent: "hello\n",
      encoding: "utf8",
      hadBom: false,
      sha256: "hash-1",
      dirty: false,
    });
    const dirtyBadge = editorDialog().querySelector<HTMLElement>(
      ".qs-editor-dirty",
    )!;
    expect(dirtyBadge.hidden).toBe(true);

    typeInto("changed\n");
    expect(handle.state.dirty).toBe(true);
    expect(handle.state.content).toBe("changed\n");
    expect(dirtyBadge.hidden).toBe(false);

    typeInto("hello\n");
    expect(handle.state.dirty).toBe(false);
    expect(dirtyBadge.hidden).toBe(true);
  });

  it("shows the path, encoding select and only the Ctrl+S hint in the footer", async () => {
    const fake = fakeApi();
    await openFor(fake);

    expect(
      editorDialog().querySelector(".qs-editor-path")!.textContent,
    ).toBe("/srv/app.conf");
    expect(encodingSelect().options).toHaveLength(2);
    expect(encodingSelect().value).toBe("utf8");
    expect(editorDialog().querySelector(".qs-editor-foot")!.textContent).toContain(
      "Ctrl+S 保存",
    );
    expect(editorDialog().querySelector(".qs-editor-foot button")).toBeNull();
  });

  it("treats a CRLF file as clean and preserves CRLF when saving", async () => {
    const fake = fakeApi(
      textFile({
        content: "line1\r\nline2\r\n",
        size: 14,
        sha256: "crlf-hash",
      }),
    );
    const { editor } = await openFor(fake);

    expect(editorTextarea().value).toBe("line1\nline2\n");
    expect(editor!.state.dirty).toBe(false);
    expect(
      editorDialog().querySelector<HTMLElement>(".qs-editor-dirty")!.hidden,
    ).toBe(true);

    editorDialog()
      .querySelector<HTMLButtonElement>(".qs-dialog-close")!
      .click();
    expect(dialogCount()).toBe(0);
    expect(fake.writeText).not.toHaveBeenCalled();

    const reopened = await openFor(fake);
    typeInto("line1\nchanged\n");
    pressSave();
    await flush();
    confirmTop();
    await flush();

    expect(fake.writeText.mock.calls[0][0]).toMatchObject({
      content: "line1\r\nchanged\r\n",
      expectedSha256: "crlf-hash",
    });
    expect(reopened.editor!.state.dirty).toBe(false);
  });

  it("preserves classic CR line endings", async () => {
    const fake = fakeApi(
      textFile({ content: "a\rb\r", size: 4, sha256: "cr-hash" }),
    );
    const { editor } = await openFor(fake);

    expect(editorTextarea().value).toBe("a\nb\n");
    expect(editor!.state.dirty).toBe(false);

    typeInto("a\nc\n");
    pressSave();
    await flush();
    confirmTop();
    await flush();

    expect(fake.writeText.mock.calls[0][0]).toMatchObject({
      content: "a\rc\r",
    });
  });

  it("closes a clean editor immediately without a prompt", async () => {
    const fake = fakeApi();
    await openFor(fake);

    editorDialog()
      .querySelector<HTMLButtonElement>(".qs-dialog-close")!
      .click();

    expect(dialogCount()).toBe(0);
    expect(fake.writeText).not.toHaveBeenCalled();
  });

  it("routes X, Escape and backdrop through the dirty close prompt", async () => {
    const fake = fakeApi();
    await openFor(fake);
    typeInto("changed\n");

    editorDialog()
      .querySelector<HTMLButtonElement>(".qs-dialog-close")!
      .click();
    expect(document.querySelector(".qs-editor-close-prompt")).not.toBeNull();
    expect(dialogCount()).toBe(2);
    clickChoice("cancel");
    await flush();
    expect(dialogCount()).toBe(1);

    editorDialog().dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(document.querySelector(".qs-editor-close-prompt")).not.toBeNull();
    clickChoice("cancel");
    await flush();

    editorDialog()
      .closest(".qs-dialog-layer")!
      .querySelector<HTMLElement>(".qs-dialog-backdrop")!
      .click();
    expect(document.querySelector(".qs-editor-close-prompt")).not.toBeNull();
    clickChoice("cancel");
    await flush();
    expect(dialogCount()).toBe(1);
    expect(fake.writeText).not.toHaveBeenCalled();
  });

  it("discards changes when 放弃 is chosen on close", async () => {
    const fake = fakeApi();
    await openFor(fake);
    typeInto("changed\n");

    editorDialog()
      .querySelector<HTMLButtonElement>(".qs-dialog-close")!
      .click();
    clickChoice("discard");
    await flush();

    expect(dialogCount()).toBe(0);
    expect(fake.writeText).not.toHaveBeenCalled();
  });

  it("saves on close without a second save confirmation", async () => {
    const fake = fakeApi();
    await openFor(fake);
    typeInto("changed\n");

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    fake.writeText.mockImplementationOnce(
      async (request: SftpWriteTextRequest) => {
        await gate;
        fake.applyWrite(request);
      },
    );

    editorDialog()
      .querySelector<HTMLButtonElement>(".qs-dialog-close")!
      .click();
    clickChoice("save");
    await flush();

    expect(fake.writeText).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".qs-editor-close-prompt")).toBeNull();
    // While the write is pending only the editor remains; no save confirm.
    expect(dialogCount()).toBe(1);
    expect(document.querySelector(".qs-confirm__message")).toBeNull();

    release();
    await flush();
    expect(dialogCount()).toBe(0);
  });

  it("keeps the editor open when a close-save write fails", async () => {
    const fake = fakeApi();
    await openFor(fake);
    typeInto("changed\n");
    fake.writeText.mockRejectedValueOnce({
      code: "sftp",
      message: "磁盘已满",
    });

    editorDialog()
      .querySelector<HTMLButtonElement>(".qs-dialog-close")!
      .click();
    clickChoice("save");
    await flush();

    expect(dialogCount()).toBe(1);
    expect(editorTextarea().value).toBe("changed\n");
    expect(
      editorDialog().querySelector<HTMLElement>(".qs-editor-error")!.hidden,
    ).toBe(false);
    expect(
      editorDialog().querySelector<HTMLElement>(".qs-editor-error")!.textContent,
    ).toContain("磁盘已满");
  });

  it("asks before saving dirty content and writes the expected request", async () => {
    const fake = fakeApi();
    const { editor } = await openFor(fake);
    typeInto("next\n");

    pressSave();
    await flush();

    expect(dialogCount()).toBe(2);
    expect(document.querySelector(".qs-confirm__message")!.textContent).toContain(
      "保存修改到",
    );
    expect(fake.writeText).not.toHaveBeenCalled();

    confirmTop();
    await flush();

    expect(fake.writeText).toHaveBeenCalledTimes(1);
    expect(fake.writeText.mock.calls[0][0]).toEqual({
      terminalId: "term-1",
      path: "/srv/app.conf",
      content: "next\n",
      encoding: "utf8",
      hadBom: false,
      expectedSha256: "hash-1",
      force: false,
    });
    expect(editor!.state.dirty).toBe(false);
    expect(editor!.state.sha256).toBe("hash-2");
    expect(editor!.state.savedContent).toBe("next\n");
  });

  it("does nothing when saving clean content, including Cmd+S", async () => {
    const fake = fakeApi();
    await openFor(fake);

    pressSave();
    await flush();
    pressSave(true);
    await flush();

    expect(dialogCount()).toBe(1);
    expect(fake.writeText).not.toHaveBeenCalled();
  });

  it("keeps dirty content when the save confirmation is cancelled", async () => {
    const fake = fakeApi();
    const { editor } = await openFor(fake);
    typeInto("next\n");

    pressSave();
    await flush();
    topDialog().querySelector<HTMLButtonElement>(".qs-btn-secondary")!.click();
    await flush();

    expect(fake.writeText).not.toHaveBeenCalled();
    expect(editor!.state.dirty).toBe(true);
    expect(editorTextarea().value).toBe("next\n");
    expect(dialogCount()).toBe(1);
  });

  it("asks before switching encoding with dirty content", async () => {
    const fake = fakeApi();
    const { editor } = await openFor(fake);
    typeInto("changed\n");

    const select = encodingSelect();
    select.value = "gbk";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();

    expect(dialogCount()).toBe(2);
    expect(document.querySelector(".qs-confirm__message")!.textContent).toContain(
      "放弃",
    );
    topDialog().querySelector<HTMLButtonElement>(".qs-btn-secondary")!.click();
    await flush();

    expect(select.value).toBe("utf8");
    expect(editor!.state.dirty).toBe(true);
    expect(fake.readText).toHaveBeenCalledTimes(1);

    select.value = "gbk";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();
    topDialog().querySelector<HTMLButtonElement>(".qs-btn-danger")!.click();
    await flush();

    expect(editor!.state.encoding).toBe("gbk");
    expect(editor!.state.dirty).toBe(false);
    expect(editorTextarea().value).toBe("hello\n");
    expect(select.value).toBe("gbk");
    expect(fake.readText).toHaveBeenCalledTimes(2);
  });

  it("reloads without a prompt when switching a clean file and saves as GBK", async () => {
    const fake = fakeApi();
    const { editor } = await openFor(fake);

    const select = encodingSelect();
    select.value = "gbk";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();

    expect(dialogCount()).toBe(1);
    expect(editor!.state.encoding).toBe("gbk");
    expect(fake.readText).toHaveBeenCalledTimes(2);

    typeInto("中文内容\n");
    pressSave();
    await flush();
    confirmTop();
    await flush();

    expect(fake.writeText.mock.calls[0][0]).toMatchObject({
      content: "中文内容\n",
      encoding: "gbk",
    });
    expect(editor!.state.dirty).toBe(false);
  });

  it("reloads the remote file after a save conflict", async () => {
    const fake = fakeApi();
    const { editor } = await openFor(fake);
    typeInto("mine\n");
    fake.writeText.mockRejectedValueOnce({
      code: "sftp_conflict",
      message: "文件已变化",
    });

    pressSave();
    await flush();
    confirmTop();
    await flush();

    expect(document.querySelector(".qs-editor-conflict")).not.toBeNull();
    fake.setCurrent(
      textFile({ content: "remote\n", sha256: "remote-hash" }),
    );
    clickChoice("reload");
    await flush();

    expect(fake.writeText).toHaveBeenCalledTimes(1);
    expect(editorTextarea().value).toBe("remote\n");
    expect(editor!.state.savedContent).toBe("remote\n");
    expect(editor!.state.sha256).toBe("remote-hash");
    expect(editor!.state.dirty).toBe(false);
    expect(dialogCount()).toBe(1);
  });

  it("locks the editor while a conflict reload is in flight", async () => {
    const fake = fakeApi();
    const { editor } = await openFor(fake);
    typeInto("mine\n");
    fake.writeText.mockRejectedValueOnce({
      code: "sftp_conflict",
      message: "文件已变化",
    });

    pressSave();
    await flush();
    confirmTop();
    await flush();
    expect(document.querySelector(".qs-editor-conflict")).not.toBeNull();

    const remote = textFile({ content: "remote\n", sha256: "remote-hash" });
    let releaseRead!: () => void;
    const readGate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    fake.readText.mockImplementationOnce(async () => {
      await readGate;
      return { ...remote };
    });

    clickChoice("reload");
    await flush();

    expect(editorTextarea().readOnly).toBe(true);
    expect(encodingSelect().disabled).toBe(true);
    pressSave();
    await flush();
    expect(dialogCount()).toBe(1);
    editorDialog()
      .querySelector<HTMLButtonElement>(".qs-dialog-close")!
      .click();
    expect(dialogCount()).toBe(1);

    releaseRead();
    await flush();

    expect(editorTextarea().value).toBe("remote\n");
    expect(editorTextarea().readOnly).toBe(false);
    expect(encodingSelect().disabled).toBe(false);
    expect(editor!.state.sha256).toBe("remote-hash");
    expect(editor!.state.dirty).toBe(false);
  });

  it("overwrites with force only after a second confirmation", async () => {
    const fake = fakeApi();
    const { editor } = await openFor(fake);
    typeInto("mine\n");
    fake.writeText.mockRejectedValueOnce({
      code: "sftp_conflict",
      message: "文件已变化",
    });

    pressSave();
    await flush();
    confirmTop();
    await flush();
    clickChoice("overwrite");
    await flush();

    expect(fake.writeText).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".qs-confirm__message")!.textContent).toContain(
      "覆盖",
    );

    topDialog().querySelector<HTMLButtonElement>(".qs-btn-danger")!.click();
    await flush();

    expect(fake.writeText).toHaveBeenCalledTimes(2);
    expect(fake.writeText.mock.calls[1][0]).toMatchObject({
      content: "mine\n",
      force: true,
    });
    expect(editor!.state.dirty).toBe(false);
    expect(dialogCount()).toBe(1);
  });

  it("keeps the editor state when the conflict prompt is cancelled", async () => {
    const fake = fakeApi();
    const { editor } = await openFor(fake);
    typeInto("mine\n");
    fake.writeText.mockRejectedValueOnce({
      code: "sftp_conflict",
      message: "文件已变化",
    });

    pressSave();
    await flush();
    confirmTop();
    await flush();
    clickChoice("cancel");
    await flush();

    expect(fake.writeText).toHaveBeenCalledTimes(1);
    expect(dialogCount()).toBe(1);
    expect(editorTextarea().value).toBe("mine\n");
    expect(editor!.state.dirty).toBe(true);
  });

  it("shows save failures inline and keeps content intact", async () => {
    const fake = fakeApi();
    const { editor } = await openFor(fake);
    typeInto("mine\n");
    fake.writeText.mockRejectedValueOnce({
      code: "sftp",
      message: "磁盘已满",
    });

    pressSave();
    await flush();
    confirmTop();
    await flush();

    const error = editorDialog().querySelector<HTMLElement>(".qs-editor-error")!;
    expect(error.hidden).toBe(false);
    expect(error.textContent).toContain("磁盘已满");
    expect(dialogCount()).toBe(1);
    expect(editorTextarea().value).toBe("mine\n");
    expect(editor!.state.dirty).toBe(true);
  });

  it("ignores repeated Ctrl+S while a save is in flight", async () => {
    const fake = fakeApi();
    const { editor } = await openFor(fake);
    typeInto("next\n");

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    fake.writeText.mockImplementationOnce(
      async (request: SftpWriteTextRequest) => {
        await gate;
        fake.applyWrite(request);
      },
    );

    pressSave();
    await flush();
    confirmTop();
    await flush();
    expect(fake.writeText).toHaveBeenCalledTimes(1);

    pressSave();
    await flush();
    expect(fake.writeText).toHaveBeenCalledTimes(1);

    release();
    await flush();
    expect(editor!.state.dirty).toBe(false);
  });

  it("uses the current terminal id at save and reload time after reconnect", async () => {
    const fake = fakeApi();
    let terminalId: string | null = "term-1";
    const { editor } = await openFor(fake, () => terminalId);
    expect(fake.readText.mock.calls[0][0]).toBe("term-1");

    terminalId = "term-2";
    typeInto("next\n");
    pressSave();
    await flush();
    confirmTop();
    await flush();

    expect(fake.writeText.mock.calls[0][0].terminalId).toBe("term-2");
    expect(
      fake.readText.mock.calls[fake.readText.mock.calls.length - 1][0],
    ).toBe("term-2");
    expect(editor!.state.dirty).toBe(false);
  });

  it("reports a disconnected terminal and does not open a modal", async () => {
    const onError = vi.fn();
    const fake = fakeApi();
    const editor = await openEditor({
      api: fake.api,
      terminalId: () => null,
      path: "/srv/app.conf",
      onError,
    });

    expect(editor).toBeNull();
    expect(dialogCount()).toBe(0);
    expect(onError).toHaveBeenCalledWith(expect.stringContaining("连接"));
  });

  it.each([
    ["sftp_too_large", "2 MB"],
    ["sftp_binary", "二进制"],
    ["sftp_encoding", "编码"],
  ])(
    "reports %s and does not open the editor",
    async (code, expectedMessage) => {
      const fake = fakeApi();
      fake.readText.mockRejectedValueOnce({ code, message: "backend detail" });
      const { editor, onError } = await openFor(fake);

      expect(editor).toBeNull();
      expect(dialogCount()).toBe(0);
      expect(onError).toHaveBeenCalledWith(
        expect.stringContaining(expectedMessage),
      );
    },
  );

  it("opens a new empty file with empty content and no BOM", async () => {
    const fake = fakeApi(
      textFile({ content: "", size: 0, sha256: "empty-hash" }),
    );
    const { editor } = await openFor(fake);

    expect(editorTextarea().value).toBe("");
    expect(editor!.state.hadBom).toBe(false);
    expect(editor!.state.dirty).toBe(false);

    typeInto("echo hi\n");
    pressSave();
    await flush();
    confirmTop();
    await flush();

    expect(fake.writeText.mock.calls[0][0]).toMatchObject({
      content: "echo hi\n",
      hadBom: false,
      expectedSha256: "empty-hash",
    });
  });
});
