/**
 * Document-embedded HTML blocks (#78).
 *
 * An HTML block reuses the `rawHtmlBlock` node so its original source stays
 * byte-for-byte round-trippable in Markdown. View state (link / card /
 * preview / interactive / source), the display file name and any height live
 * only in the editor session — never in node attrs or in the `.md` file.
 */

import {
  HTML_PREVIEW_MAX_BYTES,
  sanitizeCss,
  sanitizeStaticHtmlDocument,
} from "./staticHtmlSafety";

export const HTML_BLOCK_DEFAULT_NAME = "HTML 块";
export const HTML_BLOCK_TYPE_LABEL = "HTML 文档";

/** Cross-component events; view changes never touch the ProseMirror document. */
export const HTML_BLOCK_VIEW_EVENT = "noteva:html-block-view-changed";
export const HTML_BLOCK_SET_VIEW_EVENT = "noteva:html-block-set-view";
export const HTML_BLOCK_LOAD_SOURCE_EVENT = "noteva:html-block-load-source";

export type HtmlBlockView =
  | "link"
  | "card"
  | "preview"
  | "interactive"
  | "source";

export const HTML_BLOCK_VIEWS: HtmlBlockView[] = [
  "link",
  "card",
  "preview",
  "interactive",
  "source",
];

/**
 * Interactive view gate. The desktop WebView2 parent window ships a strict
 * CSP (`script-src 'self'`) that a `srcdoc` frame inherits, so inline scripts
 * in a sandboxed child cannot be allowed without relaxing the main window CSP
 * — which is forbidden. The interactive view therefore stays hidden until a
 * real WebView2 isolation check passes; see report-v0.6.2.md.
 */
export const HTML_INTERACTIVE_VIEW_SUPPORTED = false;

export const HTML_BLOCK_PREVIEW_SANDBOX = "";
export const HTML_BLOCK_INTERACTIVE_SANDBOX = "allow-scripts";

export const HTML_BLOCK_INTERACTIVE_CSP =
  "default-src 'none'; connect-src 'none'; frame-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; media-src data:; font-src data:";

export function normalizeHtmlBlockView(raw: string | null): HtmlBlockView {
  if (
    raw === "link" ||
    raw === "card" ||
    raw === "preview" ||
    raw === "interactive" ||
    raw === "source"
  ) {
    return raw;
  }
  return "preview";
}

export function isHtmlFileName(name: string): boolean {
  return /\.(?:html?|htm)$/i.test(name);
}

/** True for a complete standalone HTML document (`<!doctype html>` / `<html>`). */
export function isHtmlDocumentSource(source: string): boolean {
  const trimmed = source.replace(/^\uFEFF/, "").trimStart();
  if (/^<!doctype\s+html(?=[\s>])/i.test(trimmed)) return true;
  return /^<html(?=[\s/>])/i.test(trimmed);
}

// Sources inserted in this app session (paste, file load, source editor).
// Fragments cannot be marked in `.md` without inventing metadata, so after a
// reload they fall back to the #33 raw HTML display; complete documents are
// recognised by `isHtmlDocumentSource` after every reload.
const sessionHtmlBlockSources = new Set<string>();
const SESSION_SOURCE_LIMIT = 200;

export function markHtmlBlockSource(source: string): void {
  if (!source.trim()) return;
  if (sessionHtmlBlockSources.size >= SESSION_SOURCE_LIMIT) {
    sessionHtmlBlockSources.clear();
  }
  sessionHtmlBlockSources.add(source);
}

export function isSessionHtmlBlockSource(source: string): boolean {
  return sessionHtmlBlockSources.has(source);
}

/** Test helper: forget in-session fragment marks. */
export function resetHtmlBlockSession(): void {
  sessionHtmlBlockSources.clear();
}

export function isHtmlBlockEmpty(source: string): boolean {
  return source.trim().length === 0;
}

/**
 * A raw HTML block renders as the four-view HTML block when it is a new empty
 * block, a complete HTML document, or a fragment inserted in this session.
 * Ordinary #33 fragments such as `<details>` keep their existing behaviour.
 */
export function isHtmlBlockSource(source: string): boolean {
  if (isHtmlBlockEmpty(source)) return true;
  if (isHtmlDocumentSource(source)) return true;
  return sessionHtmlBlockSources.has(source);
}

export function htmlSourceLoadErrorMessage(err: unknown): string {
  const code = (err as { code?: string } | null)?.code;
  if (code === "HTML_SOURCE_TOO_LARGE") {
    return "HTML 文件超过 512 KiB，无法作为 HTML 块加载";
  }
  if (code === "PATH_OUTSIDE_WORKSPACE") {
    return "无法读取 HTML 文件：路径未授权，请重新选择";
  }
  if (code === "INVALID_PATH") {
    return "无法读取 HTML 文件：请选择有效的 .html / .htm 文件";
  }
  const message =
    err instanceof Error ? err.message : String(err ?? "未知错误");
  return `无法读取 HTML 文件：${message}`;
}

export function formatHtmlBlockSize(source: string): string {
  const bytes = new TextEncoder().encode(source).length;
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  return `${kb >= 10 ? Math.round(kb) : kb.toFixed(1)} KB`;
}

const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

const RAW_TEXT_TAGS = new Set(["script", "style", "textarea", "title"]);

function findTagEnd(text: string, start: number): number {
  let quote: string | null = null;
  for (let i = start + 1; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ">") return i + 1;
  }
  return -1;
}

/**
 * Balanced-markup check for pasted plain text. Requires at least one element
 * with a matching closing tag, so Markdown autolinks, incomplete tags
 * (`<div class="x"`), lone void tags (`<br>`) and unclosed fragments are not
 * mistaken for HTML blocks.
 */
function isBalancedHtmlMarkup(text: string): boolean {
  const stack: string[] = [];
  let pairedCount = 0;
  let i = 0;
  while (i < text.length) {
    const lt = text.indexOf("<", i);
    if (lt < 0) break;
    if (text.startsWith("<!--", lt)) {
      const end = text.indexOf("-->", lt + 4);
      if (end < 0) return false;
      i = end + 3;
      continue;
    }
    if (/^<!doctype\b/i.test(text.slice(lt))) {
      const end = findTagEnd(text, lt);
      if (end < 0) return false;
      i = end;
      continue;
    }
    if (text.startsWith("</", lt)) {
      const close = /^<\/\s*([a-zA-Z][a-zA-Z0-9-]*)\s*>/.exec(text.slice(lt));
      if (!close) return false;
      const tag = close[1].toLowerCase();
      if (stack.pop() !== tag) return false;
      pairedCount += 1;
      i = lt + close[0].length;
      continue;
    }
    const open = /^<\s*([a-zA-Z][a-zA-Z0-9-]*)(?=[\s/>])/.exec(text.slice(lt));
    if (!open) {
      i = lt + 1;
      continue;
    }
    const tag = open[1].toLowerCase();
    const end = findTagEnd(text, lt);
    if (end < 0) return false;
    const raw = text.slice(lt, end);
    if (/\/\s*>$/.test(raw) || VOID_TAGS.has(tag)) {
      i = end;
      continue;
    }
    if (RAW_TEXT_TAGS.has(tag)) {
      // Match markdownCodec's raw-text scanner: end tags may carry ignored
      // attributes or a self-closing slash (`</script foo>`, `</script/>`).
      const closeRe = new RegExp(`</\\s*${tag}(?=[\\s/>])`, "gi");
      let match: RegExpExecArray | null;
      let closeEnd = -1;
      while ((match = closeRe.exec(text.slice(end)))) {
        closeEnd = findTagEnd(text, end + match.index);
        if (closeEnd > 0) break;
      }
      if (closeEnd < 0) return false;
      pairedCount += 1;
      i = closeEnd;
      continue;
    }
    stack.push(tag);
    i = end;
  }
  return pairedCount > 0 && stack.length === 0;
}

/**
 * Plain-text clipboard content that should become an HTML block. Rich
 * clipboard HTML (`text/html` present) is handled by the normal rich paste
 * branch before this check runs.
 */
export function isPlainTextHtmlSnippet(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 4 || !trimmed.startsWith("<") || !trimmed.endsWith(">")) {
    return false;
  }
  return isBalancedHtmlMarkup(trimmed);
}

/** Static preview document for an HTML block (reuses #77 sanitisation). */
export function buildHtmlBlockPreviewDocument(source: string): string | null {
  if (isHtmlBlockEmpty(source)) return null;
  return sanitizeStaticHtmlDocument(source);
}

const INTERACTIVE_DROP_TAGS = new Set([
  "base",
  "meta",
  "link",
  "iframe",
  "frame",
  "frameset",
  "object",
  "embed",
  "applet",
  "portal",
  "template",
]);

function isSafeDataResource(value: string): boolean {
  const probe = value.replace(/[\u0000-\u0020\u007f]+/g, "");
  return /^data:(?:image\/(?:png|jpeg|jpg|gif|webp|bmp|avif|x-icon)|audio\/(?:mpeg|mp3|mp4|wav|x-wav|wave|ogg|oga|webm|flac|aac|opus)|video\/(?:mp4|webm))(?:;[^,;]*)?;base64,[a-z0-9+/]+=*$/i.test(
    probe,
  );
}

function sanitizeInteractiveTree(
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
    const element = child as Element;
    const tag = element.tagName.toLowerCase();
    if (INTERACTIVE_DROP_TAGS.has(tag)) return;
    if (tag === "script") {
      // Only inline classic JavaScript is kept; external scripts never load.
      const type = (element.getAttribute("type") ?? "").trim().toLowerCase();
      if (
        element.hasAttribute("src") ||
        (type && type !== "text/javascript" && type !== "application/javascript" && type !== "module")
      ) {
        return;
      }
      const script = doc.createElement("script");
      if (type) script.setAttribute("type", type);
      script.textContent = element.textContent ?? "";
      target.appendChild(script);
      return;
    }
    if (tag === "style") {
      const css = sanitizeCss(element.textContent ?? "");
      if (css.trim() && !styles.includes(css)) styles.push(css);
      return;
    }
    const out = doc.createElement(tag);
    for (const attr of Array.from(element.attributes)) {
      const name = attr.name.toLowerCase();
      if (name === "srcdoc" || name === "srcset" || name === "poster" || name === "ping" || name === "background") {
        continue;
      }
      if (name === "action" || name === "formaction" || name === "data") continue;
      if (name === "style") {
        const css = sanitizeCss(attr.value);
        if (css.trim()) out.setAttribute("style", css);
        continue;
      }
      if (name === "href" || name === "xlink:href") {
        const value = attr.value.trim();
        if (value.startsWith("#") || (tag === "image" && isSafeDataResource(value))) {
          out.setAttribute(attr.name, value);
        }
        continue;
      }
      if (name === "src") {
        if (isSafeDataResource(attr.value)) out.setAttribute("src", attr.value);
        continue;
      }
      out.setAttribute(attr.name, attr.value);
    }
    sanitizeInteractiveTree(element, out, doc, styles);
    target.appendChild(out);
  });
}

/**
 * Interactive document builder: inline scripts/event handlers may run inside a
 * `sandbox="allow-scripts"` frame, while network, frames, workers, forms,
 * navigation and Tauri/file URLs stay blocked by the embedded CSP and the
 * sanitised resource attributes. Kept behind HTML_INTERACTIVE_VIEW_SUPPORTED.
 */
export function buildHtmlBlockInteractiveDocument(source: string): string | null {
  if (isHtmlBlockEmpty(source)) return null;
  if (new TextEncoder().encode(source).length > HTML_PREVIEW_MAX_BYTES) {
    return null;
  }
  let doc: Document;
  try {
    doc = new DOMParser().parseFromString(source, "text/html");
  } catch {
    return null;
  }
  const styles: string[] = [];
  const head = doc.createElement("div");
  sanitizeInteractiveTree(doc.head, head, doc, styles);
  const body = doc.createElement("div");
  sanitizeInteractiveTree(doc.body, body, doc, styles);
  const styleTags = styles
    .filter((css) => css.trim())
    .map((css) => `<style>${css}</style>`)
    .join("");
  return [
    "<!doctype html>",
    '<html><head><meta http-equiv="Content-Security-Policy" content="' +
      HTML_BLOCK_INTERACTIVE_CSP +
      '"><meta charset="utf-8">' +
      styleTags +
      "</head><body>" +
      body.innerHTML +
      "</body></html>",
  ].join("\n");
}
