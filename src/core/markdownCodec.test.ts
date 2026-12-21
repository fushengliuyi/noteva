import { describe, expect, it } from "vitest";
import { combineFrontmatter, extractFrontmatter } from "./frontmatter";
import { markdownToHtml, tiptapJsonToMarkdown } from "./markdownCodec";

describe("markdownCodec", () => {
  it("extracts and losslessly recombines YAML frontmatter", () => {
    const raw = "---\ntitle: Noteva\ntags: [local, md]\n---\n\n# Heading\n\nBody text\n";
    const split = extractFrontmatter(raw);
    expect(split.frontmatter).toBe("title: Noteva\ntags: [local, md]");
    expect(split.body).toBe("# Heading\n\nBody text\n");
    expect(combineFrontmatter(split.frontmatter, split.body)).toBe(raw);
  });

  it("returns null frontmatter when absent", () => {
    const raw = "# Plain Doc\n\nNo frontmatter here.\n";
    const split = extractFrontmatter(raw);
    expect(split.frontmatter).toBeNull();
    expect(split.body).toBe(raw);
    expect(combineFrontmatter(null, split.body)).toBe(raw);
  });

  it("converts GFM task lists and highlights while sanitizing XSS vectors", () => {
    const md = [
      "- [x] Done task",
      "- [ ] Open task",
      "",
      "Some ==highlighted== text with <script>alert(1)</script> and [bad](javascript:alert(2)).",
      '<img src="x" onerror="alert(3)" />',
    ].join("\n");

    const html = markdownToHtml(md);
    expect(html).toContain('data-type="taskList"');
    expect(html).toContain('data-checked="true"');
    expect(html).toContain('data-checked="false"');
    expect(html).toContain("<mark>highlighted</mark>");
    expect(html).not.toContain("<script");
    expect(html).not.toContain("onerror");
    expect(html).not.toContain("javascript:");
  });

  it("deterministically serializes TipTap JSON including tables, marks, task lists, and code blocks", () => {
    const md = tiptapJsonToMarkdown({
      type: "doc",
      content: [
        {
          type: "heading",
          attrs: { level: 1 },
          content: [{ type: "text", text: "架构总览" }],
        },
        {
          type: "paragraph",
          content: [
            { type: "text", text: "支持 " },
            { type: "text", text: "粗体", marks: [{ type: "bold" }] },
            { type: "text", text: " 与 " },
            { type: "text", text: "高亮", marks: [{ type: "highlight" }] },
            { type: "text", text: " 与 " },
            {
              type: "text",
              text: "文档",
              marks: [{ type: "link", attrs: { href: "https://example.com" } }],
            },
          ],
        },
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                {
                  type: "tableHeader",
                  content: [{ type: "paragraph", content: [{ type: "text", text: "列A" }] }],
                },
                {
                  type: "tableHeader",
                  content: [{ type: "paragraph", content: [{ type: "text", text: "列B" }] }],
                },
              ],
            },
            {
              type: "tableRow",
              content: [
                {
                  type: "tableCell",
                  content: [{ type: "paragraph", content: [{ type: "text", text: "值1" }] }],
                },
                {
                  type: "tableCell",
                  content: [{ type: "paragraph", content: [{ type: "text", text: "值2" }] }],
                },
              ],
            },
          ],
        },
        {
          type: "taskList",
          content: [
            {
              type: "taskItem",
              attrs: { checked: true },
              content: [{ type: "paragraph", content: [{ type: "text", text: "已完成" }] }],
            },
          ],
        },
        {
          type: "codeBlock",
          attrs: { language: "sql" },
          content: [{ type: "text", text: "SELECT 1;" }],
        },
      ],
    });

    expect(md).toContain("# 架构总览");
    expect(md).toContain("支持 **粗体** 与 ==高亮== 与 [文档](https://example.com)");
    expect(md).toContain("| 列A | 列B |\n| --- | --- |\n| 值1 | 值2 |");
    expect(md).toContain("- [x] 已完成");
    expect(md).toContain("```sql\nSELECT 1;\n```");
  });
});

describe("markdownCodec table alignment", () => {
  const cell = (
    text: string,
    textAlign: "left" | "center" | "right" | null = null,
    type: "tableHeader" | "tableCell" = "tableCell",
  ) => ({
    type,
    attrs: { textAlign },
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });

  it("parses GFM alignment markers into data-align for the editor", () => {
    const md = [
      "| 左 | 中 | 右 |",
      "| :--- | :---: | ---: |",
      "| a | b | c |",
    ].join("\n");

    const html = markdownToHtml(md);
    expect(html).toContain('data-align="left"');
    expect(html).toContain('data-align="center"');
    expect(html).toContain('data-align="right"');
  });

  it("serializes header cell textAlign back to GFM alignment separators", () => {
    const md = tiptapJsonToMarkdown({
      type: "doc",
      content: [
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                cell("左", "left", "tableHeader"),
                cell("中", "center", "tableHeader"),
                cell("右", "right", "tableHeader"),
              ],
            },
            {
              type: "tableRow",
              content: [cell("a"), cell("b"), cell("c")],
            },
          ],
        },
      ],
    });

    expect(md).toContain("| 左 | 中 | 右 |");
    expect(md).toContain("| --- | :---: | ---: |");
    expect(md).toContain("| a | b | c |");
  });

  it("does not emit alignment markers when no cell is aligned", () => {
    const md = tiptapJsonToMarkdown({
      type: "doc",
      content: [
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [cell("甲", null, "tableHeader"), cell("乙", null, "tableHeader")],
            },
            { type: "tableRow", content: [cell("1"), cell("2")] },
          ],
        },
      ],
    });

    expect(md).toContain("| --- | --- |");
  });
});

describe("markdownCodec lists with headings", () => {
  const text = (value: string) => [{ type: "text", text: value }];
  const paragraph = (value: string) => ({ type: "paragraph", content: text(value) });
  const heading = (level: number, value: string) => ({
    type: "heading",
    attrs: { level },
    content: text(value),
  });

  it("parses a heading that opens a list item", () => {
    const html = markdownToHtml("1. # 标题\n");

    expect(html).toContain("<ol>");
    expect(html).toContain("<h1>标题</h1>");
    // The heading must stay inside the list item instead of being hoisted out.
    expect(html.indexOf("<h1>")).toBeLessThan(html.indexOf("</ol>"));
  });

  it("serializes heading-first items and keeps later blocks inside the item", () => {
    const md = tiptapJsonToMarkdown({
      type: "doc",
      content: [
        {
          type: "orderedList",
          attrs: { start: 1 },
          content: [
            {
              type: "listItem",
              content: [heading(1, "标题"), paragraph("说明")],
            },
            {
              type: "listItem",
              content: [heading(2, "第二节")],
            },
          ],
        },
      ],
    });

    expect(md).toBe("1. # 标题\n   说明\n2. ## 第二节\n");
  });

  it("indents a nested list to the parent item's content column", () => {
    const md = tiptapJsonToMarkdown({
      type: "doc",
      content: [
        {
          type: "orderedList",
          attrs: { start: 1 },
          content: [
            {
              type: "listItem",
              content: [
                paragraph("父项"),
                {
                  type: "bulletList",
                  content: [{ type: "listItem", content: [paragraph("子项")] }],
                },
              ],
            },
          ],
        },
      ],
    });

    expect(md).toBe("1. 父项\n   - 子项\n");
  });

  it("nests a task list at the checkbox item's two-space content column", () => {
    const md = tiptapJsonToMarkdown({
      type: "doc",
      content: [
        {
          type: "taskList",
          content: [
            {
              type: "taskItem",
              attrs: { checked: false },
              content: [
                paragraph("父项"),
                {
                  type: "taskList",
                  content: [
                    {
                      type: "taskItem",
                      attrs: { checked: true },
                      content: [paragraph("子项")],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });

    expect(md).toBe("- [ ] 父项\n  - [x] 子项\n");
  });
});

describe("markdownCodec callouts", () => {
  const quote = (
    attrs: Record<string, unknown>,
    text: string,
  ): Record<string, unknown> => ({
    type: "blockquote",
    attrs,
    content: [
      { type: "paragraph", content: [{ type: "text", text }] },
    ],
  });

  it("parses Obsidian callout markers into data attributes and strips the marker", () => {
    const md = ["> [!INFO]", "> 这是提示内容"].join("\n");
    const html = markdownToHtml(md);

    expect(html).toContain('data-callout="info"');
    expect(html).not.toContain("[!INFO]");
    expect(html).toContain("这是提示内容");
  });

  it("parses folded callout markers", () => {
    const md = ["> [!WARNING]-", "> 折叠的警告"].join("\n");
    const html = markdownToHtml(md);

    expect(html).toContain('data-callout="warning"');
    expect(html).toContain('data-callout-collapsed="true"');
  });

  it("serializes callouts back to Obsidian syntax", () => {
    const md = tiptapJsonToMarkdown({
      type: "doc",
      content: [quote({ callout: "info", calloutCollapsed: false }, "内容")],
    });

    expect(md).toContain("> [!INFO]\n> 内容");
  });

  it("serializes folded callouts with a trailing minus", () => {
    const md = tiptapJsonToMarkdown({
      type: "doc",
      content: [quote({ callout: "warning", calloutCollapsed: true }, "折叠内容")],
    });

    expect(md).toContain("> [!WARNING]-");
    expect(md).toContain("> 折叠内容");
  });

  it("normalizes callout aliases to canonical palette names", () => {
    const cases: Array<[string, string]> = [
      ["NOTE", "info"],
      ["HINT", "tip"],
      ["DONE", "success"],
      ["CAUTION", "warning"],
      ["ERROR", "danger"],
    ];
    for (const [marker, canonical] of cases) {
      const html = markdownToHtml(`> [!${marker}]\n> 内容`);
      expect(html).toContain(`data-callout="${canonical}"`);
      expect(html).not.toContain(`data-callout="${marker.toLowerCase()}"`);
    }
  });

  it("keeps plain blockquotes free of callout markers", () => {
    const md = tiptapJsonToMarkdown({
      type: "doc",
      content: [quote({}, "普通引用")],
    });

    expect(md).toBe("> 普通引用\n");
  });

  it("preserves Obsidian wiki-link brackets as literal markdown text", () => {
    const md = "参见 [[架构设计|设计稿]] 与 [[会议纪要]]。";
    const html = markdownToHtml(md);
    expect(html).toContain("[[架构设计|设计稿]]");
    expect(html).toContain("[[会议纪要]]");
    expect(
      tiptapJsonToMarkdown({
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text: md }] }],
      }),
    ).toBe(`${md}\n`);
  });
});

describe("markdownCodec highlight parsing and inline code spans", () => {
  const codeText = (text: string) => ({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [{ type: "text", text, marks: [{ type: "code" }] }],
      },
    ],
  });

  it("does not turn == into highlights inside fenced code blocks", () => {
    const md = [
      "```js",
      "if (a == b && c == d) {",
      '  return "==raw==";',
      "}",
      "```",
    ].join("\n");

    const html = markdownToHtml(md);
    expect(html).not.toContain("<mark>");
    expect(html).toContain("a == b");
    expect(html).toContain("==raw==");
  });

  it("does not turn == into highlights inside inline code spans", () => {
    const html = markdownToHtml("Inline `a == b` and `==raw==` stay literal.");
    expect(html).not.toContain("<mark>");
    expect(html).toContain("<code>a == b</code>");
    expect(html).toContain("<code>==raw==</code>");
  });

  it("still highlights ==text== outside code", () => {
    const html = markdownToHtml("正文 ==高亮== 文本");
    expect(html).toContain("<mark>高亮</mark>");
  });

  it("round-trips highlight marks through serialization", () => {
    const md = tiptapJsonToMarkdown({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "前 " },
            { type: "text", text: "高亮", marks: [{ type: "highlight" }] },
            { type: "text", text: " 后" },
          ],
        },
      ],
    });

    expect(md).toBe("前 ==高亮== 后\n");
    expect(markdownToHtml(md)).toContain("<mark>高亮</mark>");
  });

  it("wraps inline code containing backticks with a longer fence", () => {
    const md = tiptapJsonToMarkdown(codeText("a`b"));

    expect(md).toBe("``a`b``\n");
    expect(markdownToHtml(md)).toContain("<code>a`b</code>");
  });

  it("pads inline code whose content starts with a backtick", () => {
    const md = tiptapJsonToMarkdown(codeText("`x"));

    expect(md).toBe("`` `x ``\n");
    expect(markdownToHtml(md)).toContain("<code>`x</code>");
  });

  it("pads inline code whose content has leading and trailing spaces", () => {
    const md = tiptapJsonToMarkdown(codeText(" a "));

    expect(md).toBe("`  a  `\n");
    expect(markdownToHtml(md)).toContain("<code> a </code>");
  });
});

describe("markdownCodec images", () => {
  it("records relative image paths in data-md-src and resolves a display src", () => {
    const html = markdownToHtml("![示意图](assets/img-1.png)", {
      resolveImageSrc: (relative) => `/abs/dir/${relative}`,
    });

    expect(html).toContain('data-md-src="assets/img-1.png"');
    expect(html).toContain('src="/abs/dir/assets/img-1.png"');
  });

  it("leaves absolute and data URLs untouched", () => {
    const html = markdownToHtml(
      "![a](https://example.com/x.png) ![b](data:image/png;base64,AAAA)",
    );

    expect(html).not.toContain("data-md-src");
  });

  it("serializes the original relative path instead of the resolved src", () => {
    const md = tiptapJsonToMarkdown({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "image",
              attrs: {
                src: "/abs/dir/assets/img-1.png",
                mdSrc: "assets/img-1.png",
                alt: "示意图",
              },
            },
          ],
        },
      ],
    });

    expect(md).toBe("![示意图](assets/img-1.png)\n");
    expect(markdownToHtml(md)).toContain('data-md-src="assets/img-1.png"');
  });

  it("serializes a custom width as an HTML img tag and round-trips it", () => {
    const md = tiptapJsonToMarkdown({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "image",
              attrs: { src: "assets/img-1.png", alt: "示意图", width: "50%" },
            },
          ],
        },
      ],
    });

    expect(md).toBe('<img src="assets/img-1.png" alt="示意图" width="50%" />\n');

    const html = markdownToHtml(md);
    expect(html).toContain('width="50%"');
    expect(html).toContain('data-md-src="assets/img-1.png"');
  });

  it("keeps compact Markdown syntax at the default width", () => {
    const md = tiptapJsonToMarkdown({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "image",
              attrs: { src: "assets/img-1.png", alt: "示意图", width: "100%" },
            },
          ],
        },
      ],
    });

    expect(md).toBe("![示意图](assets/img-1.png)\n");
  });

  it("escapes characters that would break the HTML image tag", () => {
    const md = tiptapJsonToMarkdown({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "image",
              attrs: {
                src: 'a"b<c>.png',
                alt: 'q "x" <y> & z',
                width: "50%",
              },
            },
          ],
        },
      ],
    });

    expect(md).toBe(
      '<img src="a%22b%3Cc%3E.png" alt="q &quot;x&quot; &lt;y&gt; &amp; z" width="50%" />\n',
    );
  });

  it("ignores invalid widths when serializing", () => {
    const md = tiptapJsonToMarkdown({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "image",
              attrs: { src: "assets/img-1.png", alt: "示意图", width: "150%" },
            },
          ],
        },
      ],
    });

    expect(md).toBe("![示意图](assets/img-1.png)\n");
  });

  it("parses inline math and keeps currency text literal", () => {
    const html = markdownToHtml("质能方程 $E = mc^2$ 与 $a^2 + b^2 = c^2$。");
    expect(html).toContain('data-type="inline-math"');
    expect(html).toContain('data-latex="E = mc^2"');
    expect(html).toContain('data-latex="a^2 + b^2 = c^2"');
  });

  it("parses single-line and multi-line block math", () => {
    const single = markdownToHtml("$$x^2 + y^2$$\n");
    expect(single).toContain('data-type="block-math"');
    expect(single).toContain('data-latex="x^2 + y^2"');
    expect(single).not.toContain("inline-math");

    const multi = markdownToHtml(
      "$$\n\\sum_{i=1}^{n} x_i = \\frac{n(n+1)}{2}\n$$\n",
    );
    expect(multi).toContain('data-type="block-math"');
    expect(multi).toContain(
      'data-latex="\\sum_{i=1}^{n} x_i = \\frac{n(n+1)}{2}"',
    );
  });

  it("does not treat currency, escaped dollars, or mid-line $$ as math", () => {
    const cases = [
      "价格 $100 和 $200 保持原样。",
      "$5 and $10",
      "$5,$10",
      "\\$100 和 \\$200",
      "text $$x$$ mid",
    ];
    for (const md of cases) {
      const html = markdownToHtml(md);
      expect(html, md).not.toContain("inline-math");
      expect(html, md).not.toContain("block-math");
    }
    expect(markdownToHtml("价格 $100 和 $200 保持原样。")).toContain(
      "$100 和 $200",
    );
    expect(markdownToHtml("text $$x$$ mid")).toContain("$$x$$");
    expect(markdownToHtml("\\$100 和 \\$200")).toContain("$100 和 $200");
  });

  it("leaves dollars inside code spans and code fences untouched", () => {
    const inline = markdownToHtml("用 `$x$` 表示变量");
    expect(inline).not.toContain("inline-math");
    expect(inline).toContain("<code>$x$</code>");

    const fenced = markdownToHtml(
      ["```bash", 'echo "$HOME" $$x$$ "[TOC]"', "```", ""].join("\n"),
    );
    expect(fenced).not.toContain("inline-math");
    expect(fenced).not.toContain("block-math");
    expect(fenced).not.toContain('data-type="toc"');
    expect(fenced).toContain("$HOME");
    expect(fenced).toContain("$$x$$");
    expect(fenced).toContain("[TOC]");
  });

  it("parses a standalone [TOC] line as a TOC block only", () => {
    expect(markdownToHtml("# 标题\n\n[TOC]\n\n正文")).toContain(
      '<div data-type="toc">',
    );
    expect(markdownToHtml("[toc]\n")).toContain('data-type="toc"');
    // Inline mentions and non-standalone lines stay ordinary text.
    const inline = markdownToHtml("请看 [TOC] 说明");
    expect(inline).not.toContain('data-type="toc"');
    const trailing = markdownToHtml("[TOC] 后面还有文字");
    expect(trailing).not.toContain('data-type="toc"');
  });

  it("serializes inline math, block math, and TOC deterministically", () => {
    const md = tiptapJsonToMarkdown({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "质能 " },
            { type: "mathInline", attrs: { latex: "E = mc^2" } },
            { type: "text", text: " 完成" },
          ],
        },
        { type: "mathBlock", attrs: { latex: "\\sum_{i=1}^{n} x_i" } },
        { type: "toc" },
      ],
    });
    expect(md).toBe(
      "质能 $E = mc^2$ 完成\n\n$$\n\\sum_{i=1}^{n} x_i\n$$\n\n[TOC]\n",
    );
  });

  it("round-trips mermaid fences and strips one parser-added trailing newline", () => {
    const mermaidMd = "```mermaid\ngraph TD\n  A --> B\n```\n";
    expect(markdownToHtml(mermaidMd)).toContain('class="language-mermaid"');
    expect(
      tiptapJsonToMarkdown({
        type: "doc",
        content: [
          {
            type: "codeBlock",
            attrs: { language: "mermaid" },
            content: [{ type: "text", text: "graph TD\n  A --> B\n" }],
          },
        ],
      }),
    ).toBe(mermaidMd);

    // An intentional trailing blank line survives.
    expect(
      tiptapJsonToMarkdown({
        type: "doc",
        content: [
          {
            type: "codeBlock",
            attrs: { language: "sql" },
            content: [{ type: "text", text: "SELECT 1;\n\n" }],
          },
        ],
      }),
    ).toBe("```sql\nSELECT 1;\n\n```\n");
  });

  it("uses a longer fence when the code block holds 4+ backticks", () => {
    const inner = "````md\ninner fence\n````";
    const md = tiptapJsonToMarkdown({
      type: "doc",
      content: [
        {
          type: "codeBlock",
          attrs: { language: "markdown" },
          content: [{ type: "text", text: `${inner}\n` }],
        },
      ],
    });
    expect(md).toBe("`````markdown\n" + inner + "\n`````\n");

    // Re-parsing yields a single code block that still contains the inner fence.
    const html = markdownToHtml(md);
    expect((html.match(/<pre>/g) ?? []).length).toBe(1);
    expect(html).toContain("````md");
    expect(html).toContain("inner fence");
  });
});

describe("markdownCodec raw HTML and hard breaks", () => {
  it("captures raw HTML blocks, comments and inline tags for the editor", () => {
    const md = [
      "<details>",
      "<summary>摘要</summary>",
      "",
      "内容",
      "</details>",
      "",
      '<div align="center">居中</div>',
      "",
      "<!-- 注释 -->",
      "",
      "快捷键 <kbd>Ctrl</kbd>+<kbd>S</kbd>，H<sub>2</sub>O，x<sup>2</sup>。",
    ].join("\n");
    const html = markdownToHtml(md);

    expect(html).toContain('data-type="raw-html-block"');
    expect(html).toContain('data-raw-html-kind="renderable"');
    expect(html).toContain("<details>");
    expect(html).toContain("<summary>摘要</summary>");
    expect(html).toContain('<div align="center">居中</div>');
    expect(html).toContain('data-raw-html-kind="comment"');
    expect(html).toContain('data-type="raw-html-inline"');
    expect(html).toContain("<kbd>Ctrl</kbd>");
    expect(html).toContain("<sub>2</sub>");
    expect(html).toContain("<sup>2</sup>");
  });

  it("keeps unsafe HTML source out of the rendered DOM", () => {
    const md = [
      "<script>window.__xss = true</script>",
      "",
      '<div onclick="window.__xss = true">安全展示</div>',
      "",
      '<img src="x.png" alt="x" onerror="window.__xss = true" />',
    ].join("\n");
    const html = markdownToHtml(md);

    expect(html).not.toContain("<script");
    expect(html).not.toContain("onclick");
    expect(html).not.toContain("onerror");
    expect(html).not.toContain("window.__xss");
    expect(html).toContain('data-raw-html-kind="hidden"');
    expect(html).toContain("安全展示");
  });

  it("preserves unsafe HTML source verbatim when serialized back", () => {
    const md = [
      "<script>window.__xss = true</script>",
      "",
      '<div onclick="window.__xss = true">安全展示</div>',
      "",
      '<img src="x.png" alt="x" onerror="window.__xss = true" />',
    ].join("\n");
    const restored = tiptapJsonToMarkdown({
      type: "doc",
      content: [
        {
          type: "rawHtmlBlock",
          attrs: { source: "<script>window.__xss = true</script>", kind: "hidden" },
        },
        {
          type: "rawHtmlBlock",
          attrs: {
            source: '<div onclick="window.__xss = true">安全展示</div>',
            kind: "renderable",
          },
        },
        {
          type: "image",
          attrs: {
            src: "x.png",
            alt: "x",
            rawSource: '<img src="x.png" alt="x" onerror="window.__xss = true" />',
          },
        },
      ],
    });
    expect(restored).toBe(`${md}\n`);
  });

  it("renders unknown block-level HTML as a read-only monospace fallback", () => {
    const md = '<custom-widget data-x="1">未知块级 HTML</custom-widget>';
    const html = markdownToHtml(md);
    expect(html).toContain('data-raw-html-kind="fallback"');
    expect(html).toContain('<pre class="noteva-raw-html-source">');
    expect(html).toContain("&lt;custom-widget");
  });

  it("distinguishes backslash and two-space hard breaks in parsed HTML", () => {
    expect(markdownToHtml("第一行\\\n第二行")).toContain(
      'data-hard-break-style="backslash"',
    );
    expect(markdownToHtml("第一行  \n第二行")).toContain(
      'data-hard-break-style="spaces"',
    );
  });

  it("serializes hard breaks according to their original style", () => {
    const md = tiptapJsonToMarkdown({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "第一行" },
            { type: "hardBreak", attrs: { style: "backslash" } },
            { type: "text", text: "第二行" },
            { type: "hardBreak", attrs: { style: "spaces" } },
            { type: "text", text: "第三行" },
          ],
        },
      ],
    });
    expect(md).toBe("第一行\\\n第二行  \n第三行\n");
  });

  it("preserves raw HTML source across multi-blank-line blocks", () => {
    const source = "<details>\n<summary>摘要</summary>\n\n\n\n内容\n</details>";
    const md = tiptapJsonToMarkdown({
      type: "doc",
      content: [
        { type: "rawHtmlBlock", attrs: { source, kind: "renderable" } },
      ],
    });
    expect(md).toBe(`${source}\n`);
  });
});

describe("markdownCodec footnotes", () => {
  it("numbers references by first occurrence and renders definition content", () => {
    const md = [
      "正文[^b] 与[^a]，再引[^b]。",
      "",
      "[^a]: 第一行 **粗体**",
      "    续行",
      "",
      "    第二段",
      "",
      "[^b]: 第二个 *脚注*。",
      "",
    ].join("\n");

    const html = markdownToHtml(md);
    expect(html).toContain(
      '<sup data-type="footnote-ref" data-footnote-id="b" data-footnote-number="1">1</sup>',
    );
    expect(html).toContain(
      '<sup data-type="footnote-ref" data-footnote-id="a" data-footnote-number="2">2</sup>',
    );
    expect(html.match(/data-footnote-id="b" data-footnote-number="1"/g)?.length).toBe(2);
    expect(html).toContain('data-footnote-id="a" data-footnote-number="2"');
    expect(html).toContain("<strong>粗体</strong>");
    expect(html).toContain("<em>脚注</em>");
    expect(html).toContain("<p>第二段</p>");
  });

  it("round-trips footnote ids, source and order", () => {
    const json = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "见" },
            { type: "footnoteRef", attrs: { id: "note-a" } },
            { type: "text", text: "与" },
            { type: "footnoteRef", attrs: { id: "1" } },
          ],
        },
        {
          type: "footnoteDef",
          attrs: {
            id: "note-a",
            source: "[^note-a]: 第一行 **粗**\n    续行",
            gapAfter: "\n",
          },
        },
        {
          type: "footnoteDef",
          attrs: {
            id: "1",
            source: "[^1]: 第二条",
            gapAfter: "\n",
          },
        },
      ],
    };
    expect(tiptapJsonToMarkdown(json)).toBe(
      "见[^note-a]与[^1]\n\n[^note-a]: 第一行 **粗**\n    续行\n[^1]: 第二条\n",
    );
  });
});

describe("markdownCodec Obsidian images", () => {
  it("parses pipe widths/heights and writes the original Markdown syntax back", () => {
    const html = markdownToHtml("![alt|300](img.png)");
    expect(html).toContain('alt="alt"');
    expect(html).not.toContain('alt="alt|300"');
    expect(html).toContain('width="300"');
    expect(html).toContain('data-md-syntax="pipe"');
    expect(html).toContain('data-md-src="img.png"');

    expect(
      tiptapJsonToMarkdown({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              {
                type: "image",
                attrs: {
                  alt: "alt",
                  mdSrc: "img.png?lastModify=1",
                  width: "300",
                  height: "200",
                  syntax: "pipe",
                },
              },
            ],
          },
        ],
      }),
    ).toBe("![alt|300x200](img.png?lastModify=1)\n");
  });

  it("parses wiki image embeds while leaving inline note embeds as text", () => {
    const html = markdownToHtml("![[img.png|300]] 与 ![[笔记]]");
    expect(html).toContain('data-md-syntax="wiki"');
    expect(html).toContain('width="300"');
    expect(html).toContain('data-md-src="img.png"');
    expect(html).toContain("![[笔记]]");

    expect(
      tiptapJsonToMarkdown({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              {
                type: "image",
                attrs: {
                  alt: "img.png",
                  mdSrc: "img.png?x=1",
                  width: "300",
                  syntax: "wiki",
                },
              },
            ],
          },
        ],
      }),
    ).toBe("![[img.png?x=1|300]]\n");
  });

  it("parses standalone note embeds as block nodes only", () => {
    const block = markdownToHtml("![[周报]]");
    expect(block).toContain('data-type="note-embed"');
    expect(block).toContain('data-note-embed-target="周报"');

    const inline = markdownToHtml("前 ![[周报]] 后");
    expect(inline).not.toContain('data-type="note-embed"');
    expect(inline).toContain("![[周报]]");

    const image = markdownToHtml("![[图片.png]]");
    expect(image).not.toContain('data-type="note-embed"');
    expect(image).toContain('data-md-syntax="wiki"');
  });

  it("prepends an empty paragraph before embeds inside list and task items", () => {
    const parse = (html: string) =>
      new window.DOMParser().parseFromString(html, "text/html");

    const bullet = parse(markdownToHtml("- ![[周报]]\n"));
    const bulletItem = bullet.querySelector("li");
    expect(bulletItem?.children[0].tagName).toBe("P");
    expect(bulletItem?.children[1].getAttribute("data-type")).toBe(
      "note-embed",
    );

    const task = parse(markdownToHtml("- [ ] ![[周报]]\n"));
    expect(task.querySelector('[data-type="taskList"]')).not.toBeNull();
    const taskItem = task.querySelector('[data-type="taskItem"]');
    expect(taskItem?.getAttribute("data-checked")).toBe("false");
    expect(taskItem?.children[0].tagName).toBe("P");
    expect(taskItem?.children[1].getAttribute("data-type")).toBe(
      "note-embed",
    );

    const checked = parse(markdownToHtml("- [x] ![[周报]]\n"));
    expect(
      checked.querySelector('[data-type="taskItem"]')?.getAttribute(
        "data-checked",
      ),
    ).toBe("true");
  });

  it("treats 4-space and tab indented embeds as code, not cards", () => {
    for (const markdown of ["    ![[周报]]\n", "\t![[周报]]\n"]) {
      const html = markdownToHtml(markdown);
      expect(html).toContain("<pre><code");
      expect(html).not.toContain('data-type="note-embed"');
    }
    expect(markdownToHtml("> ![[周报]]\n")).toContain('data-type="note-embed"');
    expect(markdownToHtml("  ![[周报]]\n")).toContain('data-type="note-embed"');
  });

  it("degrades note embeds to their source text for export", () => {
    const html = markdownToHtml("![[周报]]", undefined, {
      noteEmbedsAsText: true,
    });
    expect(html).toContain("![[周报]]");
    expect(html).not.toContain('data-type="note-embed"');
  });

  it("keeps query/hash in mdSrc while passing the original reference to the resolver", () => {
    const seen: string[] = [];
    const html = markdownToHtml(
      "![a](assets/pic.png?lastModify=1712#frag)",
      {
        resolveImageSrc: (raw) => {
          seen.push(raw);
          return "asset://resolved";
        },
      },
    );
    expect(seen).toEqual(["assets/pic.png?lastModify=1712#frag"]);
    expect(html).toContain(
      'data-md-src="assets/pic.png?lastModify=1712#frag"',
    );
    expect(html).toContain('src="asset://resolved"');
  });

  it("marks legacy absolute and file:// images as local mdSrc references", () => {
    const html = markdownToHtml(
      "![a](C:\\notes\\a.png) ![b](file:///C:/notes/b.png)",
    );
    expect(html).toContain('data-md-src="C:\\notes\\a.png"');
    expect(html).toContain('data-md-src="file:///C:/notes/b.png"');
  });

  it("removes unchecked local src while the editor authorizes asynchronously", () => {
    const html = markdownToHtml("![a](assets/a.png)", {
      resolveImageSrc: () => null,
    });
    expect(html).toContain('data-md-src="assets/a.png"');
    expect(html).not.toMatch(/\ssrc="assets\/a\.png"/);
  });
});
