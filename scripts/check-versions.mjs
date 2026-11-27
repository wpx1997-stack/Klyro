// Fails when the shipped version is inconsistent across the three manifests.
// `src-tauri/tauri.conf.json` is the single source of truth used by the
// installers; package.json and the Cargo crate must match it.
import { readFileSync } from "node:fs";

const packageJson = JSON.parse(readFileSync("package.json", "utf8"));
const tauri = JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf8"));
const cargo = readFileSync("src-tauri/Cargo.toml", "utf8");
const cargoVersion = cargo.match(/^version = "([^"]+)"/m)?.[1];

const expected = tauri.version;
const versions = {
  "package.json": packageJson.version,
  "src-tauri/tauri.conf.json": tauri.version,
  "src-tauri/Cargo.toml": cargoVersion,
};

if (!expected) {
  console.error("src-tauri/tauri.conf.json has no version");
  process.exit(1);
}

const mismatched = Object.entries(versions).filter(([, version]) => version !== expected);
if (mismatched.length > 0) {
  console.error(`Version mismatch (expected ${expected}):`, versions);
  process.exit(1);
}

console.log(`versions ok: ${expected}`);
