import { isImageEmbedTarget, parseImageSizeToken } from "./imagePath";
import { errorCodeOf, formatFileActionError } from "./symlinkPresentation";

export type MarkdownExportScope = "text" | "all";

export interface MarkdownExportAttachment {
  /** Normalized relative source path (decoded, `/`-separated). */
  sourceRef: string;
  /** Collision-free destination name inside the exported sibling `assets/`. */
  fileName: string;
}

export interface MarkdownExportPlan {
  content: string;
  attachments: MarkdownExportAttachment[];
}

export interface MarkdownExportSessionSnapshot {
  content: string;
  path: string | null;
}

export interface MarkdownExportRequest {
  targetPath: string;
  content: string;
  sourceDocPath: string | null;
  attachments: MarkdownExportAttachment[];
}

export interface MarkdownExportTarget {
  path: string;
  existingAssets: string[];
}

export interface MarkdownExportFlowDeps {
  exportCopy: (
    request: MarkdownExportRequest,
  ) => Promise<{ missing: number }>;
  notify: (message: string, type: "success" | "warning" | "error") => void;
  errorText: (err: unknown) => string;
}

interface RefSpan {
  start: number;
  end: number;
  /** Destination was wrapped in `<...>` (spaces may stay literal). */
  angle: boolean;
  /** Obsidian `![[...]]` embed. */
  wiki: boolean;
}

interface ParsedRef {
  path: string;
  suffix: string;
  percentEncoded: boolean;
}

interface SourcePath {
  normalized: string;
  fileName: string;
}

/* ------------------------------------------------------------------------- */
/* Pure path helpers                                                         */
/* ------------------------------------------------------------------------- */

/** Suggested export file name: the current document name with `.md`. */
export function markdownExportFileName(fileName: string): string {
  const trimmed = fileName.trim() || "未命名.md";
  const stem =
    trimmed
      .replace(/\.(md|markdown)$/i, "")
      .replace(/\.[^.]+$/, "") || trimmed;
  return `${stem}.md`;
}

/** Stable Rust error codes for export rejections decided by canonical identity. */
export const EXPORT_SAME_FILE_CODE = "EXPORT_SAME_FILE";
export const EXPORT_CONFLICT_CODE = "EXPORT_CONFLICT";

/**
 * User-facing text for a failed Markdown copy export. Same-file rejection is
 * decided in Rust (including symlink aliases) and must point at 「另存为」
 * instead of offering an overwrite confirmation.
 */
export function markdownExportErrorText(err: unknown): string {
  const code = errorCodeOf(err);
  if (code === EXPORT_SAME_FILE_CODE) {
    return "不能导出到当前文档所在位置，请改用「另存为」";
  }
  if (code === EXPORT_CONFLICT_CODE) {
    return "导出目标中存在同名附件，导出已取消，请重试导出";
  }
  return formatFileActionError("导出失败", err);
}

export function markdownExportToast(result: { missing: number }): {
  message: string;
  type: "success" | "warning";
} {
  if (result.missing > 0) {
    return {
      message: `已导出，${result.missing} 个图片或附件复制失败`,
      type: "warning",
    };
  }
  return { message: "已导出 Markdown", type: "success" };
}

/**
 * Build the IPC request without touching the session object. The current tab
 * keeps its path, content and dirty state; only this detached request is sent.
 */
export function prepareMarkdownExportRequest(
  session: MarkdownExportSessionSnapshot,
  targetPath: string,
  existingAssetNames: string[] = [],
  scope: MarkdownExportScope = "all",
): MarkdownExportRequest {
  const plan = planMarkdownExport(
    session.content,
    existingAssetNames,
    scope,
  );
  return {
    targetPath,
    content: plan.content,
    sourceDocPath: session.path,
    attachments: plan.attachments,
  };
}

/**
 * Finish a Markdown copy export after the save dialog picked `target`.
 * Only the detached request and the filesystem target are touched; the
 * session snapshot is read-only, so the active tab's path, key, dirty flag
 * and undo history stay exactly as they were.
 */
export async function completeMarkdownExport(
  session: MarkdownExportSessionSnapshot,
  target: MarkdownExportTarget,
  scope: MarkdownExportScope,
  deps: MarkdownExportFlowDeps,
): Promise<"exported" | "failed"> {
  const request = prepareMarkdownExportRequest(
    session,
    target.path,
    target.existingAssets,
    scope,
  );
  try {
    const result = await deps.exportCopy(request);
    const toast = markdownExportToast(result);
    deps.notify(toast.message, toast.type);
    return "exported";
  } catch (err) {
    deps.notify(deps.errorText(err), "error");
    return "failed";
  }
}

/**
 * Plan an exported Markdown copy. `text` leaves the Markdown untouched and
 * collects nothing. `all` scans local relative references outside protected
 * regions, assigns collision-free names inside the exported sibling `assets/`
 * folder, and rewrites each reference to `assets/<name>` while preserving
 * query/fragment suffixes and remote/data URLs verbatim.
 */
export function planMarkdownExport(
  markdown: string,
  existingAssetNames: string[] = [],
  scope: MarkdownExportScope = "all",
): MarkdownExportPlan {
  if (scope === "text") {
    return { content: markdown, attachments: [] };
  }

  const spans = scanLocalRefs(markdown);
  const taken = new Set(existingAssetNames.map((name) => name.toLowerCase()));
  const assigned = new Map<string, string>();
  const attachments: MarkdownExportAttachment[] = [];
  const replacements: Array<{ start: number; end: number; replacement: string }> = [];

  for (const span of spans) {
    const raw = markdown.slice(span.start, span.end);
    const parsed = parseRef(raw);
    if (!parsed) continue;
    const source = normalizeSourcePath(parsed.path);
    if (!source) continue;

    let fileName = assigned.get(source.normalized);
    if (!fileName) {
      fileName = uniqueAssetFileName(source.fileName, taken);
      taken.add(fileName.toLowerCase());
      assigned.set(source.normalized, fileName);
      attachments.push({ sourceRef: source.normalized, fileName });
    }

    const encoded = encodeRefPath(
      `assets/${fileName}`,
      parsed.percentEncoded,
      span.angle || span.wiki,
    );
    const replacement = `${encoded}${parsed.suffix}`;
    if (replacement !== raw) {
      replacements.push({
        start: span.start,
        end: span.end,
        replacement,
      });
    }
  }

  let content = markdown;
  for (let index = replacements.length - 1; index >= 0; index -= 1) {
    const { start, end, replacement } = replacements[index];
    content = content.slice(0, start) + replacement + content.slice(end);
  }
  return { content, attachments };
}

function uniqueAssetFileName(baseName: string, taken: Set<string>): string {
  if (!taken.has(baseName.toLowerCase())) return baseName;
  const dot = baseName.lastIndexOf(".");
  const hasExtension = dot > 0;
  const stem = hasExtension ? baseName.slice(0, dot) : baseName;
  const extension = hasExtension ? baseName.slice(dot) : "";
  for (let index = 2; ; index += 1) {
    const candidate = `${stem} (${index})${extension}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

function normalizeSourcePath(path: string): SourcePath | null {
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.length > 0 && parts[parts.length - 1] !== "..") parts.pop();
      else parts.push("..");
    } else {
      parts.push(part);
    }
  }
  if (parts.length === 0) return null;
  const fileName = parts[parts.length - 1];
  if (!fileName || fileName === "." || fileName === "..") return null;
  return { normalized: parts.join("/"), fileName };
}

function hexValue(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 70) return code - 65 + 10;
  if (code >= 97 && code <= 102) return code - 97 + 10;
  return -1;
}

function percentDecode(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const out: number[] = [];
  let index = 0;
  while (index < bytes.length) {
    if (bytes[index] === 37 && index + 2 < bytes.length) {
      const hi = hexValue(bytes[index + 1]);
      const lo = hexValue(bytes[index + 2]);
      if (hi >= 0 && lo >= 0) {
        out.push(hi * 16 + lo);
        index += 3;
        continue;
      }
    }
    out.push(bytes[index]);
    index += 1;
  }
  return new TextDecoder().decode(new Uint8Array(out));
}

function looksPercentEncoded(raw: string): boolean {
  for (let index = 0; index + 2 < raw.length; index += 1) {
    if (
      raw.charCodeAt(index) === 37 &&
      hexValue(raw.charCodeAt(index + 1)) >= 0 &&
      hexValue(raw.charCodeAt(index + 2)) >= 0
    ) {
      return true;
    }
  }
  return false;
}

function parseRef(raw: string): ParsedRef | null {
  let cut = raw.length;
  const question = raw.indexOf("?");
  if (question >= 0 && question < cut) cut = question;
  const hash = raw.indexOf("#");
  if (hash >= 0 && hash < cut) cut = hash;
  const pathRaw = raw.slice(0, cut);
  const suffix = raw.slice(cut);
  if (!pathRaw) return null;
  const decoded = percentDecode(pathRaw).replace(/\\/g, "/").trim();
  if (!decoded) return null;
  if (decoded.startsWith("/")) return null;
  const first = decoded.split("/")[0] ?? "";
  if (first.includes(":")) return null;
  if (/[\u0000-\u001f\u007f]/.test(decoded)) return null;
  return {
    path: decoded,
    suffix,
    percentEncoded: looksPercentEncoded(pathRaw),
  };
}

function isControlCodePoint(codePoint: number): boolean {
  return codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f);
}

function encodeRefPath(
  path: string,
  percentEncoded: boolean,
  lenientSpaces: boolean,
): string {
  if (percentEncoded) {
    const bytes = new TextEncoder().encode(path);
    let out = "";
    for (const byte of bytes) {
      const keep =
        (byte >= 48 && byte <= 57) ||
        (byte >= 65 && byte <= 90) ||
        (byte >= 97 && byte <= 122) ||
        byte === 45 ||
        byte === 95 ||
        byte === 46 ||
        byte === 126 ||
        byte === 47;
      out += keep
        ? String.fromCharCode(byte)
        : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
    }
    return out;
  }
  let out = "";
  for (const ch of path) {
    const codePoint = ch.codePointAt(0) ?? 0;
    if (ch === "%") out += "%25";
    else if (ch === " " && !lenientSpaces) out += "%20";
    else if (ch === "(" && !lenientSpaces) out += "%28";
    else if (ch === ")" && !lenientSpaces) out += "%29";
    else if (ch === "?") out += "%3F";
    else if (ch === "#") out += "%23";
    else if (ch === "|" && lenientSpaces) out += "%7C";
    else if (isControlCodePoint(codePoint)) {
      for (const byte of new TextEncoder().encode(ch)) {
        out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
      }
    } else {
      out += ch;
    }
  }
  return out;
}

/* ------------------------------------------------------------------------- */
/* Markdown reference scanner (mirrors fs/relocate.rs)                       */
/* ------------------------------------------------------------------------- */

function asciiLower(text: string): string {
  let out = "";
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    out +=
      code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : text[index];
  }
  return out;
}

function lineBody(line: string): string {
  return line.replace(/[\r\n]+$/, "");
}

function mergeRanges(ranges: Array<[number, number]>): Array<[number, number]> {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const [start, end] of sorted) {
    if (start >= end) continue;
    const last = merged[merged.length - 1];
    if (last && start <= last[1]) {
      if (end > last[1]) last[1] = end;
      continue;
    }
    merged.push([start, end]);
  }
  return merged;
}

function unprotectedSegments(
  textLength: number,
  protectedRanges: Array<[number, number]>,
): Array<[number, number]> {
  const segments: Array<[number, number]> = [];
  let cursor = 0;
  for (const [start, end] of protectedRanges) {
    if (start > cursor) segments.push([cursor, start]);
    cursor = Math.max(cursor, end);
  }
  if (cursor < textLength) segments.push([cursor, textLength]);
  return segments;
}

/** Strip nested blockquote markers (`>`, `> >`, …) from a line body. */
function parseQuotePrefix(body: string): { depth: number; contentStart: number } {
  let index = 0;
  let depth = 0;
  while (index < body.length) {
    let probe = index;
    let spaces = 0;
    while (probe < body.length && body[probe] === " " && spaces < 3) {
      probe += 1;
      spaces += 1;
    }
    if (probe < body.length && body[probe] === ">") {
      index = probe + 1;
      depth += 1;
      if (index < body.length && (body[index] === " " || body[index] === "\t")) {
        index += 1;
      }
      continue;
    }
    break;
  }
  return { depth, contentStart: index };
}

/** Measure CommonMark indentation columns (tab stops every 4 columns). */
function leadingIndent(
  body: string,
  from: number,
): { contentStart: number; width: number } {
  let index = from;
  let width = 0;
  while (index < body.length) {
    const ch = body[index];
    if (ch === " ") {
      width += 1;
      index += 1;
    } else if (ch === "\t") {
      width += 4 - (width % 4);
      index += 1;
    } else {
      break;
    }
  }
  return { contentStart: index, width };
}

function isAtxHeading(rest: string): boolean {
  const trimmed = rest.trimStart();
  const hashes = trimmed.match(/^#{1,6}/)?.[0].length ?? 0;
  if (hashes === 0) return false;
  const next = trimmed[hashes];
  return next === undefined || next === " " || next === "\t";
}

/** CommonMark thematic break: `***`, `---`, `___` with optional inner spaces. */
function isThematicBreak(rest: string): boolean {
  const trimmed = rest.trimEnd();
  if (trimmed.length === 0) return false;
  const mark = trimmed[0];
  if (mark !== "*" && mark !== "-" && mark !== "_") return false;
  let count = 0;
  for (const ch of trimmed) {
    if (ch === " " || ch === "\t") continue;
    if (ch !== mark) return false;
    count += 1;
  }
  return count >= 3;
}

/** Setext heading underline: a run of `=` or `-` only (no inner spaces). */
function isSetextUnderline(rest: string): boolean {
  const trimmed = rest.trimEnd();
  if (trimmed.length === 0) return false;
  const mark = trimmed[0];
  if (mark !== "=" && mark !== "-") return false;
  for (let index = 1; index < trimmed.length; index += 1) {
    if (trimmed[index] !== mark) return false;
  }
  return true;
}

interface ReferenceDefinition {
  destinationStart: number;
  destinationEnd: number;
  angle: boolean;
}

/** Noteva footnote definition label `[^id]:` (not a link reference label). */
function isFootnoteDefinition(rest: string): boolean {
  if (!rest.startsWith("[^")) return false;
  const close = rest.indexOf("]", 2);
  if (close <= 2) return false;
  const label = rest.slice(2, close);
  if (label.length === 0 || /\s/.test(label)) return false;
  return rest[close + 1] === ":";
}

/**
 * Parse a single-line CommonMark link reference definition:
 * `[label]: destination "optional title"`. Footnote labels (`[^id]:`) and
 * malformed destinations/titles (e.g. trailing bare words) are rejected.
 */
function parseReferenceDefinition(rest: string): ReferenceDefinition | null {
  if (!rest.startsWith("[")) return null;
  if (rest[1] === "^") return null;
  let index = 1;
  let labelChars = 0;
  while (index < rest.length) {
    const ch = rest[index];
    if (ch === "\\" && index + 1 < rest.length) {
      index += 2;
      labelChars += 1;
      continue;
    }
    if (ch === "[") return null;
    if (ch === "]") break;
    index += 1;
    labelChars += 1;
  }
  if (index >= rest.length || rest[index] !== "]" || labelChars === 0) {
    return null;
  }
  const close = index;
  if (rest[close + 1] !== ":") return null;
  index = close + 2;
  while (
    index < rest.length &&
    (rest[index] === " " || rest[index] === "\t")
  ) {
    index += 1;
  }
  if (index >= rest.length) return null;

  let destinationStart: number;
  let destinationEnd: number;
  let angle = false;
  if (rest[index] === "<") {
    angle = true;
    destinationStart = index + 1;
    let end = destinationStart;
    while (
      end < rest.length &&
      rest[end] !== ">" &&
      rest[end] !== "\n" &&
      rest[end] !== "\r"
    ) {
      end += 1;
    }
    if (end >= rest.length || rest[end] !== ">" || end === destinationStart) {
      return null;
    }
    destinationEnd = end;
    index = end + 1;
  } else {
    if (rest[index] === ")") return null;
    destinationStart = index;
    let depth = 0;
    while (index < rest.length) {
      const ch = rest[index];
      if (ch === "\\" && index + 1 < rest.length) {
        index += 2;
        continue;
      }
      if (ch === "(") {
        depth += 1;
        index += 1;
        continue;
      }
      if (ch === ")") {
        if (depth === 0) return null;
        depth -= 1;
        index += 1;
        continue;
      }
      if (ch === " " || ch === "\t") break;
      index += 1;
    }
    if (depth !== 0 || index === destinationStart) return null;
    destinationEnd = index;
  }

  let tail = index;
  while (tail < rest.length && (rest[tail] === " " || rest[tail] === "\t")) {
    tail += 1;
  }
  if (tail >= rest.length) {
    return { destinationStart, destinationEnd, angle };
  }
  const open = rest[tail];
  const closeChar = open === '"' ? '"' : open === "'" ? "'" : open === "(" ? ")" : null;
  if (closeChar === null) return null;
  let titleEnd = tail + 1;
  let closed = false;
  while (titleEnd < rest.length) {
    const ch = rest[titleEnd];
    if (ch === "\\" && titleEnd + 1 < rest.length) {
      titleEnd += 2;
      continue;
    }
    if (ch === closeChar) {
      closed = true;
      break;
    }
    titleEnd += 1;
  }
  if (!closed) return null;
  titleEnd += 1;
  while (
    titleEnd < rest.length &&
    (rest[titleEnd] === " " || rest[titleEnd] === "\t")
  ) {
    titleEnd += 1;
  }
  if (titleEnd !== rest.length) return null;
  return { destinationStart, destinationEnd, angle };
}

interface ListMarker {
  /** Content column relative to the blockquote content origin. */
  contentColumn: number;
  /** Offset in `rest` where the list item content begins. */
  contentOffset: number;
  ordered: boolean;
  startNumber: number | null;
  empty: boolean;
}

/**
 * Parse a bullet (`-`, `+`, `*`) or ordered (`1.`, `1)`) list marker. The
 * content column is marker start + marker width + 1–4 padding columns
 * (CommonMark: more than 4 spaces falls back to a single space of padding).
 */
function parseListMarker(rest: string, indentWidth: number): ListMarker | null {
  if (rest.length === 0) return null;
  const first = rest[0];
  let markerWidth: number;
  let ordered = false;
  let startNumber: number | null = null;
  if (first === "-" || first === "+" || first === "*") {
    markerWidth = 1;
  } else if (first >= "0" && first <= "9") {
    let digits = 0;
    while (
      digits < rest.length &&
      digits < 10 &&
      rest[digits] >= "0" &&
      rest[digits] <= "9"
    ) {
      digits += 1;
    }
    if (digits > 9) return null;
    const delimiter = rest[digits];
    if (delimiter !== "." && delimiter !== ")") return null;
    markerWidth = digits + 1;
    ordered = true;
    startNumber = Number.parseInt(rest.slice(0, digits), 10);
  } else {
    return null;
  }
  const after = rest[markerWidth];
  if (after !== undefined && after !== " " && after !== "\t") return null;

  const markerEndColumn = indentWidth + markerWidth;
  let index = markerWidth;
  let padding = 0;
  while (
    index < rest.length &&
    (rest[index] === " " || rest[index] === "\t")
  ) {
    if (rest[index] === "\t") {
      padding += 4 - ((markerEndColumn + padding) % 4);
    } else {
      padding += 1;
    }
    index += 1;
  }
  const hasContent = rest.slice(index).trim().length > 0;
  if (!hasContent) {
    return {
      contentColumn: markerEndColumn + 1,
      contentOffset: rest.length,
      ordered,
      startNumber,
      empty: true,
    };
  }
  if (padding <= 4) {
    return {
      contentColumn: markerEndColumn + padding,
      contentOffset: index,
      ordered,
      startNumber,
      empty: false,
    };
  }
  return {
    contentColumn: markerEndColumn + 1,
    contentOffset: markerWidth + 1,
    ordered,
    startNumber,
    empty: false,
  };
}

/**
 * Ranges that must never be rewritten: YAML frontmatter, fenced code blocks
 * (including fences inside blockquotes and nested prefixes), CommonMark
 * four-space indented code blocks (accounting for setext/thematic-break block
 * boundaries and list item content columns), HTML comments and inline code
 * spans.
 */
function protectedRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const lines: Array<{ start: number; end: number; line: string }> = [];
  let offset = 0;
  while (offset < text.length) {
    const newline = text.indexOf("\n", offset);
    const end = newline < 0 ? text.length : newline + 1;
    lines.push({ start: offset, end, line: text.slice(offset, end) });
    offset = end;
  }
  if (lines.length === 0 && text.length > 0) {
    lines.push({ start: 0, end: text.length, line: text });
  }

  let firstContentLine = 0;
  if (lines.length > 0 && lineBody(lines[0].line).trimEnd() === "---") {
    let close: number | null = null;
    for (let index = 1; index < lines.length; index += 1) {
      const body = lineBody(lines[index].line).trimEnd();
      if (body === "---" || body === "...") {
        close = index;
        break;
      }
    }
    if (close !== null) {
      ranges.push([0, lines[close].end]);
      firstContentLine = close + 1;
    }
  }

  let fence: {
    char: number;
    len: number;
    start: number;
    quoteDepth: number;
    containerIndent: number;
    innerQuoteDepth: number;
  } | null = null;
  let commentStart: number | null = null;
  let paragraphOpen = false;
  let lastQuoteDepth: number | null = null;
  const listStack: number[] = [];

  let index = firstContentLine;
  while (index < lines.length) {
    const { start: lineStart, end: lineEnd, line } = lines[index];
    const body = lineBody(line);

    if (fence) {
      const { depth, contentStart } = parseQuotePrefix(body);
      if (depth < fence.quoteDepth) {
        // The enclosing blockquote ended, so the fenced block ends at the
        // previous line; reprocess this line as outer content.
        ranges.push([fence.start, lineStart]);
        fence = null;
        paragraphOpen = false;
        continue;
      }
      if (depth === fence.quoteDepth) {
        const indent = leadingIndent(body, contentStart);
        const rest = body.slice(indent.contentStart);
        if (rest.trim() === "") {
          index += 1;
          continue;
        }
        if (
          fence.containerIndent > 0 &&
          indent.width < fence.containerIndent
        ) {
          // The enclosing list item ended, so the fenced block ends at the
          // previous line; reprocess this line as outer content.
          ranges.push([fence.start, lineStart]);
          fence = null;
          paragraphOpen = false;
          continue;
        }
        const relativeIndent = Math.max(
          0,
          indent.width - fence.containerIndent,
        );
        const innerQuote = parseQuotePrefix(rest);
        if (innerQuote.depth < fence.innerQuoteDepth) {
          ranges.push([fence.start, lineStart]);
          fence = null;
          paragraphOpen = false;
          continue;
        }
        if (innerQuote.depth === fence.innerQuoteDepth && relativeIndent <= 3) {
          const innerIndent = leadingIndent(rest, innerQuote.contentStart);
          const innerRest = rest.slice(innerIndent.contentStart);
          let run = 0;
          while (
            run < innerRest.length &&
            innerRest.charCodeAt(run) === fence.char
          ) {
            run += 1;
          }
          if (
            innerIndent.width <= 3 &&
            run >= fence.len &&
            innerRest.slice(run).trim() === ""
          ) {
            ranges.push([fence.start, lineEnd]);
            fence = null;
            paragraphOpen = false;
          }
        }
      }
      index += 1;
      continue;
    }

    if (commentStart !== null) {
      const close = body.indexOf("-->");
      if (close >= 0) {
        ranges.push([commentStart, lineStart + close + 3]);
        commentStart = null;
        paragraphOpen = false;
      }
      index += 1;
      continue;
    }

    const { depth, contentStart } = parseQuotePrefix(body);
    const indent = leadingIndent(body, contentStart);
    const rest = body.slice(indent.contentStart);

    if (rest.trim() === "") {
      paragraphOpen = false;
      index += 1;
      continue;
    }

    if (depth !== lastQuoteDepth) {
      listStack.length = 0;
      lastQuoteDepth = depth;
    }
    while (
      listStack.length > 0 &&
      listStack[listStack.length - 1] > indent.width
    ) {
      listStack.pop();
    }
    const containerIndent =
      listStack.length > 0 ? listStack[listStack.length - 1] : 0;
    const relativeIndent = indent.width - containerIndent;
    const innerQuote = parseQuotePrefix(rest);
    const innerIndent = leadingIndent(rest, innerQuote.contentStart);
    const innerRest = rest.slice(innerIndent.contentStart);

    // CommonMark indented code (4 columns past any blockquote and list
    // container prefix) cannot interrupt a paragraph.
    if (
      !paragraphOpen &&
      (relativeIndent >= 4 ||
        (innerQuote.depth > 0 && innerIndent.width >= 4))
    ) {
      ranges.push([lineStart, lineEnd]);
      index += 1;
      continue;
    }

    if (
      relativeIndent <= 3 &&
      innerIndent.width <= 3 &&
      (innerRest.startsWith("```") || innerRest.startsWith("~~~"))
    ) {
      const char = innerRest.charCodeAt(0);
      let len = 0;
      while (len < innerRest.length && innerRest.charCodeAt(len) === char) {
        len += 1;
      }
      const info = innerRest.slice(len);
      if (char !== 96 || !info.includes("`")) {
        fence = {
          char,
          len,
          start: lineStart,
          quoteDepth: depth,
          containerIndent,
          innerQuoteDepth: innerQuote.depth,
        };
        paragraphOpen = false;
        index += 1;
        continue;
      }
    }

    const canStartBlock = relativeIndent <= 3;
    // Thematic breaks and Setext heading underlines are leaf blocks: they
    // close any open paragraph, so an indented line after them is code.
    if (canStartBlock && isThematicBreak(rest)) {
      paragraphOpen = false;
      index += 1;
      continue;
    }
    if (canStartBlock && paragraphOpen && isSetextUnderline(rest)) {
      paragraphOpen = false;
      index += 1;
      continue;
    }

    const paragraphWasOpen = paragraphOpen;
    let marker: ListMarker | null = null;
    if (canStartBlock) {
      const candidate = parseListMarker(rest, indent.width);
      if (
        candidate &&
        !(
          paragraphWasOpen &&
          ((candidate.ordered && candidate.startNumber !== 1) ||
            candidate.empty)
        )
      ) {
        marker = candidate;
        listStack.push(marker.contentColumn);
      }
    }

    let search = 0;
    while (true) {
      const found = rest.indexOf("<!--", search);
      if (found < 0) break;
      const open = lineStart + indent.contentStart + found;
      const closeRel = rest.indexOf("-->", search + found + 4);
      if (closeRel >= 0) {
        const close = lineStart + indent.contentStart + closeRel + 3;
        ranges.push([open, close]);
        search = closeRel + 3;
      } else {
        commentStart = open;
        break;
      }
    }

    const blockContent = marker
      ? rest.slice(marker.contentOffset)
      : rest;
    const blockTrimmed = blockContent.trimStart();
    const isFootnote =
      canStartBlock && marker === null && isFootnoteDefinition(rest);
    if (isFootnote) {
      // Footnote body continuation lines are indented by 4 spaces (Noteva
      // strips that indent before parsing the body), so treat the definition
      // as a content container rather than a link reference definition.
      listStack.push(indent.width + 4);
    }
    const isReference =
      canStartBlock &&
      marker === null &&
      !isFootnote &&
      !paragraphWasOpen &&
      parseReferenceDefinition(rest) !== null;
    if (isReference) {
      paragraphOpen = false;
    } else {
      paragraphOpen =
        commentStart === null &&
        blockContent.trim() !== "" &&
        !blockTrimmed.startsWith("<!--") &&
        !(canStartBlock && isAtxHeading(blockContent)) &&
        !(canStartBlock && isThematicBreak(blockContent));
    }
    index += 1;
  }
  if (fence) ranges.push([fence.start, text.length]);
  if (commentStart !== null) ranges.push([commentStart, text.length]);

  const base = mergeRanges(ranges);
  const segments = unprotectedSegments(text.length, base);
  const codeRanges: Array<[number, number]> = [];
  for (const [segStart, segEnd] of segments) {
    let cursor = segStart;
    while (cursor < segEnd) {
      if (text.charCodeAt(cursor) !== 96) {
        cursor += 1;
        continue;
      }
      let runLen = 0;
      while (
        cursor + runLen < segEnd &&
        text.charCodeAt(cursor + runLen) === 96
      ) {
        runLen += 1;
      }
      let probe = cursor + runLen;
      let closing: number | null = null;
      while (probe < segEnd) {
        if (text.charCodeAt(probe) === 96) {
          let candidateLen = 0;
          while (
            probe + candidateLen < segEnd &&
            text.charCodeAt(probe + candidateLen) === 96
          ) {
            candidateLen += 1;
          }
          if (candidateLen === runLen) {
            closing = probe + candidateLen;
            break;
          }
          probe += candidateLen;
          continue;
        }
        probe += 1;
      }
      if (closing !== null) {
        codeRanges.push([cursor, closing]);
        cursor = closing;
      } else {
        cursor += runLen;
      }
    }
  }
  return mergeRanges([...base, ...codeRanges]);
}

function isMarkdownSpace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function scanInlineLinks(
  text: string,
  segStart: number,
  segEnd: number,
  out: RefSpan[],
): void {
  let search = segStart;
  while (search + 1 < segEnd) {
    const marker = text.indexOf("](", search);
    if (marker < 0 || marker + 1 >= segEnd) break;
    let cursor = marker + 2;
    while (cursor < segEnd && isMarkdownSpace(text.charCodeAt(cursor))) {
      cursor += 1;
    }
    if (cursor >= segEnd) break;
    if (text.charCodeAt(cursor) === 60) {
      const start = cursor + 1;
      let end = start;
      while (
        end < segEnd &&
        text.charCodeAt(end) !== 62 &&
        text.charCodeAt(end) !== 10 &&
        text.charCodeAt(end) !== 13
      ) {
        end += 1;
      }
      if (end > start && end < segEnd && text.charCodeAt(end) === 62) {
        out.push({ start, end, angle: true, wiki: false });
        let tail = end + 1;
        while (tail < segEnd && text.charCodeAt(tail) !== 41) tail += 1;
        search = tail < segEnd ? tail + 1 : tail;
      } else {
        search = marker + 2;
      }
      continue;
    }
    if (text.charCodeAt(cursor) === 41) {
      search = marker + 2;
      continue;
    }
    const start = cursor;
    let depth = 0;
    let end = cursor;
    while (end < segEnd) {
      const code = text.charCodeAt(end);
      if (code === 92 && end + 1 < segEnd) {
        end += 2;
        continue;
      }
      if (code === 40) {
        depth += 1;
        end += 1;
        continue;
      }
      if (code === 41) {
        if (depth === 0) break;
        depth -= 1;
        end += 1;
        continue;
      }
      if (isMarkdownSpace(code)) break;
      end += 1;
    }
    if (end > start) {
      out.push({ start, end, angle: false, wiki: false });
    }
    let tail = Math.max(end, marker + 2);
    while (tail < segEnd && text.charCodeAt(tail) !== 41) tail += 1;
    search = tail < segEnd ? tail + 1 : tail;
  }
}

function scanReferenceDefinitions(
  text: string,
  segStart: number,
  segEnd: number,
  out: RefSpan[],
): void {
  let lineStart = segStart;
  while (lineStart < segEnd) {
    const newline = text.indexOf("\n", lineStart);
    const lineEnd =
      newline >= 0 && newline < segEnd ? newline : segEnd;
    const line = text.slice(lineStart, lineEnd);
    const body = line.replace(/[\r\n]+$/, "");
    let leadingSpaces = 0;
    while (
      leadingSpaces < body.length &&
      body.charCodeAt(leadingSpaces) === 32
    ) {
      leadingSpaces += 1;
    }
    if (leadingSpaces <= 3) {
      const trimmed = body.slice(leadingSpaces);
      const definition = parseReferenceDefinition(trimmed);
      if (definition) {
        const offset = lineStart + leadingSpaces;
        out.push({
          start: offset + definition.destinationStart,
          end: offset + definition.destinationEnd,
          angle: definition.angle,
          wiki: false,
        });
      }
    }
    lineStart = lineEnd + 1;
  }
}

function scanHtmlImages(
  text: string,
  segStart: number,
  segEnd: number,
  out: RefSpan[],
): void {
  const segment = text.slice(segStart, segEnd);
  const lower = asciiLower(segment);
  let search = 0;
  while (search < lower.length) {
    const found = lower.indexOf("<img", search);
    if (found < 0) break;
    const tagStart = found;
    const close = lower.indexOf(">", tagStart);
    const tagEnd = close < 0 ? segment.length : close;
    const tag = segment.slice(tagStart, tagEnd);
    const tagLower = lower.slice(tagStart, tagEnd);
    let attr = 0;
    while (attr < tagLower.length) {
      const foundSrc = tagLower.indexOf("src", attr);
      if (foundSrc < 0) break;
      const s = foundSrc;
      const prevCode = s > 0 ? tagLower.charCodeAt(s - 1) : -1;
      const prevOk =
        s === 0 ||
        isMarkdownSpace(prevCode) ||
        prevCode === 60;
      let cursor = s + 3;
      while (
        cursor < tag.length &&
        (tag.charCodeAt(cursor) === 32 || tag.charCodeAt(cursor) === 9)
      ) {
        cursor += 1;
      }
      if (prevOk && cursor < tag.length && tag.charCodeAt(cursor) === 61) {
        cursor += 1;
        while (
          cursor < tag.length &&
          (tag.charCodeAt(cursor) === 32 || tag.charCodeAt(cursor) === 9)
        ) {
          cursor += 1;
        }
        if (
          cursor < tag.length &&
          (tag.charCodeAt(cursor) === 34 || tag.charCodeAt(cursor) === 39)
        ) {
          const quote = tag.charCodeAt(cursor);
          cursor += 1;
          const valueStart = cursor;
          while (cursor < tag.length && tag.charCodeAt(cursor) !== quote) {
            cursor += 1;
          }
          if (cursor > valueStart) {
            out.push({
              start: segStart + tagStart + valueStart,
              end: segStart + tagStart + cursor,
              angle: false,
              wiki: false,
            });
          }
        } else {
          const valueStart = cursor;
          while (
            cursor < tag.length &&
            !isMarkdownSpace(tag.charCodeAt(cursor)) &&
            tag.charCodeAt(cursor) !== 62
          ) {
            cursor += 1;
          }
          if (cursor > valueStart) {
            out.push({
              start: segStart + tagStart + valueStart,
              end: segStart + tagStart + cursor,
              angle: false,
              wiki: false,
            });
          }
        }
        attr = cursor;
      } else {
        attr = s + 3;
      }
    }
    search = Math.max(tagEnd, tagStart + 4);
    if (search >= segment.length) break;
  }
}

function scanWikiEmbeds(
  text: string,
  segStart: number,
  segEnd: number,
  out: RefSpan[],
): void {
  let search = segStart;
  while (search < segEnd) {
    const open = text.indexOf("![[", search);
    if (open < 0 || open + 3 > segEnd) break;
    const innerStart = open + 3;
    const close = text.indexOf("]]", innerStart);
    if (close < 0 || close + 2 > segEnd) break;
    const innerEnd = close;
    const inner = text.slice(innerStart, innerEnd);
    const pipe = inner.lastIndexOf("|");
    let targetRaw = inner;
    if (pipe >= 0) {
      const size = parseImageSizeToken(inner.slice(pipe + 1));
      if (size) targetRaw = inner.slice(0, pipe);
    }
    const trimmed = targetRaw.trim();
    if (trimmed && isImageEmbedTarget(trimmed)) {
      const leading = targetRaw.length - targetRaw.trimStart().length;
      const start = innerStart + leading;
      out.push({
        start,
        end: start + trimmed.length,
        angle: false,
        wiki: true,
      });
    }
    search = innerEnd + 2;
  }
}

function scanLocalRefs(text: string): RefSpan[] {
  const protectedRangesList = protectedRanges(text);
  const segments = unprotectedSegments(text.length, protectedRangesList);
  const refs: RefSpan[] = [];
  for (const [segStart, segEnd] of segments) {
    scanInlineLinks(text, segStart, segEnd, refs);
    scanReferenceDefinitions(text, segStart, segEnd, refs);
    scanHtmlImages(text, segStart, segEnd, refs);
    scanWikiEmbeds(text, segStart, segEnd, refs);
  }
  refs.sort((a, b) => a.start - b.start || a.end - b.end);
  const unique: RefSpan[] = [];
  for (const span of refs) {
    if (span.start >= span.end) continue;
    const last = unique[unique.length - 1];
    if (last && span.start < last.end) continue;
    unique.push(span);
  }
  return unique;
}
