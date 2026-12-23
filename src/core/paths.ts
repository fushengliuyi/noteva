import { extensionOf } from "./fileKind";

export function joinFolderPath(folderPath: string, relPath: string): string {
  const base = folderPath.replace(/[\\/]+$/, "");
  if (!relPath) return base;
  return `${base}/${relPath.replace(/\\/g, "/")}`;
}

export function parentDirOf(relPath: string): string {
  const normalized = relPath.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  return idx < 0 ? "" : normalized.slice(0, idx);
}

/**
 * Normalized document identity for comment sidecars. Mirrors the Rust
 * `comment_doc_key`: separators become `/`, the Windows verbatim prefix is
 * removed (UNC verbatim collapses to `//`), trailing slashes are dropped and
 * the result is lowercased.
 */
export function docPathKey(path: string): string {
  let normalized = path.replace(/\\/g, "/");
  if (/^\/\/\?\/unc\//i.test(normalized)) {
    normalized = "//" + normalized.slice(8);
  } else if (normalized.startsWith("//?/")) {
    normalized = normalized.slice(4);
  }
  return normalized.replace(/\/+$/, "").toLowerCase();
}

export function compactPath(fullPath: string): string {
  const normalized = fullPath.replace(/\\/g, "/");
  if (normalized.length <= 38) return normalized;
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length <= 3) return normalized;
  return `${parts[0]}/…/${parts.slice(-3).join("/")}`;
}

const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const ABSOLUTE_LOCAL_RE = /^([a-zA-Z]:[\\/]|[\\/])/;
const MARKDOWN_LINK_EXTS = new Set(["md", "markdown"]);

/** Path part of a link, without its `#anchor` or `?query` suffix. */
function linkPathPart(href: string): string {
  let raw = href.trim();
  const hash = raw.indexOf("#");
  if (hash >= 0) raw = raw.slice(0, hash);
  const query = raw.indexOf("?");
  if (query >= 0) raw = raw.slice(0, query);
  return raw;
}

/**
 * True when `href` is a relative link to another Markdown document, e.g.
 * `./other.md` or `docs/spec.md#intro`. Absolute paths, `http(s):`,
 * `mailto:`, bare `#anchor` links and non-Markdown targets all return false:
 * only relative Markdown links are Ctrl+click jump targets.
 */
export function isRelativeMarkdownLink(href: string): boolean {
  const path = linkPathPart(href);
  if (!path) return false;
  if (URL_SCHEME_RE.test(path) || ABSOLUTE_LOCAL_RE.test(path)) return false;
  return MARKDOWN_LINK_EXTS.has(extensionOf(path));
}

/**
 * Resolve a relative Markdown link against the document that contains it.
 * Returns a forward-slash absolute path, or null when the link is absolute,
 * unsupported (UNC roots) or climbs above the drive root.
 */
export function resolveDocumentLink(
  docPath: string,
  href: string,
): string | null {
  const path = linkPathPart(href);
  if (!path || URL_SCHEME_RE.test(path) || ABSOLUTE_LOCAL_RE.test(path)) {
    return null;
  }
  let decoded = path.replace(/\\/g, "/");
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    // Keep malformed percent sequences literal instead of failing the jump.
  }

  const base = parentDirOf(docPath);
  if (base.startsWith("//")) return null; // UNC roots are not resolved here
  const combined = base.split("/").filter((part) => part.length > 0);

  for (const part of decoded.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (combined.length <= 1) return null; // never climb above `C:`
      combined.pop();
      continue;
    }
    combined.push(part);
  }
  return combined.length > 0 ? combined.join("/") : null;
}
