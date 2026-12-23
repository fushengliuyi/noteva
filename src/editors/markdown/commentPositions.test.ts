// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { getSchema } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { EditorState } from "@tiptap/pm/state";
import { DecorationSet } from "@tiptap/pm/view";
import type { Node as PMNode } from "@tiptap/pm/model";
import {
  buildCommentDecorationModel,
  commentDecorationsKey,
  CommentDecorations,
  buildCommentDecorations,
} from "./commentDecorations";
import {
  buildAnchorSnapshot,
  buildCommentPositionSnapshot,
  findTopBlockForTextRange,
  pmBlockToAnchor,
  pmDocumentToAnchor,
  pmPosToTextOffset,
  pmRangeToTextRange,
  pmSelectionToAnchor,
  textOffsetToPmPos,
  textRangeToPmRanges,
  topLevelBlockAtPos,
} from "./commentPositions";
import {
  extractBlockAnchor,
  extractSelectionAnchor,
  resolveCommentAnchors,
} from "../../core/commentAnchor";
import type { CommentRecord } from "../../ipc/commands";

const schema = getSchema([
  StarterKit.configure({
    codeBlock: false,
  }),
]);

/** Hi⏎😀! / ## Title / list(Item A / nested(Nested B)) */
function sampleDoc(): PMNode {
  return schema.node("doc", null, [
    schema.node("paragraph", null, [
      schema.text("Hi"),
      schema.node("hardBreak"),
      schema.text("😀!"),
    ]),
    schema.node("heading", { level: 2 }, [schema.text("Title")]),
    schema.node("bulletList", null, [
      schema.node("listItem", null, [
        schema.node("paragraph", null, [schema.text("Item A")]),
        schema.node("bulletList", null, [
          schema.node("listItem", null, [
            schema.node("paragraph", null, [schema.text("Nested B")]),
          ]),
        ]),
      ]),
    ]),
  ]);
}

function record(overrides: Partial<CommentRecord> = {}): CommentRecord {
  return {
    id: "c1",
    docPath: "C:/docs/a.md",
    kind: "selection",
    anchor: extractSelectionAnchor("Hi\n😀!\nTitle", 1, 3)!,
    body: "正文",
    author: "我",
    createdAt: 1,
    updatedAt: 1,
    resolved: false,
    resolvedAt: null,
    parentId: null,
    ...overrides,
  };
}

describe("commentPositions snapshot", () => {
  it("flattens paragraphs, hard breaks, emoji and nested blocks with stable top-level blocks", () => {
    const doc = sampleDoc();
    const snap = buildCommentPositionSnapshot(doc);

    expect(snap.text).toBe("Hi\n😀!\nTitle\nItem A\nNested B");
    expect(snap.blocks.map((block) => [block.type, block.text])).toEqual([
      ["paragraph", "Hi\n😀!"],
      ["heading", "Title"],
      ["bulletList", "Item A\nNested B"],
    ]);

    const [p, heading, list] = snap.topBlocks;
    expect([p.ordinal, heading.ordinal, list.ordinal]).toEqual([0, 1, 2]);
    expect(p.pmFrom).toBe(0);
    expect(p.pmTo).toBe(8);
    expect(heading.pmFrom).toBe(8);
    expect(heading.pmTo).toBe(15);
    expect(list.pmFrom).toBe(15);
    expect(list.pmTo).toBe(doc.content.size);

    // Separators introduced between top-level blocks have no PM text of their own.
    expect(snap.text.slice(p.textTo, heading.textFrom)).toBe("\n");
    expect(snap.text.slice(heading.textTo, list.textFrom)).toBe("\n");
    expect(list.textblocks.map((tb) => list.units.length > 0 && tb.textTo > tb.textFrom)).toBeTruthy();
    expect(list.textblocks).toHaveLength(2);

    // buildAnchorSnapshot matches the plain AnchorSnapshot contract.
    const anchorSnap = buildAnchorSnapshot(doc);
    expect(anchorSnap).toEqual({ text: snap.text, blocks: snap.blocks });
  });

  it("maps PM positions inside a textblock with hard breaks and surrogate pairs", () => {
    const snap = buildCommentPositionSnapshot(sampleDoc());

    expect(pmPosToTextOffset(snap, 1)).toBe(0); // H
    expect(pmPosToTextOffset(snap, 2)).toBe(1); // i
    expect(pmPosToTextOffset(snap, 3)).toBe(2); // hardBreak newline
    expect(pmPosToTextOffset(snap, 4)).toBe(3); // 😀 start
    expect(pmPosToTextOffset(snap, 6)).toBe(5); // !
    expect(pmPosToTextOffset(snap, 7)).toBe(6); // paragraph end

    // Position 8 is the closing token of the first paragraph and maps to its
    // snapshot end; heading content starts at 9 and snapshot offset 7.
    expect(pmPosToTextOffset(snap, 8)).toBe(6);
    expect(pmPosToTextOffset(snap, 9)).toBe(7);
    expect(pmPosToTextOffset(snap, 14)).toBe(12);

    expect(pmPosToTextOffset(snap, 0)).toBe(0);
    expect(pmPosToTextOffset(snap, snap.topBlocks[2].pmTo)).toBe(snap.text.length);
  });

  it("round-trips textblock text offsets through textOffsetToPmPos", () => {
    const snap = buildCommentPositionSnapshot(sampleDoc());
    for (const tb of snap.textblocks) {
      for (let offset = tb.textFrom; offset <= tb.textTo; offset += 1) {
        const pmPos = textOffsetToPmPos(snap, offset);
        expect(pmPos).not.toBeNull();
        expect(pmPosToTextOffset(snap, pmPos as number)).toBe(offset);
      }
    }
  });

  it("maps nested block positions to the flattened text offsets", () => {
    const snap = buildCommentPositionSnapshot(sampleDoc());
    const list = snap.topBlocks[2];
    const nested = list.textblocks[1];
    expect(list.textblocks.map((tb) => tb.textFrom)).toEqual([
      list.textFrom,
      list.textFrom + "Item A\n".length,
    ]);
    const nestedStartPm = nested.pmFrom + 1;
    expect(pmPosToTextOffset(snap, nestedStartPm)).toBe(list.textFrom + "Item A\n".length);
    expect(
      pmPosToTextOffset(snap, nestedStartPm + "Nested".length),
    ).toBe(list.textFrom + "Item A\nNested".length);
  });
});

describe("commentPositions ranges and anchors", () => {
  it("builds selection anchors and block/document anchors from PM positions", () => {
    const doc = sampleDoc();
    const snap = buildCommentPositionSnapshot(doc);

    const range = pmRangeToTextRange(snap, 2, 12)!;
    expect(snap.text.slice(range.from, range.to)).toBe("i\n😀!\nTit");
    expect(pmSelectionToAnchor(doc, 2, 12)?.quote).toBe("i\n😀!\nTit");
    expect(pmSelectionToAnchor(doc, 2, 2)).toBeNull();

    const blockAnchor = pmBlockToAnchor(doc, 2)!;
    expect(blockAnchor.quote).toBe("Item A\nNested B");
    expect(blockAnchor.blockOrdinal).toBe(2);
    expect(blockAnchor.blockType).toBe("bulletList");
    expect(extractBlockAnchor(buildAnchorSnapshot(doc), 2)).toEqual(blockAnchor);

    expect(pmDocumentToAnchor()).toMatchObject({ version: 1, quote: "" });
  });

  it("splits a cross-block selection into per-textblock inline ranges", () => {
    const snap = buildCommentPositionSnapshot(sampleDoc());
    const ranges = textRangeToPmRanges(snap, 1, 10);
    expect(ranges).toEqual([
      { from: 2, to: 7, textblockFrom: 0, textblockTo: 8 },
      { from: 9, to: 12, textblockFrom: 8, textblockTo: 15 },
    ]);

    // A range that only covers a separator yields no decorations.
    expect(textRangeToPmRanges(snap, 6, 7)).toEqual([]);
    expect(textRangeToPmRanges(snap, 10, 10)).toEqual([]);
  });

  it("finds the preferred top-level block for a resolved range", () => {
    const snap = buildCommentPositionSnapshot(sampleDoc());
    expect(findTopBlockForTextRange(snap, 7, 10, 1)?.ordinal).toBe(1);
    expect(findTopBlockForTextRange(snap, 17, 18, undefined)?.ordinal).toBe(2);
    expect(findTopBlockForTextRange(snap, 999, 1000, undefined)?.ordinal).toBe(0);
  });

  it("locates the containing top-level block for a PM position", () => {
    const doc = sampleDoc();
    expect(topLevelBlockAtPos(doc, 1)?.ordinal).toBe(0);
    expect(topLevelBlockAtPos(doc, 9)?.ordinal).toBe(1);
    expect(topLevelBlockAtPos(doc, 17)?.ordinal).toBe(2);
    expect(topLevelBlockAtPos(doc, doc.content.size)?.ordinal).toBe(2);
  });
});

describe("commentDecorations model", () => {
  it("builds split inline marks, block node decorations, document entries and filters resolved/replies/unlocated records", () => {
    const doc = sampleDoc();
    const snap = buildCommentPositionSnapshot(doc);
    const selectionAnchor = extractSelectionAnchor(snap.text, 1, 10)!;
    const blockAnchor = extractBlockAnchor(buildAnchorSnapshot(doc), 1)!;
    const missingAnchor = {
      ...extractSelectionAnchor("not present anywhere", 0, 3)!,
      quote: "missing text",
      prefix: "zzzzzzzzzzzz",
      suffix: "zzzzzzzzzzzz",
      offset: 500,
    };

    const records: CommentRecord[] = [
      record({ id: "sel", anchor: selectionAnchor }),
      record({
        id: "blk",
        kind: "block",
        anchor: blockAnchor,
        body: "",
      }),
      record({
        id: "whole",
        kind: "document",
        anchor: pmDocumentToAnchor(),
        body: "",
      }),
      record({
        id: "reply",
        parentId: "sel",
        anchor: selectionAnchor,
      }),
      record({
        id: "done",
        resolved: true,
        resolvedAt: 9,
        anchor: selectionAnchor,
      }),
      record({ id: "lost", anchor: missingAnchor }),
    ];

    const model = buildCommentDecorationModel(doc, records, "sel");
    expect(model.entries.map((entry) => entry.id)).toEqual([
      "sel",
      "blk",
      "whole",
    ]);
    expect(resolveCommentAnchors(snap, records).get("lost")?.status).toBe(
      "unlocated",
    );

    const selEntry = model.entries[0];
    expect(selEntry.kind).toBe("selection");
    expect(selEntry.label).toBe("i 😀! Tit");
    expect(selEntry.ranges).toHaveLength(2);
    expect(selEntry.blockRange).toBeNull();

    const blockEntry = model.entries[1];
    expect(blockEntry.kind).toBe("block");
    expect(blockEntry.label).toBe("Title");
    expect(blockEntry.blockRange).toEqual({ from: 8, to: 15 });

    const wholeEntry = model.entries[2];
    expect(wholeEntry.kind).toBe("document");
    expect(wholeEntry.label).toBe("整篇文档");
    expect(wholeEntry.ranges).toEqual([]);
    expect(wholeEntry.blockRange).toBeNull();

    const attr = (item: object) =>
      (item as unknown as { type: { attrs: Record<string, string> } }).type
        .attrs;
    const decorations = model.decorations.find();
    expect(decorations).toHaveLength(3);
    const inline = decorations.filter((item) =>
      attr(item).class.includes("noteva-comment-mark"),
    );
    expect(inline.map((item) => [item.from, item.to])).toEqual([
      [2, 7],
      [9, 12],
    ]);
    expect(inline.every((item) => attr(item).class.includes("is-active"))).toBe(true);
    expect(inline.every((item) => attr(item)["data-comment-id"] === "sel")).toBe(true);

    const node = decorations.find((item) =>
      attr(item).class.includes("noteva-comment-block"),
    )!;
    expect(node).toBeDefined();
    expect([node.from, node.to]).toEqual([8, 15]);
    expect(attr(node).class).toContain("noteva-comment-block");
    expect(attr(node)["data-comment-id"]).toBe("blk");
  });

  it("uses quiet fallback labels for empty block comments and exposes buildCommentDecorations", () => {
    const doc = sampleDoc();
    const emptyBlockDoc = schema.node("doc", null, [
      schema.node("paragraph"),
    ]);
    const emptyAnchor = extractBlockAnchor(buildAnchorSnapshot(emptyBlockDoc), 0)!;
    expect(emptyAnchor.quote).toBe("");
    const model = buildCommentDecorationModel(emptyBlockDoc, [
      record({ id: "empty", kind: "block", anchor: emptyAnchor }),
    ]);
    expect(model.entries[0].label).toBe("块评论");

    expect(buildCommentDecorations(doc, [], null).find()).toHaveLength(0);
  });

  it("applies decoration meta without history and maps existing decorations through doc changes", () => {
    const doc = sampleDoc();
    const config = CommentDecorations.config as unknown as {
      addProseMirrorPlugins?: () => unknown[];
    };
    const plugins = (config.addProseMirrorPlugins?.() ?? []) as [];
    let state = EditorState.create({ doc, plugins });
    expect((commentDecorationsKey.getState(state) ?? DecorationSet.empty).find()).toHaveLength(0);

    const anchor = extractSelectionAnchor(buildCommentPositionSnapshot(doc).text, 1, 10)!;
    const model = buildCommentDecorationModel(doc, [record({ anchor })]);
    const metaTr = state.tr.setMeta(commentDecorationsKey, model.decorations).setMeta("addToHistory", false);
    state = state.apply(metaTr);
    expect(commentDecorationsKey.getState(state)?.find()).toHaveLength(2);

    state = state.apply(state.tr.insertText("Z", 1));
    const mapped = commentDecorationsKey.getState(state)?.find() ?? [];
    expect(mapped).toHaveLength(2);
    expect(mapped.every((item) => item.from > 1)).toBe(true);
  });
});
