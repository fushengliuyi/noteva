/**
 * Heuristic for "smart Markdown paste": does a plain-text clipboard payload
 * carry Markdown that should be rendered as rich blocks instead of inserted
 * verbatim?
 *
 * Deliberately conservative. Block syntax is matched only at the start of a
 * line (so a sentence that merely mentions `#` or `-` never triggers), and
 * inline syntax requires a well-formed, closed pair (`**…**`, `[…](…)`,
 * `` `…` ``, `~~…~~`). A paste that matches nothing here keeps the default
 * plain-text behavior; Ctrl/Cmd+Shift+V always bypasses the parser.
 */

/** Structural Markdown: headings, lists, fences, quotes, tables, rules. */
const BLOCK_PATTERNS: RegExp[] = [
  // ATX heading: one to six `#` followed by required whitespace + text.
  /^#{1,6}[ \t]+\S/m,
  // Fenced code block (``` or ~~~).
  /^[ \t]*(?:```|~~~)/m,
  // Bullet list item (also covers GFM task list `- [ ]`).
  /^[ \t]*[-*+][ \t]+\S/m,
  // Ordered list item.
  /^[ \t]*\d{1,9}[.)][ \t]+\S/m,
  // Blockquote / callout (`> text`, `> [!NOTE]`).
  /^>[ \t]*\S/m,
  // GFM table row: a line that starts and ends with a pipe.
  /^[ \t]*\|.+\|[ \t]*$/m,
  // Thematic break (`---`, `***`, `___` alone on a line).
  /^[ \t]*(?:-{3,}|\*{3,}|_{3,})[ \t]*$/m,
];

/** Inline Markdown: bold, links, inline code, strikethrough. */
const INLINE_PATTERNS: RegExp[] = [
  /\*\*[^\s*][^*\n]*\*\*/, // **bold**
  /\[[^\]\n]+\]\([^)\s]+\)/, // [text](url)
  /`[^`\n]+`/, // `inline code`
  /~~[^\s~][^~\n]*~~/, // ~~strikethrough~~
];

export function looksLikeMarkdown(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 2) return false;
  if (BLOCK_PATTERNS.some((re) => re.test(trimmed))) return true;
  return INLINE_PATTERNS.some((re) => re.test(trimmed));
}
