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
});
