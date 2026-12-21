/**
 * Pure helpers for CodeMirror 6 multi-cursor editing (issue #72, stage 1).
 *
 * The editor runs these models through CodeMirror's own multi-range
 * transactions; keeping the calculations here makes the edge cases (line
 * ends, CRLF documents, clipboard line counts) unit-testable without a DOM.
 */

export interface TextRange {
  from: number;
  to: number;
}

export interface PasteEdit {
  from: number;
  to: number;
  insert: string;
}

export interface MultiCursorPastePlan {
  /** One replacement per cursor, ordered by document position. */
  edits: PasteEdit[];
  /** Caret position after each replacement, in the same order as `edits`. */
  carets: number[];
  /** Index into `carets`/`edits` that should become the primary selection. */
  mainIndex: number;
}

interface LineSpan {
  from: number;
  to: number;
}

function lineSpans(doc: string): LineSpan[] {
  const spans: LineSpan[] = [];
  let start = 0;
  for (let i = 0; i < doc.length; i += 1) {
    const code = doc.charCodeAt(i);
    if (code === 10) {
      spans.push({ from: start, to: i });
      start = i + 1;
    } else if (code === 13) {
      spans.push({ from: start, to: i });
      if (i + 1 < doc.length && doc.charCodeAt(i + 1) === 10) i += 1;
      start = i + 1;
    }
  }
  spans.push({ from: start, to: doc.length });
  return spans;
}

/** Index of the line that contains `pos` (a position at a line end belongs to that line). */
function lineIndexAt(spans: readonly LineSpan[], pos: number): number {
  let low = 0;
  let high = spans.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (spans[mid].from <= pos) low = mid;
    else high = mid - 1;
  }
  return low;
}

function clampPosition(value: number, length: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(Math.max(Math.trunc(value), 0), length);
}

/**
 * Split selection ranges into one caret per touched line, placed at the end of
 * that line. The result is sorted in document order and de-duplicated.
 *
 * Semantics:
 * - An empty range (existing caret) contributes the end of its line.
 * - A non-empty range contributes every line it touches, but a range that
 *   stops exactly at the first character of a line only includes the lines
 *   before it (dragging to the start of the next line does not select it).
 * - Both LF and CRLF/CR line breaks are understood.
 */
export function splitSelectionByLine(
  doc: string,
  ranges: readonly TextRange[],
): number[] {
  if (!ranges.length) return [];
  const spans = lineSpans(doc);
  const positions = new Set<number>();
  for (const range of ranges) {
    const from = clampPosition(Math.min(range.from, range.to), doc.length);
    const to = clampPosition(Math.max(range.from, range.to), doc.length);
    const first = lineIndexAt(spans, from);
    let last = lineIndexAt(spans, to);
    if (to > from && last > first && to === spans[last].from) last -= 1;
    for (let line = first; line <= last; line += 1) {
      positions.add(spans[line].to);
    }
  }
  return Array.from(positions).sort((a, b) => a - b);
}

/**
 * Decide how a multi-cursor paste should distribute clipboard lines.
 *
 * When the clipboard holds exactly one line per caret (after normalizing
 * CRLF/CR and forgiving a single trailing newline), the lines are returned in
 * order. Otherwise `null` is returned and the editor falls back to pasting the
 * whole text at every caret.
 */
export function assignPastedLines(
  clipboardText: string,
  targetCount: number,
): string[] | null {
  if (typeof clipboardText !== "string") return null;
  if (!Number.isFinite(targetCount)) return null;
  const count = Math.floor(targetCount);
  if (count < 2) return null;
  let normalized = clipboardText.replace(/\r\n?/g, "\n");
  if (normalized.endsWith("\n") && normalized.length > 1) {
    normalized = normalized.slice(0, -1);
  }
  if (normalized.length === 0) return null;
  const lines = normalized.split("\n");
  return lines.length === count ? lines : null;
}

/**
 * Build the edits and resulting carets for pasting `clipboardText` across
 * `ranges`. Returns `null` when the line count does not match the caret count
 * (or there are fewer than two ranges), in which case the caller keeps the
 * regular paste behavior.
 */
export function planMultiCursorPaste(
  ranges: readonly TextRange[],
  clipboardText: string,
  mainIndex = 0,
): MultiCursorPastePlan | null {
  if (ranges.length < 2) return null;
  const lines = assignPastedLines(clipboardText, ranges.length);
  if (!lines) return null;
  const requestedMain = Number.isFinite(mainIndex)
    ? Math.min(Math.max(Math.trunc(mainIndex), 0), ranges.length - 1)
    : 0;
  const ordered = ranges
    .map((range, index) => ({
      from: Math.min(range.from, range.to),
      to: Math.max(range.from, range.to),
      index,
    }))
    .sort((a, b) => a.from - b.from || a.to - b.to);
  const edits: PasteEdit[] = [];
  const carets: number[] = [];
  let delta = 0;
  let resolvedMain = 0;
  for (let i = 0; i < ordered.length; i += 1) {
    const entry = ordered[i];
    const insert = lines[i];
    edits.push({ from: entry.from, to: entry.to, insert });
    carets.push(entry.from + delta + insert.length);
    if (entry.index === requestedMain) resolvedMain = i;
    delta += insert.length - (entry.to - entry.from);
  }
  return { edits, carets, mainIndex: resolvedMain };
}

/**
 * Human-readable status for the number of active selection ranges. Returns an
 * empty string for zero/one ranges so callers only announce real multi-cursor
 * states.
 */
export function formatSelectionCount(count: number): string {
  if (!Number.isFinite(count)) return "";
  const active = Math.floor(count);
  if (active < 2) return "";
  return `多光标：${active} 个选区`;
}
