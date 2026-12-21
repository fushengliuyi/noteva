/**
 * Standalone, read-only HTML preview cleaning.
 *
 * This is deliberately separate from `htmlSafety.ts` (raw Markdown fragments,
 * no `style`/`svg`) and `clipboardHtml.ts` (paste normalization). A static
 * preview is rendered inside a fully sandboxed iframe with its own strict CSP,
 * so it can keep controlled layout CSS while every script, network URL and
 * Tauri/file reference is removed here.
 */

export const HTML_PREVIEW_MAX_BYTES = 512 * 1024;

export const HTML_PREVIEW_CSP =
  "default-src 'none'; connect-src 'none'; frame-src 'none'; worker-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; media-src data:; font-src data:; base-uri 'none'; form-action 'none'";

const ALLOWED_HTML_TAGS = new Set([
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
  "img",
  "ins",
  "kbd",
  "li",
  "main",
  "mark",
  "nav",
  "ol",
  "p",
  "picture",
  "pre",
  "q",
  "rp",
  "rt",
  "ruby",
  "s",
  "samp",
  "section",
  "small",
  "source",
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
  "audio",
  "video",
]);

// Removed with all descendants: active content, documents, form controls.
const DROP_WITH_CONTENT = new Set([
  "script",
  "noscript",
  "template",
  "iframe",
  "frame",
  "frameset",
  "object",
  "embed",
  "applet",
  "portal",
  "meta",
  "base",
  "link",
  "form",
  "input",
  "button",
  "select",
  "textarea",
  "option",
  "optgroup",
  "fieldset",
  "track",
  "canvas",
  "dialog",
  "math",
]);

const GLOBAL_ATTRS = new Set(["class", "id", "title", "lang", "dir"]);

const XHTML_NS = "http://www.w3.org/1999/xhtml";
const SVG_NS = "http://www.w3.org/2000/svg";
const SVG_TAG_NAMES: Record<string, string> = {
  svg: "svg",
  g: "g",
  path: "path",
  rect: "rect",
  circle: "circle",
  ellipse: "ellipse",
  line: "line",
  polyline: "polyline",
  polygon: "polygon",
  text: "text",
  tspan: "tspan",
  defs: "defs",
  lineargradient: "linearGradient",
  radialgradient: "radialGradient",
  stop: "stop",
  clippath: "clipPath",
  mask: "mask",
  use: "use",
  image: "image",
};

const SVG_ATTRS = new Set([
  "viewbox",
  "width",
  "height",
  "x",
  "y",
  "x1",
  "x2",
  "y1",
  "y2",
  "cx",
  "cy",
  "r",
  "rx",
  "ry",
  "d",
  "points",
  "fill",
  "fill-opacity",
  "fill-rule",
  "stroke",
  "stroke-width",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-dasharray",
  "stroke-opacity",
  "opacity",
  "transform",
  "offset",
  "stop-color",
  "stop-opacity",
  "gradientunits",
  "gradienttransform",
  "preserveaspectratio",
  "clip-path",
  "mask",
  "font-size",
  "font-family",
  "text-anchor",
  "dominant-baseline",
  "xmlns",
  "class",
  "id",
  "style",
]);

const UNSAFE_CSS_PROBE =
  /@import|url\s*\(|expression\s*\(|behavior\s*:|-moz-binding|javascript\s*:/;

function byteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

export type HtmlPreviewState = "none" | "ready" | "too-large";

export function htmlPreviewState(
  extension: string,
  content: string,
): HtmlPreviewState {
  const ext = extension.toLowerCase();
  if (ext !== "html" && ext !== "htm") return "none";
  if (content.length === 0) return "none";
  // UTF-16 length is a safe lower bound for UTF-8 byte length.
  if (content.length > HTML_PREVIEW_MAX_BYTES) return "too-large";
  return byteLength(content) <= HTML_PREVIEW_MAX_BYTES ? "ready" : "too-large";
}

export function canPreviewHtml(extension: string, contentSize: number): boolean {
  const ext = extension.toLowerCase();
  return (
    (ext === "html" || ext === "htm") &&
    contentSize > 0 &&
    contentSize <= HTML_PREVIEW_MAX_BYTES
  );
}

function decodeCssEscapes(value: string): string {
  return value
    .replace(/\\([0-9a-fA-F]{1,6})[ \t\r\n\f]?/g, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/\\(.)/g, "$1");
}

/** Remove the whole declaration/rule when it could fetch or execute. */
export function sanitizeCss(css: string): string {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
  if (withoutComments.includes("<")) return "";
  const probe = decodeCssEscapes(withoutComments)
    .replace(/\s+/g, " ")
    .toLowerCase();
  if (probe.includes("<")) return "";
  if (UNSAFE_CSS_PROBE.test(probe)) return "";
  return withoutComments;
}

function normalizeUrlForProbe(raw: string): string {
  return raw.replace(/[\u0000-\u0020\u007f]+/g, "");
}

function isSafeDataImage(raw: string): boolean {
  const value = normalizeUrlForProbe(raw);
  return /^data:image\/(png|jpeg|jpg|gif|webp|bmp|avif|x-icon)(;[^,;]*)?;base64,[a-z0-9+/]+=*$/i.test(
    value,
  );
}

function isSafeDataAudio(raw: string): boolean {
  const value = normalizeUrlForProbe(raw);
  return /^data:audio\/(mpeg|mp3|mp4|wav|x-wav|wave|ogg|oga|webm|flac|aac|opus)(;[^,;]*)?;base64,[a-z0-9+/]+=*$/i.test(
    value,
  );
}

function isSafeDataVideo(raw: string): boolean {
  const value = normalizeUrlForProbe(raw);
  return /^data:video\/(mp4|webm)(;[^,;]*)?;base64,[a-z0-9+/]+=*$/i.test(
    value,
  );
}

function isSafeAnchor(raw: string): boolean {
  const value = raw.trim();
  return value.startsWith("#") && !/[\s\u0000-\u001f]/.test(value);
}

function isSafeLocalSvgHref(raw: string): boolean {
  return isSafeAnchor(raw);
}

function isSafeSvgAttributeValue(raw: string): boolean {
  const probe = decodeCssEscapes(raw).replace(/\s+/g, " ").toLowerCase();
  if (/javascript\s*:|expression\s*\(|behavior\s*:|-moz-binding|@import/.test(probe)) {
    return false;
  }
  // Paint/filter values may reference a local gradient or clip path; any other
  // `url(...)` could fetch a remote resource.
  const withoutLocalRefs = probe.replace(/url\s*\(\s*#[^)]*\)/g, "");
  return !withoutLocalRefs.includes("url");
}

function appendChildren(
  source: ParentNode,
  target: Node,
  doc: Document,
  styles: string[],
): void {
  source.childNodes.forEach((child) => {
    const cleaned = sanitizeNode(child, doc, styles);
    if (cleaned) target.appendChild(cleaned);
  });
}

function appendSvgChildren(
  source: ParentNode,
  target: Node,
  doc: Document,
  styles: string[],
): void {
  source.childNodes.forEach((child) => {
    if (child.nodeType === Node.TEXT_NODE) {
      target.appendChild(doc.createTextNode(child.nodeValue ?? ""));
      return;
    }
    if (child.nodeType !== Node.ELEMENT_NODE) return;
    const cleaned = sanitizeSvgElement(child as Element, doc, styles);
    if (cleaned) target.appendChild(cleaned);
  });
}

function sanitizeNode(
  node: Node,
  doc: Document,
  styles: string[],
): Node | null {
  if (node.nodeType === Node.TEXT_NODE) {
    return doc.createTextNode(node.nodeValue ?? "");
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return null;
  const element = node as Element;
  const tag = element.tagName.toLowerCase();

  if (tag === "style") {
    // Only HTML-namespace `<style>` elements are CSS. SVG/MathML `<style>`
    // text is entity-decoded and must never be re-emitted as raw CSS.
    if (element.namespaceURI === XHTML_NS) {
      const css = sanitizeCss(element.textContent ?? "");
      if (css.trim() && !styles.includes(css)) styles.push(css);
    }
    return null;
  }
  if (tag === "svg") {
    return sanitizeSvgElement(element, doc, styles);
  }
  if (DROP_WITH_CONTENT.has(tag)) return null;

  if (!ALLOWED_HTML_TAGS.has(tag)) {
    const fragment = doc.createDocumentFragment();
    appendChildren(element, fragment, doc, styles);
    return fragment;
  }

  if (tag === "source") {
    const parentTag = element.parentElement?.tagName.toLowerCase() ?? "";
    const src = element.getAttribute("src") ?? "";
    const safe =
      parentTag === "picture"
        ? isSafeDataImage(src)
        : parentTag === "audio"
          ? isSafeDataAudio(src)
          : parentTag === "video"
            ? isSafeDataVideo(src)
            : false;
    if (!safe) return null;
    const source = doc.createElement("source");
    source.setAttribute("src", src);
    return source;
  }

  const out = doc.createElement(tag);
  for (const attr of Array.from(element.attributes)) {
    const name = attr.name.toLowerCase();
    if (name.startsWith("on") || name.startsWith("data-")) continue;
    if (name === "style") {
      const css = sanitizeCss(attr.value);
      if (css.trim()) out.setAttribute("style", css);
      continue;
    }
    if (GLOBAL_ATTRS.has(name)) {
      out.setAttribute(attr.name, attr.value);
      continue;
    }
    if (tag === "a" && name === "href") {
      if (isSafeAnchor(attr.value)) out.setAttribute("href", attr.value.trim());
      continue;
    }
    if (tag === "img" && name === "src") {
      if (isSafeDataImage(attr.value)) out.setAttribute("src", attr.value);
      continue;
    }
    if (tag === "audio" && name === "src") {
      if (isSafeDataAudio(attr.value)) out.setAttribute("src", attr.value);
      continue;
    }
    if (tag === "video" && name === "src") {
      if (isSafeDataVideo(attr.value)) out.setAttribute("src", attr.value);
      continue;
    }
    if ((tag === "audio" || tag === "video") && name === "controls") {
      out.setAttribute("controls", "");
      continue;
    }
    if (tag === "img") {
      if (name === "alt") {
        out.setAttribute("alt", attr.value);
        continue;
      }
      if (
        (name === "width" || name === "height") &&
        /^\d{1,5}(?:\.\d{1,2})?(?:%|px)?$/.test(attr.value.trim())
      ) {
        out.setAttribute(name, attr.value.trim());
        continue;
      }
    }
    if (tag === "details" && name === "open") {
      const value = attr.value.trim().toLowerCase();
      if (value === "" || value === "open") out.setAttribute("open", "");
      continue;
    }
    if (tag === "ol" && name === "start") {
      if (/^-?\d{1,9}$/.test(attr.value.trim())) {
        out.setAttribute("start", attr.value.trim());
      }
      continue;
    }
    if (
      (tag === "td" || tag === "th") &&
      (name === "colspan" || name === "rowspan")
    ) {
      const span = Number(attr.value.trim());
      if (/^[1-9]\d{0,3}$/.test(attr.value.trim()) && span <= 1000) {
        out.setAttribute(name, String(span));
      }
      continue;
    }
  }
  appendChildren(element, out, doc, styles);
  return out;
}

function sanitizeSvgElement(
  element: Element,
  doc: Document,
  styles: string[],
): Node | null {
  const tag = element.tagName.toLowerCase();
  if (
    tag === "script" ||
    tag === "style" ||
    tag === "foreignobject" ||
    tag === "animate" ||
    tag === "animatemotion" ||
    tag === "animatetransform" ||
    tag === "set" ||
    tag === "discard"
  ) {
    return null;
  }
  const canonical = SVG_TAG_NAMES[tag];
  if (!canonical) {
    const fragment = doc.createDocumentFragment();
    appendSvgChildren(element, fragment, doc, styles);
    return fragment;
  }
  const out = doc.createElementNS(SVG_NS, canonical);
  for (const attr of Array.from(element.attributes)) {
    const name = attr.name.toLowerCase();
    if (name.startsWith("on")) continue;
    if ((name === "href" || name === "xlink:href") && tag === "image") {
      if (isSafeDataImage(attr.value)) {
        out.setAttribute(attr.name, attr.value);
      }
      continue;
    }
    if (name === "href" || name === "xlink:href") {
      if (isSafeLocalSvgHref(attr.value)) {
        out.setAttribute(attr.name, attr.value.trim());
      }
      continue;
    }
    if (name === "style") {
      const css = sanitizeCss(attr.value);
      if (css.trim()) out.setAttribute("style", css);
      continue;
    }
    if (SVG_ATTRS.has(name) && isSafeSvgAttributeValue(attr.value)) {
      out.setAttribute(attr.name, attr.value);
    }
  }
  appendSvgChildren(element, out, doc, styles);
  return out;
}

const PREVIEW_BASE_CSS = [
  "html,body{margin:0;padding:0;background:#fff;color:#1f1e1b}",
  "body{padding:18px 22px 40px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif;font-size:14px;line-height:1.65;word-break:break-word}",
  "img,video{max-width:100%;height:auto}",
  "pre{overflow:auto;padding:10px 12px;border-radius:6px;background:#f6f7f9}",
  "table{border-collapse:collapse}td,th{padding:4px 8px;border:1px solid #d8dbe0}",
].join("");

/**
 * Build a complete preview document. `null` means it cannot be shown safely
 * (too large or unparsable); the UI then keeps the source view.
 */
export function sanitizeStaticHtmlDocument(source: string): string | null {
  if (!source || byteLength(source) > HTML_PREVIEW_MAX_BYTES) return null;
  let doc: Document;
  try {
    doc = new DOMParser().parseFromString(source, "text/html");
  } catch {
    return null;
  }
  const styles: string[] = [];
  // Collect head styles first (in document order) so they precede body styles
  // in the cascade; the cleaned head content itself is discarded.
  const head = doc.createElement("div");
  appendChildren(doc.head, head, doc, styles);
  const body = doc.createElement("div");
  appendChildren(doc.body, body, doc, styles);
  const styleTags = [PREVIEW_BASE_CSS, ...styles]
    .filter((css) => css.trim())
    .map((css) => `<style>${css}</style>`)
    .join("");
  return [
    "<!doctype html>",
    '<html><head><meta http-equiv="Content-Security-Policy" content="' +
      HTML_PREVIEW_CSP +
      '"><meta charset="utf-8">' +
      styleTags +
      "</head><body>" +
      body.innerHTML +
      "</body></html>",
  ].join("\n");
}
