import type { DocumentSession } from "../types/document";
import { extractFrontmatter } from "./frontmatter";
import { footnoteNumberMap } from "./footnotes";
import { isLocalImageSrc } from "./imagePath";
import { assignHeadingSlugs, resolveHeadingIndex } from "./headingAnchor";
import { markdownToHtml } from "./markdownCodec";
import { isValidThemeId } from "./theme";
import { collectThemeTokensFromDocument } from "./themeDom";

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Give every exported heading an id consistent with the in-app anchor rules
 * (GitHub-style slug, duplicates suffixed `-1`, `-2`, empty slug →
 * `noteva-sec-N`) and rewrite same-document `#anchor` links to the matching
 * heading id. Footnote anchors are preserved; unmatched links are left as-is.
 * Existing non-empty heading ids are kept (previous behavior).
 */
export function applyHeadingIdsAndAnchors(html: string): string {
  if (!/<h[1-6][\s>]/i.test(html)) return html;
  const doc = new DOMParser().parseFromString(
    `<body>${html}</body>`,
    "text/html",
  );
  const headings = Array.from(
    doc.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6"),
  );
  if (headings.length === 0) return html;
  const texts = headings.map((heading) => (heading.textContent ?? "").trim());
  const slugs = assignHeadingSlugs(texts);
  const used = new Set<string>();
  doc.querySelectorAll<HTMLElement>("[id]").forEach((el) => {
    if (el.id) used.add(el.id);
  });
  headings.forEach((heading, index) => {
    if (heading.id) return;
    const base = slugs[index];
    let candidate = base;
    let suffix = 0;
    while (used.has(candidate)) {
      suffix += 1;
      candidate = `${base}-${suffix}`;
    }
    heading.id = candidate;
    used.add(candidate);
  });

  doc.querySelectorAll<HTMLAnchorElement>('a[href^="#"]').forEach((link) => {
    if (link.closest(".footnote-ref, .footnote-backref")) return;
    const href = link.getAttribute("href") ?? "";
    const index = resolveHeadingIndex(texts, href);
    if (index === null) return;
    const id = headings[index].id;
    if (id) link.setAttribute("href", `#${id}`);
  });
  return doc.body.innerHTML;
}

export interface DocumentHeading {
  level: number;
  text: string;
  id?: string;
}

/**
 * Expand every `[TOC]` placeholder into an anchor list of the document's
 * headings. Heading ids are assigned by `applyHeadingIdsAndAnchors` first;
 * this only reuses them so the TOC and body anchors share one source of truth.
 * When a copied fragment contains only a TOC placeholder (no headings of its
 * own), `documentHeadings` supplies the current editor document's headings;
 * without it the previous empty-hint behavior is preserved byte-for-byte.
 */
export function expandTocHtml(
  html: string,
  documentHeadings?: readonly DocumentHeading[],
): string {
  if (!html.includes('data-type="toc"')) return html;
  const doc = new DOMParser().parseFromString(
    `<body>${html}</body>`,
    "text/html",
  );
  const tocNodes = Array.from(doc.querySelectorAll('[data-type="toc"]'));
  if (tocNodes.length === 0) return html;

  const headings = Array.from(doc.querySelectorAll("h1, h2, h3, h4, h5, h6"));
  let entries = headings
    .map((heading) => {
      return {
        id: heading.id,
        level: Number(heading.tagName.slice(1)),
        text: (heading.textContent ?? "").trim(),
      };
    })
    .filter((entry) => entry.text.length > 0 && entry.id.length > 0);
  if (entries.length === 0 && documentHeadings && documentHeadings.length > 0) {
    const prepared = documentHeadings
      .map((heading) => ({
        level: Math.min(
          6,
          Math.max(1, Math.trunc(Number(heading.level)) || 1),
        ),
        text: String(heading.text ?? "").trim(),
        id: String(heading.id ?? "").trim(),
      }))
      .filter((heading) => heading.text.length > 0);
    if (prepared.length > 0) {
      const fallbackIds = assignHeadingSlugs(prepared.map((h) => h.text));
      const used = new Set<string>();
      doc.querySelectorAll<HTMLElement>("[id]").forEach((el) => {
        if (el.id) used.add(el.id);
      });
      entries = prepared.map((heading, index) => {
        let id = heading.id;
        if (!id) {
          const base = fallbackIds[index];
          id = base;
          let suffix = 0;
          while (used.has(id)) {
            suffix += 1;
            id = `${base}-${suffix}`;
          }
        }
        used.add(id);
        return { id, level: heading.level, text: heading.text };
      });
    }
  }
  const minLevel = entries.reduce(
    (min, entry) => Math.min(min, entry.level),
    6,
  );

  const nav = doc.createElement("nav");
  nav.className = "toc";
  if (entries.length === 0) {
    const empty = doc.createElement("p");
    empty.className = "toc-empty";
    empty.textContent = "暂无标题";
    nav.appendChild(empty);
  } else {
    const list = doc.createElement("ul");
    list.className = "toc-list";
    entries.forEach((entry) => {
      const item = doc.createElement("li");
      item.className = `toc-item toc-level-${entry.level}`;
      item.style.marginLeft = `${Math.max(0, entry.level - minLevel) * 1.2}em`;
      const link = doc.createElement("a");
      link.setAttribute("href", `#${entry.id}`);
      link.textContent = entry.text;
      item.appendChild(link);
      list.appendChild(item);
    });
    nav.appendChild(list);
  }
  tocNodes.forEach((node) => node.replaceWith(nav.cloneNode(true)));
  return doc.body.innerHTML;
}

type KatexModule = typeof import("katex");

let cachedKatex: KatexModule | null = null;

function htmlHasMath(html: string): boolean {
  return (
    html.includes('data-type="inline-math"') ||
    html.includes('data-type="block-math"')
  );
}

function renderMathWithKatex(html: string, katex: KatexModule): string {
  if (!htmlHasMath(html)) return html;
  const doc = new DOMParser().parseFromString(
    `<body>${html}</body>`,
    "text/html",
  );
  const mathNodes = Array.from(
    doc.querySelectorAll('[data-type="inline-math"], [data-type="block-math"]'),
  );
  if (mathNodes.length === 0) return html;
  mathNodes.forEach((el) => {
    const displayMode = el.getAttribute("data-type") === "block-math";
    const latex = el.getAttribute("data-latex") ?? el.textContent ?? "";
    let rendered: string;
    try {
      rendered = katex.renderToString(latex, {
        displayMode,
        output: "mathml",
        throwOnError: false,
        strict: "ignore",
        trust: false,
      });
    } catch {
      rendered = escapeHtml(latex);
    }
    const wrapper = doc.createElement(displayMode ? "div" : "span");
    wrapper.className = displayMode ? "math-block" : "math-inline";
    wrapper.innerHTML = rendered;
    el.replaceWith(wrapper);
  });
  return doc.body.innerHTML;
}

/**
 * Render math placeholders to self-contained MathML via a lazily imported
 * KaTeX. Documents without math never load the KaTeX chunk.
 */
export async function renderMathInHtml(html: string): Promise<string> {
  if (!htmlHasMath(html)) return html;
  if (!cachedKatex) {
    const mod = await import("katex");
    cachedKatex = (mod.default ?? mod) as KatexModule;
  }
  return renderMathWithKatex(html, cachedKatex);
}

/**
 * Synchronous variant for clipboard `copy`/`cut` events, which must write
 * `clipboardData` before returning. Returns null when math is present but the
 * lazily loaded KaTeX module has not resolved yet; callers fall back to a
 * pre-rendered payload or the placeholder HTML.
 */
export function renderMathInHtmlSync(html: string): string | null {
  if (!htmlHasMath(html)) return html;
  if (!cachedKatex) return null;
  return renderMathWithKatex(html, cachedKatex);
}

/** Warm the KaTeX chunk without blocking; safe to call repeatedly. */
export async function preloadMathRenderer(): Promise<void> {
  if (cachedKatex) return;
  try {
    const mod = await import("katex");
    cachedKatex = (mod.default ?? mod) as KatexModule;
  } catch {
    // Math rendering is optional; export/copy fall back to placeholders.
  }
}

/**
 * Turn footnote nodes into semantic HTML for export/copy: numbered
 * `<sup><a href="#fn-N">N</a></sup>` references plus a `<section class="footnotes">`
 * at the end. Documents without footnotes are returned byte-for-byte unchanged.
 */
export function renderFootnotesForExport(html: string): string {
  if (
    !html.includes('data-type="footnote-ref"') &&
    !html.includes('data-type="footnote-def"')
  ) {
    return html;
  }
  const doc = new DOMParser().parseFromString(
    `<body>${html}</body>`,
    "text/html",
  );
  const refEls = Array.from(
    doc.querySelectorAll('[data-type="footnote-ref"]'),
  );
  const defEls = Array.from(
    doc.querySelectorAll('[data-type="footnote-def"]'),
  );
  if (refEls.length === 0 && defEls.length === 0) return html;

  const numbers = footnoteNumberMap(
    refEls.map((el) => el.getAttribute("data-footnote-id") ?? ""),
    defEls.map((el) => el.getAttribute("data-footnote-id") ?? ""),
  );
  const refCounts = new Map<string, number>();
  const anchorsById = new Map<string, string[]>();

  refEls.forEach((el) => {
    const id = el.getAttribute("data-footnote-id") ?? "";
    const number = numbers.get(id);
    if (!number) return;
    const count = (refCounts.get(id) ?? 0) + 1;
    refCounts.set(id, count);
    const anchorId = count === 1 ? `fnref-${number}` : `fnref-${number}-${count}`;
    const anchors = anchorsById.get(id) ?? [];
    anchors.push(anchorId);
    anchorsById.set(id, anchors);

    const sup = doc.createElement("sup");
    sup.className = "footnote-ref";
    const link = doc.createElement("a");
    link.id = anchorId;
    link.href = `#fn-${number}`;
    link.textContent = String(number);
    sup.appendChild(link);
    el.replaceWith(sup);
  });

  const items: HTMLLIElement[] = [];
  defEls.forEach((el) => {
    const id = el.getAttribute("data-footnote-id") ?? "";
    const number = numbers.get(id);
    if (!number) return;
    const item = doc.createElement("li");
    item.id = `fn-${number}`;
    item.className = "footnote-item";
    const body = doc.createElement("div");
    body.className = "footnote-body";
    body.innerHTML = el.innerHTML;
    item.appendChild(body);
    const anchors = anchorsById.get(id) ?? [];
    anchors.forEach((anchorId, index) => {
      const back = doc.createElement("a");
      back.className = "footnote-backref";
      back.href = `#${anchorId}`;
      back.setAttribute("aria-label", "返回正文");
      back.textContent = index === 0 ? "↩" : `↩${index + 1}`;
      item.appendChild(doc.createTextNode(" "));
      item.appendChild(back);
    });
    items.push(item);
  });
  defEls.forEach((el) => el.remove());

  if (items.length > 0) {
    const section = doc.createElement("section");
    section.className = "footnotes";
    section.setAttribute("aria-label", "脚注");
    const list = doc.createElement("ol");
    list.className = "footnotes-list";
    items.forEach((item) => list.appendChild(item));
    section.appendChild(list);
    doc.body.appendChild(section);
  }
  return doc.body.innerHTML;
}

/**
 * Render a Markdown fragment through the same export pipeline used by the
 * editor's "copy as rich text" / standalone export: footnotes first (so
 * reserved `fn-N` / `fnref-N` ids exist before heading slugs are assigned),
 * then heading ids/anchors, then `[TOC]` expansion. Shared with block
 * selection clipboard HTML so there is a single rendering path.
 */
export function buildRenderedBodyHtmlFromMarkdown(
  markdown: string,
  documentHeadings?: readonly DocumentHeading[],
): string {
  // Footnotes render first so their reserved `fn-N` / `fnref-N` ids are in
  // the DOM when heading ids are assigned; a heading titled "fn-1" then
  // gets a deduplicated id instead of colliding with a footnote anchor.
  return expandTocHtml(
    applyHeadingIdsAndAnchors(
      renderFootnotesForExport(
        markdownToHtml(markdown, undefined, { noteEmbedsAsText: true }),
      ),
    ),
    documentHeadings,
  );
}

function buildRenderedBodyHtml(session: DocumentSession): string {
  if (session.editorKind === "md") {
    const { body } = extractFrontmatter(session.content);
    return buildRenderedBodyHtmlFromMarkdown(body);
  }
  return `<pre><code>${escapeHtml(session.content)}</code></pre>`;
}

/**
 * Swap every relative image in the rendered body for a `data:` URI read from
 * disk, so a single exported .html file keeps its pictures anywhere.
 * `readImageData` is the desktop IPC; it receives the document path and the
 * raw Markdown src, and the backend resolves the src against the document's
 * folder. In the browser preview it rejects and the relative path is kept as
 * a graceful fallback.
 */
export async function inlineLocalImages(
  bodyHtml: string,
  docPath: string,
  readImageData: (docPath: string, relPath: string) => Promise<string>,
): Promise<string> {
  const doc = new DOMParser().parseFromString(
    `<body>${bodyHtml}</body>`,
    "text/html",
  );
  const images = Array.from(doc.querySelectorAll("img[src]"));
  await Promise.all(
    images.map(async (img) => {
      const src = img.getAttribute("src") ?? "";
      if (!isLocalImageSrc(src)) return; // remote/data src
      try {
        const dataUrl = await readImageData(docPath, src);
        if (dataUrl.startsWith("data:")) img.setAttribute("src", dataUrl);
      } catch {
        // Unauthorized or unreadable image: keep the relative path so the
        // exported file still opens instead of failing the whole export.
      }
    }),
  );
  return doc.body.innerHTML;
}

function exportAppearanceForDocument(override?: {
  preset?: string;
  resolved?: "light" | "dark";
}): { preset: string; resolved: "light" | "dark" } {
  const root =
    typeof document !== "undefined" ? document.documentElement : null;
  const rawPreset = override?.preset ?? root?.getAttribute("data-theme") ?? "";
  const preset = isValidThemeId(rawPreset) ? rawPreset : "paper";
  const rawResolved =
    override?.resolved ??
    (root?.getAttribute("data-color-scheme") === "dark" ? "dark" : "light");
  return { preset, resolved: rawResolved === "dark" ? "dark" : "light" };
}

export function composeStandaloneHtml(
  title: string,
  bodyHtml: string,
  themeStyle?: string,
  appearance?: { preset?: string; resolved?: "light" | "dark" },
): string {
  const { preset, resolved } = exportAppearanceForDocument(appearance);
  const themeBlock = typeof themeStyle === "string" ? themeStyle : "";
  const colorSchemeMeta =
    resolved === "dark" ? '  <meta name="color-scheme" content="dark" />\n' : "";
  return `<!doctype html>
<html lang="zh-CN" data-theme="${preset}" data-color-scheme="${resolved}">
<head>
  <meta charset="UTF-8" />
${colorSchemeMeta}  <title>${title}</title>
  <style id="noteva-theme-export">${themeBlock ? `\n${themeBlock}\n` : ""}
    body {
      max-width: 780px;
      margin: 48px auto;
      padding: 0 24px 72px;
      font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif);
      color: var(--text-primary, #1f1e1b);
      line-height: 1.8;
      background: var(--bg-canvas, #ffffff);
    }
    h1, h2, h3 { line-height: 1.35; margin-top: 1.6em; }
    blockquote {
      margin: 16px 0;
      padding: 8px 16px;
      border-left: 3px solid var(--border-subtle, #cbd5e1);
      background: var(--bg-sidebar, #f8fafc);
      color: var(--text-secondary, #475569);
    }
    /* Callouts: mirror the editor's five palettes. */
    blockquote[data-callout] {
      padding: 10px 14px;
      border: 1px solid var(--border-subtle, #d8dee6);
      border-left-width: 3px;
      border-radius: 8px;
      color: var(--text-primary, #1f1e1b);
    }
    blockquote[data-callout] > :first-child { margin-top: 0; }
    blockquote[data-callout] > :last-child { margin-bottom: 0; }
    /* Type titles above the content, matching the editor's labels. */
    blockquote[data-callout]::before {
      display: block;
      margin-bottom: 4px;
      font-size: 0.88em;
      font-weight: 600;
      letter-spacing: 0.02em;
    }
    blockquote[data-callout="info"] {
      background: var(--callout-info-bg, rgba(47, 111, 208, 0.07));
      border-color: var(--callout-info-border, rgba(47, 111, 208, 0.24));
      border-left-color: var(--callout-info-accent, #2f6fd0);
    }
    blockquote[data-callout="info"]::before { content: "提示"; color: var(--callout-info-accent, #2f6fd0); }
    blockquote[data-callout="tip"] {
      background: var(--callout-tip-bg, rgba(15, 118, 110, 0.07));
      border-color: var(--callout-tip-border, rgba(15, 118, 110, 0.24));
      border-left-color: var(--callout-tip-accent, #0f766e);
    }
    blockquote[data-callout="tip"]::before { content: "想法"; color: var(--callout-tip-accent, #0f766e); }
    blockquote[data-callout="success"] {
      background: var(--callout-success-bg, rgba(47, 125, 79, 0.08));
      border-color: var(--callout-success-border, rgba(47, 125, 79, 0.26));
      border-left-color: var(--callout-success-accent, #2f7d4f);
    }
    blockquote[data-callout="success"]::before { content: "成功"; color: var(--callout-success-accent, #2f7d4f); }
    blockquote[data-callout="warning"] {
      background: var(--callout-warning-bg, rgba(180, 83, 9, 0.08));
      border-color: var(--callout-warning-border, rgba(180, 83, 9, 0.26));
      border-left-color: var(--callout-warning-accent, #b45309);
    }
    blockquote[data-callout="warning"]::before { content: "注意"; color: var(--callout-warning-accent, #b45309); }
    blockquote[data-callout="danger"] {
      background: var(--callout-danger-bg, rgba(185, 28, 28, 0.07));
      border-color: var(--callout-danger-border, rgba(185, 28, 28, 0.24));
      border-left-color: var(--callout-danger-accent, #b91c1c);
    }
    blockquote[data-callout="danger"]::before { content: "危险"; color: var(--callout-danger-accent, #b91c1c); }
    pre {
      background: var(--bg-code, #f5f4f0);
      color: var(--text-primary, #1f1e1b);
      padding: 14px 16px;
      border-radius: 8px;
      overflow-x: auto;
      font-family: var(--font-mono, "JetBrains Mono", Consolas, monospace);
      font-size: 13.5px;
      break-inside: avoid;
    }
    code {
      font-family: var(--font-mono, "JetBrains Mono", Consolas, monospace);
      background: var(--bg-code, #f1f0ec);
      color: var(--inline-code-fg, #c2410c);
      padding: 2px 5px;
      border-radius: 4px;
    }
    pre code { background: transparent; padding: 0; color: var(--text-primary, #1f1e1b); }
    .hljs-keyword, .hljs-selector-tag, .hljs-literal { color: var(--syn-keyword, #9b3d8c); }
    .hljs-string, .hljs-regexp, .hljs-addition { color: var(--syn-string, #2e7d5b); }
    .hljs-number { color: var(--syn-number, #b45309); }
    .hljs-comment, .hljs-quote { color: var(--syn-comment, #99968f); }
    .hljs-title, .hljs-title.function_, .hljs-section { color: var(--syn-function, #2f5db3); }
    .hljs-type, .hljs-built_in, .hljs-class .hljs-title { color: var(--syn-type, #0e7490); }
    .hljs-variable, .hljs-attr, .hljs-params { color: var(--syn-variable, #374151); }
    .hljs-operator, .hljs-punctuation { color: var(--syn-operator, #7c7a74); }
    .hljs-meta { color: var(--syn-meta, #b45309); }
    table { border-collapse: collapse; width: 100%; margin: 16px 0; color: var(--text-primary, #1f1e1b); }
    th, td { border: 1px solid var(--border-subtle, #e2e8f0); padding: 8px 12px; text-align: left; }
    th { background: var(--bg-hover, #f8fafc); }
    tbody tr:nth-child(even) { background: var(--bg-elevated, #ffffff); }
    th[data-align="center"], td[data-align="center"] { text-align: center; }
    th[data-align="right"], td[data-align="right"] { text-align: right; }
    /* Task lists: the editor removes the real checkboxes, so draw them. */
    ul[data-type="taskList"] {
      list-style: none;
      padding-left: 2px;
    }
    ul[data-type="taskList"] li {
      position: relative;
      margin: 6px 0;
      padding-left: 26px;
    }
    ul[data-type="taskList"] li::before {
      content: "";
      position: absolute;
      left: 0;
      top: 5px;
      width: 14px;
      height: 14px;
      border: 1.5px solid var(--text-muted, #94a3b8);
      border-radius: 4px;
      background: var(--bg-elevated, #ffffff);
    }
    ul[data-type="taskList"] li[data-checked="true"]::before {
      background: var(--accent, #3b82f6);
      border-color: var(--accent, #3b82f6);
    }
    ul[data-type="taskList"] li[data-checked="true"]::after {
      content: "✓";
      position: absolute;
      left: 3px;
      top: 2px;
      color: var(--text-on-accent, #ffffff);
      font-size: 11px;
      font-weight: 700;
      line-height: 1;
    }
    ul[data-type="taskList"] li[data-checked="true"] {
      color: var(--text-muted, #64748b);
      text-decoration: line-through;
    }
    img { max-width: 100%; border-radius: 6px; }
    mark { background: var(--search-hit-bg, #fef08a); padding: 0 3px; border-radius: 3px; }
    /* Table of contents expanded from [TOC]. */
    nav.toc {
      margin: 16px 0;
      padding: 12px 16px;
      border: 1px solid var(--border-subtle, #e2e8f0);
      border-radius: 8px;
      background: var(--bg-sidebar, #f8fafc);
    }
    nav.toc .toc-list { list-style: none; margin: 0; padding: 0; }
    nav.toc .toc-item { margin: 4px 0; }
    nav.toc a { color: var(--text-primary, #1f1e1b); text-decoration: none; }
    nav.toc a:hover { text-decoration: underline; }
    nav.toc .toc-empty { margin: 0; color: var(--text-muted, #64748b); }
    /* Math is exported as native MathML, so no web fonts are required. */
    .math-block { margin: 14px 0; text-align: center; overflow-x: auto; }
    .math-inline { display: inline-block; vertical-align: middle; }
    .katex-error { color: var(--danger, #b91c1c); }
    /* Footnotes expanded from [^id] references and definitions. */
    .footnote-ref a {
      color: var(--accent, #1d4ed8);
      text-decoration: none;
      font-size: 0.78em;
    }
    .footnotes {
      margin-top: 40px;
      padding-top: 16px;
      border-top: 1px solid var(--border-subtle, #e2e8f0);
      color: var(--text-muted, #475569);
      font-size: 0.9em;
    }
    .footnotes-list { margin: 0; padding-left: 1.4em; }
    .footnote-item { margin: 8px 0; }
    .footnote-body p { margin: 0 0 6px; }
    .footnote-body > :last-child { margin-bottom: 0; }
    .footnote-backref { color: var(--accent, #1d4ed8); text-decoration: none; margin-left: 4px; }
  </style>
</head>
<body class="noteva-prose">
${bodyHtml}
</body>
</html>`;
}

export function buildStandaloneHtml(
  session: DocumentSession,
  themeStyle?: string,
  appearance?: { preset?: string; resolved?: "light" | "dark" },
): string {
  return composeStandaloneHtml(
    escapeHtml(session.fileName),
    buildRenderedBodyHtml(session),
    themeStyle,
    appearance,
  );
}

export function htmlExportFileName(fileName: string): string {
  const base = fileName.replace(/\.[^.]+$/, "") || fileName;
  return `${base}.html`;
}

function downloadHtml(fileName: string, html: string): void {
  const blob = new Blob([html], { type: "text/html;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = htmlExportFileName(fileName);
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

export type HtmlExportResult = "saved" | "cancelled";

/**
 * Export the document as one self-contained .html file. On the desktop, local
 * images beside the document are inlined as data URIs via `readImageData`,
 * then the user picks a destination through the native save dialog and the
 * file is written atomically by Rust. Browser preview keeps `<a download>`.
 */
export async function exportStandaloneHtml(
  session: DocumentSession,
  readImageData?: (docPath: string, relPath: string) => Promise<string>,
  themeStyle?: string,
): Promise<HtmlExportResult> {
  let bodyHtml = await renderMathInHtml(buildRenderedBodyHtml(session));
  if (session.path && session.editorKind === "md" && readImageData) {
    bodyHtml = await inlineLocalImages(bodyHtml, session.path, readImageData);
  }
  const resolvedThemeStyle =
    themeStyle !== undefined ? themeStyle : collectThemeTokensFromDocument();
  const html = composeStandaloneHtml(
    escapeHtml(session.fileName),
    bodyHtml,
    resolvedThemeStyle,
  );
  const desktop =
    typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
  if (desktop) {
    const { ipc } = await import("../ipc/bridge");
    const target = await ipc.pickExportHtmlLocation(htmlExportFileName(session.fileName));
    if (!target) return "cancelled";
    await ipc.writeExportFile(target.path, html);
    return "saved";
  }
  downloadHtml(session.fileName, html);
  return "saved";
}

/**
 * Copy Markdown/document as styled rich text (HTML + plain text) for seamless pasting into Feishu, WeChat, or Email.
 */
export async function copyAsRichText(session: DocumentSession): Promise<void> {
  const html = await renderMathInHtml(buildRenderedBodyHtml(session));
  const plain = session.content;
  if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
    const item = new ClipboardItem({
      "text/html": new Blob([html], { type: "text/html" }),
      "text/plain": new Blob([plain], { type: "text/plain" }),
    });
    await navigator.clipboard.write([item]);
    return;
  }
  await navigator.clipboard.writeText(plain);
}

export function printDocumentAsPdf(): void {
  window.print();
}
