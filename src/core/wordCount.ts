export interface WordCountStats {
  /** Readable count: CJK characters + Latin/number words. */
  words: number;
  cjkChars: number;
  latinWords: number;
  readingMinutes: number;
}

const FRONTMATTER_RE = /^---[ \t]*\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/;

// CJK ideographs (including extension A, compatibility), kana and hangul.
const TABLE_ALIGN_ROW_RE = /^[ \t|:-]+$/;

export function estimateReadingMinutes(words: number): number {
  return words <= 0 ? 0 : Math.max(1, Math.ceil(words / 400));
}

/**
 * The original line-oriented pass (`split("\n").map(...).join("\n")`) rebuilt
 * the whole document even when no table row matched. Walk the lines in place
 * and only materialise a new string when at least one line actually changes.
 */
function normalizeTableLines(text: string): string {
  if (!text.includes("|") && !text.includes("-")) return text;
  const parts: string[] = [];
  let changed = false;
  let pos = 0;
  const length = text.length;
  for (;;) {
    const nl = text.indexOf("\n", pos);
    const lineEnd = nl === -1 ? length : nl;
    const line = text.slice(pos, lineEnd);
    let next: string;
    if (line.includes("-") && TABLE_ALIGN_ROW_RE.test(line)) {
      next = "";
    } else if (line.includes("|")) {
      next = line.replace(/\|/g, " ");
    } else {
      next = line;
    }
    if (next !== line) changed = true;
    parts.push(next);
    if (nl === -1) break;
    pos = nl + 1;
  }
  return changed ? parts.join("\n") : text;
}

/** Character code check mirroring `[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]`. */
function isCjkCode(code: number): boolean {
  return (
    (code >= 0x3040 && code <= 0x30ff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xac00 && code <= 0xd7af)
  );
}

function isLatinWordCode(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57)
  );
}

/**
 * Count Latin/number words (`[A-Za-z0-9]+` runs that may contain internal
 * apostrophes) without allocating the match array on multi-megabyte documents.
 */
function countLatinWords(text: string): number {
  let count = 0;
  let i = 0;
  const length = text.length;
  while (i < length) {
    if (!isLatinWordCode(text.charCodeAt(i))) {
      i += 1;
      continue;
    }
    count += 1;
    i += 1;
    while (i < length && isLatinWordCode(text.charCodeAt(i))) i += 1;
    while (i + 1 < length) {
      const quote = text.charCodeAt(i);
      if ((quote !== 39 && quote !== 0x2019) || !isLatinWordCode(text.charCodeAt(i + 1))) {
        break;
      }
      i += 2;
      while (i < length && isLatinWordCode(text.charCodeAt(i))) i += 1;
    }
  }
  return count;
}

/**
 * Strip YAML frontmatter and Markdown syntax while keeping the readable text:
 * link labels and image alt text survive, URLs and formatting markers do not.
 */
export function stripMarkdownForWordCount(markdown: string): string {
  let text = markdown.includes("\r")
    ? markdown.replace(/\r\n?/g, "\n")
    : markdown;
  // Anchored `^---` frontmatter can only match at the very start.
  if (text.startsWith("---")) text = text.replace(FRONTMATTER_RE, "");

  // HTML comments are not rendered.
  if (text.includes("<!--") && text.includes("-->")) {
    text = text.replace(/<!--[\s\S]*?-->/g, " ");
  }

  // Admonition / callout markers like `[!NOTE]-` inside blockquotes.
  if (text.includes("[!")) text = text.replace(/\[![A-Za-z]+\][+-]?/g, " ");

  // Fenced code blocks: drop the fence lines (and info string), keep the code.
  if (text.includes("```") || text.includes("~~~")) {
    text = text.replace(/^[ \t]*(?:`{3,}|~{3,})[^\n]*$/gm, "");
  }

  // Math block delimiters on their own lines.
  if (text.includes("$$")) text = text.replace(/^[ \t]*\$\$[ \t]*$/gm, " ");

  // Images and links: keep the visible label, drop the destination / reference.
  if (text.includes("![")) {
    text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
    text = text.replace(/!\[([^\]]*)\]\[[^\]]*\]/g, "$1");
  }
  if (text.includes("[")) {
    text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
    text = text.replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1");
    if (text.includes("[[")) {
      // Wiki links `[[target|label]]` → label (or target).
      text = text.replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, "$2");
      text = text.replace(/\[\[([^\]]+)\]\]/g, "$1");
    }
  }

  // Autolinks and bare URLs contain no readable prose words.
  if (text.includes("<")) text = text.replace(/<https?:\/\/[^>\s]+>/gi, " ");
  if (/https?:\/\//i.test(text)) {
    text = text.replace(/https?:\/\/[^\s<>()]+/gi, " ");
  }
  // Inline HTML tags (e.g. `<img width="50%">`, `<br>`).
  if (text.includes("<")) text = text.replace(/<\/?[A-Za-z][^>]*>/g, " ");

  // Inline code backticks and math dollars keep their inner text.
  if (text.includes("`")) text = text.replace(/`+/g, " ");
  if (text.includes("$")) text = text.replace(/\$/g, " ");

  // Table pipes / alignment separators.
  text = normalizeTableLines(text);

  // Heading, quote and list markers at the start of a line.
  if (text.includes("#")) text = text.replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, "");
  if (text.includes(">")) text = text.replace(/^[ \t]*(?:>[ \t]?)+/gm, "");
  text = text.replace(/^[ \t]*(?:[-+*]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/gm, "");

  // Remaining inline emphasis / highlight / strikethrough markers and escapes.
  if (
    text.includes("*") ||
    text.includes("_") ||
    text.includes("~") ||
    text.includes("=")
  ) {
    text = text.replace(/[*_~=]+/g, " ");
  }
  if (text.includes("\\")) {
    text = text.replace(/\\([\\`*_{}\[\]()#+\-.!|>~])/g, "$1");
  }
  // Horizontal rules left after marker stripping.
  text = text.replace(/^[ \t-]{3,}$/gm, " ");

  return text;
}

/** Count readable words for mixed Chinese/English text. */
export function countWords(markdown: string): WordCountStats {
  const cleaned = stripMarkdownForWordCount(markdown);
  let cjkChars = 0;
  for (let i = 0; i < cleaned.length; i += 1) {
    if (isCjkCode(cleaned.charCodeAt(i))) cjkChars += 1;
  }
  const latinWords = countLatinWords(cleaned);
  const words = cjkChars + latinWords;
  return {
    words,
    cjkChars,
    latinWords,
    readingMinutes: estimateReadingMinutes(words),
  };
}
