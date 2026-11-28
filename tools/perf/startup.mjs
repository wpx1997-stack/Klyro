/**
 * Measures end-to-end startup of a release build.
 *
 * Launches the executable with WebView2 remote debugging enabled (only for the
 * duration of the run), waits for the page, then reads the `qs:boot:interactive`
 * mark. The reported value is wall-clock from just before `spawn` until the
 * page reports the mark, so it includes process start, WebView2 boot and the
 * first interactive render.
 *
 * Usage:
 *   node tools/perf/startup.mjs <exe> [--runs 5] [--port 9223] [--timeout 45]
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";
import {
  DEFAULT_CDP_PORT,
  connect,
  numericOption,
  positionalArgs,
} from "./cdp.mjs";

const BOOT_MARK = "qs:boot:interactive";
const BOOT_EXPRESSION = `(() => {
  const entry = performance.getEntriesByName("${BOOT_MARK}")[0];
  return entry ? performance.timeOrigin + entry.startTime : null;
})()`;

const argv = process.argv.slice(2);
const positional = positionalArgs(argv);
const exe = positional[0] ? resolve(positional[0]) : null;
const runs = Math.max(1, Math.floor(numericOption(argv, "runs", 5)));
const port = Math.floor(numericOption(argv, "port", DEFAULT_CDP_PORT));
const bootTimeoutMs = numericOption(argv, "timeout", 45) * 1000;

if (!exe || !existsSync(exe)) {
  console.error(
    "usage: node tools/perf/startup.mjs <exe> [--runs 5] [--port 9223] [--timeout 45]",
  );
  if (exe) {
    console.error(`executable not found: ${exe}`);
  }
  process.exit(2);
}

/** Waits for the child to exit, giving up after `timeoutMs`. */
function waitForExit(child, timeoutMs = 10_000) {
  return new Promise((resolve) => {
    if (child.exitCode !== null) {
      resolve(true);
      return;
    }
    const timer = setTimeout(() => {
      child.removeListener("exit", onExit);
      resolve(false);
    }, timeoutMs);
    function onExit() {
      clearTimeout(timer);
      resolve(true);
    }
    child.once("exit", onExit);
  });
}

async function stopProcess(child) {
  if (child.exitCode !== null) {
    return;
  }
  if (process.platform === "win32") {
    // The app spawns WebView2 children; kill the whole tree.
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
    });
  } else {
    child.kill("SIGTERM");
  }
  await waitForExit(child);
}

/** Reads the boot mark, polling until the page has executed main.ts. */
async function readBootMark(client, deadline) {
  while (Date.now() < deadline) {
    const value = await client.evaluate(BOOT_EXPRESSION);
    if (typeof value === "number" && value > 0) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return null;
}

async function runOnce() {
  const startedAt = Date.now();
  const child = spawn(exe, [], {
    env: {
      ...process.env,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
    },
    stdio: "ignore",
    windowsHide: false,
  });

  let client = null;
  try {
    client = await connect(port, {
      timeoutMs: Math.max(1000, bootTimeoutMs - (Date.now() - startedAt)),
    });
    const markedAt = await readBootMark(
      client,
      startedAt + bootTimeoutMs,
    );
    if (markedAt === null) {
      throw new Error(`mark ${BOOT_MARK} not found within ${bootTimeoutMs}ms`);
    }
    return markedAt - startedAt;
  } finally {
    if (client) {
      await client.close();
    }
    await stopProcess(child);
    // Give Windows a moment to release the debugging port before the next run.
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

const samples = [];
const failures = [];
for (let index = 0; index < runs; index += 1) {
  try {
    const elapsed = await runOnce();
    samples.push(Math.round(elapsed * 10) / 10);
    console.error(`run ${index + 1}/${runs}: ${samples.at(-1)} ms`);
  } catch (error) {
    failures.push(error.message);
    console.error(`run ${index + 1}/${runs} failed: ${error.message}`);
  }
}

if (samples.length === 0) {
  console.error("all startup runs failed");
  process.exit(1);
}

const report = {
  exe,
  port,
  runs,
  completedRuns: samples.length,
  startupMs: samples,
  medianMs: Math.round(median(samples) * 10) / 10,
  minMs: Math.min(...samples),
  maxMs: Math.max(...samples),
  failures,
};
console.log(JSON.stringify(report, null, 2));
