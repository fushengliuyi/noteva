import { describe, expect, it } from "vitest";
import { getSchema } from "@tiptap/core";
import { DOMParser as PMDOMParser } from "@tiptap/pm/model";
import StarterKit from "@tiptap/starter-kit";
import TaskList from "@tiptap/extension-task-list";
import TaskItem from "@tiptap/extension-task-item";
import Link from "@tiptap/extension-link";
import Highlight from "@tiptap/extension-highlight";
import Table from "@tiptap/extension-table";
import TableRow from "@tiptap/extension-table-row";
import { markdownToHtml, tiptapJsonToMarkdown } from "./markdownCodec";
import { CalloutBlockquote } from "../editors/extensions/Callout";
import { NotevaCodeBlock } from "../editors/extensions/CodeBlockView";
import { mdLowlight } from "../editors/extensions/lowlight";
import { NotevaListItem } from "../editors/extensions/NotevaListItem";
import { MathBlock, MathInline } from "../editors/extensions/MathNode";
import { TocBlock } from "../editors/extensions/TocBlock";
import {
  FootnoteDef,
  FootnoteRef,
  MarkdownImage,
  NoteEmbed,
  NotevaHardBreak,
  NotevaTableCell,
  NotevaTableHeader,
  RawHtmlBlock,
  RawHtmlInline,
} from "../editors/MarkdownEditor";
import goldenMd from "./fixtures/golden.md?raw";
import htmlCompatMd from "./fixtures/htmlCompat.md?raw";
import footnoteImageCompatMd from "./fixtures/footnoteImageCompat.md?raw";
import noteEmbedCompatMd from "./fixtures/noteEmbedCompat.md?raw";

// Same content schema as MarkdownEditor, built without a live view so the
// golden round-trip runs headlessly in jsdom.
const schema = getSchema([
  StarterKit.configure({
    heading: { levels: [1, 2, 3, 4, 5, 6] },
    blockquote: false,
    codeBlock: false,
    listItem: false,
    hardBreak: false,
  }),
  NotevaListItem,
  NotevaHardBreak,
  NotevaCodeBlock.configure({ lowlight: mdLowlight, defaultLanguage: null }),
  CalloutBlockquote,
  TaskList,
  TaskItem.configure({ nested: true }),
  Highlight,
  MarkdownImage.configure({ allowBase64: true }),
  Table.configure({ resizable: true }),
  TableRow,
  NotevaTableHeader,
  NotevaTableCell,
  Link.configure({ openOnClick: false, autolink: true }),
  MathInline,
  MathBlock,
  TocBlock,
  RawHtmlBlock,
  RawHtmlInline,
  NoteEmbed,
  FootnoteDef,
  FootnoteRef,
]);

function htmlToJson(html: string) {
  const doc = new window.DOMParser().parseFromString(
    `<body>${html}</body>`,
    "text/html",
  );
  return PMDOMParser.fromSchema(schema).parse(doc.body).toJSON();
}

function roundTrip(markdown: string): string {
  return tiptapJsonToMarkdown(htmlToJson(markdownToHtml(markdown)));
}

describe("golden full-block round trip", () => {
  it("parses the fixture into the expected rich node types", () => {
    const json = htmlToJson(markdownToHtml(goldenMd));
    const types = new Set<string>();
    const walk = (node: { type?: string; content?: unknown[] }) => {
      if (node.type) types.add(node.type);
      (node.content ?? []).forEach((child) =>
        walk(child as { type?: string; content?: unknown[] }),
      );
    };
    walk(json as { type?: string; content?: unknown[] });
    expect(types.has("mathInline")).toBe(true);
    expect(types.has("mathBlock")).toBe(true);
    expect(types.has("toc")).toBe(true);
    expect(types.has("table")).toBe(true);
    expect(types.has("taskList")).toBe(true);
    expect(types.has("codeBlock")).toBe(true);
    expect(types.has("blockquote")).toBe(true);
    // The `$100 和 $200` currency text stayed literal: it is a text node,
    // and only the two real `$…$` spans in that paragraph became math nodes.
    const paragraph = (json.content ?? []).find(
      (node: { type?: string; content?: { type: string; text?: string }[] }) =>
        (node.content ?? []).some(
          (child) =>
            child.type === "text" && (child.text ?? "").includes("$100 和 $200"),
        ),
    );
    expect(paragraph).toBeDefined();
    const mathNodes = (paragraph?.content ?? []).filter(
      (child: { type: string }) => child.type === "mathInline",
    );
    expect(mathNodes).toHaveLength(2);
    expect(
      mathNodes.map((child: { attrs?: { latex?: string } }) => child.attrs?.latex),
    ).toEqual(["E = mc^2", "a^2 + b^2 = c^2"]);
  });

  it("serializes the fixture back to the identical Markdown", () => {
    expect(roundTrip(goldenMd)).toBe(goldenMd);
  });

  it("is idempotent when serialized a second time", () => {
    const once = roundTrip(goldenMd);
    const twice = roundTrip(once);
    expect(twice).toBe(once);
  });
});

describe("raw HTML and hard-break round trip", () => {
  it("parses raw HTML blocks/inline tags and preserves hard-break styles", () => {
    const json = htmlToJson(markdownToHtml(htmlCompatMd));
    const types = new Set<string>();
    const rawBlocks: string[] = [];
    const hardBreaks: string[] = [];
    const walk = (node: {
      type?: string;
      attrs?: Record<string, unknown>;
      content?: unknown[];
    }) => {
      if (node.type) types.add(node.type);
      if (node.type === "rawHtmlBlock") {
        rawBlocks.push(String(node.attrs?.source ?? ""));
      }
      if (node.type === "hardBreak") {
        hardBreaks.push(String(node.attrs?.style ?? "spaces"));
      }
      (node.content ?? []).forEach((child) =>
        walk(
          child as {
            type?: string;
            attrs?: Record<string, unknown>;
            content?: unknown[];
          },
        ),
      );
    };
    walk(json as { type?: string; attrs?: Record<string, unknown>; content?: unknown[] });

    expect(types.has("rawHtmlBlock")).toBe(true);
    expect(types.has("rawHtmlInline")).toBe(true);
    expect(rawBlocks.some((source) => source.includes("<details>"))).toBe(true);
    expect(rawBlocks.some((source) => source.includes('align="center"'))).toBe(
      true,
    );
    expect(rawBlocks.some((source) => source.startsWith("<!--"))).toBe(true);
    expect(hardBreaks).toContain("backslash");
    expect(hardBreaks).toContain("spaces");
  });

  it("serializes the HTML compatibility fixture byte-for-byte", () => {
    expect(roundTrip(htmlCompatMd)).toBe(htmlCompatMd);
  });

  it("is idempotent on the second serialization", () => {
    const once = roundTrip(htmlCompatMd);
    const twice = roundTrip(once);
    expect(twice).toBe(once);
  });
});

describe("footnotes and Obsidian images round trip", () => {
  it("parses footnote nodes and image width syntax", () => {
    const json = htmlToJson(markdownToHtml(footnoteImageCompatMd));
    const types = new Set<string>();
    const images: Array<Record<string, unknown>> = [];
    const footnoteIds: string[] = [];
    const walk = (node: {
      type?: string;
      attrs?: Record<string, unknown>;
      content?: unknown[];
    }) => {
      if (node.type) types.add(node.type);
      if (node.type === "image") images.push(node.attrs ?? {});
      if (node.type === "footnoteRef") {
        footnoteIds.push(String(node.attrs?.id ?? ""));
      }
      (node.content ?? []).forEach((child) =>
        walk(
          child as {
            type?: string;
            attrs?: Record<string, unknown>;
            content?: unknown[];
          },
        ),
      );
    };
    walk(
      json as {
        type?: string;
        attrs?: Record<string, unknown>;
        content?: unknown[];
      },
    );

    expect(types.has("footnoteRef")).toBe(true);
    expect(types.has("footnoteDef")).toBe(true);
    expect(footnoteIds).toEqual(["note-a", "note-a", "1", "fmt"]);
    expect(
      images.map((attrs) => [
        attrs.alt,
        attrs.width,
        attrs.height,
        attrs.syntax,
        attrs.mdSrc,
      ]),
    ).toEqual([
      ["示意", "300", null, "pipe", "assets/diagram.png"],
      [
        "宽高",
        "320",
        "180",
        "pipe",
        "assets/diagram.png?lastModify=1712#preview",
      ],
      ["wiki.png", null, null, "wiki", "assets/wiki.png"],
      ["wiki.png", "240", null, "wiki", "assets/wiki.png"],
    ]);
  });

  it("serializes the footnote/image fixture byte-for-byte", () => {
    expect(roundTrip(footnoteImageCompatMd)).toBe(footnoteImageCompatMd);
  });

  it("is idempotent on the second serialization", () => {
    const once = roundTrip(footnoteImageCompatMd);
    const twice = roundTrip(once);
    expect(twice).toBe(once);
  });
});

describe("Obsidian note embeds round trip", () => {
  it("parses standalone note embeds and leaves inline/code/image embeds alone", () => {
    const json = htmlToJson(markdownToHtml(noteEmbedCompatMd));
    const types = new Set<string>();
    const embeds: Array<Record<string, unknown>> = [];
    const walk = (node: {
      type?: string;
      attrs?: Record<string, unknown>;
      content?: unknown[];
    }) => {
      if (node.type) types.add(node.type);
      if (node.type === "noteEmbed") embeds.push(node.attrs ?? {});
      (node.content ?? []).forEach((child) =>
        walk(
          child as {
            type?: string;
            attrs?: Record<string, unknown>;
            content?: unknown[];
          },
        ),
      );
    };
    walk(
      json as {
        type?: string;
        attrs?: Record<string, unknown>;
        content?: unknown[];
      },
    );

    expect(types.has("noteEmbed")).toBe(true);
    expect(types.has("image")).toBe(true);
    expect(types.has("codeBlock")).toBe(true);
    expect(embeds.map((attrs) => attrs.source)).toEqual([
      "![[周报]]",
      "![[周报|本周摘要]]",
      "![[周报#本周进展]]",
      "![[周报#本周进展|进展摘要]]",
    ]);
    expect(embeds.map((attrs) => attrs.target)).toEqual([
      "周报",
      "周报",
      "周报",
      "周报",
    ]);
    expect(embeds.map((attrs) => attrs.label)).toEqual([
      null,
      "本周摘要",
      null,
      "进展摘要",
    ]);
    expect(embeds.map((attrs) => attrs.heading)).toEqual([
      null,
      null,
      "本周进展",
      "本周进展",
    ]);
  });

  it("serializes the note-embed fixture byte-for-byte", () => {
    expect(roundTrip(noteEmbedCompatMd)).toBe(noteEmbedCompatMd);
  });

  it("is idempotent on the second serialization", () => {
    const once = roundTrip(noteEmbedCompatMd);
    const twice = roundTrip(once);
    expect(twice).toBe(once);
  });

  it("preserves surrounding spaces on a standalone embed line", () => {
    const markdown = "  ![[周报]]  \n";
    expect(roundTrip(markdown)).toBe(markdown);
  });

  it("round-trips embeds inside list and task items without splitting", () => {
    const cases: Array<{
      markdown: string;
      listType: string;
      itemType: string;
      checked?: boolean;
    }> = [
      {
        markdown: "- ![[周报]]\n",
        listType: "bulletList",
        itemType: "listItem",
      },
      {
        markdown: "1. ![[周报]]\n",
        listType: "orderedList",
        itemType: "listItem",
      },
      {
        markdown: "- [ ] ![[周报]]\n",
        listType: "taskList",
        itemType: "taskItem",
        checked: false,
      },
      {
        markdown: "- [x] ![[周报]]\n",
        listType: "taskList",
        itemType: "taskItem",
        checked: true,
      },
      {
        markdown: "- ![[周报]]\n- second\n",
        listType: "bulletList",
        itemType: "listItem",
      },
    ];
    for (const entry of cases) {
      const json = htmlToJson(markdownToHtml(entry.markdown)) as {
        content?: Array<{
          type?: string;
          content?: Array<{
            type?: string;
            attrs?: Record<string, unknown>;
            content?: Array<{ type?: string }>;
          }>;
        }>;
      };
      expect(json.content?.[0]?.type).toBe(entry.listType);
      const item = json.content?.[0]?.content?.[0];
      expect(item?.type).toBe(entry.itemType);
      if (entry.checked !== undefined) {
        expect(Boolean(item?.attrs?.checked)).toBe(entry.checked);
      }
      expect(item?.content?.[0]?.type).toBe("paragraph");
      expect(item?.content?.[1]?.type).toBe("noteEmbed");
      const once = tiptapJsonToMarkdown(json);
      expect(once).toBe(entry.markdown);
      expect(roundTrip(once)).toBe(once);
    }
  });

  it("round-trips a nested list embed and keeps non-split list forms", () => {
    const nested = "- 外层\n  - ![[周报]]\n";
    const json = htmlToJson(markdownToHtml(nested)) as {
      content?: Array<{
        type?: string;
        content?: Array<{
          type?: string;
          content?: Array<{
            type?: string;
            attrs?: Record<string, unknown>;
            content?: Array<{ type?: string; content?: Array<{ type?: string }> }>;
          }>;
        }>;
      }>;
    };
    expect(json.content?.[0]?.type).toBe("bulletList");
    const outer = json.content?.[0]?.content?.[0];
    expect(outer?.type).toBe("listItem");
    expect(outer?.content?.[0]?.type).toBe("paragraph");
    expect(outer?.content?.[1]?.type).toBe("bulletList");
    const innerItem = outer?.content?.[1]?.content?.[0];
    expect(innerItem?.type).toBe("listItem");
    expect(innerItem?.content?.[0]?.type).toBe("paragraph");
    expect(innerItem?.content?.[1]?.type).toBe("noteEmbed");
    expect(roundTrip(nested)).toBe(nested);

    for (const stable of [
      "- intro\n  ![[周报]]\n",
      "- 项目\n    ![[周报]]\n",
    ]) {
      expect(roundTrip(stable)).toBe(stable);
    }
  });

  it("keeps 4-space/tab indented embeds as code blocks across round trips", () => {
    const collectTypes = (node: {
      type?: string;
      content?: unknown[];
    }): string[] => {
      const types: string[] = [];
      if (node.type) types.push(node.type);
      (node.content ?? []).forEach((child) =>
        types.push(...collectTypes(child as { type?: string; content?: unknown[] })),
      );
      return types;
    };
    for (const markdown of ["    ![[周报]]\n", "\t![[周报]]\n"]) {
      const json = htmlToJson(markdownToHtml(markdown));
      const types = collectTypes(json as { type?: string; content?: unknown[] });
      expect(types).toContain("codeBlock");
      expect(types).not.toContain("noteEmbed");
      const once = tiptapJsonToMarkdown(json);
      expect(collectTypes(htmlToJson(markdownToHtml(once)))).not.toContain(
        "noteEmbed",
      );
    }
    const inList = "- 项目\n      ![[周报]]\n";
    const listTypes = collectTypes(
      htmlToJson(markdownToHtml(inList)) as {
        type?: string;
        content?: unknown[];
      },
    );
    expect(listTypes).not.toContain("noteEmbed");
    // With a separating blank line the continuation is a real indented code
    // block inside the list item.
    const inLooseList = "- 项目\n\n      ![[周报]]\n";
    const looseTypes = collectTypes(
      htmlToJson(markdownToHtml(inLooseList)) as {
        type?: string;
        content?: unknown[];
      },
    );
    expect(looseTypes).toContain("codeBlock");
    expect(looseTypes).not.toContain("noteEmbed");
  });

  it("escapes literal standalone embeds so they stay paragraphs", () => {
    const firstParagraphText = (node: {
      type?: string;
      text?: string;
      content?: unknown[];
    }): string | null => {
      if (node.type === "paragraph") {
        const collect = (child: { type?: string; text?: string; content?: unknown[] }): string => {
          if (child.type === "text") return child.text ?? "";
          return (child.content ?? [])
            .map((c) => collect(c as { type?: string; text?: string; content?: unknown[] }))
            .join("");
        };
        return (node.content ?? [])
          .map((c) => collect(c as { type?: string; text?: string; content?: unknown[] }))
          .join("");
      }
      for (const child of node.content ?? []) {
        const found = firstParagraphText(
          child as { type?: string; text?: string; content?: unknown[] },
        );
        if (found !== null) return found;
      }
      return null;
    };
    const cases: Array<[string, string]> = [
      ["\\![[周报]]\n", "![[周报]]"],
      ["\\![[周报|别名]]\n", "![[周报|别名]]"],
      ["\\![[图片.png]]\n", "![[图片.png]]"],
      ["- \\![[周报]]\n", "![[周报]]"],
    ];
    for (const [markdown, text] of cases) {
      const html = markdownToHtml(markdown);
      expect(html).not.toContain('data-type="note-embed"');
      expect(html).not.toContain('data-md-syntax="wiki"');
      const json = htmlToJson(html) as {
        type?: string;
        text?: string;
        content?: unknown[];
      };
      expect(firstParagraphText(json)).toBe(text);
      expect(roundTrip(markdown)).toBe(markdown);
      const once = roundTrip(markdown);
      expect(roundTrip(once)).toBe(once);
    }
  });
});

describe("raw HTML block full-pipeline boundaries", () => {
  const fullDocs = [
    "<!doctype html>\n<html lang=\"zh\">\n<head>\n<script>const a = \"</html>\";</script>\n<style>/* </html> */ body { color: red; }</style>\n<title>Hi</title>\n</head>\n<body><p data-x=\"<html>\">Hello</p><textarea></html></textarea></body>\n</html>\n",
    "<html>\n<head>\n<script>if (a < b && c > d) { const t = `<html>`; }</script>\n</head>\n<body>\n<svg><path d=\"M0 0\"/></svg>\n</body>\n</html>\n",
    "<!doctype html>\n<title>Hi</title>\n<p>Hello</p>\n",
    "> <!doctype html>\n> <html>\n> <body><p>x</p></body>\n> </html>\n",
    "- lead\n  <!doctype html>\n  <html>\n  <body><p>x</p></body>\n  </html>\n",
    "<!doctype html>\n<html>\n<body>\n<script>var x = 1;</script foo=\">\">\n<p>after</p>\n</body>\n</html>\n",
    "<!doctype html>\n<html>\n<body>\n<script>var x = 1;</script foo>\n<p>after</p>\n</body>\n</html>\n\nAfter paragraph.\n",
  ];

  it("round-trips complete documents through the full TipTap schema", () => {
    for (const markdown of fullDocs) {
      const once = roundTrip(markdown);
      expect(once).toBe(markdown);
      expect(roundTrip(once)).toBe(once);
    }
  });

  it("round-trips code block details, inline code, math and eval-style text byte-for-byte", () => {
    const samples = [
      "```js\nconst a = 1;\n\nconsole.log(a);\n```\n",
      "```text\nplain text\n```\n",
      "```rust\nfn main() {\n    println!(\"hi\");\n}\n```\n",
      "```sql\nSELECT 1;\n```\n",
      "```mermaid\ngraph TD\n  A --> B\n```\n",
      "```\n\n```\n",
      "行内 `a + b` 与 $x^2$ 公式。\n",
      "$$\na^2 + b^2 = c^2\n$$\n",
      "2+3 = 5\n\n3.14*2.5+144^0.5 = 19.85\n",
      "带行号的代码块：\n\n```python\nprint(1)\nprint(2)\n```\n",
    ];
    for (const markdown of samples) {
      const once = roundTrip(markdown);
      expect(once).toBe(markdown);
      expect(roundTrip(once)).toBe(once);
    }
  });

  it("keeps default editor preferences out of the markdown codec result", () => {
    const markdown = "```js\nconst a = 1;\n```\n";
    const json = htmlToJson(markdownToHtml(markdown)) as {
      content?: Array<{ type?: string; attrs?: Record<string, unknown> }>;
    };
    const block = json.content?.[0];
    expect(block?.type).toBe("codeBlock");
    expect(block?.attrs?.language).toBe("js");
    // Line-number/wrap/indent preferences are view-only and never serialize.
    const serialized = tiptapJsonToMarkdown(json);
    expect(serialized).toBe(markdown);
    expect(serialized).not.toContain("lineno");
  });

  it("keeps raw HTML blocks nested in blockquote and list items after the full round trip", () => {
    const quoted = roundTrip(fullDocs[3]);
    const quotedJson = htmlToJson(markdownToHtml(quoted)) as {
      content?: { type?: string; content?: unknown[] }[];
    };
    expect(quotedJson.content?.[0]?.type).toBe("blockquote");
    expect(
      (quotedJson.content?.[0]?.content ?? []).some(
        (node) => (node as { type?: string }).type === "rawHtmlBlock",
      ),
    ).toBe(true);

    const listed = roundTrip(fullDocs[4]);
    const listedJson = htmlToJson(markdownToHtml(listed)) as {
      content?: { type?: string; content?: unknown[] }[];
    };
    const item = listedJson.content?.[0];
    expect(item?.type).toBe("bulletList");
    const walk = (node: {
      type?: string;
      attrs?: Record<string, unknown>;
      content?: unknown[];
    }): string[] =>
      node.type === "rawHtmlBlock"
        ? [String(node.attrs?.source ?? "")]
        : (node.content ?? []).flatMap((child) =>
            walk(child as { type?: string; attrs?: Record<string, unknown>; content?: unknown[] }),
          );
    expect(walk(item as { type?: string; attrs?: Record<string, unknown>; content?: unknown[] })).toEqual([
      "<!doctype html>\n<html>\n<body><p>x</p></body>\n</html>",
    ]);
  });
});
