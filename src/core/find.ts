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
