// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { getSchema } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import {
  assignHeadingSlugs,
  headingSlug,
  isSameDocumentAnchorLink,
  normalizeAnchorTarget,
  resolveHeadingAnchor,
  resolveHeadingIndex,
} from "./headingAnchor";

const schema = getSchema([
  StarterKit.configure({
    heading: { levels: [1, 2, 3, 4, 5, 6] },
    codeBlock: false,
    hardBreak: false,
  }),
]);

describe("headingSlug", () => {
  it("lowercases, keeps CJK letters/digits/marks/underscore/hyphen and collapses whitespace", () => {
    expect(headingSlug("  Getting Started  ")).toBe("getting-started");
    expect(headingSlug("安装指南")).toBe("安装指南");
    expect(headingSlug("1.1 环境准备")).toBe("11-环境准备");
    expect(headingSlug("API：概览（v2）")).toBe("api概览v2");
    expect(headingSlug("foo_bar-baz")).toBe("foo_bar-baz");
    expect(headingSlug("A   B\tC")).toBe("a-b-c");
    expect(headingSlug("Hello - World")).toBe("hello---world");
  });

  it("drops punctuation/symbols and returns empty for punctuation-only text", () => {
    expect(headingSlug("！Hello！")).toBe("hello");
    expect(headingSlug("a, b")).toBe("a-b");
    expect(headingSlug("！！！")).toBe("");
    expect(headingSlug("   ")).toBe("");
  });
});

describe("assignHeadingSlugs", () => {
  it("dedupes duplicate bases with -1, -2 and falls back for empty slugs", () => {
    expect(assignHeadingSlugs(["示例", "示例", "示例"])).toEqual([
      "示例",
      "示例-1",
      "示例-2",
    ]);
    expect(assignHeadingSlugs(["标题", "！！！", "！！？"])).toEqual([
      "标题",
      "noteva-sec-2",
      "noteva-sec-3",
    ]);
    // Fallback id also participates in uniqueness.
    expect(assignHeadingSlugs(["noteva-sec-2", "！！！"])).toEqual([
      "noteva-sec-2",
      "noteva-sec-2-1",
    ]);
  });
});

describe("anchor href helpers", () => {
  it("detects non-empty same-document anchor links only", () => {
    expect(isSameDocumentAnchorLink("#标题")).toBe(true);
    expect(isSameDocumentAnchorLink(" #a-b ")).toBe(true);
    expect(isSameDocumentAnchorLink("#")).toBe(false);
    expect(isSameDocumentAnchorLink("#   ")).toBe(false);
    expect(isSameDocumentAnchorLink("./other.md#标题")).toBe(false);
    expect(isSameDocumentAnchorLink("https://example.com#x")).toBe(false);
  });

  it("normalizes and decodes fragments, keeping malformed escapes literal", () => {
    expect(normalizeAnchorTarget("#%E5%AE%89%E8%A3%85")).toBe("安装");
    expect(normalizeAnchorTarget(" # 标题 ")).toBe("标题");
    expect(normalizeAnchorTarget("#%E4%B8")).toBe("%E4%B8");
    expect(normalizeAnchorTarget("#%20%20")).toBeNull();
    expect(normalizeAnchorTarget("#")).toBeNull();
  });
});

describe("resolveHeadingIndex", () => {
  it("matches exact text, case-insensitive text and slugs", () => {
    const headings = ["API：概览（v2）", "Getting Started", "安装指南"];
    expect(resolveHeadingIndex(headings, "#API：概览（v2）")).toBe(0);
    expect(resolveHeadingIndex(headings, "#api：概览（v2）")).toBe(0);
    expect(resolveHeadingIndex(headings, "#api概览v2")).toBe(0);
    expect(resolveHeadingIndex(headings, "#getting-started")).toBe(1);
    expect(resolveHeadingIndex(headings, "#%E5%AE%89%E8%A3%85%E6%8C%87%E5%8D%97")).toBe(2);
  });

  it("resolves duplicate headings by slug suffix", () => {
    const headings = ["示例", "示例"];
    expect(resolveHeadingIndex(headings, "#示例")).toBe(0);
    expect(resolveHeadingIndex(headings, "#示例-1")).toBe(1);
    expect(resolveHeadingIndex(headings, "#示例-2")).toBeNull();
  });

  it("tolerates numbering prefixes on either side", () => {
    expect(resolveHeadingIndex(["1.1 环境准备"], "#环境准备")).toBe(0);
    expect(resolveHeadingIndex(["1.1 环境准备"], "#1.1-环境准备")).toBe(0);
    expect(resolveHeadingIndex(["环境准备"], "#1.1-环境准备")).toBe(0);
    expect(resolveHeadingIndex(["1.1 环境准备"], "#1.1 环境准备")).toBe(0);
    expect(resolveHeadingIndex(["1.1-环境准备"], "#环境准备")).toBe(0);
    expect(resolveHeadingIndex(["2.3.4 API"], "#1.1-API")).toBe(0);
  });

  it("falls back to contains matching in document order", () => {
    expect(resolveHeadingIndex(["前言", "安装指南", "高级安装"], "#安装")).toBe(1);
    expect(resolveHeadingIndex(["前言", "Getting Started"], "#start")).toBe(1);
  });

  it("returns null for empty or unmatched targets", () => {
    expect(resolveHeadingIndex(["标题"], "#")).toBeNull();
    expect(resolveHeadingIndex(["标题"], "#不存在")).toBeNull();
    expect(resolveHeadingIndex([], "#标题")).toBeNull();
  });
});

describe("resolveHeadingAnchor", () => {
  const doc = schema.nodeFromJSON({
    type: "doc",
    content: [
      { type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: "Top" }] },
      {
        type: "blockquote",
        content: [
          { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: " Nested " }] },
          { type: "paragraph", content: [{ type: "text", text: "inside" }] },
        ],
      },
      { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Top" }] },
      { type: "heading", attrs: { level: 3 }, content: [] },
    ],
  });

  it("finds headings at any depth with pos/end/text/occurrence", () => {
    const first = resolveHeadingAnchor(doc, "#Top");
    expect(first).not.toBeNull();
    expect(first!.pos).toBe(0);
    expect(first!.text).toBe("Top");
    expect(first!.occurrence).toBe(0);
    const firstNode = doc.nodeAt(first!.pos)!;
    expect(first!.end).toBe(first!.pos + firstNode.nodeSize);

    const nested = resolveHeadingAnchor(doc, "#nested");
    expect(nested).not.toBeNull();
    expect(nested!.text).toBe("Nested");
    expect(nested!.occurrence).toBe(0);
    expect(doc.nodeAt(nested!.pos)?.type.name).toBe("heading");
    const quoteStart = doc.child(0).nodeSize;
    expect(nested!.pos).toBeGreaterThan(quoteStart);
    expect(nested!.end).toBeLessThan(quoteStart + doc.child(1).nodeSize);
  });

  it("picks the first duplicate heading, skips empty headings and returns null when missing", () => {
    expect(resolveHeadingAnchor(doc, "#Top")!.pos).toBe(0);
    expect(resolveHeadingAnchor(doc, "#Top")!.occurrence).toBe(0);
    expect(resolveHeadingAnchor(doc, "#noteva-sec-4")).toBeNull();
    expect(resolveHeadingAnchor(doc, "#missing")).toBeNull();
    expect(resolveHeadingAnchor(doc, "#")).toBeNull();
  });
});
