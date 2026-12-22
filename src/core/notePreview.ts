/**
 * Read-only rendering for note-embed previews (#83).
 *
 * The preview is static sanitized HTML produced by the existing Markdown
 * pipeline, never a second ProseMirror instance. Everything that could fetch a
 * resource, navigate, or execute script is neutralized: images become inert
 * placeholders, links become spans, task-list inputs are gone, nested
 * `![[...]]` embeds become static cards (no recursion), and the result passes
 * through DOMPurify a second time with resource attributes forbidden.
 */
import DOMPurify from "dompurify";

import { extractFrontmatter } from "./frontmatter";
import { decodeHtmlSource } from "./htmlSafety";
import { markdownToHtml } from "./markdownCodec";
import {
  NOTE_EMBED_HEADING_ATTR,
  NOTE_EMBED_LABEL_ATTR,
  NOTE_EMBED_SOURCE_ATTR,
  NOTE_EMBED_TARGET_ATTR,
} from "./noteEmbed";

const PREVIEW_FORBID_TAGS = [
  "script",
  "iframe",
  "object",
  "embed",
  "style",
  "link",
  "meta",
  "base",
  "form",
  "input",
  "button",
  "select",
  "option",
  "textarea",
  "svg",
  "math",
  "video",
  "audio",
  "source",
  "track",
  "canvas",
  "template",
  "noscript",
];

const PREVIEW_FORBID_ATTR = [
  "style",
  "srcdoc",
  "formaction",
  "xlink:href",
  "action",
  "src",
  "srcset",
  "href",
  "poster",
  "background",
  "ping",
  "data",
  "codebase",
  "cite",
  "longdesc",
  "usemap",
  "manifest",
  "profile",
];

const PREVIEW_ADD_ATTR = [
  "data-type",
  "data-checked",
  "data-align",
  "data-hard-break-style",
  "data-footnote-id",
  "data-footnote-source",
  "data-footnote-gap",
  "data-footnote-number",
  "data-width",
  "data-height",
  "align",
  "width",
  "height",
  "colspan",
  "rowspan",
  "start",
  "open",
  "title",
  "alt",
  "target",
  "rel",
];

/** Attributes stripped from every element before returning preview HTML. */
const RESOURCE_ATTRS = new Set([
  "src",
  "srcset",
  "href",
  "xlink:href",
  "action",
  "formaction",
  "poster",
  "background",
  "ping",
  "srcdoc",
  "data",
  "codebase",
  "cite",
  "longdesc",
  "usemap",
  "manifest",
  "profile",
]);

function previewImageLabel(img: Element): string {
  const alt = (img.getAttribute("alt") ?? "").trim();
  if (alt) return alt;
  const src = img.getAttribute("data-md-src") ?? img.getAttribute("src") ?? "";
  const cleaned = src.split(/[?#]/, 1)[0] ?? "";
  const base = cleaned.split(/[\\/]/).pop() ?? "";
  return base.trim() || "图片";
}

function buildNestedEmbedCard(doc: Document, embed: Element): Element {
  const source = decodeHtmlSource(
    embed.getAttribute(NOTE_EMBED_SOURCE_ATTR) ?? "",
  );
  const target = (embed.getAttribute(NOTE_EMBED_TARGET_ATTR) ?? "").trim();
  const label = (embed.getAttribute(NOTE_EMBED_LABEL_ATTR) ?? "").trim();
  const heading = (embed.getAttribute(NOTE_EMBED_HEADING_ATTR) ?? "").trim();
  const targetWithHeading = heading ? `${target}#${heading}` : target;
  const title = label || targetWithHeading || source.trim() || "嵌入笔记";

  const card = doc.createElement("div");
  card.className = "noteva-preview-embed";
  card.setAttribute("data-type", "preview-embed");

  const titleEl = doc.createElement("span");
  titleEl.className = "noteva-preview-embed-title";
  titleEl.textContent = title;
  card.appendChild(titleEl);

  const metaEl = doc.createElement("span");
  metaEl.className = "noteva-preview-embed-meta";
  metaEl.textContent =
    label && targetWithHeading
      ? `${targetWithHeading} · 嵌套嵌入`
      : "嵌套嵌入 · 预览中不展开";
  card.appendChild(metaEl);
  return card;
}

/**
 * Render Markdown into static, read-only preview HTML for a note-embed card.
 * Frontmatter is omitted; note embeds inside the target render as inert static
 * cards so no recursive read or render is triggered.
 */
export function renderNotePreviewHtml(markdown: string): string {
  const { body } = extractFrontmatter(markdown);
  const html = markdownToHtml(body);
  const doc = new DOMParser().parseFromString(html, "text/html");

  // Images never load in preview, local or remote: swap for a text placeholder.
  doc.querySelectorAll("img").forEach((img) => {
    const placeholder = doc.createElement("span");
    placeholder.className = "noteva-preview-media";
    placeholder.setAttribute("data-preview-placeholder", "image");
    placeholder.textContent = previewImageLabel(img);
    img.replaceWith(placeholder);
  });

  // Nested note embeds stay static cards; never recurse into their targets.
  doc.querySelectorAll('[data-type="note-embed"]').forEach((embed) => {
    embed.replaceWith(buildNestedEmbedCard(doc, embed));
  });

  // Links are read-only labels in preview so clicking cannot navigate away.
  doc.querySelectorAll("a").forEach((link) => {
    const span = doc.createElement("span");
    span.className = "noteva-preview-link";
    while (link.firstChild) span.appendChild(link.firstChild);
    link.replaceWith(span);
  });

  // No form controls can survive into preview.
  doc
    .querySelectorAll("input, button, select, option, textarea, form")
    .forEach((el) => el.remove());

  // Scrub event handlers and anything that could point at a resource.
  doc.body.querySelectorAll("*").forEach((el) => {
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      if (name.startsWith("on") || RESOURCE_ATTRS.has(name)) {
        el.removeAttribute(attr.name);
      }
    }
  });

  return DOMPurify.sanitize(doc.body.innerHTML, {
    USE_PROFILES: { html: true },
    ADD_TAGS: ["mark", "details", "summary", "kbd", "sub", "sup", "center"],
    ADD_ATTR: PREVIEW_ADD_ATTR,
    FORBID_TAGS: PREVIEW_FORBID_TAGS,
    FORBID_ATTR: PREVIEW_FORBID_ATTR,
  });
}
