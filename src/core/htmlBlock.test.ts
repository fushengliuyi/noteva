import { afterEach, describe, expect, it } from "vitest";
import {
  buildHtmlBlockInteractiveDocument,
  buildHtmlBlockPreviewDocument,
  formatHtmlBlockSize,
  HTML_BLOCK_INTERACTIVE_CSP,
  HTML_INTERACTIVE_VIEW_SUPPORTED,
  htmlSourceLoadErrorMessage,
  isHtmlBlockSource,
  isHtmlDocumentSource,
  isPlainTextHtmlSnippet,
  markHtmlBlockSource,
  resetHtmlBlockSession,
} from "./htmlBlock";
import { decodeHtmlSource, encodeHtmlSource } from "./htmlSafety";
import { markdownToHtml, tiptapJsonToMarkdown } from "./markdownCodec";
import { HTML_PREVIEW_CSP } from "./staticHtmlSafety";

const FULL_DOCUMENT = [
  "<!doctype html>",
  '<html lang="zh">',
  "<head><meta charset=\"utf-8\"><title>示例</title></head>",
  "<body><h1>标题</h1><p>正文</p></body>",
  "</html>",
].join("\n");

afterEach(() => {
  resetHtmlBlockSession();
});

describe("htmlBlock recognition", () => {
  it("recognises complete HTML documents only by doctype or html root", () => {
    expect(isHtmlDocumentSource(FULL_DOCUMENT)).toBe(true);
    expect(isHtmlDocumentSource('<html lang="en"><body>x</body></html>')).toBe(
      true,
    );
    expect(isHtmlDocumentSource("  <!DOCTYPE html><html></html>")).toBe(true);
    expect(isHtmlDocumentSource("<div>fragment</div>")).toBe(false);
    expect(isHtmlDocumentSource("<details><summary>x</summary></details>")).toBe(
      false,
    );
    expect(isHtmlDocumentSource("plain text <html>")).toBe(false);
  });

  it("keeps #33 fragments as raw HTML unless marked in this session", () => {
    const fragment = "<details><summary>摘要</summary>内容</details>";
    expect(isHtmlBlockSource(fragment)).toBe(false);
    markHtmlBlockSource(fragment);
    expect(isHtmlBlockSource(fragment)).toBe(true);
    resetHtmlBlockSession();
    expect(isHtmlBlockSource(fragment)).toBe(false);
    expect(isHtmlBlockSource("")).toBe(true);
  });

  it("accepts balanced plain-text HTML and rejects incomplete or non-HTML", () => {
    expect(isPlainTextHtmlSnippet("<div>你好</div>")).toBe(true);
    expect(isPlainTextHtmlSnippet("<div><span>a</span></div>")).toBe(true);
    expect(isPlainTextHtmlSnippet("<script>window.x = 1</script>")).toBe(true);
    expect(isPlainTextHtmlSnippet(FULL_DOCUMENT)).toBe(true);
    expect(isPlainTextHtmlSnippet("<div><br></div>")).toBe(true);

    expect(isPlainTextHtmlSnippet("<div>未闭合")).toBe(false);
    expect(isPlainTextHtmlSnippet('<div class="x"')).toBe(false);
    expect(isPlainTextHtmlSnippet("<div><span>x</span>")).toBe(false);
    expect(isPlainTextHtmlSnippet("<div>a</div><span>")).toBe(false);
    expect(isPlainTextHtmlSnippet("<br>")).toBe(false);
    expect(isPlainTextHtmlSnippet("<!-- 注释 -->")).toBe(false);
    expect(isPlainTextHtmlSnippet("<https://example.com>")).toBe(false);
    expect(isPlainTextHtmlSnippet("a < b > c")).toBe(false);
    expect(isPlainTextHtmlSnippet("普通文本")).toBe(false);
    expect(isPlainTextHtmlSnippet("![[周报]]")).toBe(false);
    expect(isPlainTextHtmlSnippet("```html\n<div>x</div>\n```")).toBe(false);
  });

  it("formats source sizes from UTF-8 bytes", () => {
    expect(formatHtmlBlockSize("<p>a</p>")).toBe("8 B");
    expect(formatHtmlBlockSize("a".repeat(2048))).toBe("2.0 KB");
  });

  it("maps Rust HTML load errors to clear messages", () => {
    expect(
      htmlSourceLoadErrorMessage({ code: "HTML_SOURCE_TOO_LARGE" }),
    ).toContain("512 KiB");
    expect(
      htmlSourceLoadErrorMessage({ code: "PATH_OUTSIDE_WORKSPACE" }),
    ).toContain("未授权");
    expect(htmlSourceLoadErrorMessage({ code: "INVALID_PATH" })).toContain(
      ".html",
    );
    expect(htmlSourceLoadErrorMessage(new Error("boom"))).toContain("boom");
  });
});

describe("htmlBlock Markdown round trip", () => {
  it("captures a full HTML document as one raw block and round-trips verbatim", () => {
    const html = markdownToHtml(FULL_DOCUMENT);
    expect(html).toContain('data-type="raw-html-block"');
    expect(html).toContain(`data-raw-html-source="${encodeHtmlSource(FULL_DOCUMENT)}"`);
    const sourceMatch = /data-raw-html-source="([0-9a-f]+)"/i.exec(html);
    expect(sourceMatch).not.toBeNull();
    expect(decodeHtmlSource(sourceMatch![1])).toBe(FULL_DOCUMENT);

    const serialized = tiptapJsonToMarkdown({
      type: "doc",
      content: [
        { type: "rawHtmlBlock", attrs: { source: FULL_DOCUMENT, kind: "fallback" } },
      ],
    });
    expect(serialized).toBe(`${FULL_DOCUMENT}\n`);
  });

  it("omits empty HTML blocks from Markdown so placeholders are never persisted", () => {
    const md = tiptapJsonToMarkdown({
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "前" }] },
        { type: "rawHtmlBlock", attrs: { source: "", kind: "fallback" } },
        { type: "paragraph", content: [{ type: "text", text: "后" }] },
      ],
    });
    expect(md).toBe("前\n\n后\n");
    expect(md).not.toContain("raw-html");
  });

  it("keeps ordinary Markdown without HTML blocks byte-identical", () => {
    const md = "# 标题\n\n普通段落，含 **粗体** 与 `code`。\n\n- 列表\n";
    const serialized = tiptapJsonToMarkdown({
      type: "doc",
      content: [
        { type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: "标题" }] },
        {
          type: "paragraph",
          content: [
            { type: "text", text: "普通段落，含 " },
            { type: "text", text: "粗体", marks: [{ type: "bold" }] },
            { type: "text", text: " 与 " },
            { type: "text", text: "code", marks: [{ type: "code" }] },
            { type: "text", text: "。" },
          ],
        },
        {
          type: "bulletList",
          content: [
            {
              type: "listItem",
              content: [
                { type: "paragraph", content: [{ type: "text", text: "列表" }] },
              ],
            },
          ],
        },
      ],
    });
    expect(serialized).toBe(md);
  });
});

describe("htmlBlock complete-document boundaries (fix round)", () => {
  const parseRawSources = (md: string): string[] =>
    Array.from(
      md.matchAll(
        /data-type="raw-html-block" data-raw-html-source="([0-9a-f]+)"/g,
      ),
    ).map((match) => decodeHtmlSource(match[1]));

  const serializeSingle = (source: string): string =>
    tiptapJsonToMarkdown({
      type: "doc",
      content: [
        { type: "rawHtmlBlock", attrs: { source, kind: "fallback" } },
      ],
    });

  const rawTextBoundaryDocuments = [
    [
      "script containing </html>",
      '<!doctype html>\n<html>\n<body>\n<script>const s = "</html>";</script>\n<p>after</p>\n</body>\n</html>',
    ],
    [
      "script containing <html>",
      '<!doctype html>\n<html>\n<body>\n<script>const s = "<html>";</script>\n<p>after</p>\n</body>\n</html>',
    ],
    [
      "script containing an unclosed comment opener",
      '<!doctype html>\n<html>\n<body>\n<script>const s = "<!--";</script>\n<p>after</p>\n</body>\n</html>',
    ],
    [
      "style containing </html>",
      '<!doctype html>\n<html>\n<head><style>.x::after{content:"</html>"}</style></head>\n<body><p>x</p></body>\n</html>',
    ],
    [
      "quoted attribute containing </html>",
      '<!doctype html>\n<html>\n<body>\n<div title="</html> ">x</div>\n<p>after</p>\n</body>\n</html>',
    ],
    [
      "quoted attribute containing <html>",
      '<!doctype html>\n<html>\n<body>\n<div data-x="<html>">x</div>\n<p>after</p>\n</body>\n</html>',
    ],
    [
      "textarea and title containing </html>",
      '<!doctype html>\n<html>\n<head><title></html></title></head>\n<body><textarea></html></textarea></body>\n</html>',
    ],
  ] as const;

  for (const [name, source] of rawTextBoundaryDocuments) {
    it(`captures the whole document when ${name}`, () => {
      const md = `${source}\n`;
      expect(isPlainTextHtmlSnippet(source)).toBe(true);
      expect(parseRawSources(markdownToHtml(md))).toEqual([source]);
      const serialized = serializeSingle(source);
      expect(serialized).toBe(md);
      expect(parseRawSources(markdownToHtml(serialized))).toEqual([source]);
    });
  }

  it("keeps ordinary scripts and comments with html markers inside one block", () => {
    const scriptDoc =
      '<!doctype html>\n<html>\n<body>\n<script>console.log("ok")</script>\n<p>after</p>\n</body>\n</html>';
    const commentDoc =
      '<!doctype html>\n<html>\n<body>\n<!-- <html> and </html> -->\n<p>after</p>\n</body>\n</html>';
    for (const source of [scriptDoc, commentDoc]) {
      expect(parseRawSources(markdownToHtml(`${source}\n`))).toEqual([source]);
    }
  });

  const rawTextAttributeCloseDocuments = [
    [
      "</script foo>",
      '<!doctype html>\n<html>\n<body>\n<script>var x = 1;</script foo>\n<p>after</p>\n</body>\n</html>',
    ],
    [
      '</script foo="bar">',
      '<!doctype html>\n<html>\n<body>\n<script>var x = 1;</script foo="bar">\n<p>after</p>\n</body>\n</html>',
    ],
    [
      '</script foo=">">',
      '<!doctype html>\n<html>\n<body>\n<script>var x = 1;</script foo=">">\n<p>after</p>\n</body>\n</html>',
    ],
    [
      "</script/>",
      '<!doctype html>\n<html>\n<body>\n<script>var x = 1;</script/>\n<p>after</p>\n</body>\n</html>',
    ],
    [
      "</style data-x>",
      '<!doctype html>\n<html>\n<head><style>.x{color:red}</style data-x></head>\n<body><p>x</p></body>\n</html>',
    ],
    [
      "uppercase </TEXTAREA data-x>",
      '<!doctype html>\n<html>\n<body>\n<TEXTAREA>hi</TEXTAREA data-x>\n<p>after</p>\n</body>\n</html>',
    ],
  ] as const;

  for (const [name, source] of rawTextAttributeCloseDocuments) {
    it(`recognizes raw-text closing tags with attributes or slash: ${name}`, () => {
      const md = `${source}\n`;
      expect(isPlainTextHtmlSnippet(source)).toBe(true);
      expect(parseRawSources(markdownToHtml(md))).toEqual([source]);
      const serialized = serializeSingle(source);
      expect(serialized).toBe(md);
      expect(parseRawSources(markdownToHtml(serialized))).toEqual([source]);

      const withTail = `${md}\nAfter paragraph.\n`;
      const html = markdownToHtml(withTail);
      expect(parseRawSources(html)).toEqual([source]);
      expect(html).toContain("After paragraph.");
    });
  }

  it("keeps whitespace and uppercase raw-text closing tags working", () => {
    const source =
      '<!doctype html>\n<html>\n<head><SCRIPT>var x = 1;</SCRIPT ></head>\n<body><style>.x{}</style   ><p>after</p></body>\n</html>';
    expect(isPlainTextHtmlSnippet(source)).toBe(true);
    expect(parseRawSources(markdownToHtml(`${source}\n`))).toEqual([source]);
    expect(parseRawSources(markdownToHtml(`${source}\n\nAfter.\n`))).toEqual([
      source,
    ]);
  });

  it("captures the full P2-3 reproduction document and keeps the tail paragraph", () => {
    const source =
      '<!doctype html>\n<html>\n<body>\n<script>var x = 1;</script foo>\n<p>after</p>\n</body>\n</html>';
    const md = `${source}\n\nAfter paragraph.\n`;
    expect(isPlainTextHtmlSnippet(source)).toBe(true);
    const html = markdownToHtml(md);
    expect(parseRawSources(html)).toEqual([source]);
    expect(html).toContain("After paragraph.");
    expect(parseRawSources(html)[0]).not.toContain("After paragraph.");
  });

  it("captures a doctype document that omits the <html> tag", () => {
    const source = "<!doctype html>\n<title>Hi</title>\n<p>Hello</p>";
    expect(isPlainTextHtmlSnippet(source)).toBe(true);
    const md = `${source}\n`;
    expect(parseRawSources(markdownToHtml(md))).toEqual([source]);
    const serialized = serializeSingle(source);
    expect(serialized).toBe(md);
    expect(parseRawSources(markdownToHtml(serialized))).toEqual([source]);
  });

  it("stops an omitted-<html> doctype document at the blank line or closing tag", () => {
    const source = "<!doctype html>\n<title>Hi</title>\n<p>Hello</p>";
    const withTail = `${source}\n\n后续段落\n`;
    const html = markdownToHtml(withTail);
    expect(parseRawSources(html)).toEqual([source]);
    expect(html).toContain("后续段落");

    const closed = "<!doctype html>\n<title>Hi</title>\n</html>";
    expect(parseRawSources(markdownToHtml(`${closed}\n`))).toEqual([closed]);

    const withScript =
      '<!doctype html>\n<title>Hi</title>\n<script>const x = "</html>";</script>\n<p>ok</p>';
    expect(parseRawSources(markdownToHtml(`${withScript}\n`))).toEqual([
      withScript,
    ]);
  });

  const nestedSource = [
    "<!doctype html>",
    "<html>",
    "<body><p>x</p></body>",
    "</html>",
  ].join("\n");

  it("prefixes every line of a multi-line HTML block inside a blockquote", () => {
    const md = tiptapJsonToMarkdown({
      type: "doc",
      content: [
        {
          type: "blockquote",
          content: [
            {
              type: "rawHtmlBlock",
              attrs: { source: nestedSource, kind: "fallback" },
            },
          ],
        },
      ],
    });
    expect(md).toBe(
      "> <!doctype html>\n> <html>\n> <body><p>x</p></body>\n> </html>\n",
    );
    const parsed = parseRawSources(markdownToHtml(md));
    expect(parsed).toEqual([nestedSource]);
    expect(markdownToHtml(md)).toMatch(
      /<blockquote>[\s\S]*data-type="raw-html-block"/,
    );
  });

  it("indents continuation lines of a multi-line HTML block inside a list item", () => {
    const md = tiptapJsonToMarkdown({
      type: "doc",
      content: [
        {
          type: "bulletList",
          content: [
            {
              type: "listItem",
              content: [
                {
                  type: "rawHtmlBlock",
                  attrs: { source: nestedSource, kind: "fallback" },
                },
              ],
            },
          ],
        },
      ],
    });
    expect(md).toBe(
      "- <!doctype html>\n  <html>\n  <body><p>x</p></body>\n  </html>\n",
    );
    const parsed = parseRawSources(markdownToHtml(md));
    expect(parsed).toEqual([nestedSource]);
    expect(markdownToHtml(md)).toMatch(
      /<li>[\s\S]*data-type="raw-html-block"/,
    );
  });

  it("keeps nested blockquote and list HTML blocks with blank lines intact", () => {
    const spacedSource = [
      "<!doctype html>",
      "<html>",
      "<body>",
      "",
      "",
      "<p>x</p>",
      "</body>",
      "</html>",
    ].join("\n");
    const quote = tiptapJsonToMarkdown({
      type: "doc",
      content: [
        {
          type: "blockquote",
          content: [
            {
              type: "rawHtmlBlock",
              attrs: { source: spacedSource, kind: "fallback" },
            },
          ],
        },
      ],
    });
    expect(quote).toBe(
      spacedSource
        .split("\n")
        .map((line) => (line ? `> ${line}` : ">"))
        .join("\n") + "\n",
    );
    expect(parseRawSources(markdownToHtml(quote))).toEqual([spacedSource]);

    const list = tiptapJsonToMarkdown({
      type: "doc",
      content: [
        {
          type: "bulletList",
          content: [
            {
              type: "listItem",
              content: [
                {
                  type: "rawHtmlBlock",
                  attrs: { source: spacedSource, kind: "fallback" },
                },
              ],
            },
          ],
        },
      ],
    });
    expect(list).toBe(
      "- <!doctype html>\n  <html>\n  <body>\n\n\n  <p>x</p>\n  </body>\n  </html>\n",
    );
    expect(parseRawSources(markdownToHtml(list))).toEqual([spacedSource]);
  });
});

describe("htmlBlock document builders", () => {
  it("builds a static preview with the CSP meta as the first head child", () => {
    const doc = buildHtmlBlockPreviewDocument(
      '<!doctype html><html><head><meta http-equiv="refresh" content="0;url=https://evil"><style>@import url(https://evil/x.css); body{color:red}</style></head><body><script>window.x=1</script><div onclick="window.x=1">安全</div><img src="https://evil/x.png" alt="x"><iframe src="https://evil"></iframe></body></html>',
    );
    expect(doc).not.toBeNull();
    const parsed = new DOMParser().parseFromString(doc!, "text/html");
    const firstHead = parsed.head.firstElementChild;
    expect(firstHead?.tagName).toBe("META");
    expect(firstHead?.getAttribute("http-equiv")).toBe("Content-Security-Policy");
    expect(firstHead?.getAttribute("content")).toBe(HTML_PREVIEW_CSP);
    expect(doc).not.toContain("<script");
    expect(doc).not.toContain("onclick");
    expect(doc).not.toContain("evil");
    expect(doc).not.toContain("<iframe");
    expect(doc).toContain("安全");
  });

  it("returns null for empty or oversized preview source", () => {
    expect(buildHtmlBlockPreviewDocument("")).toBeNull();
    const huge = `<html><body>${"a".repeat(512 * 1024 + 1)}</body></html>`;
    expect(buildHtmlBlockPreviewDocument(huge)).toBeNull();
  });

  it("builds a locked-down interactive document behind the disabled gate", () => {
    expect(HTML_INTERACTIVE_VIEW_SUPPORTED).toBe(false);
    const doc = buildHtmlBlockInteractiveDocument(
      '<!doctype html><html><head><link rel="stylesheet" href="https://evil/a.css"><style>@import url(https://evil/x.css);</style></head><body><script>window.ok=1</script><img src="https://evil/x.png" alt="x"><form action="https://evil/post"><button>提交</button></form><a href="https://evil">链接</a></body></html>',
    );
    expect(doc).not.toBeNull();
    const parsed = new DOMParser().parseFromString(doc!, "text/html");
    const firstHead = parsed.head.firstElementChild;
    expect(firstHead?.tagName).toBe("META");
    expect(firstHead?.getAttribute("content")).toBe(HTML_BLOCK_INTERACTIVE_CSP);
    expect(HTML_BLOCK_INTERACTIVE_CSP).toContain("default-src 'none'");
    expect(HTML_BLOCK_INTERACTIVE_CSP).toContain("connect-src 'none'");
    expect(HTML_BLOCK_INTERACTIVE_CSP).toContain("form-action 'none'");
    expect(doc).toContain("<script>window.ok=1</script>");
    expect(doc).not.toContain("https://evil");
    expect(doc).not.toContain("action=");
    expect(doc).toContain("提交");
  });
});
