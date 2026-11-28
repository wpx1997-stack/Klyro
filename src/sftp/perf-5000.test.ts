import process from "node:process";
import { describe, expect, it } from "vitest";
import type { RemoteEntry } from "../ipc/types";
import { SftpPanel } from "./panel";

const COUNT = 5000;
/** Opt-in so the normal suite stays fast; run with QS_PERF=1. */
const ENABLED = process.env.QS_PERF === "1";

function makeEntries(suffix = ""): RemoteEntry[] {
  return Array.from({ length: COUNT }, (_, index) => {
    const isDir = index % 10 === 0;
    const name = `${isDir ? "dir" : "file"}-${String(index).padStart(
      4,
      "0",
    )}${isDir ? "" : `.txt${suffix}`}`;
    return {
      name,
      path: `/big/${name}`,
      kind: isDir ? "dir" : "file",
      size: isDir ? 4096 : index * 17,
      modified: 1_700_000_000 + index,
      mode: isDir ? 0o755 : 0o644,
    } as RemoteEntry;
  });
}

async function sample(): Promise<Record<string, number>> {
  const entries = makeEntries();
  const updated = makeEntries("-v2");
  const api = {
    sftpList: async (_terminalId: string, path: string) => {
      if (path === "/big/refresh") {
        return { entries: updated, hiddenNonUtf8: 0 };
      }
      return { entries, hiddenNonUtf8: 0 };
    },
    sftpCanonicalize: async () => "/home/qs",
    sftpClose: async () => undefined,
  };
  const panel = new SftpPanel({ api });
  document.body.append(panel.element);

  const timings: Record<string, number> = {};
  let start = performance.now();
  await panel.open("term-1", "/big");
  timings.initialLoadAndRender = performance.now() - start;
  timings.rows = panel.element.querySelectorAll(".qs-sftp-row").length;

  start = performance.now();
  panel.store.select(entries[3].path);
  timings.selectionUpdate = performance.now() - start;

  start = performance.now();
  panel.store.setFilter("file-4999");
  timings.filterNarrow = performance.now() - start;

  start = performance.now();
  panel.store.setFilter("");
  timings.filterClearFullRender = performance.now() - start;

  start = performance.now();
  panel.store.setEntries(updated);
  timings.fullUpdateRender = performance.now() - start;

  start = performance.now();
  await panel.store.load("/big/refresh");
  timings.reloadAndRender = performance.now() - start;

  document.body.replaceChildren();
  return timings;
}

describe.skipIf(!ENABLED)(
  "sftp 5000-entry jsdom benchmark (QS_PERF=1)",
  () => {
    it("measures render/update timings (jsdom, no paint)", async () => {
      const timings = await sample();
      expect(timings.rows).toBeLessThan(100);
      console.log("sample", JSON.stringify(timings));
    }, 120_000);
  },
);
