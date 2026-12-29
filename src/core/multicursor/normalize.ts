import {
  MAX_MULTI_CURSORS,
  type CursorAnchor,
  type DocRange,
} from "./types";

export interface NormalizeOptions {
  /** Document content size; ranges beyond it are filtered as invalid. */
  docLength?: number;
  /** Maximum number of extra ranges (defaults to MAX_MULTI_CURSORS - 1). */
  maxExtras?: number;
}

export interface NormalizeResult {
  ranges: DocRange[];
  /** True when the input exceeded the cursor cap and was truncated. */
  overflow: boolean;
  /** Number of valid ranges after de-duplication and merging (before truncation). */
  total: number;
}

function isValidRange(range: DocRange, docLength: number): boolean {
  if (!range || typeof range !== "object") return false;
  const { from, to } = range;
  if (!Number.isInteger(from) || !Number.isInteger(to)) return false;
  if (from < 0 || to < from) return false;
  if (to > docLength) return false;
  return true;
}

function overlaps(a: DocRange, b: DocRange): boolean {
  if (a.from === a.to && b.from === b.to) return a.from === b.from;
  if (a.from === a.to) return b.from <= a.from && a.from <= b.to;
  if (b.from === b.to) return a.from <= b.from && b.from <= a.to;
  return a.from < b.to && b.from < a.to;
}

function overlapsMain(range: DocRange, main: DocRange): boolean {
  return overlaps(range, main);
}

/**
 * Normalize multi-cursor ranges:
 * 1. drop invalid positions (non-integer, negative, reversed, beyond docLength);
 * 2. sort by `from` ascending, same `from` by `to` descending;
 * 3. de-duplicate identical ranges and same-position empty cursors;
 * 4. merge touching/overlapping ranges unless both are empty at different spots;
 * 5. drop extras overlapping the primary selection (the primary always wins);
 * 6. truncate extras to `MAX_MULTI_CURSORS - 1` and flag `overflow`.
 */
export function normalizeRanges(
  ranges: readonly DocRange[],
  main?: DocRange,
  options: NormalizeOptions = {},
): NormalizeResult {
  const docLength = options.docLength ?? Number.MAX_SAFE_INTEGER;
  const maxExtras = Math.max(0, options.maxExtras ?? MAX_MULTI_CURSORS - 1);
  const valid = (ranges ?? [])
    .filter((range) => isValidRange(range, docLength))
    .map((range) => ({ from: range.from, to: range.to }));
  valid.sort((a, b) => a.from - b.from || b.to - a.to);

  const merged: DocRange[] = [];
  for (const item of valid) {
    const cur = merged[merged.length - 1];
    if (!cur) {
      merged.push(item);
      continue;
    }
    if (item.from <= cur.to) {
      const bothEmpty = cur.from === cur.to && item.from === item.to;
      if (bothEmpty) continue; // same-position empty cursors collapse to one
      cur.to = Math.max(cur.to, item.to);
      continue;
    }
    merged.push(item);
  }

  const mainValid =
    main && isValidRange(main, docLength)
      ? { from: Math.min(main.from, main.to), to: Math.max(main.from, main.to) }
      : null;
  const filtered = mainValid
    ? merged.filter((range) => !overlapsMain(range, mainValid))
    : merged;

  const total = filtered.length;
  const limited = filtered.slice(0, maxExtras);
  return { ranges: limited, overflow: total > maxExtras, total };
}

export function rangesToAnchors(ranges: readonly DocRange[]): CursorAnchor[] {
  return ranges.map((range) => ({ anchor: range.from, head: range.to }));
}

export function anchorsToRanges(anchors: readonly CursorAnchor[]): DocRange[] {
  return anchors.map((cursor) => ({
    from: Math.min(cursor.anchor, cursor.head),
    to: Math.max(cursor.anchor, cursor.head),
  }));
}

/** Normalize cursor anchors (direction preserved as from → to), excluding the main selection. */
export function normalizeAnchors(
  anchors: readonly CursorAnchor[],
  main?: DocRange,
  options: NormalizeOptions = {},
): { anchors: CursorAnchor[]; overflow: boolean; total: number } {
  const result = normalizeRanges(anchorsToRanges(anchors), main, options);
  return {
    anchors: rangesToAnchors(result.ranges),
    overflow: result.overflow,
    total: result.total,
  };
}
