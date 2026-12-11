// Rewrites GitHub API asset URLs in a Tauri updater manifest (latest.json)
// to direct release download URLs. tauri-action points platform URLs at
// https://api.github.com/repos/.../releases/assets/<id>, which requires auth
// or burns the 60 req/h unauthenticated quota; the in-app updater then fails
// with "403 Forbidden". The direct URL is what manual releases used and works
// without a token. Signatures are over the installer bytes, not the URL, so
// they stay valid.
import { readFileSync, writeFileSync } from "node:fs";

const [file, tag, version] = process.argv.slice(2);
if (!file || !tag || !version) {
  console.error("usage: node fix-updater-manifest.mjs <latest.json> <tag> <version>");
  process.exit(1);
}

const repo = process.env.GITHUB_REPOSITORY ?? "fushengliuyi/noteva";
const installer = `Noteva_${version}_x64-setup.exe`;
const direct = `https://github.com/${repo}/releases/download/${tag}/${installer}`;

const manifest = JSON.parse(readFileSync(file, "utf8"));
let changed = 0;
for (const platform of Object.values(manifest.platforms ?? {})) {
  if (
    typeof platform.url === "string" &&
    platform.url.startsWith("https://api.github.com/")
  ) {
    platform.url = direct;
    changed += 1;
  }
}
writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`latest.json: rewrote ${changed} asset URL(s) to ${direct}`);