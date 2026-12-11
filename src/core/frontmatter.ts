/**
 * Pure helpers for the optional YAML frontmatter block (`---\n...\n---`) at the
 * top of a Markdown file. Kept free of `marked`/`dompurify` so lightweight
 * importers (e.g. the outline panel) do not pull the heavy Markdown pipeline
 * into the initial bundle.
 */

export interface FrontmatterSplit {
  frontmatter: string | null;
  body: string;
}

/**
 * Split an optional YAML frontmatter block from the top of a Markdown file so
 * TipTap edits pure body content while frontmatter is preserved losslessly.
 */
export function extractFrontmatter(markdown: string): FrontmatterSplit {
  const normalized = markdown.replace(/\r\n/g, "\n");
  const match = normalized.match(/^---\n([\s\S]*?)\n---(?:\n+|$)/);
  if (!match) {
    return { frontmatter: null, body: normalized };
  }
  return {
    frontmatter: match[1],
    body: normalized.slice(match[0].length),
  };
}

export function combineFrontmatter(
  frontmatter: string | null,
  body: string,
): string {
  if (frontmatter === null) return body;
  const trimmedFm = frontmatter.replace(/\r\n/g, "\n").trimEnd();
  const cleanBody = body.replace(/^\n+/, "");
  return `---\n${trimmedFm}\n---\n\n${cleanBody}`;
}