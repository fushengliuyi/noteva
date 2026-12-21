#!/usr/bin/env node
/**
 * Release gate: the four version sources must agree before a build can ship.
 *
 * Usage:
 *   node scripts/check-versions.mjs
 *
 * Exits 1 with a clear message when package.json, src-tauri/tauri.conf.json,
 * src-tauri/Cargo.toml or src-tauri/Cargo.lock disagree.
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function fail(message) {
  console.error(`✗ ${message}`);
  process.exit(1);
}

function read(relativePath) {
  return readFileSync(join(root, relativePath), "utf8").replace(/\r\n/g, "\n");
}

function jsonVersion(relativePath) {
  try {
    return String(JSON.parse(read(relativePath)).version ?? "").trim() || undefined;
  } catch {
    return undefined;
  }
}

const pkg = jsonVersion("package.json");
if (!pkg || !/^\d+\.\d+\.\d+$/.test(pkg)) {
  fail(`package.json 的版本号无效：${pkg ?? "(空)"}`);
}

const cargoToml = /^version\s*=\s*"([^"]+)"/m.exec(
  read("src-tauri/Cargo.toml"),
);
const cargoLock =
  /\[\[package\]\]\nname = "noteva"\nversion = "([^"]+)"/.exec(
    read("src-tauri/Cargo.lock"),
  );

const sources = [
  ["package.json", pkg],
  ["src-tauri/tauri.conf.json", jsonVersion("src-tauri/tauri.conf.json")],
  ["src-tauri/Cargo.toml", cargoToml?.[1]],
  ["src-tauri/Cargo.lock", cargoLock?.[1]],
];

const mismatched = sources.filter(([, value]) => value !== pkg);
if (mismatched.length > 0) {
  const details = mismatched
    .map(([file, value]) => `${file}=${value ?? "（未找到）"}`)
    .join("，");
  fail(`版本号不一致（package.json 为 ${pkg}）：${details}`);
}

console.log(`✓ 四处版本号一致：${pkg}`);
