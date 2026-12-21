import type { WorkspaceNote } from "../types/workspace";

export interface ParsedWikiLink {
  /** Target note name (before `|` and `#`), trimmed. */
  target: string;
  /** Optional display alias after `|`. */
  label: string | null;
  /** Optional heading fragment after `#`. */
  heading: string | null;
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
  const headingPart =
    hash >= 0 ? targetPart.slice(hash + 1).trim() : "";
  if (!target) return null;
  return {
    target,
    label: labelPart ? labelPart : null,
    heading: headingPart ? headingPart : null,
  };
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
 * match case-insensitively. Bare targets prefer a note in the same folder as
 * `fromPath`. No filesystem lookup happens here; App opens the resolved note
 * only after the allow-list accepts its absolute path.
 */
export function resolveWikiNote(
  notes: WorkspaceNote[],
  target: string,
  fromPath?: string | null,
): WorkspaceNote | null {
  const cleaned = target
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "");
  if (!cleaned) return null;
  const wanted = cleaned.toLowerCase();
  const wantedTitle = stripMarkdownExt(wanted);

  const matchesPath = (note: WorkspaceNote) => {
    const rel = note.relPath.toLowerCase();
    return rel === wanted || stripMarkdownExt(rel) === wantedTitle;
  };
  const matchesName = (note: WorkspaceNote) =>
    note.fileName.toLowerCase() === wanted;
  const matchesTitle = (note: WorkspaceNote) => {
    const title = note.title.toLowerCase();
    return title === wanted || title === wantedTitle;
  };

  const exactRel = notes.find(matchesPath);
  if (exactRel) return exactRel;

  // Bare links (`[[笔记]]`) prefer a sibling note over a same-named note in
  // another folder, matching Obsidian's ambiguity rule.
  if (fromPath && !cleaned.includes("/")) {
    const fromDir = dirnameLower(fromPath);
    const sameDir = notes.find(
      (note) =>
        dirnameLower(note.absolutePath) === fromDir &&
        (matchesName(note) || matchesTitle(note)),
    );
    if (sameDir) return sameDir;
  }

  const exactName = notes.find(matchesName);
  if (exactName) return exactName;

  const byTitle = notes.find(matchesTitle);
  return byTitle ?? null;
}

function dirnameLower(path: string): string {
  const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "");
  const index = normalized.lastIndexOf("/");
  return (index < 0 ? "" : normalized.slice(0, index)).toLowerCase();
}

/** Filter and rank workspace notes for the wiki-link / embed picker. */
export function filterWikiNotes(
  notes: WorkspaceNote[],
  query: string,
): WorkspaceNote[] {
  const q = query.trim().toLowerCase();
  if (!q) return notes;
  const scored: { note: WorkspaceNote; rank: number }[] = [];
  for (const note of notes) {
    const title = note.title.toLowerCase();
    const file = note.fileName.toLowerCase();
    const rel = note.relPath.toLowerCase();
    let rank: number;
    if (title === q) rank = 0;
    else if (title.startsWith(q)) rank = 1;
    else if (title.includes(q) || file.includes(q)) rank = 2;
    else if (rel.includes(q)) rank = 3;
    else continue;
    scored.push({ note, rank });
  }
  scored.sort(
    (a, b) =>
      a.rank - b.rank ||
      a.note.title.localeCompare(b.note.title, "zh-Hans-CN", {
        numeric: true,
        sensitivity: "base",
      }),
  );
  return scored.map((entry) => entry.note);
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
