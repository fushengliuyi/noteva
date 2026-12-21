import DOMPurify from "dompurify";

export type RawHtmlKind = "renderable" | "fallback" | "hidden" | "comment";

export const RAW_HTML_SOURCE_ATTR = "data-raw-html-source";
export const RAW_HTML_KIND_ATTR = "data-raw-html-kind";

const HIDDEN_RAW_HTML_TAGS = new Set([
  "script",
  "style",
  "iframe",
  "object",
  "embed",
]);

const RENDERABLE_RAW_HTML_TAGS = new Set([
  "a",
  "abbr",
  "address",
  "article",
  "aside",
  "b",
  "bdi",
  "bdo",
  "blockquote",
  "br",
  "caption",
  "center",
  "cite",
  "code",
  "col",
  "colgroup",
  "data",
  "dd",
  "del",
  "details",
  "dfn",
  "div",
  "dl",
  "dt",
  "em",
  "figcaption",
  "figure",
  "footer",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "i",
  "ins",
  "kbd",
  "li",
  "main",
  "mark",
  "nav",
  "ol",
  "p",
  "pre",
  "q",
  "rp",
  "rt",
  "ruby",
  "s",
  "samp",
  "section",
  "small",
  "span",
  "strong",
  "sub",
  "summary",
  "sup",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "time",
  "tr",
  "u",
  "ul",
  "var",
  "wbr",
]);

const RAW_HTML_PURIFY_CONFIG = {
  USE_PROFILES: { html: true },
  ADD_TAGS: [
    "details",
    "summary",
    "kbd",
    "sub",
    "sup",
    "mark",
    "center",
  ],
  ADD_ATTR: [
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
  ],
  FORBID_TAGS: [
    "script",
    "iframe",
    "object",
    "embed",
    "style",
    "form",
    "button",
    "textarea",
    "select",
    "option",
    "meta",
    "link",
    "base",
    "svg",
    "math",
  ],
  FORBID_ATTR: ["style", "srcdoc", "formaction", "xlink:href"],
};

/** Hex-encode UTF-8 source so raw unsafe markup never appears in sanitized HTML strings. */
export function encodeHtmlSource(source: string): string {
  const bytes = new TextEncoder().encode(source);
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
}

export function decodeHtmlSource(encoded: string): string {
  if (!encoded || encoded.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(encoded)) {
    return "";
  }
  const bytes = new Uint8Array(encoded.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Number.parseInt(encoded.slice(i * 2, i * 2 + 2), 16);
  }
  try {
    return new TextDecoder().decode(bytes);
  } catch {
    return "";
  }
}

export function classifyRawHtml(source: string): RawHtmlKind {
  const trimmed = source.trimStart();
  if (trimmed.startsWith("<!--")) return "comment";
  const match = /^<\s*([a-zA-Z][a-zA-Z0-9-]*)/.exec(trimmed);
  if (!match) return "fallback";
  const tag = match[1].toLowerCase();
  if (HIDDEN_RAW_HTML_TAGS.has(tag)) return "hidden";
  if (RENDERABLE_RAW_HTML_TAGS.has(tag)) return "renderable";
  return "fallback";
}

/**
 * Sanitize a raw HTML fragment for display only. The original source is kept
 * separately on the editor node and is what gets written back to Markdown.
 */
export function sanitizeRawHtmlFragment(source: string): string {
  return DOMPurify.sanitize(source, RAW_HTML_PURIFY_CONFIG);
}
