import { extractFrontmatter } from "./frontmatter";
import { parseFrontmatterFields, normalizeTags } from "./frontmatterProps";

const TAG_BODY = String.raw`[\p{L}\p{N}_\/-]+`;
const TAG_RE = new RegExp(String.raw`(^|[^\p{L}\p{N}_\/&#])#(${TAG_BODY})`, "gu");

function cleanTag(raw: string): string {
  return raw.replace(/[\/-]+$/g, "").trim();
}

function isValidTag(tag: string): boolean {
  return tag.length > 0 && /[\p{L}_]/u.test(tag);
}

/**
 * Remove spans where a `#` is not a tag: fenced code blocks, inline code,
 * URLs (including anchor fragments), link destinations and wiki-link anchors.
 */
function stripNonProse(markdown: string): string {
  const lines = markdown.split("\n");
  const out: string[] = [];
  let fence: { char: string; length: number } | null = null;
  for (const line of lines) {
    const fenceMatch = line.match(/^[ \t]{0,3}(`{3,}|~{3,})/);
    if (fence) {
      if (fenceMatch) {
        const marker = fenceMatch[1];
        if (marker[0] === fence.char && marker.length >= fence.length) {
          fence = null;
        }
      }
      out.push("");
      continue;
    }
    if (fenceMatch) {
      fence = { char: fenceMatch[1][0], length: fenceMatch[1].length };
      out.push("");
      continue;
    }
    let text = line;
    // Inline code spans: drop backtick-delimited content.
    text = text.replace(/(`+)([^`]|(?!\1)`)*?\1/g, " ");
    // Autolinks / bare URLs and markdown link destinations.
    text = text.replace(/<https?:\/\/[^>]*>/gi, " ");
    text = text.replace(/https?:\/\/[^\s)>\]]+/gi, " ");
    text = text.replace(/www\.[^\s)>\]]+/gi, " ");
    text = text.replace(/\]\([^)]*\)/g, "] ");
    text = text.replace(/^\s{0,3}\[[^\]]+\]:\s*\S+.*$/g, " ");
    // Wiki links: keep an optional display label, drop `#anchor` fragments.
    text = text.replace(
      /!?\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|([^\]]+))?\]\]/g,
      (_m, page: string, label: string | undefined) => ` ${label ?? page} `,
    );
    // HTML tags/attributes (URLs already stripped above).
    text = text.replace(/<[^>]+>/g, " ");
    out.push(text);
  }
  return out.join("\n");
}

/** Extract `#tag` mentions from Markdown prose (code and URLs excluded). */
export function extractBodyTags(markdown: string): string[] {
  const { body } = extractFrontmatter(markdown);
  const prose = stripNonProse(body);
  const tags: string[] = [];
  for (const match of prose.matchAll(TAG_RE)) {
    const tag = cleanTag(match[2]);
    if (isValidTag(tag)) tags.push(tag);
  }
  return normalizeTags(tags);
}

/** Tags declared in YAML frontmatter (`tags: [...]` or a block list). */
export function extractFrontmatterTags(markdown: string): string[] {
  const { frontmatter } = extractFrontmatter(markdown);
  if (frontmatter === null) return [];
  const tags: string[] = [];
  for (const field of parseFrontmatterFields(frontmatter)) {
    if (field.type === "tags" && Array.isArray(field.value)) {
      tags.push(...field.value);
    }
  }
  return normalizeTags(tags);
}

/** Union of frontmatter and body tags, deduped case-insensitively. */
export function extractTags(markdown: string): string[] {
  return normalizeTags([
    ...extractFrontmatterTags(markdown),
    ...extractBodyTags(markdown),
  ]);
}

export interface TagFilter {
  /** Tag text without leading `#` or `tag:`. May be empty after bare `#`. */
  query: string;
}

/**
 * Recognize `#tag` / `tag:tag` quick-open queries. Returns null for ordinary
 * filename searches.
 */
export function parseTagFilter(input: string): TagFilter | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  if (/^tag:/i.test(trimmed)) {
    return { query: trimmed.slice(4).trim().replace(/^#+/, "").trim() };
  }
  if (trimmed.startsWith("#")) {
    return { query: trimmed.replace(/^#+/, "").trim() };
  }
  return null;
}

function normalizeQuery(query: string): string {
  return query.trim().replace(/^#+/, "").toLowerCase();
}

/**
 * Hierarchical prefix match: `项目` matches `项目/子主题`, `项目/子` matches it
 * too. Empty query matches every tag (used by the tag picker).
 */
export function tagMatchesQuery(tag: string, query: string): boolean {
  const q = normalizeQuery(query);
  if (!q) return true;
  const t = tag.toLowerCase();
  return t === q || t.startsWith(q.endsWith("/") ? q : `${q}/`) || t.startsWith(q);
}

/** True when any of `tags` satisfies the hierarchical prefix query. */
export function tagsMatchQuery(tags: string[], query: string): boolean {
  const q = normalizeQuery(query);
  if (!q) return false;
  return tags.some((tag) => tagMatchesQuery(tag, q));
}

/**
 * Find a `#tag` token covering `offset` in plain text (used for Ctrl/Cmd+click
 * and reading-mode clicks inside ProseMirror text nodes).
 */
export function tagAtTextOffset(text: string, offset: number): string | null {
  const clamp = Math.max(0, Math.min(text.length, offset));
  for (const match of text.matchAll(TAG_RE)) {
    const start = (match.index ?? 0) + match[1].length;
    const end = start + 1 + match[2].length;
    if (clamp < start || clamp > end) continue;
    const tag = cleanTag(match[2]);
    if (isValidTag(tag)) return tag;
  }
  return null;
}
