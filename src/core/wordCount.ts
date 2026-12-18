export interface WordCountStats {
  /** Readable count: CJK characters + Latin/number words. */
  words: number;
  cjkChars: number;
  latinWords: number;
  readingMinutes: number;
}

const FRONTMATTER_RE = /^---[ \t]*\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/;

// CJK ideographs (including extension A, compatibility), kana and hangul.
const CJK_CHAR_RE =
  /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/u;
const LATIN_WORD_RE = /[A-Za-z0-9]+(?:['’][A-Za-z0-9]+)*/g;

export function estimateReadingMinutes(words: number): number {
  return words <= 0 ? 0 : Math.max(1, Math.ceil(words / 400));
}

/**
 * Strip YAML frontmatter and Markdown syntax while keeping the readable text:
 * link labels and image alt text survive, URLs and formatting markers do not.
 */
export function stripMarkdownForWordCount(markdown: string): string {
  let text = markdown.replace(/\r\n?/g, "\n");
  text = text.replace(FRONTMATTER_RE, "");

  // HTML comments are not rendered.
  text = text.replace(/<!--[\s\S]*?-->/g, " ");

  // Admonition / callout markers like `[!NOTE]-` inside blockquotes.
  text = text.replace(/\[![A-Za-z]+\][+-]?/g, " ");

  // Fenced code blocks: drop the fence lines (and info string), keep the code.
  text = text.replace(/^[ \t]*(?:`{3,}|~{3,})[^\n]*$/gm, "");

  // Math block delimiters on their own lines.
  text = text.replace(/^[ \t]*\$\$[ \t]*$/gm, " ");

  // Images and links: keep the visible label, drop the destination / reference.
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
  text = text.replace(/!\[([^\]]*)\]\[[^\]]*\]/g, "$1");
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  text = text.replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1");
  // Wiki links `[[target|label]]` → label (or target).
  text = text.replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, "$2");
  text = text.replace(/\[\[([^\]]+)\]\]/g, "$1");

  // Autolinks and bare URLs contain no readable prose words.
  text = text.replace(/<https?:\/\/[^>\s]+>/gi, " ");
  text = text.replace(/https?:\/\/[^\s<>()]+/gi, " ");

  // Inline HTML tags (e.g. `<img width="50%">`, `<br>`).
  text = text.replace(/<\/?[A-Za-z][^>]*>/g, " ");

  // Inline code backticks and math dollars keep their inner text.
  text = text.replace(/`+/g, " ");
  text = text.replace(/\$/g, " ");

  // Table pipes / alignment separators.
  text = text
    .split("\n")
    .map((line) =>
      /^[ \t|:-]+$/.test(line) && line.includes("-") ? "" : line.replace(/\|/g, " "),
    )
    .join("\n");

  // Heading, quote and list markers at the start of a line.
  text = text.replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, "");
  text = text.replace(/^[ \t]*(?:>[ \t]?)+/gm, "");
  text = text.replace(/^[ \t]*(?:[-+*]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/gm, "");

  // Remaining inline emphasis / highlight / strikethrough markers and escapes.
  text = text.replace(/[*_~=]+/g, " ");
  text = text.replace(/\\([\\`*_{}\[\]()#+\-.!|>~])/g, "$1");
  // Horizontal rules left after marker stripping.
  text = text.replace(/^[ \t-]{3,}$/gm, " ");

  return text;
}

/** Count readable words for mixed Chinese/English text. */
export function countWords(markdown: string): WordCountStats {
  const cleaned = stripMarkdownForWordCount(markdown);
  let cjkChars = 0;
  let latinWords = 0;
  for (const ch of cleaned) {
    if (CJK_CHAR_RE.test(ch)) cjkChars += 1;
  }
  const latinMatches = cleaned.match(LATIN_WORD_RE);
  latinWords = latinMatches ? latinMatches.length : 0;
  const words = cjkChars + latinWords;
  return {
    words,
    cjkChars,
    latinWords,
    readingMinutes: estimateReadingMinutes(words),
  };
}
