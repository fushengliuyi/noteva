import { describe, expect, it } from "vitest";
import { extractOutline } from "./outline";
import { countWords, stripMarkdownForWordCount } from "./wordCount";
import type { OutlineItem } from "../types/document";
import footnoteImageCompat from "./fixtures/footnoteImageCompat.md?raw";
import golden from "./fixtures/golden.md?raw";
import htmlCompat from "./fixtures/htmlCompat.md?raw";
import noteEmbedCompat from "./fixtures/noteEmbedCompat.md?raw";

// Frozen copies of the pre-#70 implementations. The optimised fast paths must
// stay byte-for-byte identical in behaviour to these reference versions.

function baselineSplitFrontmatter(markdown: string): {
  frontmatter: string | null;
  body: string;
} {
  const normalized = markdown.replace(/\r\n/g, "\n");
  const match = normalized.match(/^---\n([\s\S]*?)\n---(?:\n+|$)/);
  if (!match) return { frontmatter: null, body: normalized };
  return { frontmatter: match[1], body: normalized.slice(match[0].length) };
}

function baselineMarkdownOutline(content: string): OutlineItem[] {
  const { frontmatter, body } = baselineSplitFrontmatter(content);
  const frontmatterLineOffset = frontmatter
    ? frontmatter.split("\n").length + 3
    : 0;
  const items: OutlineItem[] = [];
  const lines = body.split("\n");
  let inFence = false;

  lines.forEach((line, idx) => {
    const trimmed = line.trim();
    if (/^`{3,}|^~{3,}/.test(trimmed)) {
      inFence = !inFence;
      return;
    }
    if (inFence) return;

    const match = trimmed.match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (match) {
      items.push({
        id: `md-${idx}`,
        label: match[2].replace(/[*_`~]/g, ""),
        level: match[1].length,
        line: frontmatterLineOffset + idx + 1,
        kind: "heading",
      });
    }
  });
  return items;
}

function baselineOutline(content: string, fileType: string): OutlineItem[] {
  const ft = fileType.toLowerCase();
  if (ft === "md" || ft === "markdown") return baselineMarkdownOutline(content);
  if (ft === "py" || ft === "pyw") {
    const items: OutlineItem[] = [];
    content.split("\n").forEach((line, idx) => {
      const classMatch = line.match(/^(\s*)class\s+([A-Za-z_][A-Za-z0-9_]*)/);
      if (classMatch) {
        items.push({
          id: `py-cls-${idx}`,
          label: `class ${classMatch[2]}`,
          level: classMatch[1].length === 0 ? 1 : 2,
          line: idx + 1,
          kind: "class",
        });
        return;
      }
      const defMatch = line.match(
        /^(\s*)(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/,
      );
      if (defMatch) {
        items.push({
          id: `py-def-${idx}`,
          label: `${defMatch[2]}()`,
          level: defMatch[1].length === 0 ? 1 : 2,
          line: idx + 1,
          kind: "function",
        });
      }
    });
    return items;
  }
  if (ft === "sql") {
    const items: OutlineItem[] = [];
    content.split("\n").forEach((line, idx) => {
      const trimmed = line.trim();
      const commentSection = trimmed.match(
        /^--\s*(?:Step\s*\d+[:：]?\s*|#+\s*|={2,}\s*)?(.+)$/i,
      );
      if (
        commentSection &&
        (trimmed.startsWith("-- Step") ||
          trimmed.startsWith("-- #") ||
          trimmed.startsWith("-- ===") ||
          idx === 0)
      ) {
        const label = commentSection[1].replace(/=+$/g, "").trim();
        if (label.length >= 2) {
          items.push({
            id: `sql-sec-${idx}`,
            label,
            level: 1,
            line: idx + 1,
            kind: "sql-section",
          });
        }
        return;
      }
      const cteMatch = trimmed.match(
        /^(?:WITH|,)\s*([A-Za-z_][A-Za-z0-9_]*)\s+AS\s*\(/i,
      );
      if (cteMatch) {
        items.push({
          id: `sql-cte-${idx}`,
          label: `CTE ${cteMatch[1]}`,
          level: 2,
          line: idx + 1,
          kind: "sql-cte",
        });
        return;
      }
      const ddlMatch = trimmed.match(
        /^CREATE\s+(?:OR\s+REPLACE\s+)?(?:TEMP(?:ORARY)?\s+)?(TABLE|VIEW|FUNCTION|INDEX)\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_."`]+)/i,
      );
      if (ddlMatch) {
        items.push({
          id: `sql-ddl-${idx}`,
          label: `${ddlMatch[1].toUpperCase()} ${ddlMatch[2]}`,
          level: 1,
          line: idx + 1,
          kind: "sql-ddl",
        });
      }
    });
    return items;
  }
  const items: OutlineItem[] = [];
  content.split("\n").forEach((line, idx) => {
    const trimmed = line.trim();
    if (/^(?:[一二三四五六七八九十]+[、.]|\d+\.)\s+\S+/.test(trimmed)) {
      items.push({
        id: `txt-${idx}`,
        label: trimmed.slice(0, 60),
        level: 1,
        line: idx + 1,
        kind: "heading",
      });
    }
  });
  return items;
}

const BASELINE_FRONTMATTER_RE = /^---[ \t]*\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/;

function baselineStrip(markdown: string): string {
  let text = markdown.replace(/\r\n?/g, "\n");
  text = text.replace(BASELINE_FRONTMATTER_RE, "");
  text = text.replace(/<!--[\s\S]*?-->/g, " ");
  text = text.replace(/\[![A-Za-z]+\][+-]?/g, " ");
  text = text.replace(/^[ \t]*(?:`{3,}|~{3,})[^\n]*$/gm, "");
  text = text.replace(/^[ \t]*\$\$[ \t]*$/gm, " ");
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
  text = text.replace(/!\[([^\]]*)\]\[[^\]]*\]/g, "$1");
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  text = text.replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1");
  text = text.replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, "$2");
  text = text.replace(/\[\[([^\]]+)\]\]/g, "$1");
  text = text.replace(/<https?:\/\/[^>\s]+>/gi, " ");
  text = text.replace(/https?:\/\/[^\s<>()]+/gi, " ");
  text = text.replace(/<\/?[A-Za-z][^>]*>/g, " ");
  text = text.replace(/`+/g, " ");
  text = text.replace(/\$/g, " ");
  text = text
    .split("\n")
    .map((line) =>
      /^[ \t|:-]+$/.test(line) && line.includes("-")
        ? ""
        : line.replace(/\|/g, " "),
    )
    .join("\n");
  text = text.replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, "");
  text = text.replace(/^[ \t]*(?:>[ \t]?)+/gm, "");
  text = text.replace(
    /^[ \t]*(?:[-+*]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/gm,
    "",
  );
  text = text.replace(/[*_~=]+/g, " ");
  text = text.replace(/\\([\\`*_{}\[\]()#+\-.!|>~])/g, "$1");
  text = text.replace(/^[ \t-]{3,}$/gm, " ");
  return text;
}

function baselineCount(markdown: string) {
  const cleaned = baselineStrip(markdown);
  const CJK_CHAR_RE =
    /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/u;
  const LATIN_WORD_RE = /[A-Za-z0-9]+(?:['’][A-Za-z0-9]+)*/g;
  let cjkChars = 0;
  for (const ch of cleaned) {
    if (CJK_CHAR_RE.test(ch)) cjkChars += 1;
  }
  const latinMatches = cleaned.match(LATIN_WORD_RE);
  const latinWords = latinMatches ? latinMatches.length : 0;
  const words = cjkChars + latinWords;
  return {
    words,
    cjkChars,
    latinWords,
    readingMinutes: words <= 0 ? 0 : Math.max(1, Math.ceil(words / 400)),
  };
}

const EDGE_DOCS = [
  "",
  "\n",
  "\r\n\r\n",
  "---\ntitle: x\n---\n\n# Heading\n",
  "---\r\ntitle: x\r\n---\r\n# CRLF Heading\r\n```md\r\n# inside fence\r\n```\r\n## After\r\n",
  "---\n\n# no closing frontmatter\n",
  "\uFEFF# BOM Heading\n   ### Indented Heading ###\n####### seven\n#NoSpace\n#\tTab Heading\n",
  "```js\n# code\n```\n~~~\n# tilde code\n~~~\n# visible\n",
  "  ````md\n# nested\n```` \n## after nested\n\n\n   # spaced heading   \n",
  "---\nline\r\n---\n# mixed endings\r\n# lone\rcarriage\n",
  "class A:\n    def f(self):\n        pass\n\tasync def g():\n# not py\nasync  def  h ( ):\n",
  "-- Step 1: Init\nWITH cte_a AS (\n  SELECT 1\n)\nCREATE OR REPLACE TEMP TABLE t_1 (id INT);\n  -- # Commented\n-- === Section ===\n-- plain first line\n",
  "一、第一章\n二. 第二\n1. item\n2) other\n   3. nested no\n",
];

function fixtureDocs(): string[] {
  return [footnoteImageCompat, golden, htmlCompat, noteEmbedCompat];
}

function pseudoRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

describe("outline fast path equivalence", () => {
  it("matches the baseline for edge documents and every file type", () => {
    for (const doc of [...EDGE_DOCS, ...fixtureDocs()]) {
      for (const ext of ["md", "markdown", "py", "pyw", "sql", "txt", "MD"]) {
        expect(extractOutline(doc, ext)).toEqual(baselineOutline(doc, ext));
      }
    }
  });

  it("matches the baseline on randomly assembled Markdown lines", () => {
    const pieces = [
      "# Heading",
      "## Sub **bold** `code`",
      "### ",
      "####### seven",
      "```",
      "```python",
      "~~~",
      "   ```js",
      "\t# indented hash",
      "\u3000# ideographic space",
      "plain text 中文",
      "",
      "   ",
      "---",
      "## Trailing ###  ",
      "#\tTabbed",
      " \u00a0 # nbsp heading",
    ];
    const rand = pseudoRandom(70);
    for (let round = 0; round < 60; round += 1) {
      const count = Math.floor(rand() * 40) + 1;
      let doc = "";
      for (let i = 0; i < count; i += 1) {
        doc += pieces[Math.floor(rand() * pieces.length)];
        doc += rand() < 0.15 ? "\r\n" : "\n";
      }
      if (rand() < 0.2) doc = `---\ntitle: t\n---\n${doc}`;
      expect(extractOutline(doc, "md")).toEqual(baselineOutline(doc, "md"));
    }
  });
});

describe("wordCount fast path equivalence", () => {
  it("matches the baseline for edge documents, fixtures and code-like text", () => {
    const docs = [
      ...EDGE_DOCS,
      ...fixtureDocs(),
      "Hello world's it’s O'Brien 2026a1b2 中文混合 text123 456",
      "html <!-- comment --> visible <https://example.com/a> and <img width=\"50%\"> <br> after",
      "links [label](https://e.com/(x)) ![alt](a.png) [ref][id] ![img][ref] [[target|label]] [[plain]]",
      "urls https://example.com/a?b=1&c=2 <a href=\"https://x.y/z\">tail</a>",
      "front ---\nnot frontmatter\n---\n---\n\nstill text",
      "---\n---\n# after empty fm\n",
      "table:\n| a | b |\n| --- | :-: |\n| 1 | 2 |\n---\n  - - -\n:::\n",
      "$$\nmath x = 1\n$$\ncash $5 and `code` and \\*escaped\\* and \\\\ slash",
    ];
    for (const doc of docs) {
      expect(stripMarkdownForWordCount(doc)).toBe(baselineStrip(doc));
      expect(countWords(doc)).toEqual(baselineCount(doc));
    }
  });

  it("matches the baseline on randomly assembled Markdown noise", () => {
    const pieces = [
      "plain ",
      "中文内容",
      " “Quoted” ‘single’ don't isn’t ",
      "**bold** _em_ ~~del~~ ==hi==",
      "`code` $x$ $$ ",
      "[text](https://example.com/path?q=1) ",
      "![alt](img.png) [ref][x] [[a|b]] [[c]] ",
      "<https://example.com> <br> <b>x</b> ",
      "<!-- hidden --> [!NOTE]- ",
      "https://bare.example.com/x ",
      "```js\nconst a = 1;\n```\n",
      "~~~\ncode 2\n~~~\n",
      "| a | b |\n| --- | :-: |\n",
      "---\n",
      "  - item\n1. numbered\n> quote\n# head\n### sub\n",
      "\\*escaped\\* \\\\ \\# ",
      "\r\n",
      "\n",
      "\t  ",
      "anchor",
      "#tag ",
      "a1b2c3 42",
    ];
    const rand = pseudoRandom(99);
    for (let round = 0; round < 80; round += 1) {
      const count = Math.floor(rand() * 30) + 1;
      let doc = "";
      for (let i = 0; i < count; i += 1) {
        doc += pieces[Math.floor(rand() * pieces.length)];
        if (rand() < 0.35) doc += "\n";
      }
      expect(stripMarkdownForWordCount(doc)).toBe(baselineStrip(doc));
      expect(countWords(doc)).toEqual(baselineCount(doc));
    }
  });
});
