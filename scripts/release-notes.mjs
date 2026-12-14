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

const [command, versionArg] = process.argv.slice(2);
const version = (versionArg ?? packageVersion()).replace(/^v/, "");
if (!/^\d+\.\d+\.\d+$/.test(version)) {
  fail(`版本号无效：${version || "(空)"}`);
}

switch (command) {
  case "check":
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
