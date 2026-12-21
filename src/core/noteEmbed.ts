import { isImageEmbedTarget } from "./imagePath";
import { parseWikiLinkInner, type ParsedWikiLink } from "./wikiLinks";

export const NOTE_EMBED_SOURCE_ATTR = "data-note-embed-source";
export const NOTE_EMBED_TARGET_ATTR = "data-note-embed-target";
export const NOTE_EMBED_LABEL_ATTR = "data-note-embed-label";
export const NOTE_EMBED_HEADING_ATTR = "data-note-embed-heading";

export interface ParsedNoteEmbed extends ParsedWikiLink {
  /** Exact source line, including any leading/trailing spaces. */
  source: string;
  /** Matched source including its trailing newline (when present). */
  raw: string;
}

/**
 * A block is a note embed only when the whole line (up to 0–3 leading spaces
 * and surrounding trailing spaces/tabs) is `![[...]]`. Four-space or tab
 * indentation is Markdown indented code, and image embeds (`![[img.png]]`)
 * stay on the existing wiki-image path; inline occurrences stay plain text.
 */
export function matchNoteEmbedLine(src: string): ParsedNoteEmbed | null {
  const match = /^( {0,3})!\[\[([^\[\]\n]+?)\]\]([ \t]*)(?:\r?\n|$)/.exec(
    src,
  );
  if (!match) return null;
  const parsed = parseWikiLinkInner(match[2]);
  if (!parsed || isImageEmbedTarget(parsed.target)) return null;
  return {
    ...parsed,
    raw: match[0],
    source: `${match[1]}![[${match[2]}]]${match[3]}`,
  };
}

export function formatNoteEmbed(target: string): string {
  return `![[${target}]]`;
}
