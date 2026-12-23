import type { Node as PMNode } from "@tiptap/pm/model";

const WHITESPACE_RE = /\s/u;
const SLUG_KEEP_RE = /[\p{L}\p{N}\p{M}_-]/u;
const NUMBER_PREFIX_RE = /^\d+(?:\.\d+)*[\s._-]*/;

/**
 * GitHub-style heading slug: lower-case, drop Unicode punctuation/symbols,
 * keep letters/numbers/combining marks (CJK included), `-` and `_`, and
 * collapse whitespace runs into a single `-`.
 */
export function headingSlug(text: string): string {
  const lower = text.trim().toLowerCase();
  let out = "";
  let pendingDash = false;
  for (const ch of lower) {
    if (WHITESPACE_RE.test(ch)) {
      pendingDash = true;
      continue;
    }
    if (!SLUG_KEEP_RE.test(ch)) continue;
    if (pendingDash && out.length > 0) out += "-";
    pendingDash = false;
    out += ch;
  }
  return out;
}

/**
 * Assign unique slugs to headings in document order: duplicate bases gain
 * `-1`, `-2`, …; headings whose slug is empty fall back to
 * `noteva-sec-${index + 1}` (used by exported HTML ids) and take part in the
 * uniqueness set.
 */
export function assignHeadingSlugs(texts: string[]): string[] {
  const used = new Set<string>();
  return texts.map((text, index) => {
    const base = headingSlug(text) || `noteva-sec-${index + 1}`;
    let candidate = base;
    let suffix = 0;
    while (used.has(candidate)) {
      suffix += 1;
      candidate = `${base}-${suffix}`;
    }
    used.add(candidate);
    return candidate;
  });
}

/** True for a non-empty same-document anchor link such as `#标题` or `#a-b`. */
export function isSameDocumentAnchorLink(href: string): boolean {
  const trimmed = href.trim();
  if (!trimmed.startsWith("#")) return false;
  return trimmed.slice(1).trim().length > 0;
}

/**
 * Strip the leading `#` and surrounding whitespace, then percent-decode the
 * fragment. Malformed `%` sequences are kept literally instead of throwing.
 * Returns null when nothing remains.
 */
export function normalizeAnchorTarget(href: string): string | null {
  let raw = href.trim();
  if (raw.startsWith("#")) raw = raw.slice(1);
  raw = raw.trim();
  if (!raw) return null;
  try {
    raw = decodeURIComponent(raw);
  } catch {
    // Keep malformed percent sequences literal instead of failing the jump.
  }
  raw = raw.trim();
  return raw.length > 0 ? raw : null;
}

function stripHeadingNumberPrefix(text: string): string {
  return text.replace(NUMBER_PREFIX_RE, "").trim();
}

/**
 * Resolve an anchor href to a heading index in `headings` (already trimmed
 * texts, in document order). Matching order: exact text, case-insensitive
 * text, slug, numbering-prefix-tolerant text/slug, then a contains fallback.
 * Returns null when no heading matches.
 */
export function resolveHeadingIndex(
  headings: string[],
  href: string,
): number | null {
  const target = normalizeAnchorTarget(href);
  if (target === null) return null;
  const texts = headings.map((text) => text.trim());
  const targetLower = target.toLowerCase();

  // Exact original text, then case-insensitive text.
  let index = texts.indexOf(target);
  if (index >= 0) return index;
  index = texts.findIndex((text) => text.toLowerCase() === targetLower);
  if (index >= 0) return index;

  // Unique GitHub-style slugs; empty-slug headings are not addressable here.
  const baseSlugs = texts.map(headingSlug);
  const slugs = assignHeadingSlugs(texts);
  const targetSlug = headingSlug(target);
  if (targetSlug) {
    index = baseSlugs.findIndex(
      (base, i) => base !== "" && slugs[i] === targetSlug,
    );
    if (index >= 0) return index;
  }

  // Numbering-prefix tolerance: compare both sides without `1.1 ` / `1.1-`.
  const strippedTexts = texts.map(stripHeadingNumberPrefix);
  const strippedTarget = stripHeadingNumberPrefix(target);
  if (strippedTarget) {
    index = strippedTexts.findIndex(
      (text) => text !== "" && text === strippedTarget,
    );
    if (index >= 0) return index;
    const strippedLower = strippedTarget.toLowerCase();
    index = strippedTexts.findIndex(
      (text) => text !== "" && text.toLowerCase() === strippedLower,
    );
    if (index >= 0) return index;
    const strippedSlug = headingSlug(strippedTarget);
    if (strippedSlug) {
      index = strippedTexts.findIndex(
        (text) => text !== "" && headingSlug(text) === strippedSlug,
      );
      if (index >= 0) return index;
    }
  }

  // Contains fallback: first heading whose text (then slug) contains the target.
  index = texts.findIndex((text) => text.toLowerCase().includes(targetLower));
  if (index >= 0) return index;
  if (targetSlug) {
    index = baseSlugs.findIndex(
      (base, i) => base !== "" && slugs[i].includes(targetSlug),
    );
    if (index >= 0) return index;
  }
  return null;
}

/** Resolved heading anchor with its ProseMirror document range. */
export interface HeadingAnchorTarget {
  pos: number;
  end: number;
  text: string;
  occurrence: number;
}

/**
 * Resolve a same-document anchor href against the editor document. Headings
 * at any nesting depth (blockquotes, list items, callouts) are included;
 * empty-text headings are skipped. `occurrence` is the n-th exact-text
 * occurrence of the heading in document order.
 */
export function resolveHeadingAnchor(
  doc: PMNode,
  href: string,
): HeadingAnchorTarget | null {
  const headings: HeadingAnchorTarget[] = [];
  const seen = new Map<string, number>();
  doc.descendants((node, pos) => {
    if (node.type.name !== "heading") return true;
    const text = node.textContent.trim();
    if (!text) return true;
    const occurrence = seen.get(text) ?? 0;
    seen.set(text, occurrence + 1);
    headings.push({ pos, end: pos + node.nodeSize, text, occurrence });
    return true;
  });
  if (headings.length === 0) return null;
  const index = resolveHeadingIndex(
    headings.map((heading) => heading.text),
    href,
  );
  return index === null ? null : headings[index];
}
