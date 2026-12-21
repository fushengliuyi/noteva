export interface ImageSizeToken {
  width: string;
  height: string | null;
}

export interface SplitImageAlt {
  alt: string;
  width: string | null;
  height: string | null;
  hasSize: boolean;
}

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|svg|bmp|avif|ico)$/i;
const DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/;
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;

function clampPositivePixels(raw: string): string | null {
  if (!/^\d{1,4}$/.test(raw)) return null;
  const value = Number(raw);
  return value > 0 && value <= 4096 ? String(value) : null;
}

/** Normalize an image width: 1–99% or 1–4096 px. 100% is the default (null). */
export function normalizeImageWidth(raw: unknown): string | null {
  const value = String(raw ?? "").trim();
  const percent = /^(\d{1,3})%$/.exec(value);
  if (percent) {
    const n = Number(percent[1]);
    return n > 0 && n < 100 ? `${n}%` : null;
  }
  return clampPositivePixels(value);
}

/** Normalize an image height in pixels (1–4096). */
export function normalizeImageHeight(raw: unknown): string | null {
  return clampPositivePixels(String(raw ?? "").trim());
}

export function isPercentWidth(width: string | null): boolean {
  return Boolean(width && /^\d{1,3}%$/.test(width));
}

export function isPixelWidth(width: string | null): boolean {
  return Boolean(width && /^\d{1,4}$/.test(width));
}

/** Parse Obsidian's `width` / `widthxheight` suffix. */
export function parseImageSizeToken(raw: string): ImageSizeToken | null {
  const match = /^(\d{1,4})(?:x(\d{1,4}))?$/i.exec(raw.trim());
  if (!match) return null;
  const width = clampPositivePixels(match[1]);
  if (!width) return null;
  const height = match[2] ? clampPositivePixels(match[2]) : null;
  if (match[2] && !height) return null;
  return { width, height };
}

/**
 * Split an Obsidian image alt suffix: `alt|300` and `alt|300x200` keep the
 * clean alt text and expose pixel width/height. Non-numeric suffixes stay alt.
 */
export function splitImageAltSize(alt: string): SplitImageAlt {
  const pipe = alt.lastIndexOf("|");
  if (pipe >= 0) {
    const size = parseImageSizeToken(alt.slice(pipe + 1));
    if (size) {
      return {
        alt: alt.slice(0, pipe),
        width: size.width,
        height: size.height,
        hasSize: true,
      };
    }
  }
  return { alt, width: null, height: null, hasSize: false };
}

/** Dimensions stored in a raw `<img>` source, normalized the same way. */
export function rawImageDimensions(rawSource: string): {
  width: string | null;
  height: string | null;
} {
  const widthMatch = /\bwidth\s*=\s*["']?([^"'\s>]+)/i.exec(rawSource);
  const heightMatch = /\bheight\s*=\s*["']?([^"'\s>]+)/i.exec(rawSource);
  return {
    width: widthMatch ? normalizeImageWidth(widthMatch[1]) : null,
    height: heightMatch ? normalizeImageHeight(heightMatch[1]) : null,
  };
}

export function formatImageWidthCss(width: string): string {
  return isPercentWidth(width) ? width : `${width}px`;
}

export function isImageEmbedTarget(raw: string): boolean {
  const withoutSuffix = raw.trim().replace(/[?#].*$/, "");
  return IMAGE_EXT_RE.test(withoutSuffix);
}

export function imageAltFromSrc(raw: string): string {
  const withoutSuffix = raw.trim().replace(/[?#].*$/, "").replace(/\\/g, "/");
  return withoutSuffix.split("/").pop() || raw.trim();
}

/**
 * True for local filesystem references (relative paths plus legacy Windows
 * drive, `file:///` and UNC paths). Remote/data/blob/asset URLs are false.
 */
export function isLocalImageSrc(raw: string): boolean {
  const src = raw.trim();
  if (!src) return false;
  if (/^file:\/\//i.test(src)) return true;
  if (DRIVE_PATH_RE.test(src)) return true;
  if (src.startsWith("//") || src.startsWith("/") || src.startsWith("\\")) {
    return true;
  }
  return !SCHEME_RE.test(src);
}

function percentDecode(input: string): string {
  try {
    return decodeURIComponent(input);
  } catch {
    return input;
  }
}

function isAbsolutePath(path: string): boolean {
  return (
    path.startsWith("/") ||
    path.startsWith("//") ||
    /^[A-Za-z]:\//.test(path)
  );
}

function normalizeAbsolutePath(input: string): string | null {
  let prefix = "";
  let rest = input;
  if (rest.startsWith("//")) {
    prefix = "//";
    rest = rest.slice(2);
  } else if (/^[A-Za-z]:\//.test(rest)) {
    prefix = rest.slice(0, 2);
    rest = rest.slice(3);
  } else if (rest.startsWith("/")) {
    prefix = "/";
    rest = rest.slice(1);
  }

  const parts: string[] = [];
  for (const part of rest.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) return null;
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  if (prefix === "//") return `//${parts.join("/")}`;
  if (prefix === "/") return `/${parts.join("/")}`;
  if (prefix) return `${prefix}/${parts.join("/")}`;
  return parts.join("/");
}

function parentDirOfPath(docPath: string): string {
  const normalized = docPath.replace(/\\/g, "/");
  const index = normalized.lastIndexOf("/");
  return index < 0 ? "" : normalized.slice(0, index);
}

/**
 * Resolve an image reference against the document that contains it.
 * - `\` becomes `/`, `file:///` is stripped, and `%20` escapes are decoded.
 * - `?query` / `#hash` are dropped for lookup only.
 * - `.` / `..` are normalized; relative paths resolve against the document.
 * Returns null for remote schemes, empty paths, or paths climbing above root.
 */
export function resolveImagePath(
  docPath: string,
  src: string,
): string | null {
  let raw = src.trim();
  if (!raw) return null;

  if (/^file:\/\//i.test(raw)) {
    raw = raw.replace(/^file:\/\/(?:localhost)?/i, "");
  } else if (!DRIVE_PATH_RE.test(raw) && SCHEME_RE.test(raw)) {
    return null;
  } else if (raw.startsWith("//")) {
    // Both `//server/share/x` and protocol-relative URLs are passed through
    // as absolute; the Rust allow-list decides whether they may be read.
  }

  raw = raw.replace(/\\/g, "/");
  const suffix = raw.search(/[?#]/);
  if (suffix >= 0) raw = raw.slice(0, suffix);
  if (!raw) return null;
  raw = percentDecode(raw);
  if (raw.includes("\0")) return null;

  // `file:///C:/...` becomes `/C:/...` after stripping `file://`.
  if (/^\/[A-Za-z]:\//.test(raw)) raw = raw.slice(1);

  if (isAbsolutePath(raw)) {
    return normalizeAbsolutePath(raw);
  }

  if (!docPath.trim()) return null;
  const dir = parentDirOfPath(docPath);
  if (!dir) return null;
  return normalizeAbsolutePath(`${dir}/${raw}`);
}
