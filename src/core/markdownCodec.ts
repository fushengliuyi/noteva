import type { JSONContent } from "@tiptap/react";
import DOMPurify from "dompurify";
import {
  marked,
  type Tokens,
  type TokenizerAndRendererExtension,
} from "marked";
import {
  classifyRawHtml,
  decodeHtmlSource,
  encodeHtmlSource,
  RAW_HTML_KIND_ATTR,
  RAW_HTML_SOURCE_ATTR,
  sanitizeRawHtmlFragment,
  type RawHtmlKind,
} from "./htmlSafety";
import {
  footnoteNumberMap,
  parseFootnoteDefinitionBlock,
} from "./footnotes";
import {
  imageAltFromSrc,
  isImageEmbedTarget,
  isLocalImageSrc,
  isPercentWidth,
  normalizeImageHeight,
  normalizeImageWidth,
  parseImageSizeToken,
  rawImageDimensions,
  splitImageAltSize,
} from "./imagePath";
import {
  matchNoteEmbedLine,
  NOTE_EMBED_HEADING_ATTR,
  NOTE_EMBED_LABEL_ATTR,
  NOTE_EMBED_SOURCE_ATTR,
  NOTE_EMBED_TARGET_ATTR,
  type ParsedNoteEmbed,
} from "./noteEmbed";

marked.setOptions({
  gfm: true,
  breaks: false,
});

// Parse `==highlight==` as an inline token so the lexer never applies it to
// fenced code blocks or inline code spans (a regex pre-pass would).
const highlightExtension: TokenizerAndRendererExtension = {
  name: "highlight",
  level: "inline",
  start(src) {
    return src.match(/==/)?.index;
  },
  tokenizer(src) {
    const match = /^==([^=\n]+?)==/.exec(src);
    if (!match) return undefined;
    return {
      type: "highlight",
      raw: match[0],
      text: match[1],
      tokens: this.lexer.inlineTokens(match[1]),
    };
  },
  renderer(token) {
    return `<mark>${this.parser.parseInline(token.tokens ?? [])}</mark>`;
  },
};

marked.use({ extensions: [highlightExtension] });

function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function escapeHtmlText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function extractHtmlAttribute(tag: string, name: string): string | null {
  const pattern = new RegExp(
    `\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`,
    "i",
  );
  const match = pattern.exec(tag);
  if (!match) return null;
  return match[1] ?? match[2] ?? match[3] ?? null;
}

/** Index of the next `$` that is not escaped by an odd run of backslashes. */
function findInlineMathStart(src: string): number | undefined {
  for (let i = 0; i < src.length; i += 1) {
    if (src[i] !== "$") continue;
    let backslashes = 0;
    for (let j = i - 1; j >= 0 && src[j] === "\\"; j -= 1) backslashes += 1;
    if (backslashes % 2 === 0) return i;
  }
  return undefined;
}

// Inline LaTeX math `$...$`. Runs as a marked inline token so code spans and
// escaped `\$` never turn into formulas, and rejects currency like `$100 和 $200`
// (padding spaces, digit after the closing dollar, or an escaped inner `$`).
const mathInlineExtension: TokenizerAndRendererExtension = {
  name: "mathInline",
  level: "inline",
  start(src) {
    return findInlineMathStart(src);
  },
  tokenizer(src) {
    // `$$` is block-math syntax; never let its second `$` start inline math.
    if (src.startsWith("$$")) return undefined;
    const match = /^\$((?:\\.|[^$\\\n])+?)\$(?![\d$])/.exec(src);
    if (!match) return undefined;
    const latex = match[1];
    if (/^\s|\s$/.test(latex)) return undefined;
    return {
      type: "mathInline",
      raw: match[0],
      text: latex,
    };
  },
  renderer(token) {
    const latex = token.text ?? "";
    return `<span data-type="inline-math" data-latex="${escapeAttribute(latex)}">${escapeHtmlText(latex)}</span>`;
  },
};

// Block LaTeX math `$$ … $$` occupying its own line(s). `start` only reacts to
// a `$$` at the beginning of a line, so `text $$x$$ text` stays literal.
const mathBlockExtension: TokenizerAndRendererExtension = {
  name: "mathBlock",
  level: "block",
  start(src) {
    const match = /\n[ \t]*\$\$/.exec(src);
    return match ? match.index + 1 : undefined;
  },
  tokenizer(src) {
    const match = /^[ \t]*\$\$([\s\S]*?)\$\$[ \t]*(?:\n+|$)/.exec(src);
    if (!match) return undefined;
    const latex = match[1]
      .replace(/^[ \t]*\r?\n/, "")
      .replace(/\r?\n[ \t]*$/, "");
    return {
      type: "mathBlock",
      raw: match[0],
      text: latex,
    };
  },
  renderer(token) {
    const latex = token.text ?? "";
    return `<div data-type="block-math" data-latex="${escapeAttribute(latex)}">${escapeHtmlText(latex)}</div>\n`;
  },
};

// A standalone `[TOC]` line becomes the read-only table-of-contents block.
const tocExtension: TokenizerAndRendererExtension = {
  name: "toc",
  level: "block",
  start(src) {
    const match = /\n[ \t]*\[TOC\][ \t]*(?=\n|$)/i.exec(src);
    return match ? match.index + 1 : undefined;
  },
  tokenizer(src) {
    const match = /^[ \t]*\[TOC\][ \t]*(?:\n+|$)/i.exec(src);
    if (!match) return undefined;
    return { type: "toc", raw: match[0] };
  },
  renderer() {
    return '<div data-type="toc"></div>\n';
  },
};

interface FootnoteDefToken extends Tokens.Generic {
  type: "footnoteDef";
  id: string;
  source: string;
  gapAfter: string;
  tokens?: Tokens.Generic[];
}

// Footnote definitions live at the bottom of the document. Their full source
// is stored verbatim so the serializer can preserve ids, order and newlines.
const footnoteDefExtension: TokenizerAndRendererExtension = {
  name: "footnoteDef",
  level: "block",
  start(src) {
    const match = /(?:^|\n)\[\^[^\]\s]+\]:/.exec(src);
    return match ? match.index + (match[0].startsWith("\n") ? 1 : 0) : undefined;
  },
  tokenizer(src) {
    const parsed = parseFootnoteDefinitionBlock(src);
    if (!parsed) return undefined;
    return {
      type: "footnoteDef",
      raw: parsed.raw,
      id: parsed.id,
      source: parsed.raw,
      gapAfter: parsed.gapAfter,
      tokens: this.lexer.blockTokens(parsed.body, []),
    } satisfies FootnoteDefToken;
  },
  renderer(token) {
    const def = token as FootnoteDefToken;
    return `<div data-type="footnote-def" data-footnote-id="${escapeAttribute(def.id)}" data-footnote-source="${encodeHtmlSource(def.source)}" data-footnote-gap="${encodeHtmlSource(def.gapAfter)}">${this.parser.parse(def.tokens ?? [])}</div>\n`;
  },
};

interface FootnoteRefToken extends Tokens.Generic {
  type: "footnoteRef";
  id: string;
}

function findUnescapedFootnoteRef(src: string): number | undefined {
  for (let i = 0; i < src.length - 1; i += 1) {
    if (src[i] !== "[" || src[i + 1] !== "^") continue;
    let backslashes = 0;
    for (let j = i - 1; j >= 0 && src[j] === "\\"; j -= 1) backslashes += 1;
    if (backslashes % 2 === 0) return i;
  }
  return undefined;
}

const footnoteRefExtension: TokenizerAndRendererExtension = {
  name: "footnoteRef",
  level: "inline",
  start(src) {
    return findUnescapedFootnoteRef(src);
  },
  tokenizer(src) {
    const match = /^\[\^([^\]\s]+)\]/.exec(src);
    if (!match) return undefined;
    return {
      type: "footnoteRef",
      raw: match[0],
      id: match[1],
    } satisfies FootnoteRefToken;
  },
  renderer(token) {
    const ref = token as FootnoteRefToken;
    return `<sup data-type="footnote-ref" data-footnote-id="${escapeAttribute(ref.id)}">1</sup>`;
  },
};

interface WikiImageToken extends Tokens.Generic {
  type: "wikiImage";
  target: string;
  alt: string;
  width: string | null;
  height: string | null;
}

interface NoteEmbedToken extends Tokens.Generic {
  type: "noteEmbed";
  source: string;
  target: string;
  label: string | null;
  heading: string | null;
}

const noteEmbedExtension: TokenizerAndRendererExtension = {
  name: "noteEmbed",
  level: "block",
  tokenizer(src) {
    const parsed: ParsedNoteEmbed | null = matchNoteEmbedLine(src);
    if (!parsed) return undefined;
    return {
      type: "noteEmbed",
      raw: parsed.raw,
      source: parsed.source,
      target: parsed.target,
      label: parsed.label,
      heading: parsed.heading,
    } satisfies NoteEmbedToken;
  },
  renderer(token) {
    const embed = token as NoteEmbedToken;
    const optional = [
      embed.label
        ? `${NOTE_EMBED_LABEL_ATTR}="${escapeAttribute(embed.label)}"`
        : "",
      embed.heading
        ? `${NOTE_EMBED_HEADING_ATTR}="${escapeAttribute(embed.heading)}"`
        : "",
    ]
      .filter(Boolean)
      .join(" ");
    return `<div data-type="note-embed" ${NOTE_EMBED_SOURCE_ATTR}="${encodeHtmlSource(embed.source)}" ${NOTE_EMBED_TARGET_ATTR}="${escapeAttribute(embed.target)}"${optional ? ` ${optional}` : ""}></div>\n`;
  },
};

// Obsidian image embeds (`![[img.png]]` / `![[img.png|300]]`). Non-image
// embeds are handled by `noteEmbedExtension` when they stand alone; inline
// occurrences stay literal text.
const wikiImageExtension: TokenizerAndRendererExtension = {
  name: "wikiImage",
  level: "inline",
  start(src) {
    const index = src.indexOf("![[");
    return index >= 0 ? index : undefined;
  },
  tokenizer(src) {
    const match = /^!\[\[([^\[\]\n]+?)\]\]/.exec(src);
    if (!match) return undefined;
    const inner = match[1];
    let target = inner.trim();
    let width: string | null = null;
    let height: string | null = null;
    const pipe = inner.lastIndexOf("|");
    if (pipe >= 0) {
      const size = parseImageSizeToken(inner.slice(pipe + 1));
      if (size) {
        target = inner.slice(0, pipe).trim();
        width = size.width;
        height = size.height;
      }
    }
    if (!target || !isImageEmbedTarget(target)) return undefined;
    return {
      type: "wikiImage",
      raw: match[0],
      target,
      alt: imageAltFromSrc(target),
      width,
      height,
    } satisfies WikiImageToken;
  },
  renderer(token) {
    const img = token as WikiImageToken;
    const sizeAttrs = [
      img.width ? ` width="${escapeAttribute(img.width)}"` : "",
      img.height ? ` height="${escapeAttribute(img.height)}"` : "",
    ].join("");
    return `<img src="${escapeAttribute(img.target)}" alt="${escapeAttribute(img.alt)}" data-md-src="${escapeAttribute(img.target)}" data-md-syntax="wiki"${sizeAttrs}>`;
  },
};

interface RawHtmlToken extends Tokens.Generic {
  type: "rawHtmlBlock" | "rawHtmlInline";
  raw: string;
  source: string;
  kind: RawHtmlKind;
}

const VOID_HTML_TAGS = new Set([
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

// `<img>` stays on the MarkdownImage path so the width bar, lightbox and
// existing `![alt](src)` round-trip behaviour keep working.
const SKIP_RAW_HTML_TAGS = new Set(["img"]);

// Phrasing tags must stay inline even when they open a line; only block-level
// or unknown tags are captured by the block extension.
const INLINE_HTML_TAGS = new Set([
  "a",
  "abbr",
  "b",
  "bdi",
  "bdo",
  "br",
  "button",
  "cite",
  "code",
  "data",
  "del",
  "dfn",
  "em",
  "i",
  "img",
  "input",
  "ins",
  "kbd",
  "label",
  "mark",
  "meter",
  "output",
  "picture",
  "progress",
  "q",
  "rp",
  "rt",
  "ruby",
  "s",
  "samp",
  "select",
  "small",
  "source",
  "span",
  "strong",
  "sub",
  "sup",
  "textarea",
  "time",
  "u",
  "var",
  "wbr",
]);

function findHtmlTagEnd(src: string, start: number): number {
  let quote: string | null = null;
  for (let i = start + 1; i < src.length; i += 1) {
    const ch = src[i];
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

// Raw-text elements whose content is not parsed as markup (matches the
// balanced-markup scanner in htmlBlock.ts). Their inner `</html>`, `<html>` or
// `<!--` strings are text, never document boundaries.
const RAW_TEXT_HTML_TAGS = new Set(["script", "style", "textarea", "title"]);

function findRawTextClose(src: string, tag: string, from: number): number {
  const escapedTag = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // HTML parsers ignore attributes or a self-closing slash on a raw-text end
  // tag (`</script foo>`, `</script/>`), so accept any tag name followed by
  // whitespace, `/` or `>`, then let findHtmlTagEnd consume the tag itself
  // with quote awareness (so `</script foo=">">` cannot end early).
  const closeRe = new RegExp(`</\\s*${escapedTag}(?=[\\s/>])`, "gi");
  let match: RegExpExecArray | null;
  while ((match = closeRe.exec(src.slice(from)))) {
    const end = findHtmlTagEnd(src, from + match.index);
    if (end > 0) return end;
  }
  return -1;
}

function findMatchingHtmlClose(
  src: string,
  tag: string,
  from: number,
  initialDepth = 1,
): number {
  const target = tag.toLowerCase();
  let depth = initialDepth;
  let i = from;
  while (i < src.length) {
    const lt = src.indexOf("<", i);
    if (lt < 0) return -1;
    if (src.startsWith("<!--", lt)) {
      const commentEnd = src.indexOf("-->", lt + 4);
      if (commentEnd < 0) return -1;
      i = commentEnd + 3;
      continue;
    }
    if (src[lt + 1] === "!" || src[lt + 1] === "?") {
      // Declarations such as doctype and processing instructions.
      const declEnd = findHtmlTagEnd(src, lt);
      if (declEnd < 0) return -1;
      i = declEnd;
      continue;
    }
    const anyTag = /^<\s*(\/?)\s*([a-zA-Z][a-zA-Z0-9-]*)(?=[\s/>])/.exec(
      src.slice(lt),
    );
    if (!anyTag) {
      i = lt + 1;
      continue;
    }
    const end = findHtmlTagEnd(src, lt);
    if (end < 0) return -1;
    const closing = anyTag[1] === "/";
    const name = anyTag[2].toLowerCase();
    if (name === target) {
      const raw = src.slice(lt, end);
      if (closing) {
        depth -= 1;
        if (depth <= 0) return end;
      } else if (!/\/\s*>$/.test(raw) && !VOID_HTML_TAGS.has(name)) {
        depth += 1;
      }
      i = end;
      continue;
    }
    if (!closing && RAW_TEXT_HTML_TAGS.has(name)) {
      // Skip the whole raw-text body up to its matching closing tag so quotes
      // in scripts/styles and markup-like strings never end the document.
      const rawClose = findRawTextClose(src, name, end);
      if (rawClose < 0) return -1;
      i = rawClose;
      continue;
    }
    // Attributes were already consumed by findHtmlTagEnd (quotes aware), so
    // `<` inside quoted values or text is never treated as a tag start.
    i = end;
  }
  return -1;
}

function trimTrailingWhitespace(src: string, end: number, floor: number): number {
  let stop = end;
  while (
    stop > floor &&
    (src[stop - 1] === "\n" ||
      src[stop - 1] === "\r" ||
      src[stop - 1] === " " ||
      src[stop - 1] === "\t")
  ) {
    stop -= 1;
  }
  return stop;
}

/**
 * End offset of a doctype-led HTML document that omits the `<html>` tag.
 * Scans lexically (comments, quoted attributes and raw-text bodies skipped)
 * until a blank line ends the Markdown HTML block, or the source ends. A
 * `</html>` without an explicit `<html>` is already handled by
 * findMatchingHtmlClose before this fallback runs.
 */
function findDoctypeDocumentEnd(
  src: string,
  from: number,
  floor: number,
): number {
  let i = from;
  const blankLine = /\n[ \t]*\r?\n/;
  while (i < src.length) {
    const lt = src.indexOf("<", i);
    const textEnd = lt < 0 ? src.length : lt;
    const blank = blankLine.exec(src.slice(i, textEnd));
    if (blank) {
      return trimTrailingWhitespace(src, i + blank.index, floor);
    }
    if (lt < 0) break;
    if (src.startsWith("<!--", lt)) {
      const commentEnd = src.indexOf("-->", lt + 4);
      if (commentEnd < 0) break;
      i = commentEnd + 3;
      continue;
    }
    if (src[lt + 1] === "!" || src[lt + 1] === "?") {
      const declEnd = findHtmlTagEnd(src, lt);
      if (declEnd < 0) break;
      i = declEnd;
      continue;
    }
    const anyTag = /^<\s*(\/?)\s*([a-zA-Z][a-zA-Z0-9-]*)(?=[\s/>])/.exec(
      src.slice(lt),
    );
    if (!anyTag) {
      i = lt + 1;
      continue;
    }
    const end = findHtmlTagEnd(src, lt);
    if (end < 0) break;
    const name = anyTag[2].toLowerCase();
    if (anyTag[1] !== "/" && RAW_TEXT_HTML_TAGS.has(name)) {
      const rawClose = findRawTextClose(src, name, end);
      if (rawClose < 0) break;
      i = rawClose;
      continue;
    }
    i = end;
  }
  return trimTrailingWhitespace(src, src.length, floor);
}

function leadingBlockTagStart(src: string): number {
  let i = 0;
  while (i < 3 && (src[i] === " " || src[i] === "\t")) i += 1;
  return i;
}

function rawHtmlDisplay(
  source: string,
  kind: RawHtmlKind,
  inline: boolean,
): string {
  if (kind === "renderable") return sanitizeRawHtmlFragment(source);
  if (kind === "fallback") {
    const escaped = escapeHtmlText(source);
    return inline
      ? `<code class="noteva-raw-html-source">${escaped}</code>`
      : `<pre class="noteva-raw-html-source">${escaped}</pre>`;
  }
  return "";
}

const rawHtmlBlockExtension: TokenizerAndRendererExtension = {
  name: "rawHtmlBlock",
  level: "block",
  tokenizer(src) {
    const start = leadingBlockTagStart(src);
    if (src[start] !== "<") return undefined;

    // Complete HTML documents start with a doctype, which has no tag name for
    // the generic block path below. Capture the whole `<!doctype html> ...
    // </html>` document as one raw block so its source round-trips verbatim.
    if (/^<!doctype\s+html(?=[\s>])/i.test(src.slice(start))) {
      const doctypeEnd = findHtmlTagEnd(src, start);
      if (doctypeEnd > 0) {
        // Lexical scan from after the doctype: counts an explicit `<html>`
        // when present, accepts a bare `</html>` when `<html>` was omitted,
        // and skips script/style/textarea/title bodies plus quoted attrs.
        let closeEnd = findMatchingHtmlClose(src, "html", doctypeEnd, 0);
        if (closeEnd < 0) {
          // HTML5 allows omitting `<html>`; keep the doctype through the end
          // of the Markdown HTML block (blank line) or the source end.
          closeEnd = findDoctypeDocumentEnd(src, doctypeEnd, start);
        }
        if (closeEnd > start) {
          const raw = src.slice(0, closeEnd);
          const source = src.slice(start, closeEnd);
          return {
            type: "rawHtmlBlock",
            raw,
            source,
            kind: classifyRawHtml(source),
          } satisfies RawHtmlToken;
        }
      }
    }

    if (src.startsWith("<!--", start)) {
      const close = src.indexOf("-->", start + 4);
      if (close < 0) return undefined;
      const raw = src.slice(0, close + 3);
      const source = src.slice(start, close + 3);
      return {
        type: "rawHtmlBlock",
        raw,
        source,
        kind: "comment",
      } satisfies RawHtmlToken;
    }

    const head = /^<\s*([a-zA-Z][a-zA-Z0-9-]*)(?=[\s/>])/.exec(src.slice(start));
    if (!head) return undefined;
    const tag = head[1].toLowerCase();
    if (SKIP_RAW_HTML_TAGS.has(tag) || INLINE_HTML_TAGS.has(tag)) {
      return undefined;
    }

    const tagEnd = findHtmlTagEnd(src, start);
    if (tagEnd < 0) return undefined;
    const openRaw = src.slice(start, tagEnd);
    const selfClosing =
      /\/\s*>$/.test(openRaw) || VOID_HTML_TAGS.has(tag);
    if (selfClosing) {
      return {
        type: "rawHtmlBlock",
        raw: src.slice(0, tagEnd),
        source: openRaw,
        kind: classifyRawHtml(openRaw),
      } satisfies RawHtmlToken;
    }

    const closeEnd = findMatchingHtmlClose(src, tag, tagEnd);
    if (closeEnd < 0) {
      // Malformed / unclosed block: preserve the opening tag and let the rest
      // of the document continue through the normal Markdown parser.
      return {
        type: "rawHtmlBlock",
        raw: src.slice(0, tagEnd),
        source: openRaw,
        kind: "fallback",
      } satisfies RawHtmlToken;
    }

    const raw = src.slice(0, closeEnd);
    const source = src.slice(start, closeEnd);
    return {
      type: "rawHtmlBlock",
      raw,
      source,
      kind: classifyRawHtml(source),
    } satisfies RawHtmlToken;
  },
  renderer(token) {
    const rawToken = token as RawHtmlToken;
    const display = rawHtmlDisplay(rawToken.source, rawToken.kind, false);
    return `<div data-type="raw-html-block" ${RAW_HTML_SOURCE_ATTR}="${encodeHtmlSource(rawToken.source)}" ${RAW_HTML_KIND_ATTR}="${rawToken.kind}">${display}</div>\n`;
  },
};

const rawHtmlInlineExtension: TokenizerAndRendererExtension = {
  name: "rawHtmlInline",
  level: "inline",
  start(src) {
    const index = src.indexOf("<");
    return index >= 0 ? index : undefined;
  },
  tokenizer(src) {
    if (!src.startsWith("<")) return undefined;

    if (src.startsWith("<!--")) {
      const close = src.indexOf("-->", 4);
      if (close < 0) return undefined;
      const source = src.slice(0, close + 3);
      return {
        type: "rawHtmlInline",
        raw: source,
        source,
        kind: "comment",
      } satisfies RawHtmlToken;
    }

    if (/^<\//.test(src)) {
      const end = findHtmlTagEnd(src, 0);
      if (end < 0) return undefined;
      const source = src.slice(0, end);
      return {
        type: "rawHtmlInline",
        raw: source,
        source,
        kind: "fallback",
      } satisfies RawHtmlToken;
    }

    const head = /^<\s*([a-zA-Z][a-zA-Z0-9-]*)(?=[\s/>])/.exec(src);
    if (!head) return undefined;
    const tag = head[1].toLowerCase();
    if (SKIP_RAW_HTML_TAGS.has(tag)) return undefined;

    const tagEnd = findHtmlTagEnd(src, 0);
    if (tagEnd < 0) return undefined;
    const openRaw = src.slice(0, tagEnd);
    const selfClosing =
      /\/\s*>$/.test(openRaw) || VOID_HTML_TAGS.has(tag);
    if (selfClosing) {
      return {
        type: "rawHtmlInline",
        raw: openRaw,
        source: openRaw,
        kind: classifyRawHtml(openRaw),
      } satisfies RawHtmlToken;
    }

    const closeEnd = findMatchingHtmlClose(src, tag, tagEnd);
    if (closeEnd < 0) {
      return {
        type: "rawHtmlInline",
        raw: openRaw,
        source: openRaw,
        kind: "fallback",
      } satisfies RawHtmlToken;
    }

    const source = src.slice(0, closeEnd);
    return {
      type: "rawHtmlInline",
      raw: source,
      source,
      kind: classifyRawHtml(source),
    } satisfies RawHtmlToken;
  },
  renderer(token) {
    const rawToken = token as RawHtmlToken;
    const display = rawHtmlDisplay(rawToken.source, rawToken.kind, true);
    return `<span data-type="raw-html-inline" ${RAW_HTML_SOURCE_ATTR}="${encodeHtmlSource(rawToken.source)}" ${RAW_HTML_KIND_ATTR}="${rawToken.kind}">${display}</span>`;
  },
};

function renderHtmlToken(token: Tokens.HTML | Tokens.Tag): string {
  const raw = token.text ?? token.raw ?? "";
  const trimmedStart = raw.search(/\S/);
  if (trimmedStart < 0) return raw;
  const trimmed = raw.slice(trimmedStart);
  if (!/^<img(?=[\s/>])/i.test(trimmed)) return raw;
  const tagEnd = findHtmlTagEnd(trimmed, 0);
  if (tagEnd < 0) return raw;
  const tag = trimmed.slice(0, tagEnd);
  if (tag.includes(`${RAW_HTML_SOURCE_ATTR}=`)) return raw;
  const trailing = raw.slice(trimmedStart + tagEnd);
  const rawSrc = extractHtmlAttribute(tag, "src");
  const localSource =
    rawSrc && isLocalImageSrc(rawSrc) && !tag.includes("data-md-src=")
      ? ` data-md-src="${escapeAttribute(rawSrc)}"`
      : "";
  const withSource = tag
    .replace(
      /\s*\/?>$/,
      (ending) =>
        `${localSource} ${RAW_HTML_SOURCE_ATTR}="${encodeHtmlSource(tag)}"${ending}`,
    );
  return raw.slice(0, trimmedStart) + withSource + trailing;
}

marked.use({
  extensions: [
    highlightExtension,
    mathInlineExtension,
    mathBlockExtension,
    tocExtension,
    footnoteDefExtension,
    footnoteRefExtension,
    noteEmbedExtension,
    wikiImageExtension,
    rawHtmlBlockExtension,
    rawHtmlInlineExtension,
  ],
  renderer: {
    html(token) {
      return renderHtmlToken(token);
    },
    br(token) {
      const style = (token.raw ?? "").startsWith("\\")
        ? "backslash"
        : "spaces";
      return `<br data-hard-break-style="${style}">`;
    },
    image(token) {
      const parsed = splitImageAltSize(token.text ?? "");
      const title = token.title
        ? ` title="${escapeAttribute(token.title)}"`
        : "";
      const localMdSrc = isLocalImageSrc(token.href)
        ? ` data-md-src="${escapeAttribute(token.href)}"`
        : "";
      const sizeAttrs = parsed.hasSize
        ? [
            parsed.width ? ` width="${escapeAttribute(parsed.width)}"` : "",
            parsed.height ? ` height="${escapeAttribute(parsed.height)}"` : "",
          ].join("")
        : "";
      const syntax = parsed.hasSize ? ' data-md-syntax="pipe"' : "";
      return `<img src="${escapeAttribute(token.href)}" alt="${escapeAttribute(parsed.alt)}"${title}${localMdSrc}${syntax}${sizeAttrs}>`;
    },
  },
});

const CALLOUT_MARKER_RE = /^\s*\[!([A-Za-z]+)\]([+-])?/;
/** Canonical callout types plus Obsidian/GitHub aliases → the five base palettes. */
const CALLOUT_CANONICAL_TYPES: Record<string, string> = {
  info: "info",
  note: "info",
  tip: "tip",
  hint: "tip",
  success: "success",
  check: "success",
  done: "success",
  warning: "warning",
  caution: "warning",
  attention: "warning",
  danger: "danger",
  error: "danger",
  bug: "danger",
  failure: "danger",
};

/** Remove the first `length` characters of text content from an element's text nodes. */
function stripTextPrefix(root: Element, length: number): void {
  if (length <= 0 || typeof document === "undefined") return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let remaining = length;
  let node = walker.nextNode();
  while (node && remaining > 0) {
    const text = node.nodeValue ?? "";
    if (text.length <= remaining) {
      remaining -= text.length;
      node.nodeValue = "";
    } else {
      node.nodeValue = text.slice(remaining);
      remaining = 0;
    }
    node = walker.nextNode();
  }
}

export interface MarkdownImageOptions {
  /** Map a relative image path to a URL the WebView can load (e.g. convertFileSrc). */
  resolveImageSrc?: (relativeSrc: string) => string | null;
}

export interface MarkdownCodecOptions {
  /** Export/print degrade note embeds to their original `![[...]]` text. */
  noteEmbedsAsText?: boolean;
}

/**
 * Convert CommonMark + GFM Markdown (including tables, task lists, ==highlight==, images)
 * into sanitized TipTap-compatible HTML.
 */
export function markdownToHtml(
  markdown: string,
  imageOptions?: MarkdownImageOptions,
  options?: MarkdownCodecOptions,
): string {
  const rawHtml = marked.parse(markdown, { async: false });
  if (typeof rawHtml !== "string") return "";

  const sanitized = DOMPurify.sanitize(rawHtml, {
    USE_PROFILES: { html: true },
    ADD_TAGS: [
      "input",
      "mark",
      "details",
      "summary",
      "kbd",
      "sub",
      "sup",
      "center",
    ],
    ADD_ATTR: [
      "type",
      "checked",
      "disabled",
      "data-type",
      "data-checked",
      "data-align",
      "data-hard-break-style",
      "data-footnote-id",
      "data-footnote-source",
      "data-footnote-gap",
      "data-footnote-number",
      "data-md-src",
      "data-md-syntax",
      "data-width",
      "data-height",
      NOTE_EMBED_SOURCE_ATTR,
      NOTE_EMBED_TARGET_ATTR,
      NOTE_EMBED_LABEL_ATTR,
      NOTE_EMBED_HEADING_ATTR,
      RAW_HTML_SOURCE_ATTR,
      RAW_HTML_KIND_ATTR,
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
    FORBID_ATTR: [
      "onerror",
      "onload",
      "onclick",
      "onmouseover",
      "style",
      "srcdoc",
      "formaction",
      "xlink:href",
    ],
  });

  const parser = new DOMParser();
  const doc = parser.parseFromString(sanitized, "text/html");

  if (options?.noteEmbedsAsText) {
    doc.querySelectorAll('[data-type="note-embed"]').forEach((el) => {
      const source = decodeHtmlSource(
        el.getAttribute(NOTE_EMBED_SOURCE_ATTR) ?? "",
      );
      const paragraph = doc.createElement("p");
      paragraph.textContent = source.trim();
      el.replaceWith(paragraph);
    });
  }

  // Extra guard: remove javascript: URLs if any slipped through.
  doc.querySelectorAll("a, img").forEach((el) => {
    const href = el.getAttribute("href");
    if (href && href.trim().toLowerCase().startsWith("javascript:")) {
      el.removeAttribute("href");
    }
    const src = el.getAttribute("src");
    if (src && src.trim().toLowerCase().startsWith("javascript:")) {
      el.removeAttribute("src");
    }
  });

  // Preserve the original relative image path for serialization, and resolve it
  // to a loadable URL (pasted images live beside the document, not in the WebView).
  doc.querySelectorAll("img").forEach((el) => {
    if (
      el.closest(
        '[data-type="raw-html-block"], [data-type="raw-html-inline"]',
      )
    ) {
      return;
    }
    const src =
      el.getAttribute("data-md-src") ?? el.getAttribute("src") ?? "";
    if (!isLocalImageSrc(src)) return;
    el.setAttribute("data-md-src", src);
    const resolved = imageOptions?.resolveImageSrc?.(src);
    if (resolved) {
      el.setAttribute("src", resolved);
    } else if (imageOptions) {
      // The editor authorizes and resolves local images asynchronously through
      // the session allow-list; never point the WebView at an unchecked path.
      el.removeAttribute("src");
    } else {
      el.setAttribute("src", src);
    }
  });

  // Assign footnote numbers in first-reference order. The editor NodeViews
  // recompute the same numbers from the live document; export uses them too.
  const footnoteRefs = Array.from(
    doc.querySelectorAll('[data-type="footnote-ref"]'),
  );
  const footnoteDefs = Array.from(
    doc.querySelectorAll('[data-type="footnote-def"]'),
  );
  if (footnoteRefs.length > 0 || footnoteDefs.length > 0) {
    const numbers = footnoteNumberMap(
      footnoteRefs.map((el) => el.getAttribute("data-footnote-id") ?? ""),
      footnoteDefs.map((el) => el.getAttribute("data-footnote-id") ?? ""),
    );
    footnoteRefs.forEach((el) => {
      const id = el.getAttribute("data-footnote-id") ?? "";
      const number = numbers.get(id);
      if (!number) return;
      el.setAttribute("data-footnote-number", String(number));
      el.textContent = String(number);
    });
    footnoteDefs.forEach((el) => {
      const id = el.getAttribute("data-footnote-id") ?? "";
      const number = numbers.get(id);
      if (number) el.setAttribute("data-footnote-number", String(number));
    });
  }

  // Normalise GFM column alignment (`<th align="center">`) into `data-align`
  // so the TipTap table cell extension can round-trip it back to `:---:`.
  doc.querySelectorAll("th, td").forEach((el) => {
    if (
      el.closest(
        '[data-type="raw-html-block"], [data-type="raw-html-inline"]',
      )
    ) {
      return;
    }
    const attr = el.getAttribute("align") ?? el.getAttribute("data-align");
    const styleAlign = (el as HTMLElement).style?.textAlign;
    const raw = (attr ?? styleAlign ?? "").trim().toLowerCase();
    if (raw === "left" || raw === "center" || raw === "right") {
      el.setAttribute("data-align", raw);
    }
  });

  // Transform Obsidian-compatible callouts (`> [!INFO]`, `> [!WARNING]-`, …)
  // into blockquotes with data attributes, stripping the marker text so the
  // editor shows a clean callout while the serializer restores the marker.
  doc.querySelectorAll("blockquote").forEach((bq) => {
    if (
      bq.closest(
        '[data-type="raw-html-block"], [data-type="raw-html-inline"]',
      )
    ) {
      return;
    }
    const first = bq.firstElementChild;
    if (!first) return;
    const match = (first.textContent ?? "").match(CALLOUT_MARKER_RE);
    if (!match) return;
    const rawType = match[1].toLowerCase();
    const type = CALLOUT_CANONICAL_TYPES[rawType];
    if (!type) return;
    // Store the canonical palette name so the editor and HTML export share
    // one set of `data-callout` styles for aliases like NOTE/CAUTION.
    bq.setAttribute("data-callout", type);
    if (match[2] === "-") {
      bq.setAttribute("data-callout-collapsed", "true");
    }
    stripTextPrefix(first, match[0].length);
    const hasMedia = Boolean(first.querySelector("img, table, hr, pre"));
    if (!(first.textContent ?? "").trim() && !hasMedia) {
      first.remove();
    }
    if (!bq.firstElementChild) {
      bq.appendChild(doc.createElement("p"));
    }
  });

  // Transform GFM task lists into TipTap TaskList / TaskItem DOM structure.
  doc.querySelectorAll("ul").forEach((ul) => {
    if (
      ul.closest(
        '[data-type="raw-html-block"], [data-type="raw-html-inline"]',
      )
    ) {
      return;
    }
    const items = Array.from(ul.children).filter((c) => c.tagName === "LI");
    const isTaskList =
      items.length > 0 &&
      items.every((li) =>
        Boolean(
          li.querySelector(
            ':scope > input[type="checkbox"], :scope > p > input[type="checkbox"]',
          ),
        ),
      );
    if (!isTaskList) return;

    ul.setAttribute("data-type", "taskList");
    items.forEach((li) => {
      const checkbox = li.querySelector(
        ':scope > input[type="checkbox"], :scope > p > input[type="checkbox"]',
      ) as HTMLInputElement | null;
      const checked = Boolean(checkbox?.checked);
      checkbox?.remove();
      li.setAttribute("data-type", "taskItem");
      li.setAttribute("data-checked", checked ? "true" : "false");
    });
  });

  // A list/task item must start with a paragraph. When a standalone embed is
  // the first element inside an `li` (e.g. `- ![[周报]]` or `- [ ] ![[周报]]`),
  // prepend an empty paragraph so ProseMirror keeps the item intact instead of
  // hoisting the embed out of the list. `serializeListItem` folds it back.
  doc.querySelectorAll('div[data-type="note-embed"]').forEach((embed) => {
    if (
      embed.closest(
        '[data-type="raw-html-block"], [data-type="raw-html-inline"]',
      )
    ) {
      return;
    }
    const parent = embed.parentElement;
    if (!parent || parent.tagName !== "LI") return;
    if (parent.firstElementChild !== embed) return;
    let textBeforeIsWhitespace = true;
    for (
      let node = embed.previousSibling;
      node;
      node = node.previousSibling
    ) {
      if (node.nodeType === Node.COMMENT_NODE) continue;
      if (
        node.nodeType === Node.TEXT_NODE &&
        (node.nodeValue ?? "").trim() === ""
      ) {
        continue;
      }
      textBeforeIsWhitespace = false;
      break;
    }
    if (!textBeforeIsWhitespace) return;
    parent.insertBefore(doc.createElement("p"), parent.firstChild);
  });

  return doc.body.innerHTML;
}

/** Prefer the original relative Markdown path over the resolved display URL. */
function imageMarkdownSrc(attrs: JSONContent["attrs"]): string {
  const mdSrc = attrs?.mdSrc;
  if (typeof mdSrc === "string" && mdSrc.length > 0) return mdSrc;
  return String(attrs?.src ?? "");
}

/** A width counts when it is a sane percentage or a pixel width (1–4096). */
export function imageWidthAttr(attrs: JSONContent["attrs"]): string | null {
  return normalizeImageWidth(attrs?.width);
}

export function imageHeightAttr(attrs: JSONContent["attrs"]): string | null {
  return normalizeImageHeight(attrs?.height);
}

/**
 * Default width (100%) keeps the compact `![alt](src)` form. A custom width
 * becomes a small HTML image tag so the percentage survives Markdown round
 * trips without inventing syntax.
 */
interface SerializeContext {
  rawSources: string[];
  /** Lines of a multi-line raw source that were already prefixed/indented. */
  rawLines: string[];
}

const RAW_PLACEHOLDER_PREFIX = "\uE000NOTEVA_RAW_";
const RAW_LINE_PLACEHOLDER_PREFIX = "\uE000NOTEVA_RAWL_";
const RAW_TOKEN_END = "\uE001";
const RAW_PLACEHOLDER_RE = /\uE000NOTEVA_RAW_(\d+)\uE001/g;

function protectRawSource(source: string, ctx?: SerializeContext): string {
  if (!ctx) return source;
  const index = ctx.rawSources.push(source) - 1;
  return `${RAW_PLACEHOLDER_PREFIX}${index}${RAW_TOKEN_END}`;
}

function protectRawLine(line: string, ctx?: SerializeContext): string {
  if (!ctx) return line;
  const index = ctx.rawLines.push(line) - 1;
  return `${RAW_LINE_PLACEHOLDER_PREFIX}${index}${RAW_TOKEN_END}`;
}

function hasRawPlaceholder(text: string): boolean {
  return text.includes(RAW_PLACEHOLDER_PREFIX);
}

/**
 * Expand single-line raw placeholders into the source lines they stand for.
 * The first source line continues the surrounding text; every later line is
 * returned as its own entry so callers can prefix/indent it correctly.
 */
function expandRawPlaceholdersInLine(
  line: string,
  ctx: SerializeContext,
): string[] {
  const out: string[] = [];
  let current = "";
  let last = 0;
  RAW_PLACEHOLDER_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = RAW_PLACEHOLDER_RE.exec(line))) {
    current += line.slice(last, match.index);
    const source = ctx.rawSources[Number(match[1])] ?? "";
    const sourceLines = source.split("\n");
    current += sourceLines[0];
    for (let i = 1; i < sourceLines.length; i += 1) {
      out.push(current);
      current = sourceLines[i];
    }
    last = match.index + match[0].length;
  }
  current += line.slice(last);
  out.push(current);
  return out;
}

function serializeImage(
  alt: string,
  attrs: JSONContent["attrs"],
  ctx?: SerializeContext,
): string {
  const width = imageWidthAttr(attrs);
  const height = imageHeightAttr(attrs);
  const syntax =
    attrs?.syntax === "wiki" || attrs?.syntax === "pipe"
      ? attrs.syntax
      : null;
  const mdSrc = imageMarkdownSrc(attrs);
  const rawSource =
    typeof attrs?.rawSource === "string" ? attrs.rawSource : "";
  if (rawSource) {
    const rawSize = rawImageDimensions(rawSource);
    if (rawSize.width === width && rawSize.height === height) {
      return protectRawSource(rawSource, ctx);
    }
  }

  // Obsidian wiki embeds only understand pixel sizes (`|300` / `|300x200`).
  if (syntax === "wiki" && !isPercentWidth(width) && !height?.includes("%")) {
    const size = width ? `|${width}${height ? `x${height}` : ""}` : "";
    if (width || !height) {
      return `![[${mdSrc}${size}]]`;
    }
  }

  // Obsidian pipe syntax keeps the exact `![alt|300x200](src)` form.
  if (syntax === "pipe" && width && !isPercentWidth(width)) {
    return `![${alt}|${width}${height ? `x${height}` : ""}](${mdSrc})`;
  }

  if (!width && !height) {
    return `![${alt}](${mdSrc})`;
  }
  const src = mdSrc
    .replace(/"/g, "%22")
    .replace(/</g, "%3C")
    .replace(/>/g, "%3E");
  const safeAlt = alt
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
  const sizeAttrs = [
    width ? ` width="${width}"` : "",
    height ? ` height="${height}"` : "",
  ].join("");
  return `<img src="${src}" alt="${safeAlt}"${sizeAttrs} />`;
}

/** Wrap text in a CommonMark code span; the fence must be longer than any backtick run inside. */
function serializeCodeSpan(text: string): string {
  const runs = text.match(/`+/g);
  const longestRun = runs ? Math.max(...runs.map((run) => run.length)) : 0;
  const ticks = "`".repeat(longestRun + 1);
  const first = text.charAt(0);
  const last = text.charAt(text.length - 1);
  // A leading/trailing backtick, or leading/trailing space (when the content
  // is not all spaces), needs one padding space that the parser strips.
  const pad =
    first === "`" ||
    last === "`" ||
    ((first === " " || last === " ") && text.trim() !== "")
      ? " "
      : "";
  return `${ticks}${pad}${text}${pad}${ticks}`;
}

function serializeMarks(node: JSONContent): string {
  const text = node.text ?? "";
  const marks = node.marks ?? [];
  if (marks.length === 0) return text;

  const hasCode = marks.some((m) => m.type === "code");
  let out = hasCode ? serializeCodeSpan(text) : text;

  for (const mark of marks) {
    if (mark.type === "code") continue;
    if (mark.type === "bold") {
      out = `**${out}**`;
    } else if (mark.type === "italic") {
      out = `*${out}*`;
    } else if (mark.type === "strike") {
      out = `~~${out}~~`;
    } else if (mark.type === "highlight") {
      out = `==${out}==`;
    } else if (mark.type === "link") {
      const href = String(mark.attrs?.href ?? "");
      out = `[${out}](${href})`;
    }
  }
  return out;
}

function serializeInline(
  nodes?: JSONContent[],
  ctx?: SerializeContext,
): string {
  if (!nodes || nodes.length === 0) return "";
  return nodes
    .map((child) => {
      if (child.type === "text") return serializeMarks(child);
      if (child.type === "hardBreak") {
        return child.attrs?.style === "backslash" ? "\\\n" : "  \n";
      }
      if (child.type === "rawHtmlInline") {
        return protectRawSource(String(child.attrs?.source ?? ""), ctx);
      }
      if (child.type === "image") {
        return serializeImage(String(child.attrs?.alt ?? ""), child.attrs, ctx);
      }
      if (child.type === "footnoteRef") {
        return `[^${String(child.attrs?.id ?? "")}]`;
      }
      if (child.type === "mathInline") {
        return `$${String(child.attrs?.latex ?? "")}$`;
      }
      return serializeInline(child.content, ctx);
    })
    .join("");
}

function indentBlock(
  text: string,
  prefix: string,
  ctx?: SerializeContext,
): string {
  if (!ctx || !hasRawPlaceholder(text)) {
    return text
      .split("\n")
      .map((line) => (line.length > 0 ? `${prefix}${line}` : prefix.trimEnd()))
      .join("\n");
  }
  const out: string[] = [];
  for (const line of text.split("\n")) {
    if (!hasRawPlaceholder(line)) {
      out.push(line.length > 0 ? `${prefix}${line}` : prefix.trimEnd());
      continue;
    }
    // Multi-line raw sources must be expanded before indenting so every
    // continuation line gets the blockquote/list content-column prefix too.
    // Each finished line is protected again so a later nesting level treats
    // it as one line and the final `\n{3,}` collapse never touches it.
    for (const part of expandRawPlaceholdersInLine(line, ctx)) {
      const prefixed =
        part.length > 0 ? `${prefix}${part}` : prefix.trimEnd();
      out.push(protectRawLine(prefixed, ctx));
    }
  }
  return out.join("\n");
}

type ColumnAlign = "left" | "center" | "right";

function cellAlign(cell: JSONContent | undefined): ColumnAlign {
  const raw = cell?.attrs?.textAlign;
  if (raw === "center" || raw === "right") return raw;
  return "left";
}

function alignToSeparator(align: ColumnAlign): string {
  if (align === "center") return ":---:";
  if (align === "right") return "---:";
  return "---";
}

function serializeTable(node: JSONContent, ctx?: SerializeContext): string {
  const rows = node.content ?? [];
  if (rows.length === 0) return "";

  const matrix: string[][] = rows.map((row) =>
    (row.content ?? []).map((cell) => {
      const text = (cell.content ?? [])
        .map((c) => serializeInline(c.content, ctx))
        .join(" ")
        .replace(/\|/g, "\\|")
        .trim();
      return text;
    }),
  );

  const colCount = Math.max(...matrix.map((r) => r.length), 1);
  const padRow = (r: string[]) => {
    const copy = [...r];
    while (copy.length < colCount) copy.push("");
    return copy;
  };

  // GFM stores alignment per column in the delimiter row; derive each column's
  // alignment from the first (header) row's cells and emit `:---` / `:---:` / `---:`.
  const headerCells = rows[0]?.content ?? [];
  const aligns: ColumnAlign[] = Array.from({ length: colCount }, (_, idx) =>
    cellAlign(headerCells[idx]),
  );

  const header = padRow(matrix[0]);
  const separator = aligns.map(alignToSeparator);
  const bodyRows = matrix.slice(1).map(padRow);

  const lines = [
    `| ${header.join(" | ")} |`,
    `| ${separator.join(" | ")} |`,
    ...bodyRows.map((r) => `| ${r.join(" | ")} |`),
  ];
  return lines.join("\n");
}

function serializeBlock(
  node: JSONContent,
  listDepth = 0,
  ctx?: SerializeContext,
): string {
  switch (node.type) {
    case "heading": {
      const level = Math.min(Math.max(Number(node.attrs?.level ?? 1), 1), 6);
      return `${"#".repeat(level)} ${serializeInline(node.content, ctx)}`;
    }
    case "paragraph": {
      const text = serializeInline(node.content, ctx);
      const hasImage = (node.content ?? []).some((c) => c.type === "image");
      // A literal `![[...]]` paragraph (from an escaped source) would turn
      // into a real embed/image on the next parse; keep it escaped.
      if (
        !hasImage &&
        /^[ \t]*!\[\[[^\[\]\n]+\]\][ \t]*$/.test(text)
      ) {
        return text.replace(/^([ \t]*)!/, "$1\\!");
      }
      return text;
    }
    case "image": {
      return serializeImage(String(node.attrs?.alt ?? ""), node.attrs, ctx);
    }
    case "horizontalRule": {
      return "---";
    }
    case "mathBlock": {
      const latex = String(node.attrs?.latex ?? "");
      return `$$\n${latex}\n$$`;
    }
    case "toc": {
      return "[TOC]";
    }
    case "rawHtmlBlock": {
      // A freshly inserted HTML block is session-only until it has source;
      // serializing it must not add blank lines or dirty the document.
      const source = String(node.attrs?.source ?? "");
      return source ? protectRawSource(source, ctx) : "";
    }
    case "noteEmbed": {
      const source = String(node.attrs?.source ?? "");
      if (source) return source;
      const target = String(node.attrs?.target ?? "");
      if (!target) return "";
      const label = node.attrs?.label ? `|${String(node.attrs.label)}` : "";
      const heading = node.attrs?.heading
        ? `#${String(node.attrs.heading)}`
        : "";
      return `![[${target}${heading}${label}]]`;
    }
    case "footnoteDef": {
      return protectRawSource(String(node.attrs?.source ?? ""), ctx);
    }
    case "codeBlock": {
      const lang = String(node.attrs?.language ?? "").trim();
      const raw = (node.content ?? []).map((n) => n.text ?? "").join("");
      // marked wraps fenced code as `<pre><code>…\n</code></pre>`, and TipTap
      // keeps that trailing newline in the node. Drop exactly one so a saved
      // file doesn't gain a blank line on every round trip, while intentional
      // trailing blank lines still survive.
      const code = raw.endsWith("\n") ? raw.slice(0, -1) : raw;
      // Pick a fence longer than any backtick run inside the code so blocks
      // containing ``` or ```` round-trip without closing early.
      const longestRun = (code.match(/`+/g) ?? []).reduce(
        (max, run) => Math.max(max, run.length),
        0,
      );
      const fence = "`".repeat(Math.max(3, longestRun + 1));
      return `${fence}${lang}\n${code}\n${fence}`;
    }
    case "blockquote": {
      const inner = (node.content ?? [])
        .filter(
          (c) =>
            !(
              c.type === "rawHtmlBlock" &&
              String(c.attrs?.source ?? "") === ""
            ),
        )
        .map((c) => serializeBlock(c, listDepth, ctx))
        .join("\n\n");
      const callout = String(node.attrs?.callout ?? "").trim();
      if (callout) {
        const collapsed = Boolean(node.attrs?.calloutCollapsed);
        // Obsidian-compatible: `> [!INFO]`, folded variant `> [!INFO]-`.
        const marker = `[!${callout.toUpperCase()}]${collapsed ? "-" : ""}`;
        const body = inner.trim() ? `\n${indentBlock(inner, "> ", ctx)}` : "";
        return `> ${marker}${body}`;
      }
      return indentBlock(inner, "> ", ctx);
    }
    case "bulletList": {
      return (node.content ?? [])
        .map((item) => serializeListItem(item, "-", listDepth, ctx))
        .join("\n");
    }
    case "orderedList": {
      const start = Number(node.attrs?.start ?? 1);
      return (node.content ?? [])
        .map((item, idx) =>
          serializeListItem(item, `${start + idx}.`, listDepth, ctx),
        )
        .join("\n");
    }
    case "taskList": {
      return (node.content ?? [])
        .map((item) => {
          const checked = Boolean(item.attrs?.checked);
          return serializeListItem(
            item,
            checked ? "- [x]" : "- [ ]",
            listDepth,
            ctx,
          );
        })
        .join("\n");
    }
    case "table": {
      return serializeTable(node, ctx);
    }
    default: {
      if (node.content) {
        return node.content
          .map((c) => serializeBlock(c, listDepth, ctx))
          .join("\n\n");
      }
      return "";
    }
  }
}

function serializeListItemFirstChild(
  lines: string[],
  rendered: string,
  indent: string,
  marker: string,
  contentIndent: string,
  ctx?: SerializeContext,
): void {
  const firstPrefix = `${indent}${marker} `;
  if (!ctx || !hasRawPlaceholder(rendered)) {
    lines.push(`${firstPrefix}${rendered}`);
    return;
  }
  const parts = rendered
    .split("\n")
    .flatMap((line) =>
      hasRawPlaceholder(line)
        ? expandRawPlaceholdersInLine(line, ctx)
        : [line],
    );
  parts.forEach((part, idx) => {
    const prefix = idx === 0 ? firstPrefix : contentIndent;
    const prefixed = part.length > 0 ? `${prefix}${part}` : prefix.trimEnd();
    lines.push(protectRawLine(prefixed, ctx));
  });
}

function serializeListItem(
  item: JSONContent,
  marker: string,
  listDepth: number,
  ctx?: SerializeContext,
): string {
  const indent = "  ".repeat(listDepth);
  // Continuation blocks must start at the item's content column, otherwise
  // Markdown lets them escape the list (e.g. a paragraph after `1. # 标题`).
  // A task checkbox is item content, not part of the list marker, so it does
  // not widen the column (`- [x]` still nests at 2 spaces, like `-`).
  const listMarker = marker.replace(/\s*\[[ x]\]$/, "");
  const contentIndent = `${indent}${" ".repeat(listMarker.length + 1)}`;
  const children = item.content ?? [];
  if (children.length === 0) return `${indent}${marker} `;

  const lines: string[] = [];
  const isNestedList = (child: JSONContent) =>
    child.type === "bulletList" ||
    child.type === "orderedList" ||
    child.type === "taskList";

  let startIndex = 0;
  if (
    children.length > 1 &&
    children[0].type === "paragraph" &&
    serializeBlock(children[0], listDepth, ctx).trim() === "" &&
    !isNestedList(children[1])
  ) {
    // `- ![[周报]]`: the parser inserted a leading empty paragraph so the
    // list item stayed valid; fold the next block onto the marker line.
    serializeListItemFirstChild(
      lines,
      serializeBlock(children[1], listDepth, ctx),
      indent,
      marker,
      contentIndent,
      ctx,
    );
    startIndex = 2;
  }

  for (let idx = startIndex; idx < children.length; idx++) {
    const child = children[idx];
    if (
      child.type === "rawHtmlBlock" &&
      String(child.attrs?.source ?? "") === ""
    ) {
      continue;
    }
    if (isNestedList(child)) {
      // Serialize the nested list relative to zero, then nest it under this
      // item's content column (2 spaces for `-`, 3 for `1.`, 4 for `10.`).
      lines.push(
        indentBlock(serializeBlock(child, 0, ctx), contentIndent, ctx),
      );
    } else {
      const rendered = serializeBlock(child, listDepth, ctx);
      if (startIndex === 0 && idx === 0) {
        serializeListItemFirstChild(
          lines,
          rendered,
          indent,
          marker,
          contentIndent,
          ctx,
        );
      } else {
        lines.push(indentBlock(rendered, contentIndent, ctx));
      }
    }
  }
  return lines.join("\n");
}

/**
 * Deterministically serialize a TipTap/ProseMirror JSON document back to CommonMark + GFM Markdown.
 */
export function tiptapJsonToMarkdown(doc: JSONContent): string {
  const ctx: SerializeContext = { rawSources: [], rawLines: [] };
  const nodes = (doc.content ?? []).filter(
    (node) =>
      !(
        node.type === "rawHtmlBlock" &&
        String(node.attrs?.source ?? "") === ""
      ),
  );
  let joined = "";
  nodes.forEach((node, index) => {
    const block = serializeBlock(node, 0, ctx);
    if (index === 0) {
      joined = block;
      return;
    }
    const previous = nodes[index - 1];
    const separator =
      previous.type === "footnoteDef" && node.type === "footnoteDef"
        ? String(previous.attrs?.gapAfter ?? "\n") || "\n"
        : "\n\n";
    joined += separator + block;
  });
  joined = joined.replace(/\n{3,}/g, "\n\n");
  joined = joined.replace(
    /\uE000NOTEVA_RAWL_(\d+)\uE001/g,
    (_, index: string) => ctx.rawLines[Number(index)] ?? "",
  );
  const restored = joined.replace(
    /\uE000NOTEVA_RAW_(\d+)\uE001/g,
    (_, index: string) => ctx.rawSources[Number(index)] ?? "",
  );
  return `${restored}\n`;
}
