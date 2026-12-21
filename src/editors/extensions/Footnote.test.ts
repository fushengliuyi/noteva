import { describe, expect, it } from "vitest";
import { getSchema } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import type { Node as PMNode } from "@tiptap/pm/model";
import { FootnoteDef, FootnoteRef, footnoteInfoFor } from "./Footnote";

const schema = getSchema([
  StarterKit.configure({
    heading: false,
    blockquote: false,
    codeBlock: false,
    bulletList: false,
    orderedList: false,
    listItem: false,
    horizontalRule: false,
    hardBreak: false,
  }),
  FootnoteDef,
  FootnoteRef,
]);

const ref = (id: string): PMNode =>
  schema.nodes.footnoteRef.create({ id });
const def = (id: string): PMNode =>
  schema.nodes.footnoteDef.create({ id });
const para = (...content: PMNode[]): PMNode =>
  schema.nodes.paragraph.create(null, content);

describe("footnoteInfoFor", () => {
  it("numbers by first reference, collects positions and caches per document", () => {
    const doc = schema.node("doc", null, [
      para(ref("b"), ref("a"), ref("b")),
      para(ref("missing")),
      def("a"),
      def("b"),
      def("unused"),
    ]);
    const info = footnoteInfoFor(doc);

    expect(info.numbers.get("b")).toBe(1);
    expect(info.numbers.get("a")).toBe(2);
    expect(info.numbers.get("missing")).toBe(3);
    expect(info.numbers.get("unused")).toBe(4);
    expect(info.numbers.has("absent")).toBe(false);

    for (const [id, typeName] of [
      ["b", "footnoteRef"],
      ["a", "footnoteRef"],
      ["missing", "footnoteRef"],
    ] as const) {
      const pos = info.firstRefPos.get(id);
      expect(pos).toBeTypeOf("number");
      expect(doc.nodeAt(pos!)?.type.name).toBe(typeName);
      expect(doc.nodeAt(pos!)?.attrs.id).toBe(id);
    }
    for (const id of ["a", "b", "unused"]) {
      const pos = info.defPos.get(id);
      expect(pos).toBeTypeOf("number");
      expect(doc.nodeAt(pos!)?.type.name).toBe("footnoteDef");
      expect(doc.nodeAt(pos!)?.attrs.id).toBe(id);
    }
    expect(info.defPos.has("missing")).toBe(false);

    // Same document returns the cached result; a new document is recomputed.
    expect(footnoteInfoFor(doc)).toBe(info);
    const other = schema.node("doc", null, [para(ref("x")), def("x")]);
    const otherInfo = footnoteInfoFor(other);
    expect(otherInfo).not.toBe(info);
    expect(otherInfo.numbers.get("x")).toBe(1);
  });
});
