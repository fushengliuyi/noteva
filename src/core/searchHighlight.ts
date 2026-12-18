export interface HighlightSegment {
  text: string;
  match: boolean;
}

/**
 * Split `text` into alternating plain / matched segments for a case-insensitive
 * keyword highlight (used by the full-text search preview).
 */
export function splitHighlightSegments(
  text: string,
  keyword: string,
): HighlightSegment[] {
  const needle = keyword.trim();
  if (!needle) return [{ text, match: false }];
  const lowerText = text.toLowerCase();
  const lowerNeedle = needle.toLowerCase();
  const out: HighlightSegment[] = [];
  let start = 0;
  let index = lowerText.indexOf(lowerNeedle, start);
  while (index !== -1) {
    if (index > start) {
      out.push({ text: text.slice(start, index), match: false });
    }
    out.push({ text: text.slice(index, index + needle.length), match: true });
    start = index + needle.length;
    index = lowerText.indexOf(lowerNeedle, start);
  }
  if (start < text.length) {
    out.push({ text: text.slice(start), match: false });
  }
  return out.length > 0 ? out : [{ text, match: false }];
}
