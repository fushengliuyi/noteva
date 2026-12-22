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

/**
 * Ranges that must never be rewritten: YAML frontmatter, fenced code blocks
 * (including fences inside blockquotes and nested prefixes), CommonMark
 * four-space indented code blocks, HTML comments and inline code spans.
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
  } | null = null;
  let commentStart: number | null = null;
  let paragraphOpen = false;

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
        let run = 0;
        while (run < rest.length && rest.charCodeAt(run) === fence.char) {
          run += 1;
        }
        if (
          indent.width <= 3 &&
          run >= fence.len &&
          rest.slice(run).trim() === ""
        ) {
          ranges.push([fence.start, lineEnd]);
          fence = null;
          paragraphOpen = false;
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

    // CommonMark indented code (4 columns after any blockquote prefix) cannot
    // interrupt a paragraph, but at a block start every 4-space line is code.
    if (indent.width >= 4 && !paragraphOpen) {
      ranges.push([lineStart, lineEnd]);
      index += 1;
      continue;
    }

    if (
      indent.width <= 3 &&
      (rest.startsWith("```") || rest.startsWith("~~~"))
    ) {
      const char = rest.charCodeAt(0);
      let len = 0;
      while (len < rest.length && rest.charCodeAt(len) === char) len += 1;
      const info = rest.slice(len);
      if (char !== 96 || !info.includes("`")) {
        fence = { char, len, start: lineStart, quoteDepth: depth };
        paragraphOpen = false;
        index += 1;
        continue;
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

    const trimmed = rest.trimStart();
    paragraphOpen =
      commentStart === null && !trimmed.startsWith("<!--") && !isAtxHeading(rest);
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
      if (trimmed.startsWith("[")) {
        const close = trimmed.indexOf("]:");
        if (close >= 0) {
          const label = trimmed.slice(1, close);
          if (label.length > 0 && !label.includes("[")) {
            let cursor = lineStart + leadingSpaces + close + 2;
            while (
              cursor < lineEnd &&
              (text.charCodeAt(cursor) === 32 || text.charCodeAt(cursor) === 9)
            ) {
              cursor += 1;
            }
            if (cursor < lineEnd) {
              if (text.charCodeAt(cursor) === 60) {
                const start = cursor + 1;
                let end = start;
                while (
                  end < lineEnd &&
                  text.charCodeAt(end) !== 62 &&
                  text.charCodeAt(end) !== 10 &&
                  text.charCodeAt(end) !== 13
                ) {
                  end += 1;
                }
                if (end > start && end < lineEnd && text.charCodeAt(end) === 62) {
                  out.push({ start, end, angle: true, wiki: false });
                }
              } else if (text.charCodeAt(cursor) !== 41) {
                const start = cursor;
                let end = cursor;
                while (end < lineEnd && !isMarkdownSpace(text.charCodeAt(end))) {
                  end += 1;
                }
                if (end > start) {
                  out.push({ start, end, angle: false, wiki: false });
                }
              }
            }
          }
        }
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
