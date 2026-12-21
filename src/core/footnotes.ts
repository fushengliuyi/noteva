export interface FootnoteDefinitionBlock {
  id: string;
  /** Original definition source, without trailing blank lines. */
  raw: string;
  /** Markdown body with the `[^id]:` prefix and 4-space indent removed. */
  body: string;
  /** Exact newline sequence between this definition and the next one. */
  gapAfter: string;
}

const FOOTNOTE_DEF_RE =
  /^\[\^([^\]\s]+)\]:[ \t]?([^\n]*)((?:\n(?:[ \t]*\n)*[ \t]+[^\n]*)*)/;

function stripContinuationIndent(line: string): string {
  if (line.startsWith("    ")) return line.slice(4);
  if (line.startsWith("\t")) return line.slice(1);
  return line.trim().length === 0 ? "" : line;
}

/**
 * Parse one footnote definition block at the start of `src`, including
 * indented continuation lines and paragraphs separated by blank lines.
 * Returns null when the text is not a footnote definition.
 */
export function parseFootnoteDefinitionBlock(
  src: string,
): FootnoteDefinitionBlock | null {
  const match = FOOTNOTE_DEF_RE.exec(src);
  if (!match) return null;

  const raw = match[0];
  const rest = src.slice(raw.length);
  const gapMatch = /^(\n(?:[ \t]*\n)*)(?=\[\^[^\]\s]+\]:)/.exec(rest);
  const gapAfter = gapMatch ? gapMatch[1] : "\n";

  const continuation = match[3] ? match[3].split("\n").slice(1) : [];
  const bodyLines = [match[2], ...continuation.map(stripContinuationIndent)];
  const body = bodyLines.join("\n");

  return { id: match[1], raw, body, gapAfter };
}

/** Recover the Markdown body from a stored footnote definition source. */
export function footnoteBodyFromSource(source: string): string {
  const parsed = parseFootnoteDefinitionBlock(source);
  if (parsed) return parsed.body;
  const newline = source.indexOf("\n");
  if (newline < 0) return "";
  return source
    .slice(newline + 1)
    .split("\n")
    .map(stripContinuationIndent)
    .join("\n");
}

/**
 * Number footnotes by first reference occurrence. Unreferenced definitions
 * receive subsequent numbers in document order so they remain deterministic.
 */
export function footnoteNumberMap(
  referenceIds: string[],
  definitionIds: string[] = [],
): Map<string, number> {
  const numbers = new Map<string, number>();
  let next = 1;
  for (const id of referenceIds) {
    if (!id || numbers.has(id)) continue;
    numbers.set(id, next);
    next += 1;
  }
  for (const id of definitionIds) {
    if (!id || numbers.has(id)) continue;
    numbers.set(id, next);
    next += 1;
  }
  return numbers;
}
