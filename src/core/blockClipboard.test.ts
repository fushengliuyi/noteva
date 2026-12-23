import { describe, expect, it } from "vitest";
import type { JSONContent } from "@tiptap/react";
import {
  NOTEVA_MARKDOWN_MIME,
  NOTEVA_MARKDOWN_MIME_WEB,
  blockPlainText,
  blocksPlainText,
  buildBlockClipboardPayload,
  decodeMarkdownCarrier,
  encodeMarkdownCarrier,
  extractMarkdownCarrier,
  readNotevaMarkdownFromTransfer,
  selectedNodesToMarkdown,
  withMarkdownCarrier,
} from "./blockClipboard";
import { buildRenderedBodyHtmlFromMarkdown, renderMathInHtml } from "./exportUtils";
import { markdownToHtml, tiptapJsonToMarkdown } from "./markdownCodec";

const p = (...content: JSONContent[]): JSONContent => ({
  type: "paragraph",
  content,
});
const text = (value: string, marks?: JSONContent["marks"]): JSONContent =>
  marks ? { type: "text", text: value, marks } : { type: "text", text: value };
const heading = (level: number, value: string): JSONContent => ({
  type: "heading",
  attrs: { level },
  content: [text(value)],
});
const li = (...content: JSONContent[]): JSONContent => ({
  type: "listItem",
  content,
});
const bullet = (...items: JSONContent[]): JSONContent => ({
  type: "bulletList",
  content: items,
});

describe("blockPlainText", () => {
  it("strips inline marks and renders block structure without Markdown symbols", () => {
    const nodes: JSONContent[] = [
      heading(2, "标题"),
      p(
        text("正文 "),
        text("加粗", [{ type: "bold" }]),
        text(" 和 "),
        text("斜体", [{ type: "italic" }]),
        text(" "),
        text("链接", [{ type: "link", attrs: { href: "https://example.com" } }]),
        text(" "),
        text("代码", [{ type: "code" }]),
        text(" "),
        { type: "mathInline", attrs: { latex: "x^2" } },
        text(" "),
        { type: "image", attrs: { alt: "图", src: "a.png" } },
        { type: "hardBreak" },
        text("第二行"),
      ),
      bullet(
        li(p(text("项一"))),
        li(
          p(text("项二")),
          bullet(li(p(text("子项")))),
        ),
      ),
      {
        type: "taskList",
        content: [
          {
            type: "taskItem",
            attrs: { checked: true },
            content: [p(text("已完成"))],
          },
          {
            type: "taskItem",
            attrs: { checked: false },
            content: [p(text("未完成"))],
          },
        ],
      },
      {
        type: "orderedList",
        attrs: { start: 3 },
        content: [li(p(text("第一"))), li(p(text("第二")))],
      },
      {
        type: "blockquote",
        attrs: { callout: "tip", calloutCollapsed: false },
        content: [p(text("引用内容"))],
      },
      {
        type: "codeBlock",
        attrs: { language: "ts" },
        content: [{ type: "text", text: "const tick = `x`;\n\nconst y = 2;\n" }],
      },
      {
        type: "table",
        content: [
          {
            type: "tableRow",
            content: [
              { type: "tableHeader", content: [p(text("列一"))] },
              { type: "tableHeader", content: [p(text("列二"))] },
            ],
          },
          {
            type: "tableRow",
            content: [
              {
                type: "tableCell",
                content: [p(text("a")), p(text("a2"))],
              },
              { type: "tableCell", content: [p(text("b"))] },
            ],
          },
        ],
      },
      { type: "horizontalRule" },
      {
        type: "mathBlock",
        attrs: { latex: "a + b\nc = d" },
      },
      {
        type: "rawHtmlBlock",
        attrs: {
          source:
            '<script>alert("secret")</script><div>可见<strong>文字</strong></div>',
        },
      },
      {
        type: "noteEmbed",
        attrs: { label: "周报显示名", target: "周报.md", source: "![[周报]]" },
      },
      { type: "toc", attrs: { headings: ["一", "二"] } },
      {
        type: "footnoteDef",
        attrs: { id: "1", source: "[^1]: 脚注 **内容**" },
      },
      p(text("前"), { type: "footnoteRef", attrs: { id: "1" } }, text("后")),
      p({ type: "image", attrs: { alt: "图片", src: "b.png" } }),
      p({ type: "image", attrs: { src: "c.png" } }),
    ];
    const out = blocksPlainText(nodes);
    expect(out).toContain("标题");
    expect(out).toContain("正文 加粗 和 斜体 链接 代码 x^2 图\n第二行");
    expect(out).toContain("项一\n项二\n  子项");
    expect(out).toContain("已完成\n未完成");
    expect(out).toContain("第一\n第二");
    expect(out).toContain("引用内容");
    expect(out).toContain("const tick = `x`;\n\nconst y = 2;");
    expect(out).toContain("列一\t列二\na a2\tb");
    expect(out).toContain("a + b\nc = d");
    expect(out).toContain("可见文字");
    expect(out).toContain("周报显示名");
    expect(out).toContain("一\n二");
    expect(out).toContain("脚注 内容");
    expect(out).toContain("前后");
    expect(out).toContain("图片");
    // No Markdown syntax markers (code content's own backtick is retained).
    expect(out).not.toContain("## ");
    expect(out).not.toContain("**");
    expect(out).not.toContain("```");
    expect(out).not.toMatch(/(^|\n)>\s/m);
    expect(out).not.toMatch(/(^|\n)-\s/m);
    expect(out).not.toMatch(/(^|\n)\d+\.\s/m);
    expect(out).not.toContain("[ ]");
    expect(out).not.toContain("| ");
    expect(out).not.toContain("$$");
    expect(out).not.toContain("[^");
    // Script contents never leak into plain text.
    expect(out).not.toContain("secret");
    expect(out).not.toContain("alert");
    // No run of 3+ newlines and no trailing newline.
    expect(out).not.toContain("\n\n\n");
    expect(out.endsWith("\n")).toBe(false);
  });

  it("matches the PRD acceptance fixture exactly", () => {
    const nodes: JSONContent[] = [
      heading(2, "标题"),
      p(text("正文 "), text("加粗", [{ type: "bold" }]), text(" 和 "), text("斜体", [{ type: "italic" }])),
      bullet(li(p(text("项一"))), li(p(text("项二")))),
      { type: "blockquote", content: [p(text("引用"))] },
      {
        type: "codeBlock",
        attrs: { language: "ts" },
        content: [{ type: "text", text: "const a = 1;\n" }],
      },
    ];
    expect(blocksPlainText(nodes)).toBe(
      "标题\n\n正文 加粗 和 斜体\n\n项一\n项二\n\n引用\n\nconst a = 1;",
    );
  });

  it("handles empty blocks, horizontal rules and paragraphs without adding extra blank lines", () => {
    const nodes: JSONContent[] = [
      p(text("甲")),
      { type: "horizontalRule" },
      p(),
      p(),
      p(text("乙")),
      p(),
    ];
    expect(blocksPlainText(nodes)).toBe("甲\n\n乙");
    expect(blockPlainText(p())).toBe("");
    expect(blockPlainText({ type: "horizontalRule" })).toBe("");
  });

  it("uses the displayed label/target for note embeds and omits footnote refs", () => {
    expect(
      blockPlainText({
        type: "noteEmbed",
        attrs: { target: "目标.md", source: "![[目标]]" },
      }),
    ).toBe("目标.md");
    expect(
      blockPlainText({
        type: "noteEmbed",
        attrs: { source: "![[目录/报告#标题]]" },
      }),
    ).toBe("目录/报告");
    expect(
      blockPlainText(
        p(text("一"), { type: "footnoteRef", attrs: { id: "a" } }, text("二")),
      ),
    ).toBe("一二");
  });

  it("renders a selected toc from sibling heading titles or document heading context", () => {
    const nodes: JSONContent[] = [
      { type: "toc" },
      heading(2, "第一节"),
      heading(2, "第二节"),
    ];
    const documentHeadings = [
      { level: 1, text: "文档一" },
      { level: 2, text: "文档二" },
    ];
    expect(blockPlainText(nodes[0])).toBe("");
    expect(blocksPlainText(nodes)).toContain("第一节\n第二节");
    // A lone TOC block uses the current document's headings supplied by the
    // editor copy path; without context the previous empty fallback stays.
    expect(
      blocksPlainText([{ type: "toc" }], { documentHeadings }),
    ).toBe("文档一\n文档二");
    expect(blocksPlainText([{ type: "toc" }])).toBe("");
    // Combined selection keeps the selected heading titles, not doc context.
    expect(blocksPlainText(nodes, { documentHeadings })).toContain(
      "第一节\n第二节",
    );
    expect(blocksPlainText(nodes, { documentHeadings })).not.toContain(
      "文档一",
    );
  });

  it("renders inline raw HTML as sanitized visible text", () => {
    const out = blockPlainText(
      p(
        {
          type: "rawHtmlInline",
          attrs: {
            source: '<a href="javascript:alert(1)">bad</a>可见文字',
            kind: "renderable",
          },
        },
        {
          type: "rawHtmlInline",
          attrs: {
            source:
              '<script>window.__x=1</script><img src="x.png" alt="x" onerror="window.__x=1">',
            kind: "renderable",
          },
        },
      ),
    );
    expect(out).toBe("bad可见文字");
    expect(out).not.toContain("javascript:");
    expect(out).not.toContain("alert");
    expect(out).not.toContain("onerror");
    expect(out).not.toContain("window.__x");
  });
});

describe("selectedNodesToMarkdown", () => {
  it("reuses tiptapJsonToMarkdown for the selected block list", () => {
    const nodes: JSONContent[] = [
      heading(2, "标题"),
      p(text("正文 "), text("加粗", [{ type: "bold" }])),
    ];
    const md = selectedNodesToMarkdown(nodes);
    expect(md).toBe(tiptapJsonToMarkdown({ type: "doc", content: nodes }));
    expect(md).toBe("## 标题\n\n正文 **加粗**\n");
  });

  it("preserves headings, lists, code, tables, math, callouts, raw HTML, footnotes, embeds and TOC", () => {
    const nodes: JSONContent[] = [
      heading(2, "标题"),
      bullet(li(p(text("一"))), li(p(text("二")))),
      {
        type: "codeBlock",
        attrs: { language: "ts" },
        content: [{ type: "text", text: "const a = 1;\n" }],
      },
      {
        type: "table",
        content: [
          {
            type: "tableRow",
            content: [
              { type: "tableHeader", content: [p(text("列A"))] },
              { type: "tableHeader", content: [p(text("列B"))] },
            ],
          },
          {
            type: "tableRow",
            content: [
              { type: "tableCell", content: [p(text("值1"))] },
              { type: "tableCell", content: [p(text("值2"))] },
            ],
          },
        ],
      },
      {
        type: "blockquote",
        attrs: { callout: "info", calloutCollapsed: false },
        content: [p(text("提示内容"))],
      },
      { type: "mathBlock", attrs: { latex: "x^2" } },
      {
        type: "rawHtmlBlock",
        attrs: { source: "<div>原文</div>", kind: "renderable" },
      },
      {
        type: "footnoteDef",
        attrs: { id: "a", source: "[^a]: 脚注内容", gapAfter: "\n" },
      },
      {
        type: "noteEmbed",
        attrs: { source: "![[周报]]", target: "周报", heading: null, label: null },
      },
      { type: "toc" },
    ];
    const md = selectedNodesToMarkdown(nodes);
    expect(md).toBe(tiptapJsonToMarkdown({ type: "doc", content: nodes }));
    expect(md).toContain("## 标题");
    expect(md).toContain("- 一\n- 二");
    expect(md).toContain("```ts\nconst a = 1;\n```");
    expect(md).toContain("| 列A | 列B |\n| --- | --- |\n| 值1 | 值2 |");
    expect(md).toContain("> [!INFO]\n> 提示内容");
    expect(md).toContain("$$\nx^2\n$$");
    expect(md).toContain("<div>原文</div>");
    expect(md).toContain("[^a]: 脚注内容");
    expect(md).toContain("![[周报]]");
    expect(md).toContain("[TOC]");
    expect(md.endsWith("\n")).toBe(true);

    const html = markdownToHtml(md);
    expect(html).toContain("<h2");
    expect(html).toContain("<ul");
    expect(html).toContain('class="language-ts"');
    expect(html).toContain("<table");
    expect(html).toContain('data-callout="info"');
    expect(html).toContain('data-type="block-math"');
    expect(html).toContain("脚注内容");
  });
});

describe("block clipboard HTML payload", () => {
  it("injects the renderer, passes the exact Markdown and only embeds the carrier when asked", () => {
    const nodes: JSONContent[] = [heading(2, "标题"), p(text("正文"))];
    let seenMarkdown = "";
    const payload = buildBlockClipboardPayload(nodes, (md) => {
      seenMarkdown = md;
      return `<fragment>${md}</fragment>`;
    });
    expect(seenMarkdown).toBe(selectedNodesToMarkdown(nodes));
    expect(payload.markdown).toBe(seenMarkdown);
    expect(payload.text).toBe("标题\n\n正文");
    expect(payload.html).toBe(`<fragment>${seenMarkdown}</fragment>`);
    expect(payload.html).not.toContain("data-noteva-md");

    const withCarrier = buildBlockClipboardPayload(
      nodes,
      (md) => `<fragment>${md}</fragment>`,
      { embedCarrier: true },
    );
    expect(withCarrier.html).toContain("data-noteva-clip=\"1\"");
    expect(extractMarkdownCarrier(withCarrier.html).markdown).toBe(
      withCarrier.markdown,
    );
  });

  it("renders semantic HTML through the shared export pipeline and sanitizes raw HTML", () => {
    const nodes: JSONContent[] = [
      heading(2, "标题"),
      p(text("正文 "), text("加粗", [{ type: "bold" }])),
      {
        type: "table",
        content: [
          {
            type: "tableRow",
            content: [
              { type: "tableHeader", content: [p(text("列A"))] },
              { type: "tableHeader", content: [p(text("列B"))] },
            ],
          },
          {
            type: "tableRow",
            content: [
              { type: "tableCell", content: [p(text("值1"))] },
              { type: "tableCell", content: [p(text("值2"))] },
            ],
          },
        ],
      },
      {
        type: "codeBlock",
        attrs: { language: "ts" },
        content: [{ type: "text", text: "const a = 1;\n" }],
      },
      {
        type: "rawHtmlBlock",
        attrs: {
          source:
            '<div onclick="window.__x=1">安全</div><img src="x.png" alt="x" onerror="window.__x=1"><script>window.__x=1</script>',
          kind: "renderable",
        },
      },
      p({ type: "image", attrs: { src: "assets/pic.png", alt: "图" } }),
    ];
    const payload = buildBlockClipboardPayload(nodes, (md) =>
      buildRenderedBodyHtmlFromMarkdown(md),
    );
    expect(payload.html).toContain("<h2");
    expect(payload.html).toContain("<strong>加粗</strong>");
    expect(payload.html).toContain("<table");
    expect(payload.html).toContain('<code class="language-ts"');
    expect(payload.html).toContain("安全");
    expect(payload.html).not.toContain("<script");
    expect(payload.html).not.toContain("onerror");
    expect(payload.html).not.toContain("onclick");
    expect(payload.html).not.toContain("window.__x");
    expect(payload.html).not.toMatch(/<!doctype/i);
    expect(payload.html).not.toContain("<head");
    // Local images keep their relative src (no data URI inlining).
    expect(payload.html).toContain('<img');
    expect(payload.html).toContain('src="assets/pic.png"');
    expect(payload.html).not.toContain("data:image");
  });

  it("renders a lone toc block from document heading context and falls back when absent", () => {
    const documentHeadings = [
      { level: 1, text: "第一节" },
      { level: 2, text: "第二节" },
    ];
    const nodes: JSONContent[] = [{ type: "toc" }];
    const payload = buildBlockClipboardPayload(
      nodes,
      (md) => buildRenderedBodyHtmlFromMarkdown(md, documentHeadings),
      { documentHeadings },
    );
    expect(payload.text).toBe("第一节\n第二节");
    expect(payload.markdown).toBe("[TOC]\n");
    expect(payload.html).toContain('<nav class="toc">');
    expect(payload.html).toContain('href="#第一节"');
    expect(payload.html).toContain(">第一节</a>");
    expect(payload.html).toContain('href="#第二节"');
    expect(payload.html).not.toContain("toc-empty");
    expect(payload.html).not.toContain("暂无标题");

    const fallback = buildBlockClipboardPayload(nodes, (md) =>
      buildRenderedBodyHtmlFromMarkdown(md),
    );
    expect(fallback.text).toBe("");
    expect(fallback.markdown).toBe("[TOC]\n");
    expect(fallback.html).toContain("toc-empty");
  });

  it("keeps selected headings for a TOC plus heading selection even with document context", () => {
    const documentHeadings = [
      { level: 1, text: "章节外一" },
      { level: 2, text: "章节外二" },
    ];
    const nodes: JSONContent[] = [
      { type: "toc" },
      heading(1, "选中的标题"),
    ];
    const payload = buildBlockClipboardPayload(
      nodes,
      (md) => buildRenderedBodyHtmlFromMarkdown(md, documentHeadings),
      { documentHeadings },
    );
    expect(payload.text).toContain("选中的标题");
    expect(payload.text).not.toContain("章节外");
    expect(payload.html).toContain(">选中的标题</a>");
    expect(payload.html).not.toContain("章节外");
    expect(payload.markdown).toContain("[TOC]");
  });

  it("renders math through renderMathInHtml when the caller composes the pipeline", async () => {
    const nodes: JSONContent[] = [
      p(text("公式 "), { type: "mathInline", attrs: { latex: "E = mc^2" } }),
      { type: "mathBlock", attrs: { latex: "a^2 + b^2 = c^2" } },
    ];
    const payload = buildBlockClipboardPayload(nodes, (md) =>
      buildRenderedBodyHtmlFromMarkdown(md),
    );
    const html = await renderMathInHtml(payload.html);
    expect(html).toContain("math-inline");
    expect(html).toContain("math-block");
    expect(payload.text).toBe("公式 E = mc^2\n\na^2 + b^2 = c^2");
  });
});

describe("carrier encoding and extraction", () => {
  it("round-trips UTF-8 content including newlines, HTML chars, CJK and emoji", () => {
    const samples = [
      "",
      "# 标题\n\n**粗体** & <tag>\n",
      "emoji 😀🚀 and camels\n\n- 一\n- 二",
    ];
    samples.forEach((sample) => {
      const encoded = encodeMarkdownCarrier(sample);
      expect(encoded).toMatch(/^[A-Za-z0-9_-]*$/);
      expect(decodeMarkdownCarrier(encoded)).toBe(sample);
    });
  });

  it("returns null for malformed or non-UTF8 carrier payloads", () => {
    expect(decodeMarkdownCarrier("@@@")).toBeNull();
    expect(decodeMarkdownCarrier("a")).toBeNull();
    expect(decodeMarkdownCarrier("_w")).toBeNull();
    expect(decodeMarkdownCarrier("")).toBe("");
  });

  it("appends the carrier at the end with display:none and extracts it cleanly", () => {
    const markdown = "# 标题\n\n正文 & <x>\n";
    const html = "<h1 id=\"标题\">标题</h1><p>正文 &amp; &lt;x&gt;</p>";
    const withCarrier = withMarkdownCarrier(html, markdown);
    expect(withCarrier.indexOf("data-noteva-md")).toBeGreaterThan(
      withCarrier.indexOf("</p>"),
    );
    expect(withCarrier).toContain('style="display:none"');
    const extracted = extractMarkdownCarrier(withCarrier);
    expect(extracted.markdown).toBe(markdown);
    expect(extracted.htmlWithoutCarrier).toBe(html);
  });

  it("strips an undecodable carrier and reports null markdown", () => {
    const html =
      '<p>正文</p><div data-noteva-clip="1" data-noteva-md="@@@" style="display:none"></div>';
    const extracted = extractMarkdownCarrier(html);
    expect(extracted.markdown).toBeNull();
    expect(extracted.htmlWithoutCarrier).toBe("<p>正文</p>");
  });

  it("leaves HTML without a carrier untouched", () => {
    const html = '<p data-noteva-md="x">正文</p>';
    expect(extractMarkdownCarrier(html)).toEqual({
      markdown: null,
      htmlWithoutCarrier: html,
    });
  });
});

describe("readNotevaMarkdownFromTransfer", () => {
  const primary = "# 主\n";
  const web = "# 冗余\n";
  const makeGetter = (map: Record<string, string>) => (type: string) => map[type] ?? "";

  it("reads the primary MIME and prefers it over the web-prefixed one", () => {
    const getData = makeGetter({
      [NOTEVA_MARKDOWN_MIME]: primary,
      [NOTEVA_MARKDOWN_MIME_WEB]: web,
    });
    expect(readNotevaMarkdownFromTransfer(getData)).toBe(primary);
    expect(
      readNotevaMarkdownFromTransfer(getData, [
        "text/plain",
        NOTEVA_MARKDOWN_MIME,
        NOTEVA_MARKDOWN_MIME_WEB,
      ]),
    ).toBe(primary);
  });

  it("falls back to the web-prefixed MIME and treats empty strings as missing", () => {
    const onlyWeb = makeGetter({ [NOTEVA_MARKDOWN_MIME_WEB]: web });
    expect(readNotevaMarkdownFromTransfer(onlyWeb)).toBe(web);
    expect(
      readNotevaMarkdownFromTransfer(onlyWeb, [
        "text/plain",
        NOTEVA_MARKDOWN_MIME_WEB,
      ]),
    ).toBe(web);

    const emptyPrimary = makeGetter({
      [NOTEVA_MARKDOWN_MIME]: "",
      [NOTEVA_MARKDOWN_MIME_WEB]: web,
    });
    expect(readNotevaMarkdownFromTransfer(emptyPrimary)).toBe(web);

    const empty = makeGetter({ [NOTEVA_MARKDOWN_MIME]: "" });
    expect(readNotevaMarkdownFromTransfer(empty)).toBeNull();
  });

  it("returns null when the announced types contain neither custom MIME", () => {
    const getData = makeGetter({ [NOTEVA_MARKDOWN_MIME]: primary });
    expect(
      readNotevaMarkdownFromTransfer(getData, ["text/plain", "text/html"]),
    ).toBeNull();
  });
});
