import {
  MAX_MULTI_CURSORS,
  type DocRange,
  type TextBlock,
  type TextDocument,
} from "./types";

const WORD_CHAR = /[\p{L}\p{N}_]/u;

export function blockEnd(block: TextBlock): number {
  return block.from + block.text.length;
}

/** Build a text document from consecutive block strings separated by one position. */
export function blocksFromStrings(texts: readonly string[], start = 1): TextBlock[] {
  const blocks: TextBlock[] = [];
  let pos = start;
  for (const text of texts) {
    blocks.push({ from: pos, text });
    pos += text.length + 2; // +2 mimics </p><p> boundary of two paragraphs
  }
  return blocks;
}

export function textBetween(doc: TextDocument, from: number, to: number): string {
  const start = Math.min(from, to);
  const end = Math.max(from, to);
  if (end <= start) return "";
  const parts: string[] = [];
  for (const block of doc.blocks) {
    const bFrom = block.from;
    const bTo = block.from + block.text.length;
    const segFrom = Math.max(start, bFrom);
    const segTo = Math.min(end, bTo);
    if (segTo <= segFrom) continue;
    parts.push(block.text.slice(segFrom - bFrom, segTo - bFrom));
  }
  return parts.join("\n");
}

export function rangeText(doc: TextDocument, range: DocRange): string {
  return textBetween(doc, range.from, range.to);
}

export function isWordChar(char: string): boolean {
  return char.length > 0 && WORD_CHAR.test(char);
}

/** First word (Unicode letters/numbers/underscore, including CJK runs) touching `pos`. */
export function wordRangeAt(blocks: readonly TextBlock[], pos: number): DocRange | null {
  for (const block of blocks) {
    const text = block.text;
    const len = text.length;
    let local = pos - block.from;
    if (local < 0 || local > len) continue;
    const codePointAt = (i: number) => {
      if (i < 0 || i >= len) return null;
      const cp = text.codePointAt(i);
      if (cp === undefined) return null;
      const end = i + (cp > 0xffff ? 2 : 1);
      if (end > len) return null;
      return { start: i, end, char: String.fromCodePoint(cp) };
    };
    const previousCodePoint = (i: number) => {
      if (i <= 0 || i > len) return null;
      let start = i - 1;
      const cu = text.charCodeAt(start);
      if (cu >= 0xdc00 && cu <= 0xdfff && start > 0) {
        const hi = text.charCodeAt(start - 1);
        if (hi >= 0xd800 && hi <= 0xdbff) start -= 1;
      }
      return codePointAt(start);
    };
    // A caret reported in the middle of a surrogate pair snaps to the pair start.
    if (local > 0 && local < len) {
      const cu = text.charCodeAt(local);
      if (cu >= 0xdc00 && cu <= 0xdfff) {
        const hi = text.charCodeAt(local - 1);
        if (hi >= 0xd800 && hi <= 0xdbff) local -= 1;
      }
    }
    const at = codePointAt(local);
    let seed = at && isWordChar(at.char) ? at : null;
    if (!seed) {
      const previous = previousCodePoint(local);
      if (previous && isWordChar(previous.char)) seed = previous;
    }
    if (!seed) continue;
    let start = seed.start;
    let end = seed.end;
    while (true) {
      const previous = previousCodePoint(start);
      if (!previous || !isWordChar(previous.char)) break;
      start = previous.start;
    }
    while (true) {
      const next = codePointAt(end);
      if (!next || !isWordChar(next.char)) break;
      end = next.end;
    }
    return { from: block.from + start, to: block.from + end };
  }
  return null;
}

/** Expand an empty primary selection to the word under the caret; non-empty is returned unchanged. */
export function expandOccurrenceSelection(
  doc: TextDocument,
  primary: DocRange,
): DocRange | null {
  const from = Math.min(primary.from, primary.to);
  const to = Math.max(primary.from, primary.to);
  if (from !== to) return { from, to };
  return wordRangeAt(doc.blocks, from);
}

export function rangesConflict(a: DocRange, b: DocRange): boolean {
  if (a.from === a.to && b.from === b.to) return a.from === b.from;
  if (a.from === a.to) return b.from <= a.from && a.from <= b.to;
  if (b.from === b.to) return a.from <= b.from && b.from <= a.to;
  return a.from < b.to && b.from < a.to;
}

/** All non-overlapping occurrences of `query` inside individual blocks. */
export function collectMatches(
  doc: TextDocument,
  query: string,
): DocRange[] {
  if (!query) return [];
  const found: DocRange[] = [];
  for (const block of doc.blocks) {
    let index = 0;
    while (index <= block.text.length - query.length) {
      const hit = block.text.indexOf(query, index);
      if (hit < 0) break;
      found.push({ from: block.from + hit, to: block.from + hit + query.length });
      index = hit + query.length;
    }
  }
  return found;
}

export interface OccurrenceOptions {
  /** Ranges already occupied (extras, etc.) that must be skipped. */
  covered?: readonly DocRange[];
  /** Keep searching from the start after reaching the document end (default true). */
  wrap?: boolean;
  /** Allow returning the primary/base range itself (default false). */
  includePrimary?: boolean;
  /** Cap for `findAllOccurrences`; defaults to MAX_MULTI_CURSORS - 1. */
  limit?: number;
}

function isCovered(candidate: DocRange, covered: readonly DocRange[]): boolean {
  for (const range of covered) {
    if (rangesConflict(candidate, range)) return true;
  }
  return false;
}

/**
 * Next occurrence of the primary selection's text (or the word at an empty
 * caret), searching forward from the primary and wrapping to the start.
 * Never matches across text blocks and is case-sensitive.
 */
export function nextOccurrence(
  doc: TextDocument,
  primary: DocRange,
  options: OccurrenceOptions = {},
): DocRange | null {
  const base = expandOccurrenceSelection(doc, primary);
  if (!base) return null;
  const query = rangeText(doc, base);
  if (!query) return null;
  const covered = [...(options.covered ?? []).map((r) => ({
    from: Math.min(r.from, r.to),
    to: Math.max(r.from, r.to),
  }))];
  if (!options.includePrimary) covered.push(base);
  const matches = collectMatches(doc, query);
  // Prefer matches strictly after the primary; the primary itself is covered.
  for (const candidate of matches) {
    if (candidate.from < base.to) continue;
    if (!isCovered(candidate, covered)) return candidate;
  }
  if (options.wrap === false) return null;
  for (const candidate of matches) {
    if (candidate.from >= base.from) break;
    if (!isCovered(candidate, covered)) return candidate;
  }
  return null;
}

/** Every other occurrence of the primary's word/text (up to the cursor cap). */
export function findAllOccurrences(
  doc: TextDocument,
  primary: DocRange,
  options: OccurrenceOptions = {},
): DocRange[] {
  const base = expandOccurrenceSelection(doc, primary);
  if (!base) return [];
  const query = rangeText(doc, base);
  if (!query) return [];
  const covered: DocRange[] = [
    ...(options.covered ?? []).map((r) => ({
      from: Math.min(r.from, r.to),
      to: Math.max(r.from, r.to),
    })),
  ];
  if (!options.includePrimary) covered.push(base);
  const limit = Math.max(0, options.limit ?? MAX_MULTI_CURSORS - 1);
  const out: DocRange[] = [];
  for (const match of collectMatches(doc, query)) {
    if (out.length >= limit) break;
    if (isCovered(match, covered)) continue;
    out.push(match);
    covered.push(match);
  }
  return out;
}
