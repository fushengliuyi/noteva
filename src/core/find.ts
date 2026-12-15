/**
 * In-document find helpers shared by the Markdown find bar. Kept pure so the
 * matching rules (case sensitivity, non-overlapping hits) are unit-tested.
 */

export interface FindOccurrence {
  /** Inclusive start offset inside the searched text. */
  start: number;
  /** Exclusive end offset inside the searched text. */
  end: number;
}

/**
 * All non-overlapping occurrences of `needle` in `text`. An empty needle never
 * matches. Matching is case-insensitive unless `caseSensitive` is true; the
 * returned offsets always refer to the original `text`.
 */
export function findOccurrences(
  text: string,
  needle: string,
  caseSensitive = false,
): FindOccurrence[] {
  if (!needle) return [];
  const haystack = caseSensitive ? text : text.toLowerCase();
  const search = caseSensitive ? needle : needle.toLowerCase();
  const out: FindOccurrence[] = [];
  let cursor = 0;
  while (cursor + search.length <= haystack.length) {
    const hit = haystack.indexOf(search, cursor);
    if (hit < 0) break;
    out.push({ start: hit, end: hit + search.length });
    cursor = hit + search.length;
  }
  return out;
}

/** One inline text node of a textblock: its text and the document position of its first character. */
export interface FindSpan {
  text: string;
  docFrom: number;
}

/** A match in document coordinates (ProseMirror positions). */
export interface FindDocRange {
  from: number;
  to: number;
}

/**
 * Compile a user-entered regex for the find bar. Returns null for invalid
 * patterns so the UI can show a quiet hint instead of throwing.
 */
export function compileFindRegex(
  pattern: string,
  caseSensitive = false,
): RegExp | null {
  if (!pattern) return null;
  try {
    return new RegExp(pattern, caseSensitive ? "g" : "gi");
  } catch {
    return null;
  }
}

export interface RegexFindOccurrence extends FindOccurrence {
  /** Full match at index 0, captures after it (same shape as RegExp.exec). */
  groups: string[];
}

/**
 * Regex variant of `findOccurrences`. Zero-width matches (e.g. the trailing
 * empty hit of `.*`) are skipped and force `lastIndex` forward so the scan
 * always terminates.
 */
export function findRegexOccurrences(
  text: string,
  pattern: string,
  caseSensitive = false,
): RegexFindOccurrence[] {
  const regex = compileFindRegex(pattern, caseSensitive);
  if (!regex) return [];
  const out: RegexFindOccurrence[] = [];
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text))) {
    if (match[0].length === 0) {
      regex.lastIndex = match.index + 1;
      continue;
    }
    out.push({
      start: match.index,
      end: match.index + match[0].length,
      groups: [...match],
    });
    if (regex.lastIndex === match.index) {
      regex.lastIndex = match.index + match[0].length;
    }
  }
  return out;
}

export interface RegexFindHit extends FindDocRange {
  groups: string[];
}

function spanOffsetToDoc(spans: FindSpan[], offset: number): number {
  let consumed = 0;
  for (const span of spans) {
    if (offset <= consumed + span.text.length) {
      return span.docFrom + (offset - consumed);
    }
    consumed += span.text.length;
  }
  const last = spans[spans.length - 1];
  return last.docFrom + last.text.length;
}

/**
 * All non-overlapping occurrences of `needle` across one textblock's inline
 * text nodes, returned in document coordinates.
 *
 * Inline marks (bold, italic, links, inline code, highlight) split a paragraph
 * into several text nodes while keeping their document positions contiguous,
 * so a phrase crossing styling boundaries must still match. A gap between
 * spans (a hard break or an inline atom) starts a new searchable run instead
 * of pretending those lines are adjacent.
 */
export function findRangesInSpans(
  spans: FindSpan[],
  needle: string,
  caseSensitive = false,
): FindDocRange[] {
  if (!needle || spans.length === 0) return [];
  const out: FindDocRange[] = [];
  let run: FindSpan[] = [];
  let runText = "";

  const flush = () => {
    if (runText) {
      for (const hit of findOccurrences(runText, needle, caseSensitive)) {
        out.push({
          from: spanOffsetToDoc(run, hit.start),
          to: spanOffsetToDoc(run, hit.end),
        });
      }
    }
    run = [];
    runText = "";
  };

  for (const span of spans) {
    if (run.length > 0) {
      const prev = run[run.length - 1];
      if (span.docFrom !== prev.docFrom + prev.text.length) flush();
    }
    run.push(span);
    runText += span.text;
  }
  flush();
  return out;
}

/**
 * Regex variant of `findRangesInSpans`: same run-splitting rules, plus the
 * capture groups of each hit so replacements can expand `$1` / `$&`.
 */
export function findRegexRangesInSpans(
  spans: FindSpan[],
  pattern: string,
  caseSensitive = false,
): RegexFindHit[] {
  if (!pattern || spans.length === 0) return [];
  const out: RegexFindHit[] = [];
  let run: FindSpan[] = [];
  let runText = "";

  const flush = () => {
    if (runText) {
      for (const hit of findRegexOccurrences(runText, pattern, caseSensitive)) {
        out.push({
          from: spanOffsetToDoc(run, hit.start),
          to: spanOffsetToDoc(run, hit.end),
          groups: hit.groups,
        });
      }
    }
    run = [];
    runText = "";
  };

  for (const span of spans) {
    if (run.length > 0) {
      const prev = run[run.length - 1];
      if (span.docFrom !== prev.docFrom + prev.text.length) flush();
    }
    run.push(span);
    runText += span.text;
  }
  flush();
  return out;
}

/**
 * Expand the replacement syntax supported by the find bar: `$$` (literal $),
 * `$&` (whole match) and `$1`…`$9` (capture groups). Unknown `$x` stays as
 * typed so ordinary replacement text is never silently mangled.
 */
export function expandRegexReplacement(
  groups: string[],
  replacement: string,
): string {
  return replacement.replace(/\$(\$|&|\d)/g, (whole, token: string) => {
    if (token === "$") return "$";
    if (token === "&") return groups[0] ?? "";
    const index = Number(token);
    // Mirror String.replace: a reference to a group the pattern lacks stays
    // literal; `$0` is not special either.
    if (index === 0 || index >= groups.length) return whole;
    return groups[index] ?? "";
  });
}
