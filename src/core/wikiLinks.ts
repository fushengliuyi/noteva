import type { WorkspaceNote } from "../types/workspace";

export interface ParsedWikiLink {
  /** Target note name (before `|` and `#`), trimmed. */
  target: string;
  /** Optional display alias after `|`. */
  label: string | null;
}

export interface WikiLinkAtOffset extends ParsedWikiLink {
  from: number;
  to: number;
  raw: string;
}

/**
 * Parse the inside of `[[...]]`: `[[笔记]]`, `[[笔记|显示名]]`,
 * `[[笔记#标题|显示名]]`. Returns null when there is no target.
 */
export function parseWikiLinkInner(inner: string): ParsedWikiLink | null {
  const pipe = inner.indexOf("|");
  const targetPart = pipe >= 0 ? inner.slice(0, pipe) : inner;
  const labelPart = pipe >= 0 ? inner.slice(pipe + 1).trim() : "";
  const hash = targetPart.indexOf("#");
  const target = (hash >= 0 ? targetPart.slice(0, hash) : targetPart).trim();
  if (!target) return null;
  return { target, label: labelPart ? labelPart : null };
}

/**
 * Locate the `[[...]]` link covering a character offset in a plain text block.
 * The offset may sit on either side of the brackets (ProseMirror click
 * positions are caret positions between characters), hence the inclusive end.
 */
export function findWikiLinkAtOffset(
  text: string,
  offset: number,
): WikiLinkAtOffset | null {
  const pattern = /\[\[([^\[\]\n]+?)\]\]/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const from = match.index;
    const to = from + match[0].length;
    if (offset < from || offset > to) continue;
    const parsed = parseWikiLinkInner(match[1]);
    if (!parsed) continue;
    return {
      ...parsed,
      from,
      to,
      raw: match[0],
    };
  }
  return null;
}

function stripMarkdownExt(value: string): string {
  return value.replace(/\.(md|markdown)$/i, "");
}

/**
 * Resolve a wiki-link target against notes in the opened folder: sub-path
 * (`docs/spec`), file name with extension, or the extension-less title all
 * match case-insensitively. No filesystem lookup happens here; App opens the
 * resolved note only after the allow-list accepts its absolute path.
 */
export function resolveWikiNote(
  notes: WorkspaceNote[],
  target: string,
): WorkspaceNote | null {
  const cleaned = target
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "");
  if (!cleaned) return null;
  const wanted = cleaned.toLowerCase();
  const wantedTitle = stripMarkdownExt(wanted);

  const exactRel = notes.find((note) => {
    const rel = note.relPath.toLowerCase();
    return rel === wanted || stripMarkdownExt(rel) === wantedTitle;
  });
  if (exactRel) return exactRel;

  const exactName = notes.find(
    (note) => note.fileName.toLowerCase() === wanted,
  );
  if (exactName) return exactName;

  const byTitle = notes.find(
    (note) =>
      note.title.toLowerCase() === wanted ||
      note.title.toLowerCase() === wantedTitle,
  );
  return byTitle ?? null;
}

/** Markdown written into the document when a completion is accepted. */
export function formatWikiLink(note: WorkspaceNote): string {
  return `[[${note.title}]]`;
}

/** The `[[query` trigger immediately before the caret, if any. */
export function matchWikiTrigger(textBeforeCaret: string): {
  query: string;
  /** Characters to delete (the `[[` plus what was typed). */
  length: number;
} | null {
  const match = /\[\[([^\[\]\n|]*)$/.exec(textBeforeCaret);
  if (!match) return null;
  return { query: match[1], length: match[0].length };
}
