// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { getSchema } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { findHeadingTargets } from "./headingTarget";

const schema = getSchema([
  StarterKit.configure({
    heading: { levels: [1, 2, 3, 4, 5, 6] },
    codeBlock: false,
    hardBreak: false,
  }),
]);

describe("findHeadingTargets", () => {
  it("collects headings at any depth in document order with both top-level and nested ranges", () => {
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
        {
          type: "bulletList",
          content: [
            {
              type: "listItem",
              content: [
                { type: "paragraph", content: [{ type: "text", text: "item" }] },
                { type: "heading", attrs: { level: 3 }, content: [{ type: "text", text: "DEEP" }] },
              ],
            },
          ],
        },
        { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Top" }] },
      ],
    });

    const tops = findHeadingTargets(doc, "TOP");
    expect(tops).toHaveLength(2);
    for (const target of tops) {
      const node = doc.nodeAt(target.pos);
      expect(node?.type.name).toBe("heading");
      expect(target.end).toBe(target.pos + node!.nodeSize);
    }
    expect(tops[0].pos).toBe(0);
    expect(tops[1].pos).toBeGreaterThan(tops[0].pos);

    const nested = findHeadingTargets(doc, "nested");
    expect(nested).toHaveLength(1);
    const nestedNode = doc.nodeAt(nested[0].pos);
    expect(nestedNode?.type.name).toBe("heading");
    expect(nestedNode?.textContent).toBe(" Nested ");
    // Range sits inside the blockquote, not at top level.
    const before = doc.child(1);
    const quoteStart = doc.child(0).nodeSize;
    expect(nested[0].pos).toBeGreaterThan(quoteStart);
    expect(nested[0].end).toBeLessThan(quoteStart + before.nodeSize);

    const deep = findHeadingTargets(doc, "deep");
    expect(deep).toHaveLength(1);
    expect(doc.nodeAt(deep[0].pos)?.attrs.level).toBe(3);
    expect(findHeadingTargets(doc, "missing")).toEqual([]);
  });
});
