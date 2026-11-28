/**
 * Prints the User Timing marks/measures of a running app.
 *
 * Start the app with WebView2 remote debugging first, e.g.:
 *   $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="--remote-debugging-port=9223"
 *   .\target\release\quickshell.exe
 *
 * Usage:
 *   node tools/perf/marks.mjs [--port 9223]
 *
 * `qs:sftp:first-render` is recorded once per SFTP panel open; open a remote
 * directory in the app before running this script.
 */

import process from "node:process";
import { DEFAULT_CDP_PORT, connect, numericOption } from "./cdp.mjs";

const argv = process.argv.slice(2);
const port = Math.floor(numericOption(argv, "port", DEFAULT_CDP_PORT));

const MEASURES_EXPRESSION = `performance.getEntriesByType("measure").map((entry) => ({
  name: entry.name,
  startTime: Math.round(entry.startTime * 10) / 10,
  duration: Math.round(entry.duration * 10) / 10,
}))`;

const MARKS_EXPRESSION = `performance.getEntriesByType("mark").map((entry) => ({
  name: entry.name,
  startTime: Math.round(entry.startTime * 10) / 10,
}))`;

const client = await connect(port);
try {
  const [measures, marks] = await Promise.all([
    client.evaluate(MEASURES_EXPRESSION),
    client.evaluate(MARKS_EXPRESSION),
  ]);
  console.log(JSON.stringify({ marks, measures }, null, 2));
} finally {
  await client.close();
}
