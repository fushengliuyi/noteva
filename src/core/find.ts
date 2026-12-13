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
