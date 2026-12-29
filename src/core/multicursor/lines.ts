import type { DocRange, TextBlock, TextDocument } from "./types";

export interface LogicalLine {
  blockIndex: number;
  /** Document position of the first character of the line. */
  from: number;
  /** Document position of the line end (just before hardBreak / "\n" / block end). */
  to: number;
  kind: NonNullable<TextBlock["kind"]>;
}

/**
 * Logical lines of a document:
 * - a paragraph / heading / list item / quote textblock is one line, with
 *   each inline hard break (encoded as "\n" by the adapter) starting a new line;
 * - a code block splits on "\n"; a trailing "\n" does not create an extra line;
 * - table blocks do not participate in line splitting.
 */
export function collectLogicalLines(doc: TextDocument): LogicalLine[] {
  const lines: LogicalLine[] = [];
  doc.blocks.forEach((block, blockIndex) => {
    const kind = block.kind ?? "text";
    if (kind === "table" || kind === "atomic") return;
    const text = block.text;
    if (text.length === 0) {
      lines.push({ blockIndex, from: block.from, to: block.from, kind });
      return;
    }
    let lineStart = 0;
    for (let i = 0; i < text.length; i += 1) {
      if (text.charCodeAt(i) !== 10) continue;
      lines.push({
        blockIndex,
        from: block.from + lineStart,
        to: block.from + i,
        kind,
      });
      lineStart = i + 1;
    }
    if (lineStart < text.length || !text.endsWith("\n")) {
      lines.push({
        blockIndex,
        from: block.from + lineStart,
        to: block.from + text.length,
        kind,
      });
    }
  });
  return lines;
}

/** The logical line containing `pos` (a position at a line end belongs to that line). */
export function logicalLineAt(
  lines: readonly LogicalLine[],
  pos: number,
): LogicalLine | null {
  if (!lines.length) return null;
  let low = 0;
  let high = lines.length - 1;
  let candidate: LogicalLine | null = null;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const line = lines[mid];
    if (line.from <= pos) {
      candidate = line;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  if (candidate && pos <= candidate.to) return candidate;
  // Position could sit at the end of an earlier line when the next line starts
  // after a hard break/newline gap: a cursor right before the break belongs to
  // that earlier line.
  if (candidate) {
    const prev = lines[lines.indexOf(candidate) - 1];
    if (prev && pos > candidate.to && pos <= prev.to) return prev;
  }
  return null;
}

function lineIndexAt(lines: readonly LogicalLine[], pos: number): number {
  let result = 0;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].from <= pos) result = i;
    else break;
  }
  return result;
}

/**
 * Split each non-empty range into one caret at the end of every touched
 * logical line. A range that stops exactly at the first character of a line
 * does not include that line. Empty ranges are ignored (a lone caret is a
 * no-op). Returns sorted, unique document positions.
 */
export function splitLinesToCarets(
  doc: TextDocument,
  ranges: readonly DocRange[],
): number[] {
  const lines = collectLogicalLines(doc);
  if (!lines.length) return [];
  const positions = new Set<number>();
  for (const range of ranges) {
    const from = Math.min(range.from, range.to);
    const to = Math.max(range.from, range.to);
    if (from === to) continue;
    const first = lineIndexAt(lines, from);
    let last = lineIndexAt(lines, to);
    if (last < first) continue;
    if (to > from && last > first && to === lines[last].from) last -= 1;
    for (let i = first; i <= last; i += 1) {
      positions.add(lines[i].to);
    }
  }
  return Array.from(positions).sort((a, b) => a - b);
}

/** End-of-line caret for a single position (used by tests and caret helpers). */
export function lineEndAt(doc: TextDocument, pos: number): number | null {
  const lines = collectLogicalLines(doc);
  const line = logicalLineAt(lines, pos);
  return line ? line.to : null;
}
