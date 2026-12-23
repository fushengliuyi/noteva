import { describe, expect, it } from "vitest";
import type { DocumentSession } from "../types/document";
import {
  applyHeadingIdsAndAnchors,
  buildRenderedBodyHtmlFromMarkdown,
  buildStandaloneHtml,
  expandTocHtml,
  htmlExportFileName,
  inlineLocalImages,
  preloadMathRenderer,
  renderFootnotesForExport,
  renderMathInHtml,
  renderMathInHtmlSync,
} from "./exportUtils";
import { markdownToHtml } from "./markdownCodec";

function session(content: string, path: string | null = null): DocumentSession {
  return {
    key: path ?? "untitled:1",
    path,
    fileName: "note.md",
    extension: "md",
    editorKind: "md",
    content,
    diskSha256: "",
    encoding: "utf-8",
    eol: "lf",
    sizeBytes: 0,
    isLargeFile: false,
    isDirty: false,
    reloadVersion: 0,
    saveState: "clean",
    lastSavedAt: null,
    pinned: false,
  };
}

describe("buildStandaloneHtml", () => {
  it("styles callouts, task lists, and aligned tables", () => {
    const html = buildStandaloneHtml(
      session(
        [
          "> [!TIP]",
          "> 提示内容",
          "",
          "- [x] 完成项",
          "- [ ] 未完成",
          "",
          "| 左 | 中 | 右 |",
          "| :-- | :-: | --: |",
          "| a | b | c |",
        ].join("\n"),
      ),
    );
    expect(html).toContain('blockquote[data-callout="tip"]');
    expect(html).toContain('ul[data-type="taskList"]');
    expect(html).toContain('th[data-align="center"]');
    expect(html).toContain('td[data-align="right"]');
    // Callouts carry a Chinese type title above their content.
    expect(html).toContain('blockquote[data-callout="info"]::before');
    expect(html).toContain('content: "提示"');
    expect(html).toContain('content: "危险"');
  });

  it("degrades note embeds to their original text", () => {
    const html = buildStandaloneHtml(session("![[周报]]\n\n正文"));
    expect(html).toContain("![[周报]]");
    expect(html).not.toContain('data-type="note-embed"');
  });
});

describe("inlineLocalImages", () => {
  it("inlines relative images and leaves remote ones alone", async () => {
    const seen: [string, string][] = [];
    const body =
      '<p><img src="assets/pic.png" alt="p"></p>' +
      '<p><img src="https://example.com/x.png"></p>';
    const out = await inlineLocalImages(
      body,
      "C:/docs/note.md",
      async (docPath, relPath) => {
        seen.push([docPath, relPath]);
        return "data:image/png;base64,AAAA";
      },
    );
    expect(seen).toEqual([["C:/docs/note.md", "assets/pic.png"]]);
    expect(out).toContain('src="data:image/png;base64,AAAA"');
    expect(out).toContain('src="https://example.com/x.png"');
  });

  it("passes the raw src and keeps the original on failure", async () => {
    const seen: [string, string][] = [];
    const body = '<img src="./assets/%E5%9B%BE%20%E7%89%87.png">';
    const out = await inlineLocalImages(
      body,
      "C:/docs/note.md",
      async (docPath, relPath) => {
        seen.push([docPath, relPath]);
        throw new Error("denied");
      },
    );
    expect(seen).toEqual([
      ["C:/docs/note.md", "./assets/%E5%9B%BE%20%E7%89%87.png"],
    ]);
    expect(out).toContain("./assets/%E5%9B%BE%20%E7%89%87.png");
  });
});

describe("applyHeadingIdsAndAnchors", () => {
  it("assigns GitHub-style slug ids, dedupes duplicates and falls back for empty slugs", () => {
    const html = applyHeadingIdsAndAnchors(
      markdownToHtml(
        "# 指南\n\n## 安装\n\n## 示例\n\n## 示例\n\n### ！！！\n\n## Getting Started\n",
      ),
    );
    expect(html).toContain('id="指南"');
    expect(html).toContain('id="安装"');
    expect(html).toContain('id="示例"');
    expect(html).toContain('id="示例-1"');
    expect(html).toContain('id="noteva-sec-5"');
    expect(html).toContain('id="getting-started"');
  });

  it("rewrites same-document anchor links including percent-encoded and numbered forms", () => {
    const html = applyHeadingIdsAndAnchors(
      markdownToHtml(
        [
          "# 指南",
          "",
          "## 1.1 环境准备",
          "",
          "## API：概览（v2）",
          "",
          "[一](#指南) [二](#%E5%AE%89%E8%A3%85) [三](#1.1-环境准备) [四](#api概览v2)",
          "",
          "## 安装",
        ].join("\n"),
      ),
    );
    expect(html).toContain('id="指南"');
    expect(html).toContain('id="安装"');
    expect(html).toContain('href="#指南"');
    expect(html).toContain('href="#安装"');
    expect(html).toContain('href="#11-环境准备"');
    expect(html).toContain('href="#api概览v2"');
  });

  it("leaves footnote anchors, unmatched links and existing heading ids intact", () => {
    const html = applyHeadingIdsAndAnchors(
      '<h2 id="custom">标题</h2><p><a href="#missing">无</a></p>' +
        '<sup class="footnote-ref"><a href="#fn-1">1</a></sup>' +
        '<a class="footnote-backref" href="#fnref-1">↩</a>',
    );
    expect(html).toContain('<h2 id="custom">标题</h2>');
    expect(html).toContain('<a href="#missing">无</a>');
    expect(html).toContain('<a href="#fn-1">1</a>');
    expect(html).toContain('href="#fnref-1"');
  });

  it("avoids colliding with existing non-heading ids", () => {
    const html = applyHeadingIdsAndAnchors(
      '<p id="标题">已有锚点</p><h2>标题</h2>',
    );
    expect(html).toContain('<h2 id="标题-1">标题</h2>');
  });

  it("is idempotent", () => {
    const input = markdownToHtml("# 指南\n\n[一](#指南)\n");
    expect(applyHeadingIdsAndAnchors(applyHeadingIdsAndAnchors(input))).toBe(
      applyHeadingIdsAndAnchors(input),
    );
  });
});

describe("expandTocHtml", () => {
  it("replaces [TOC] with an anchor list pointing at slug heading ids", () => {
    const html = expandTocHtml(
      applyHeadingIdsAndAnchors(
        markdownToHtml("# 指南\n\n## 安装\n\n[TOC]\n\n正文"),
      ),
    );
    expect(html).toContain('<nav class="toc">');
    expect(html).toContain('href="#指南"');
    expect(html).toContain('href="#安装"');
    expect(html).toContain(">指南</a>");
    expect(html).toContain(">安装</a>");
    expect(html).not.toContain('data-type="toc"');
  });

  it("shows an empty hint when the document has no headings", () => {
    const html = expandTocHtml(markdownToHtml("[TOC]\n\n正文"));
    expect(html).toContain("暂无标题");
    expect(html).not.toContain('data-type="toc"');
  });

  it("uses document heading overrides for a TOC-only fragment", () => {
    const html = expandTocHtml(
      applyHeadingIdsAndAnchors(markdownToHtml("[TOC]\n")),
      [
        { level: 2, text: "第一节" },
        { level: 2, text: "第一节" },
      ],
    );
    expect(html).toContain('<nav class="toc">');
    expect(html).toContain('href="#第一节"');
    expect(html).toContain('href="#第一节-1"');
    expect(html).toContain(">第一节</a>");
    expect(html).not.toContain("toc-empty");
    expect(html).not.toContain("暂无标题");
  });

  it("keeps body heading entries when overrides are also supplied", () => {
    const html = buildRenderedBodyHtmlFromMarkdown(
      "[TOC]\n\n## 选中的标题\n",
      [{ level: 1, text: "章节外" }],
    );
    expect(html).toContain(">选中的标题</a>");
    expect(html).not.toContain("章节外");
  });

  it("is applied by buildStandaloneHtml and styled in the export", () => {
    const out = buildStandaloneHtml(session("# 标题\n\n[TOC]\n"));
    expect(out).toContain('<nav class="toc">');
    expect(out).toContain('id="标题"');
    expect(out).toContain('href="#标题"');
    expect(out).toContain("nav.toc");
  });

  it("keeps body anchor links and [TOC] links on the same heading ids in standalone export", () => {
    const out = buildStandaloneHtml(
      session("# 1.1 环境准备\n\n[跳到环境](#1.1-环境准备)\n\n[TOC]\n"),
    );
    expect(out).toContain('id="11-环境准备"');
    expect(out).toContain('href="#11-环境准备"');
  });

  it("keeps footnote anchors intact alongside slug heading ids", () => {
    const out = buildStandaloneHtml(
      session("# 标题\n\n正文[^a]\n\n[^a]: 脚注\n\n[TOC]\n"),
    );
    expect(out).toContain('id="标题"');
    expect(out).toContain('href="#fn-1"');
    expect(out).toContain('href="#fnref-1"');
    expect(out).toContain('href="#标题"');
  });
});

describe("buildStandaloneHtml callouts", () => {
  it("renders NOTE and CAUTION aliases with canonical palettes and titles", () => {
    const out = buildStandaloneHtml(
      session("> [!NOTE]\n> 一条提示\n\n> [!CAUTION]\n> 小心操作\n"),
    );
    expect(out).toContain('data-callout="info"');
    expect(out).toContain('data-callout="warning"');
    expect(out).not.toContain('data-callout="note"');
    expect(out).not.toContain('data-callout="caution"');
    expect(out).toContain('blockquote[data-callout="info"]::before');
    expect(out).toContain('blockquote[data-callout="warning"]::before');
  });
});

describe("htmlExportFileName", () => {
  it("swaps the source extension for .html", () => {
    expect(htmlExportFileName("周报.md")).toBe("周报.html");
    expect(htmlExportFileName("notes.markdown")).toBe("notes.html");
    expect(htmlExportFileName("README")).toBe("README.html");
  });
});

describe("footnote export", () => {
  it("renders numbered sup links and a footnotes section with backlinks", () => {
    const md = [
      "正文[^b] 与[^a]，再引[^b]。",
      "",
      "[^a]: 第一条 **说明**。",
      "",
      "[^b]: 第二条，含 *斜体*。",
      "",
    ].join("\n");
    const html = renderFootnotesForExport(markdownToHtml(md));

    expect(html).toContain('<sup class="footnote-ref"><a id="fnref-1" href="#fn-1">1</a></sup>');
    expect(html).toContain('<sup class="footnote-ref"><a id="fnref-2" href="#fn-2">2</a></sup>');
    expect(html).toContain('id="fnref-1-2" href="#fn-1"');
    expect(html).toContain('<section class="footnotes" aria-label="脚注">');
    expect(html).toContain('<ol class="footnotes-list">');
    expect(html).toContain('<li id="fn-1" class="footnote-item">');
    expect(html).toContain("第一条 <strong>说明</strong>。");
    expect(html).toContain('href="#fnref-1"');
    expect(html).toContain('href="#fnref-1-2"');
    expect(html).toContain('href="#fnref-2"');
    expect(html).not.toContain('data-type="footnote-def"');
    expect(html).not.toContain('data-type="footnote-ref"');
  });

  it("leaves documents without footnotes byte-for-byte unchanged", () => {
    const html = markdownToHtml("# 标题\n\n普通段落");
    expect(renderFootnotesForExport(html)).toBe(html);
  });

  it("is included by buildStandaloneHtml with footnote styles", () => {
    const out = buildStandaloneHtml(
      session("正文[^1]\n\n[^1]: 脚注内容。\n"),
    );
    expect(out).toContain('<sup class="footnote-ref"><a id="fnref-1" href="#fn-1">1</a></sup>');
    expect(out).toContain('<section class="footnotes" aria-label="脚注">');
    expect(out).toContain(".footnotes");
  });

  it("keeps heading ids unique when a heading is titled like a footnote anchor", () => {
    const md = [
      "# fn-1",
      "",
      "## fnref-1",
      "",
      "正文[^1]。",
      "",
      "[^1]: 脚注内容。",
      "",
    ].join("\n");
    const out = buildStandaloneHtml(session(md));
    const doc = new DOMParser().parseFromString(out, "text/html");
    const headings = Array.from(doc.querySelectorAll("h1, h2"));
    expect(headings.map((h) => h.textContent?.trim())).toEqual(["fn-1", "fnref-1"]);
    const headingIds = headings.map((h) => h.id);
    expect(new Set(headingIds).size).toBe(2);
    // Heading ids must not steal the footnote backlink targets.
    expect(headingIds).not.toContain("fn-1");
    expect(headingIds).not.toContain("fnref-1");
    const ids = Array.from(doc.querySelectorAll("[id]")).map((el) => el.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(doc.querySelector("#fn-1")?.textContent).toContain("脚注内容");
    expect(doc.querySelector("#fnref-1")?.getAttribute("href")).toBe("#fn-1");
    expect(doc.querySelector("#fn-1 a.footnote-backref")?.getAttribute("href")).toBe(
      "#fnref-1",
    );
  });
});

describe("buildRenderedBodyHtmlFromMarkdown", () => {
  it("returns the same semantic fragment used by standalone export", () => {
    const md = [
      "## 标题",
      "",
      "正文 $E = mc^2$",
      "",
      "> [!TIP]",
      "> 提示",
      "",
      "![[周报]]",
      "",
      "脚注[^1]",
      "",
      "[^1]: 脚注内容",
    ].join("\n");
    const out = buildRenderedBodyHtmlFromMarkdown(md);
    const expected = expandTocHtml(
      applyHeadingIdsAndAnchors(
        renderFootnotesForExport(
          markdownToHtml(md, undefined, { noteEmbedsAsText: true }),
        ),
      ),
    );
    expect(out).toBe(expected);
    expect(out).toContain('data-callout="tip"');
    expect(out).toContain("![[周报]]");
    expect(out).toContain("fn-1");
    expect(out).not.toContain("<!doctype");
    expect(out).not.toContain("<head");
    expect(out).not.toContain("<style");
  });
});

describe("renderMathInHtml", () => {
  it("renders inline and block math as self-contained MathML", async () => {
    const out = await renderMathInHtml(
      markdownToHtml("质能 $E = mc^2$。\n\n$$\n\\frac{1}{2}\n$$"),
    );
    expect(out).toContain('class="math-inline"');
    expect(out).toContain('class="math-block"');
    expect(out).toContain("<math");
    expect(out).not.toContain('data-type="inline-math"');
    expect(out).not.toContain('data-type="block-math"');
  });

  it("leaves documents without math untouched", async () => {
    const html = markdownToHtml("普通文本 $100");
    await expect(renderMathInHtml(html)).resolves.toBe(html);
  });

  it("degrades invalid LaTeX without throwing", async () => {
    const out = await renderMathInHtml(markdownToHtml("$\\frac{1}{$"));
    expect(out).toContain("math-inline");
    expect(out).toContain("katex");
  });

  it("renders synchronously once the KaTeX renderer is preloaded", async () => {
    await preloadMathRenderer();
    const withMath = markdownToHtml("公式 $x^2$");
    expect(renderMathInHtmlSync(withMath)).toContain("<math");
    const plain = markdownToHtml("普通文本 $100");
    expect(renderMathInHtmlSync(plain)).toBe(plain);
  });
});
