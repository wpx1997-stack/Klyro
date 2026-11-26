import { afterEach, describe, expect, it, vi } from "vitest";
import { TransferPopover } from "../sftp/transfer-popover";
import { TransferStore, type TransferApi } from "../sftp/transfer-store";
import type { SnippetApi } from "./snippet-store";
import { SnippetStore } from "./snippet-store";
import { SnippetPopover } from "./snippet-popover";
import { openTransfersPanel } from "./popover-switch";

afterEach(() => document.body.replaceChildren());

describe("openTransfersPanel", () => {
  it("closes the snippet popover before opening transfers", () => {
    const snippetPopover = new SnippetPopover({
      store: new SnippetStore({} as SnippetApi),
      actions: { insert: vi.fn(), run: vi.fn() },
    });
    const transferPopover = new TransferPopover({
      storeForTab: () => new TransferStore({} as TransferApi),
      tabs: {
        activeTabId: () => "t1",
        titleFor: () => "生产",
        subscribe: () => () => {},
      },
    });
    document.body.append(
      snippetPopover.button,
      snippetPopover.element,
      transferPopover.button,
      transferPopover.element,
    );

    snippetPopover.open();
    expect(snippetPopover.element.hidden).toBe(false);

    openTransfersPanel(snippetPopover, transferPopover);

    expect(snippetPopover.element.hidden).toBe(true);
    expect(transferPopover.element.hidden).toBe(false);

    snippetPopover.dispose();
    transferPopover.dispose();
  });
});
