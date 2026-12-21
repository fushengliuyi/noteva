#!/usr/bin/env node
/**
 * Long-document hot-path benchmark for issue #70.
 *
 * Builds a deterministic ~1 MB Markdown fixture with 1000 headings, then
 * compares the pre-#70 per-transaction hot path (full outline extraction, word
 * count, ProseMirror doc.descendants heading scan and full-document markdown
 * serialize on every edit) with the deferred/fast-path implementation:
 *
 *   - before:        every edit runs all heavy work synchronously
 *   - after (closed): the outline drawer is closed -> no extractOutline /
 *                     countWords / descendants per edit; one trailing serialize
 *   - after (open):  drawer visible -> one trailing serialize + one optimized
 *                     extractOutline + one debounced countWords + one
 *                     nodesBetween heading lookup after typing stops
 *
 * Run: node scripts/bench-long-doc.mjs [--edits N]
 */
import { performance } from "node:perf_hooks";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { Schema } from "@tiptap/pm/model";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(scriptDir, "..");

const args = process.argv.slice(2);
const editsFlag = args.indexOf("--edits");
const EDITS = editsFlag >= 0 ? Math.max(1, Number(args[editsFlag + 1]) || 60) : 60;

// ---------------------------------------------------------------------------
// Frozen pre-#70 implementations (identical to the baseline in
// src/core/hotpathFastPath.test.ts and the original source before #70).
// ---------------------------------------------------------------------------

function baselineSplitFrontmatter(markdown) {
  const normalized = markdown.replace(/\r\n/g, "\n");
  const match = normalized.match(/^---\n([\s\S]*?)\n---(?:\n+|$)/);
  if (!match) return { frontmatter: null, body: normalized };
  return { frontmatter: match[1], body: normalized.slice(match[0].length) };
}

function baselineExtractMarkdownOutline(content) {
  const { frontmatter, body } = baselineSplitFrontmatter(content);
  const frontmatterLineOffset = frontmatter
    ? frontmatter.split("\n").length + 3
    : 0;
  const items = [];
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

const BASELINE_FRONTMATTER_RE =
  /^---[ \t]*\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/;

function baselineStrip(markdown) {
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

const CJK_CHAR_RE =
  /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/u;
const LATIN_WORD_RE = /[A-Za-z0-9]+(?:['’][A-Za-z0-9]+)*/g;

function baselineCountWords(markdown) {
  const cleaned = baselineStrip(markdown);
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

// ---------------------------------------------------------------------------
// Fixture: deterministic ~1 MB Markdown with exactly 1000 headings.
// ---------------------------------------------------------------------------

const TARGET_BYTES = 1_048_576;
const TARGET_HEADINGS = 1000;

function buildFixture() {
  const bodyParts = [];
  const paragraphLines = [];
  const sentenceZh =
    "长文档输入与结构编辑的热路径应当避免在每次按键事务中同步遍历全文、重复统计字数或整篇序列化。";
  const sentenceEn =
    "Long-document editing keeps keystrokes cheap by deferring full-document work behind trailing flushes. ";
  // Count UTF-8 bytes so the fixture is ~1 MB on disk, not 1M UTF-16 units.
  let bytes = 0;
  let headings = 0;
  let round = 0;
  const pushLine = (line) => {
    bodyParts.push(line);
    bytes += Buffer.byteLength(line, "utf8") + 1;
  };
  while (headings < TARGET_HEADINGS || bytes < TARGET_BYTES) {
    const headingIndex = headings + 1;
    const level = headingIndex % 11 === 0 ? 1 : headingIndex % 3 === 0 ? 2 : 3;
    const hashes = "#".repeat(level);
    const heading = `${hashes} 第 ${headingIndex} 节 Section ${headingIndex} 长文档热路径测试标题`;
    headings += 1;
    pushLine(heading);
    paragraphLines.push({ type: "heading", level, text: heading.slice(level + 1) });

    if (headings < TARGET_HEADINGS || bytes < TARGET_BYTES) {
      round += 1;
      const text = `Paragraph ${round}: ${sentenceZh} ${sentenceEn}${sentenceEn}`;
      pushLine("");
      pushLine(text);
      paragraphLines.push({ type: "paragraph", text });
      // Keep adding filler paragraphs after the last heading until ~1 MB.
      if (headings >= TARGET_HEADINGS && bytes < TARGET_BYTES) {
        while (bytes < TARGET_BYTES) {
          round += 1;
          const filler = `Filler ${round}: ${sentenceZh} ${sentenceEn}${sentenceEn}`;
          pushLine("");
          pushLine(filler);
          paragraphLines.push({ type: "paragraph", text: filler });
        }
      }
    }
    pushLine("");
  }
  const markdown = bodyParts.join("\n") + "\n";
  return { markdown, blocks: paragraphLines, headings };
}

function buildProseDoc(blocks) {
  const schema = new Schema({
    nodes: {
      doc: { content: "block+" },
      heading: {
        content: "text*",
        group: "block",
        defining: true,
        attrs: { level: { default: 1 } },
        toDOM() {
          return ["h1", 0];
        },
      },
      paragraph: {
        content: "text*",
        group: "block",
        toDOM() {
          return ["p", 0];
        },
      },
      text: { group: "inline" },
    },
  });
  const nodes = blocks.map((block) =>
    block.type === "heading"
      ? schema.nodes.heading.create(
          { level: block.level },
          schema.text(block.text),
        )
      : schema.nodes.paragraph.create(null, schema.text(block.text)),
  );
  return schema.nodes.doc.create(null, nodes);
}

// ---------------------------------------------------------------------------
// Timing helpers
// ---------------------------------------------------------------------------

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

function timeRuns(fn, runs = 5, warmup = 1) {
  for (let i = 0; i < warmup; i += 1) fn();
  const samples = [];
  for (let i = 0; i < runs; i += 1) {
    const start = performance.now();
    fn();
    samples.push(performance.now() - start);
  }
  return median(samples);
}

function fmtMs(ms) {
  if (ms >= 100) return `${ms.toFixed(1)} ms`;
  if (ms >= 10) return `${ms.toFixed(2)} ms`;
  return `${ms.toFixed(3)} ms`;
}

function fmtSpeedup(before, after) {
  if (after <= 0) return "∞";
  return `${(before / after).toFixed(1)}×`;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const server = await createServer({
  root: projectRoot,
  server: { middlewareMode: true },
  appType: "custom",
  logLevel: "silent",
  optimizeDeps: { noDiscovery: true },
});
let extractOutline;
let countWords;
let tiptapJsonToMarkdown = null;
try {
  ({ extractOutline } = await server.ssrLoadModule("/src/core/outline.ts"));
  ({ countWords } = await server.ssrLoadModule("/src/core/wordCount.ts"));
  try {
    const codec = await server.ssrLoadModule("/src/core/markdownCodec.ts");
    if (typeof codec.tiptapJsonToMarkdown === "function") {
      tiptapJsonToMarkdown = codec.tiptapJsonToMarkdown;
    }
  } catch (err) {
    console.warn(
      `[bench] markdown serializer unavailable under Node SSR: ${err?.message ?? err}`,
    );
  }
} finally {
  await server.close();
}

const fixture = buildFixture();
const markdown = fixture.markdown;
const proseDoc = buildProseDoc(fixture.blocks);
const proseJson = proseDoc.toJSON();
const bytes = Buffer.byteLength(markdown, "utf8");

// Sanity: fast paths must match the baseline output on the fixture.
const expectedOutline = baselineExtractMarkdownOutline(markdown);
const actualOutline = extractOutline(markdown, "md");
if (JSON.stringify(expectedOutline) !== JSON.stringify(actualOutline)) {
  throw new Error("optimized extractOutline differs from baseline on fixture");
}
const expectedCount = baselineCountWords(markdown);
const actualCount = countWords(markdown);
if (JSON.stringify(expectedCount) !== JSON.stringify(actualCount)) {
  throw new Error("optimized countWords differs from baseline on fixture");
}

console.log("Noteva #70 long-document hot-path benchmark");
console.log("--------------------------------------------");
console.log(
  `Fixture: ${bytes.toLocaleString("en-US")} bytes (~${(bytes / 1024 / 1024).toFixed(2)} MB), ` +
    `${actualOutline.length} headings, ${fixture.blocks.length - actualOutline.length} paragraphs, ` +
    `${proseDoc.nodeSize.toLocaleString("en-US")} ProseMirror nodeSize`,
);
console.log(`Edits per simulated typing burst: ${EDITS}`);
console.log("");

// Micro benchmarks (median of runs).
const baselineOutlineMs = timeRuns(() => baselineExtractMarkdownOutline(markdown), 5);
const optimizedOutlineMs = timeRuns(() => extractOutline(markdown, "md"), 5);

const baselineCountMs = timeRuns(() => baselineCountWords(markdown), 5);
const optimizedCountMs = timeRuns(() => countWords(markdown), 5);

const caretFrom = Math.max(0, proseDoc.content.size - 2);
const baselineDescendantsMs = timeRuns(() => {
  let headings = 0;
  proseDoc.descendants((node, pos) => {
    if (node.type.name === "heading" && pos < caretFrom) headings += 1;
    return true;
  });
  return headings;
}, 5);
const optimizedNodesBetweenMs = timeRuns(() => {
  let headings = 0;
  proseDoc.nodesBetween(0, caretFrom, (node) => {
    if (node.type.name === "heading") headings += 1;
  });
  return headings;
}, 5);

let serializeMs = null;
if (tiptapJsonToMarkdown) {
  const serialized = tiptapJsonToMarkdown(proseJson);
  if (!serialized || serialized.length < bytes * 0.5) {
    console.warn("[bench] serializer sanity check returned unexpected length");
  }
  serializeMs = timeRuns(() => tiptapJsonToMarkdown(proseJson), 3, 1);
}

// Deferred bookkeeping cost per edit (flag + timer reset; matches the
// scheduleEmit/handleContentChange hot path with no heavy work).
let deferredSink = 0;
const deferredPerEditMs =
  timeRuns(() => {
    let dirty = false;
    let timerId = 1;
    for (let i = 0; i < EDITS; i += 1) {
      dirty = true;
      timerId += 1;
      deferredSink = (deferredSink + (dirty ? timerId : 0)) | 0;
    }
  }, 9) / EDITS;

const perEditBefore =
  baselineOutlineMs +
  baselineCountMs +
  baselineDescendantsMs +
  (serializeMs ?? 0);

const afterClosedBurst = (serializeMs ?? 0) + deferredPerEditMs * EDITS;
const afterOpenBurst =
  (serializeMs ?? 0) +
  optimizedOutlineMs +
  optimizedCountMs +
  optimizedNodesBetweenMs +
  deferredPerEditMs * EDITS;
const beforeBurst = perEditBefore * EDITS + deferredPerEditMs * EDITS;

console.log("Per-operation cost on the 1 MB / 1000-heading fixture (median)");
console.log("Operation                              Before #70      After #70       Speedup");
console.log("-------------------------------------  --------------  --------------  --------");
console.log(
  `extractOutline (Markdown headings)     ${fmtMs(baselineOutlineMs).padEnd(14)}  ${fmtMs(optimizedOutlineMs).padEnd(14)}  ${fmtSpeedup(baselineOutlineMs, optimizedOutlineMs)}`,
);
console.log(
  `countWords (CJK + Latin stats)         ${fmtMs(baselineCountMs).padEnd(14)}  ${fmtMs(optimizedCountMs).padEnd(14)}  ${fmtSpeedup(baselineCountMs, optimizedCountMs)}`,
);
console.log(
  `Heading count (doc.descendants→range)  ${fmtMs(baselineDescendantsMs).padEnd(14)}  ${fmtMs(optimizedNodesBetweenMs).padEnd(14)}  ${fmtSpeedup(baselineDescendantsMs, optimizedNodesBetweenMs)}`,
);
if (serializeMs !== null) {
  console.log(
    `tiptapJsonToMarkdown (full doc)        ${fmtMs(serializeMs).padEnd(14)}  ${fmtMs(serializeMs).padEnd(14)}  1.0× (deferred, not sped up)`,
  );
}
console.log("");

console.log(`Simulated typing burst: ${EDITS} transactions inside the debounce window, then one trailing settle`);
console.log("Scenario                               Synchronous hot-path work per burst       Total        Speedup vs before");
console.log("-------------------------------------  ---------------------------------------  -----------  ------------------");
console.log(
  `Before #70 (every edit)                ${EDITS}× (outline+count+descendants+serialize)  ${fmtMs(beforeBurst).padEnd(11)}  —`,
);
console.log(
  `After #70 · outline drawer closed      ～0 per edit; 1 serialize on trailing flush  ${fmtMs(afterClosedBurst).padEnd(11)}  ${fmtSpeedup(beforeBurst, afterClosedBurst)}`,
);
console.log(
  `After #70 · outline drawer open        ～0 per edit; 1× (serialize+outline+count+range) ${fmtMs(afterOpenBurst).padEnd(11)}  ${fmtSpeedup(beforeBurst, afterOpenBurst)}`,
);
console.log("");
console.log("Calls per burst (outline closed / open vs before):");
console.log(`  extractOutline     : ${EDITS} -> 0 / 1`);
console.log(`  countWords         : ${EDITS} -> 0 / 1 (debounced state-derived count)`);
console.log(`  doc.descendants    : ${EDITS} -> 0 / 0 (range nodesBetween throttled to 1 rAF when open)`);
console.log(`  full serialize     : ${EDITS} -> 1 on trailing flush / 1 on trailing flush`);
console.log("");
console.log("Notes:");
console.log("  - Before numbers are the frozen pre-#70 implementations on the same fixture.");
console.log("  - The after numbers model one settled burst; during continuous typing the trailing timers");
console.log("    keep resetting, so no heavy work runs until the user pauses or a flush boundary fires");
console.log("    (Ctrl+S, blur, tab switch/close, window close, IME compositionend, unmount).");
console.log("  - 'deferred bookkeeping' is the per-edit flag + timer reset cost only.");
