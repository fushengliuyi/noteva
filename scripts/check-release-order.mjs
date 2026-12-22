#!/usr/bin/env node
/**
 * Release gate: versions must ship in a single continuous sequence and every
 * published release must have exactly one CHANGELOG section (and vice versa).
 *
 * Rules:
 *   - The next version after v0.y.z is either v0.y.(z+1) (fix release) or
 *     v0.(y+1).0 (feature batch). 0.y.0 is the only accepted jump after
 *     v0.(y-1).0. Major bumps must land on vX.0.0.
 *   - Skipping numbers is rejected.
 *   - CHANGELOG released sections, git tags and GitHub Releases stay 1:1.
 *     Locally, the version currently being prepared may be in CHANGELOG.md
 *     before its tag exists; every other version must be tagged and tagged
 *     versions must have a CHANGELOG section.
 *
 * Usage:
 *   node scripts/check-release-order.mjs [version]
 *
 * `version` defaults to package.json's version. Requires full tag history
 * (`git fetch --tags`, or fetch-depth: 0 in CI).
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const changelogPath = join(root, "CHANGELOG.md");

function fail(message) {
  console.error(`✗ ${message}`);
  process.exit(1);
}

function parseVersion(value) {
  const match = /^(?:v)?(\d+)\.(\d+)\.(\d+)$/.exec(String(value).trim());
  return match ? match.slice(1).map(Number) : null;
}

function formatVersion([major, minor, patch]) {
  return `${major}.${minor}.${patch}`;
}

function compareAsc(left, right) {
  for (let i = 0; i < 3; i += 1) {
    const diff = left[i] - right[i];
    if (diff !== 0) return diff;
  }
  return 0;
}

function packageVersion() {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  return String(pkg.version ?? "").trim();
}

function gitTagVersions() {
  let output;
  try {
    output = execFileSync("git", ["tag", "--list", "v*"], {
      cwd: root,
      encoding: "utf8",
    });
  } catch {
    fail("无法读取 git tag 列表，请在仓库根目录运行，并先完整获取 tag（git fetch --tags）。");
  }
  const versions = [];
  for (const raw of output.split(/\r?\n/)) {
    const parsed = parseVersion(raw);
    if (parsed) versions.push({ tag: raw.trim(), version: parsed });
  }
  return versions;
}

function changelogVersions() {
  let text;
  try {
    text = readFileSync(changelogPath, "utf8");
  } catch {
    fail("找不到 CHANGELOG.md。");
  }
  const versions = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (/^##\s+\[Unreleased\]\s*$/.test(line)) continue;
    const match = /^##\s+\[(\d+\.\d+\.\d+)\]\s+-\s+\d{4}-\d{2}-\d{2}$/.exec(line);
    if (match) versions.push(match[1]);
  }
  return versions;
}

/**
 * The only acceptable next version after `prev`: patch+1, or minor+1 with
 * patch reset to 0 (or major+1 with a fully reset lower pair).
 */
function isSequentialNext(prev, current) {
  if (current[0] === prev[0] && current[1] === prev[1] && current[2] === prev[2] + 1) {
    return true;
  }
  if (current[0] === prev[0] && current[1] === prev[1] + 1 && current[2] === 0) {
    return true;
  }
  if (current[0] === prev[0] + 1 && current[1] === 0 && current[2] === 0) {
    return true;
  }
  return false;
}

const version = (process.argv[2] ?? packageVersion()).replace(/^v/, "");
const current = parseVersion(version);
if (!current) fail(`版本号无效：${version || "(空)"}`);
const normalized = formatVersion(current);

const tags = gitTagVersions();
const tagVersions = new Set(tags.map((entry) => formatVersion(entry.version)));

// Tags older than the version being released determine the "previous" release.
const earlier = tags.filter(
  (entry) => formatVersion(entry.version) !== normalized,
);
if (earlier.length > 0) {
  const previous = earlier.reduce((best, entry) =>
    compareAsc(entry.version, best.version) > 0 ? entry : best,
  );
  if (!isSequentialNext(previous.version, current)) {
    const nextPatch = formatVersion([
      previous.version[0],
      previous.version[1],
      previous.version[2] + 1,
    ]);
    const nextMinor = formatVersion([
      previous.version[0],
      previous.version[1] + 1,
      0,
    ]);
    fail(
      `版本号必须连续递增，禁止跳号：上一个已发布版本是 ${previous.tag}，` +
        `下一个只能是 ${nextPatch}（仅修复）或 ${nextMinor}（功能批次），而不是 ${normalized}。`,
    );
  }
  console.log(`✓ 版本顺序连续：${previous.tag} → v${normalized}`);
} else {
  console.log(`✓ 首个版本：v${normalized}`);
}

const documented = new Set(changelogVersions());
const undocumentedTags = [...tagVersions].filter((v) => !documented.has(v));
if (undocumentedTags.length > 0) {
  fail(
    `这些已打 tag 的版本在 CHANGELOG.md 中没有对应小节：${undocumentedTags.map((v) => `v${v}`).join("、")}。`,
  );
}
const untaggedDocs = [...documented].filter(
  (v) => !tagVersions.has(v) && v !== normalized,
);
if (untaggedDocs.length > 0) {
  fail(
    `CHANGELOG.md 记录了未发布且非当前目标的版本：${untaggedDocs.join("、")}。` +
      "未发布的变化请并入下一个版本小节，不要保留中间版本号。",
  );
}
const tagPending = tagVersions.has(normalized) ? "" : `，v${normalized} 待打 tag`;
console.log(
  `✓ CHANGELOG.md 已发布小节与 git tag 一一对应（${tagVersions.size} 个版本${tagPending}）`,
);
