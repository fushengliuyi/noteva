import type { OutlineItem } from "../types/document";
import { extractFrontmatter } from "./frontmatter";

/** DOM attribute flagging that the outline drawer is visible. */
export const OUTLINE_PANEL_ATTR = "data-noteva-outline";
/** Window event fired after the outline visibility flag changes. */
export const OUTLINE_PANEL_EVENT = "noteva:outline-visibility";

/**
 * App shell hook: publish whether the outline drawer is open so editors can
 * skip outline-only document traversals while it is hidden.
 */
export function setOutlinePanelVisible(visible: boolean): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const current = root.getAttribute(OUTLINE_PANEL_ATTR) === "open";
  if (current === visible) return;
  if (visible) root.setAttribute(OUTLINE_PANEL_ATTR, "open");
  else root.removeAttribute(OUTLINE_PANEL_ATTR);
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(OUTLINE_PANEL_EVENT));
  }
}

export function isOutlinePanelVisible(): boolean {
  return (
    typeof document !== "undefined" &&
    document.documentElement.getAttribute(OUTLINE_PANEL_ATTR) === "open"
  );
}

/** `fileType` is the lowercase extension of the file being edited. */
export function extractOutline(content: string, fileType: string): OutlineItem[] {
  const ft = fileType.toLowerCase();
  if (ft === "md" || ft === "markdown") return extractMarkdownOutline(content);
  if (ft === "py" || ft === "pyw") return extractPythonOutline(content);
  if (ft === "sql") return extractSqlOutline(content);
  return extractTextOutline(content);
}

/**
 * How many earlier outline items share the label of item `index`. The WYSIWYG
 * outline jump uses this to land on the n-th matching heading instead of always
 * scrolling to the first one.
 */
export function outlineOccurrence(items: OutlineItem[], index: number): number {
  if (index <= 0 || index >= items.length) return 0;
  const label = items[index].label;
  let count = 0;
  for (let i = 0; i < index; i += 1) {
    if (items[i].label === label) count += 1;
  }
  return count;
}

/**
 * A line can only be a fence or heading line when the first character that
 * survives `trim()` is `#`, a backtick or `~`. Checking the raw leading code
 * unit lets us skip the slice/trim/regex work for ordinary prose lines while
 * keeping byte-for-byte identical results.
 */
function mayStartFenceOrHeading(code: number): boolean {
  return (
    code === 35 || // #
    code === 96 || // `
    code === 126 || // ~
    code === 32 || // space
    code === 9 || // tab
    code === 11 || // vertical tab
    code === 12 || // form feed
    code === 13 || // carriage return
    code >= 128 // NBSP / Unicode whitespace / other non-ASCII
  );
}

function extractMarkdownOutline(content: string): OutlineItem[] {
  let body: string;
  let frontmatterLineOffset = 0;
  // Fast path: no CRLF to normalise and no leading `---\n` means
  // `extractFrontmatter` would return the unchanged content and null
  // frontmatter. Avoid copying a long document just to find that out.
  if (content.indexOf("\r\n") === -1 && !content.startsWith("---\n")) {
    body = content;
  } else {
    const split = extractFrontmatter(content);
    body = split.body;
    if (split.frontmatter) {
      frontmatterLineOffset = split.frontmatter.split("\n").length + 3;
    }
  }

  const items: OutlineItem[] = [];
  let inFence = false;
  let lineStart = 0;
  let lineIndex = 0;
  const length = body.length;
  while (lineStart <= length) {
    let lineEnd = body.indexOf("\n", lineStart);
    if (lineEnd === -1) lineEnd = length;

    if (mayStartFenceOrHeading(body.charCodeAt(lineStart))) {
      const trimmed = body.slice(lineStart, lineEnd).trim();
      if (/^`{3,}|^~{3,}/.test(trimmed)) {
        inFence = !inFence;
      } else if (!inFence) {
        const match = trimmed.match(/^(#{1,6})\s+(.+?)\s*#*$/);
        if (match) {
          items.push({
            id: `md-${lineIndex}`,
            label: match[2].replace(/[*_`~]/g, ""),
            level: match[1].length,
            line: frontmatterLineOffset + lineIndex + 1,
            kind: "heading",
          });
        }
      }
    }

    if (lineEnd === length) break;
    lineStart = lineEnd + 1;
    lineIndex += 1;
  }

  return items;
}

function extractPythonOutline(content: string): OutlineItem[] {
  const items: OutlineItem[] = [];
  let lineStart = 0;
  let lineIndex = 0;
  const length = content.length;
  while (lineStart <= length) {
    let lineEnd = content.indexOf("\n", lineStart);
    if (lineEnd === -1) lineEnd = length;
    // Python outline candidates start with optional indentation then
    // `class`/`def`/`async`; skip other lines without allocating substrings.
    const first = content.charCodeAt(lineStart);
    if (
      first === 99 || // c (class)
      first === 100 || // d (def)
      first === 97 || // a (async)
      first === 32 || // space
      first === 9 || // tab
      first === 11 ||
      first === 12 ||
      first === 13 ||
      first >= 128
    ) {
      const line = content.slice(lineStart, lineEnd);

      const classMatch = line.match(/^(\s*)class\s+([A-Za-z_][A-Za-z0-9_]*)/);
      if (classMatch) {
        items.push({
          id: `py-cls-${lineIndex}`,
          label: `class ${classMatch[2]}`,
          level: classMatch[1].length === 0 ? 1 : 2,
          line: lineIndex + 1,
          kind: "class",
        });
      } else {
        const defMatch = line.match(
          /^(\s*)(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/,
        );
        if (defMatch) {
          items.push({
            id: `py-def-${lineIndex}`,
            label: `${defMatch[2]}()`,
            level: defMatch[1].length === 0 ? 1 : 2,
            line: lineIndex + 1,
            kind: "function",
          });
        }
      }
    }
    if (lineEnd === length) break;
    lineStart = lineEnd + 1;
    lineIndex += 1;
  }
  return items;
}

function extractSqlOutline(content: string): OutlineItem[] {
  const items: OutlineItem[] = [];
  let lineStart = 0;
  let lineIndex = 0;
  const length = content.length;
  while (lineStart <= length) {
    let lineEnd = content.indexOf("\n", lineStart);
    if (lineEnd === -1) lineEnd = length;
    const trimmed = content.slice(lineStart, lineEnd).trim();
    const commentSection = trimmed.match(/^--\s*(?:Step\s*\d+[:：]?\s*|#+\s*|={2,}\s*)?(.+)$/i);
    if (
      commentSection &&
      (trimmed.startsWith("-- Step") ||
        trimmed.startsWith("-- #") ||
        trimmed.startsWith("-- ===") ||
        lineIndex === 0)
    ) {
      const label = commentSection[1].replace(/=+$/g, "").trim();
      if (label.length >= 2) {
        items.push({
          id: `sql-sec-${lineIndex}`,
          label,
          level: 1,
          line: lineIndex + 1,
          kind: "sql-section",
        });
      }
    } else {
      const cteMatch = trimmed.match(/^(?:WITH|,)\s*([A-Za-z_][A-Za-z0-9_]*)\s+AS\s*\(/i);
      if (cteMatch) {
        items.push({
          id: `sql-cte-${lineIndex}`,
          label: `CTE ${cteMatch[1]}`,
          level: 2,
          line: lineIndex + 1,
          kind: "sql-cte",
        });
      } else {
        const ddlMatch = trimmed.match(
          /^CREATE\s+(?:OR\s+REPLACE\s+)?(?:TEMP(?:ORARY)?\s+)?(TABLE|VIEW|FUNCTION|INDEX)\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_."`]+)/i,
        );
        if (ddlMatch) {
          items.push({
            id: `sql-ddl-${lineIndex}`,
            label: `${ddlMatch[1].toUpperCase()} ${ddlMatch[2]}`,
            level: 1,
            line: lineIndex + 1,
            kind: "sql-ddl",
          });
        }
      }
    }
    if (lineEnd === length) break;
    lineStart = lineEnd + 1;
    lineIndex += 1;
  }
  return items;
}

function extractTextOutline(content: string): OutlineItem[] {
  const items: OutlineItem[] = [];
  let lineStart = 0;
  let lineIndex = 0;
  const length = content.length;
  while (lineStart <= length) {
    let lineEnd = content.indexOf("\n", lineStart);
    if (lineEnd === -1) lineEnd = length;
    const trimmed = content.slice(lineStart, lineEnd).trim();
    if (/^(?:[一二三四五六七八九十]+[、.]|\d+\.)\s+\S+/.test(trimmed)) {
      items.push({
        id: `txt-${lineIndex}`,
        label: trimmed.slice(0, 60),
        level: 1,
        line: lineIndex + 1,
        kind: "heading",
      });
    }
    if (lineEnd === length) break;
    lineStart = lineEnd + 1;
    lineIndex += 1;
  }
  return items;
}
