#!/usr/bin/env node
/**
 * Release notes live in CHANGELOG.md. The release workflow runs `check`
 * before building and feeds `extract` into the GitHub Release body (which
 * also becomes the updater manifest's `notes`), so a version cannot ship
 * without itemized notes.
 *
 * Usage:
 *   node scripts/release-notes.mjs check [version]
 *   node scripts/release-notes.mjs extract [version]
 *
 * `version` defaults to package.json's version. Exits 1 with a clear message
 * when the section is missing or has no bullet items.
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const changelogPath = join(root, "CHANGELOG.md");

function fail(message) {
  console.error(`✗ ${message}`);
  process.exit(1);
}

function packageVersion() {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  return String(pkg.version ?? "").trim();
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function readSection(version) {
  let text;
  try {
    text = readFileSync(changelogPath, "utf8");
  } catch {
    fail("找不到 CHANGELOG.md，请在仓库根目录记录本版本的更新说明。");
  }
  const lines = text.split(/\r?\n/);
  const heading = new RegExp(
    `^##\\s+\\[?v?${escapeRegExp(version)}\\]?(?:\\s|$)`,
  );
  let start = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (heading.test(lines[i].trim())) {
      start = i;
      break;
    }
  }
  if (start < 0) {
    fail(
      `CHANGELOG.md 中没有 ${version} 的小节（标题应为 "## [${version}] - YYYY-MM-DD"）。`,
    );
  }
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^##\s+/.test(lines[i])) {
      end = i;
      break;
    }
  }
  const bodyLines = lines.slice(start + 1, end);
  const body = bodyLines.join("\n").trim();
  const bullets = bodyLines.filter((line) => /^\s*[-*]\s+\S/.test(line));
  if (!body || bullets.length === 0) {
    fail(
      `CHANGELOG.md 的 ${version} 小节是空的，请至少逐条写一条用户可见的变化。`,
    );
  }
  return body;
}

function compareVersions(left, right) {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** Every released heading must be well-formed, unique and newest-first. */
function validateHistory() {
  let text;
  try {
    text = readFileSync(changelogPath, "utf8");
  } catch {
    fail("找不到 CHANGELOG.md，请在仓库根目录记录本版本的更新说明。");
  }
  const versions = [];
  const seen = new Set();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!/^##\s+/.test(line)) continue;
    if (/^##\s+\[Unreleased\]\s*$/.test(line)) continue;
    const match =
      /^##\s+\[(\d+\.\d+\.\d+)\]\s+-\s+(\d{4}-\d{2}-\d{2})$/.exec(line);
    if (!match) {
      fail(
        `CHANGELOG.md 的版本标题格式无效："${line}"（应为 "## [x.y.z] - YYYY-MM-DD"）。`,
      );
    }
    const [, entryVersion, date] = match;
    if (seen.has(entryVersion)) {
      fail(`CHANGELOG.md 中 ${entryVersion} 的小节重复出现。`);
    }
    const parsed = new Date(`${date}T00:00:00Z`);
    if (
      Number.isNaN(parsed.getTime()) ||
      parsed.toISOString().slice(0, 10) !== date
    ) {
      fail(`CHANGELOG.md 中 ${entryVersion} 的日期无效：${date}`);
    }
    seen.add(entryVersion);
    versions.push(entryVersion);
  }
  for (let i = 1; i < versions.length; i += 1) {
    if (compareVersions(versions[i - 1], versions[i]) <= 0) {
      fail(
        `CHANGELOG.md 的版本小节需按版本号从新到旧排列：${versions[i - 1]} 排在 ${versions[i]} 之前。`,
      );
    }
  }
}

const [command, versionArg] = process.argv.slice(2);
const version = (versionArg ?? packageVersion()).replace(/^v/, "");
if (!/^\d+\.\d+\.\d+$/.test(version)) {
  fail(`版本号无效：${version || "(空)"}`);
}

switch (command) {
  case "check":
    validateHistory();
    readSection(version);
    console.log(`✓ CHANGELOG.md 已包含 ${version} 的更新说明`);
    break;
  case "extract":
    process.stdout.write(`${readSection(version)}\n`);
    break;
  default:
    console.error(
      "用法：node scripts/release-notes.mjs <check|extract> [version]",
    );
    process.exit(2);
}
