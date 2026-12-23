/**
 * Pure clipboard payload builders for block range selection (issue #50).
 *
 * Three formats are written through `clipboardData.setData` inside `copy` /
 * `cut` events:
 *   - `text/plain`: symbol-free readable text (no Markdown syntax markers)
 *   - `text/html`: semantic fragment from the shared export pipeline
 *   - `application/x-noteva-markdown` (+ `web application/...`): lossless
 *     Markdown serialization for Noteva-to-Noteva paste
 *
 * HTML rendering and math rendering are injected at the call site so tests
 * can run without the editor, and the same export pipeline stays the single
 * HTML source of truth.
 */
import type { JSONContent } from "@tiptap/react";
import type { DocumentHeading } from "./exportUtils";
import { footnoteBodyFromSource } from "./footnotes";
import { markdownToHtml, tiptapJsonToMarkdown } from "./markdownCodec";

export const NOTEVA_MARKDOWN_MIME = "application/x-noteva-markdown";
export const NOTEVA_MARKDOWN_MIME_WEB = "web application/x-noteva-markdown";
export const NOTEVA_CLIP_CARRIER_ATTR = "data-noteva-md";

const NOTEVA_CLIP_MARKER_ATTR = "data-noteva-clip";

export interface BlockClipboardPayload {
  html: string;
  text: string;
  markdown: string;
}

export interface BlockPlainTextOptions {
  /** Current-document headings used when a selected TOC has no own headings. */
  documentHeadings?: readonly DocumentHeading[];
}

export interface BlockClipboardOptions extends BlockPlainTextOptions {
  embedCarrier?: boolean;
}

export function selectedNodesToMarkdown(nodes: JSONContent[]): string {
  return tiptapJsonToMarkdown({ type: "doc", content: nodes });
}

function inlinePlainText(node: JSONContent): string {
  switch (node.type) {
    case undefined:
    case "text":
      return node.text ?? "";
    case "hardBreak":
      return "\n";
    case "image":
      return String(node.attrs?.alt ?? "");
    case "mathInline":
      return String(node.attrs?.latex ?? node.text ?? "");
    case "footnoteRef":
      return "";
    case "noteEmbed": {
      const label = node.attrs?.label;
      const target = node.attrs?.target;
      const source = node.attrs?.source;
      if (label) return String(label);
      if (target) return String(target);
      return stripEmbedSource(String(source ?? ""));
    }
    case "rawHtmlInline":
      return rawHtmlVisibleText(String(node.attrs?.source ?? ""));
    default:
      if (node.content && node.content.length > 0) {
        return node.content.map(inlinePlainText).join("");
      }
      return node.text ?? String(node.attrs?.source ?? node.attrs?.text ?? "");
  }
}

function stripEmbedSource(source: string): string {
  const match = /^!\[\[([^\]]*)\]\]$/.exec(source.trim());
  if (!match) return source.trim();
  const inner = match[1];
  const label = inner.split("|")[1];
  if (label) return label.trim();
  return inner.split("#")[0].trim();
}

function domParser(): DOMParser {
  return new DOMParser();
}

function htmlToText(html: string): string {
  const doc = domParser().parseFromString(`<body>${html}</body>`, "text/html");
  return (doc.body.textContent ?? "").trim();
}

/** Render a Markdown snippet and take its visible text (sanitized first). */
function markdownToVisibleText(markdown: string): string {
  if (!markdown.trim()) return "";
  return htmlToText(markdownToHtml(markdown, undefined, { noteEmbedsAsText: true }));
}

/** Sanitized visible text for inline/block raw HTML sources. */
function rawHtmlVisibleText(source: string): string {
  if (!source.trim()) return "";
  try {
    return htmlToText(
      markdownToHtml(source, undefined, { noteEmbedsAsText: true }),
    );
  } catch {
    return "";
  }
}

function joinBlockTexts(parts: string[]): string {
  return parts
    .filter((part) => part.length > 0)
    .join("\n\n")
    .trimEnd();
}

function listPlainText(node: JSONContent, depth: number): string {
  const indent = "  ".repeat(depth);
  const lines: string[] = [];
  for (const item of node.content ?? []) {
    const itemLines: string[] = [];
    for (const child of item.content ?? []) {
      if (
        child.type === "bulletList" ||
        child.type === "orderedList" ||
        child.type === "taskList"
      ) {
        const nested = listPlainText(child, depth + 1);
        if (nested) itemLines.push(...nested.split("\n"));
        continue;
      }
      const text = plainBlockText(child);
      if (!text) continue;
      for (const line of text.split("\n")) itemLines.push(`${indent}${line}`);
    }
    if (itemLines.length === 0) itemLines.push(indent);
    lines.push(itemLines.join("\n"));
  }
  return lines.join("\n");
}

function tablePlainText(node: JSONContent): string {
  const rows = node.content ?? [];
  return rows
    .map((row) => {
      const cells = row.content ?? [];
      return cells
        .map((cell) => {
          const parts = (cell.content ?? []).map(plainBlockText);
          return joinBlockTexts(parts).replace(/\r?\n+/g, " ").trim();
        })
        .join("\t");
    })
    .join("\n");
}

function tocPlainText(node: JSONContent): string {
  const attrs = node.attrs ?? {};
  const fromAttrs = attrs.headings ?? attrs.titles;
  if (Array.isArray(fromAttrs)) {
    return fromAttrs
      .map((item) =>
        typeof item === "string"
          ? item
          : String(
              (item as Record<string, unknown>).text ??
                (item as Record<string, unknown>).title ??
                "",
            ),
      )
      .filter((line) => line.length > 0)
      .join("\n");
  }
  if (node.content && node.content.length > 0) {
    return node.content.map(plainBlockText).filter(Boolean).join("\n");
  }
  return node.text ?? "";
}

function plainBlockText(node: JSONContent): string {
  switch (node.type) {
    case "paragraph":
    case "heading":
      return inlinePlainText(node);
    case "bulletList":
    case "orderedList":
    case "taskList":
      return listPlainText(node, 0);
    case "blockquote":
      return joinBlockTexts((node.content ?? []).map(plainBlockText));
    case "codeBlock": {
      let raw = (node.content ?? []).map((child) => child.text ?? "").join("");
      // TipTap keeps the newline marked adds after a fence; drop exactly one
      // like the Markdown serializer, while preserving internal blank lines.
      if (raw.endsWith("\n")) raw = raw.slice(0, -1);
      return raw;
    }
    case "table":
      return tablePlainText(node);
    case "horizontalRule":
      return "";
    case "image":
      return String(node.attrs?.alt ?? "");
    case "mathBlock": {
      const latex = String(node.attrs?.latex ?? "");
      if (latex) return latex;
      return (node.content ?? []).map(inlinePlainText).join("").trim();
    }
    case "rawHtmlBlock":
      return rawHtmlVisibleText(String(node.attrs?.source ?? ""));
    case "toc":
      return tocPlainText(node);
    case "noteEmbed": {
      const label = node.attrs?.label;
      const target = node.attrs?.target;
      const source = node.attrs?.source;
      if (label) return String(label);
      if (target) return String(target);
      return stripEmbedSource(String(source ?? ""));
    }
    case "footnoteDef": {
      const source = String(node.attrs?.source ?? "");
      const body = footnoteBodyFromSource(source);
      return markdownToVisibleText(body);
    }
    case "footnoteRef":
      return "";
    default: {
      if (node.content && node.content.length > 0) {
        return joinBlockTexts(node.content.map(plainBlockText));
      }
      return inlinePlainText(node);
    }
  }
}

export function blockPlainText(node: JSONContent): string {
  return plainBlockText(node).trimEnd();
}

export function blocksPlainText(
  nodes: JSONContent[],
  options?: BlockPlainTextOptions,
): string {
  // A TOC block renders the document's headings. When the selection also
  // contains heading blocks, keep using those selected titles (existing
  // behavior); a lone TOC block falls back to the current-document headings
  // passed in by the editor copy path.
  const headingLines = nodes
    .filter((node) => node.type === "heading")
    .map((node) => inlinePlainText(node))
    .filter((line) => line.length > 0);
  const contextHeadingLines = (options?.documentHeadings ?? [])
    .map((heading) => String(heading.text ?? "").trim())
    .filter((line) => line.length > 0);
  const tocHeadingLines =
    headingLines.length > 0 ? headingLines : contextHeadingLines;
  const parts = nodes.map((node) => {
    if (
      node.type === "toc" &&
      tocPlainText(node) === "" &&
      tocHeadingLines.length > 0
    ) {
      return tocHeadingLines.join("\n");
    }
    return plainBlockText(node);
  });
  const joined = joinBlockTexts(parts);
  return joined.trimEnd();
}

export function encodeMarkdownCarrier(markdown: string): string {
  const bytes = new TextEncoder().encode(markdown);
  let binary = "";
  bytes.forEach((byte) => {
    binary += String.fromCharCode(byte);
  });
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

export function decodeMarkdownCarrier(encoded: string): string | null {
  if (typeof encoded !== "string") return null;
  if (encoded === "") return "";
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
  const normalized = encoded.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function carrierMarkup(markdown: string): string {
  return `<div ${NOTEVA_CLIP_MARKER_ATTR}="1" ${NOTEVA_CLIP_CARRIER_ATTR}="${encodeMarkdownCarrier(markdown)}" style="display:none"></div>`;
}

export function withMarkdownCarrier(html: string, markdown: string): string {
  return `${html}${carrierMarkup(markdown)}`;
}

const CARRIER_TAG_RE = /<div\b([^>]*)>\s*<\/div>/gi;

function readCarrierAttr(attrs: string): {
  isCarrier: boolean;
  encoded: string | null;
} {
  const clipMatch = new RegExp(
    `\\b${NOTEVA_CLIP_MARKER_ATTR}\\s*=\\s*(?:"1"|'1'|1)(?=[\\s/>])`,
    "i",
  ).exec(attrs);
  if (!clipMatch) return { isCarrier: false, encoded: null };
  const mdMatch = new RegExp(
    `\\b${NOTEVA_CLIP_CARRIER_ATTR}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`,
    "i",
  ).exec(attrs);
  if (!mdMatch) return { isCarrier: true, encoded: null };
  return {
    isCarrier: true,
    encoded: mdMatch[1] ?? mdMatch[2] ?? mdMatch[3] ?? "",
  };
}

export function extractMarkdownCarrier(html: string): {
  markdown: string | null;
  htmlWithoutCarrier: string;
} {
  if (!html.includes(NOTEVA_CLIP_MARKER_ATTR) && !html.includes(NOTEVA_CLIP_CARRIER_ATTR)) {
    return { markdown: null, htmlWithoutCarrier: html };
  }
  let markdown: string | null = null;
  let found = false;
  const stripped = html.replace(CARRIER_TAG_RE, (whole, attrs: string) => {
    const info = readCarrierAttr(attrs);
    if (!info.isCarrier) return whole;
    if (!found) {
      found = true;
      markdown = info.encoded === null ? null : decodeMarkdownCarrier(info.encoded);
    }
    return "";
  });
  if (!found) return { markdown: null, htmlWithoutCarrier: html };
  return { markdown, htmlWithoutCarrier: stripped };
}

export function readNotevaMarkdownFromTransfer(
  getData: (type: string) => string,
  types?: readonly string[],
): string | null {
  if (types) {
    const normalized = Array.from(types).map((type) => type.toLowerCase());
    const hasPrimary = normalized.includes(
      NOTEVA_MARKDOWN_MIME.toLowerCase(),
    );
    const hasWeb = normalized.includes(
      NOTEVA_MARKDOWN_MIME_WEB.toLowerCase(),
    );
    if (!hasPrimary && !hasWeb) return null;
  }
  let primary = "";
  let secondary = "";
  try {
    primary = getData(NOTEVA_MARKDOWN_MIME) ?? "";
  } catch {
    primary = "";
  }
  if (primary) return primary;
  try {
    secondary = getData(NOTEVA_MARKDOWN_MIME_WEB) ?? "";
  } catch {
    secondary = "";
  }
  return secondary || null;
}

export function buildBlockClipboardPayload(
  nodes: JSONContent[],
  renderHtml: (markdown: string) => string,
  options?: BlockClipboardOptions,
): BlockClipboardPayload {
  const markdown = selectedNodesToMarkdown(nodes);
  const text = blocksPlainText(nodes, options);
  let html = renderHtml(markdown);
  if (options?.embedCarrier) {
    html = withMarkdownCarrier(html, markdown);
  }
  return { html, text, markdown };
}
