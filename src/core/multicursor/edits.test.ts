// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  blocksFromStrings,
  findBlockAt,
  planBackspaceRanges,
  planBlockCommandTargets,
  planDeleteRanges,
  planEnterRanges,
  planInsertRanges,
  planSoftBreak,
  planToggleMarkTargets,
  type BlockInfo,
  type MarkRangeState,
  type TextBlock,
  type TextDocument,
} from "./index";

function doc(...texts: string[]): TextDocument {
  return { blocks: blocksFromStrings(texts, 1) };
}

function blocks(...items: TextBlock[]): TextDocument {
  return { blocks: items };
}

function info(
  pos: number,
  type: BlockInfo["type"],
  from = pos + 1,
  to = from + 2,
): BlockInfo {
  return { pos, size: to - from + 2, from, to, type };
}

function mark(
  from: number,
  to: number,
  hasMark: boolean,
): MarkRangeState {
  return { from, to, empty: from === to, hasMark };
}

describe("findBlockAt", () => {
  it("finds the block containing a position, including its boundaries", () => {
    const d = doc("ab", "cd"); // block1 1..3, block2 5..7
    expect(findBlockAt(d, 1)?.index).toBe(0);
    expect(findBlockAt(d, 3)?.index).toBe(0);
    expect(findBlockAt(d, 5)?.index).toBe(1);
    expect(findBlockAt(d, 7)?.index).toBe(1);
    expect(findBlockAt(d, 4)).toBeNull();
  });
});

describe("planInsertRanges", () => {
  it("replaces a single range and reports the caret after the text", () => {
    expect(planInsertRanges([{ from: 2, to: 4 }], "XY")).toEqual({
      edits: [{ from: 2, to: 4, insert: "XY" }],
      carets: [4],
    });
  });

  it("orders edits by document position and adjusts carets for deltas", () => {
    const plan = planInsertRanges(
      [
        { from: 5, to: 7 },
        { from: 1, to: 2 },
      ],
      "XY",
    );
    expect(plan.edits).toEqual([
      { from: 1, to: 2, insert: "XY" },
      { from: 5, to: 7, insert: "XY" },
    ]);
    expect(plan.carets).toEqual([3, 8]);
  });

  it("inserts at empty carets without deleting anything", () => {
    expect(planInsertRanges([{ from: 4, to: 4 }, { from: 1, to: 1 }], "a")).toEqual({
      edits: [
        { from: 1, to: 1, insert: "a" },
        { from: 4, to: 4, insert: "a" },
      ],
      carets: [2, 6],
    });
  });

  it("normalizes reversed input ranges", () => {
    expect(planInsertRanges([{ from: 4, to: 2 }], "Z").edits).toEqual([
      { from: 2, to: 4, insert: "Z" },
    ]);
  });
});

describe("planBackspaceRanges", () => {
  it("deletes a non-empty selection directly", () => {
    expect(planBackspaceRanges(doc("abcdef"), [{ from: 2, to: 4 }])).toEqual([
      { kind: "delete", from: 2, to: 4 },
    ]);
  });

  it("deletes the previous character for an empty caret", () => {
    expect(planBackspaceRanges(doc("abcdef"), [{ from: 4, to: 4 }])).toEqual([
      { kind: "delete", from: 3, to: 4 },
    ]);
  });

  it("deletes a whole surrogate pair", () => {
    // 'a' 1..2, emoji 2..4, 'b' 4..5
    expect(planBackspaceRanges(doc("a😀b"), [{ from: 4, to: 4 }])).toEqual([
      { kind: "delete", from: 2, to: 4 },
    ]);
  });

  it("joins backward at the start of a non-first block", () => {
    const d = doc("ab", "cd"); // block2 starts at 5
    expect(planBackspaceRanges(d, [{ from: 5, to: 5 }])).toEqual([
      { kind: "joinBackward", pos: 5 },
    ]);
  });

  it("joins backward at the start of a code block too", () => {
    const d = blocks(
      { from: 1, text: "code", kind: "code" },
      { from: 8, text: "xy", kind: "text" },
    );
    expect(planBackspaceRanges(d, [{ from: 8, to: 8 }])).toEqual([
      { kind: "joinBackward", pos: 8 },
    ]);
  });

  it("ignores backspace at the document start", () => {
    expect(planBackspaceRanges(doc("abc"), [{ from: 1, to: 1 }])).toEqual([]);
  });

  it("ignores positions outside the document", () => {
    expect(planBackspaceRanges(doc("abc"), [{ from: 99, to: 99 }])).toEqual([]);
    expect(planBackspaceRanges(doc("abc"), [{ from: 0, to: 0 }])).toEqual([]);
  });

  it("returns actions in descending order for multiple ranges", () => {
    expect(
      planBackspaceRanges(doc("abcdef"), [
        { from: 2, to: 3 },
        { from: 5, to: 5 },
      ]),
    ).toEqual([
      { kind: "delete", from: 4, to: 5 },
      { kind: "delete", from: 2, to: 3 },
    ]);
  });

  it("handles a reversed selection", () => {
    expect(planBackspaceRanges(doc("abcdef"), [{ from: 5, to: 2 }])).toEqual([
      { kind: "delete", from: 2, to: 5 },
    ]);
  });
});

describe("planDeleteRanges", () => {
  it("deletes a non-empty selection directly", () => {
    expect(planDeleteRanges(doc("abcdef"), [{ from: 2, to: 4 }])).toEqual([
      { kind: "delete", from: 2, to: 4 },
    ]);
  });

  it("deletes the next character for an empty caret", () => {
    expect(planDeleteRanges(doc("abcdef"), [{ from: 2, to: 2 }])).toEqual([
      { kind: "delete", from: 2, to: 3 },
    ]);
  });

  it("deletes a whole surrogate pair forward", () => {
    // caret before the emoji at 2; emoji occupies 2..4
    expect(planDeleteRanges(doc("a😀b"), [{ from: 2, to: 2 }])).toEqual([
      { kind: "delete", from: 2, to: 4 },
    ]);
  });

  it("joins forward at the end of a non-last block", () => {
    const d = doc("ab", "cd"); // block1 ends at 3
    expect(planDeleteRanges(d, [{ from: 3, to: 3 }])).toEqual([
      { kind: "joinForward", pos: 3 },
    ]);
  });

  it("ignores forward delete at the document end", () => {
    expect(planDeleteRanges(doc("abc"), [{ from: 4, to: 4 }])).toEqual([]);
  });

  it("returns actions in descending order for multiple ranges", () => {
    expect(
      planDeleteRanges(doc("abcdef"), [
        { from: 3, to: 3 },
        { from: 1, to: 2 },
      ]),
    ).toEqual([
      { kind: "delete", from: 3, to: 4 },
      { kind: "delete", from: 1, to: 2 },
    ]);
  });
});

describe("planEnterRanges", () => {
  it("splits a text block at the range", () => {
    expect(planEnterRanges(doc("hello"), [{ from: 3, to: 3 }])).toEqual([
      { kind: "split", from: 3, to: 3, blockIndex: 0 },
    ]);
  });

  it("splits a text block with a non-empty selection", () => {
    expect(planEnterRanges(doc("hello"), [{ from: 2, to: 5 }])).toEqual([
      { kind: "split", from: 2, to: 5, blockIndex: 0 },
    ]);
  });

  it("inserts a newline inside a code block", () => {
    const d = blocks({ from: 2, text: "code", kind: "code" });
    expect(planEnterRanges(d, [{ from: 4, to: 4 }])).toEqual([
      { kind: "insertText", from: 4, to: 4, text: "\n" },
    ]);
  });

  it("skips table and atomic blocks", () => {
    const d = blocks(
      { from: 1, text: "cell", kind: "table" },
      { from: 10, text: "img", kind: "atomic" },
    );
    expect(
      planEnterRanges(d, [
        { from: 2, to: 2 },
        { from: 11, to: 11 },
      ]),
    ).toEqual([
      { kind: "skip", from: 11, to: 11 },
      { kind: "skip", from: 2, to: 2 },
    ]);
  });

  it("skips ranges outside any block", () => {
    const d = doc("ab", "cd"); // gap at 4
    expect(planEnterRanges(d, [{ from: 4, to: 4 }])).toEqual([
      { kind: "skip", from: 4, to: 4 },
    ]);
  });

  it("orders actions from the end of the document backwards", () => {
    expect(
      planEnterRanges(doc("abcdef"), [
        { from: 1, to: 1 },
        { from: 4, to: 4 },
      ]),
    ).toEqual([
      { kind: "split", from: 4, to: 4, blockIndex: 0 },
      { kind: "split", from: 1, to: 1, blockIndex: 0 },
    ]);
  });
});

describe("planSoftBreak", () => {
  it("inserts a newline into every range and returns final carets", () => {
    expect(planSoftBreak([{ from: 2, to: 2 }, { from: 5, to: 6 }])).toEqual({
      edits: [
        { from: 2, to: 2, insert: "\n" },
        { from: 5, to: 6, insert: "\n" },
      ],
      carets: [3, 7],
    });
  });
});

describe("planToggleMarkTargets", () => {
  it("removes the mark from all non-empty ranges when every one has it", () => {
    expect(
      planToggleMarkTargets([mark(1, 3, true), mark(5, 7, true)]),
    ).toEqual({
      mode: "remove",
      targets: [
        { from: 1, to: 3 },
        { from: 5, to: 7 },
      ],
    });
  });

  it("adds the mark only to ranges lacking it when mixed", () => {
    expect(
      planToggleMarkTargets([mark(1, 3, true), mark(5, 7, false)]),
    ).toEqual({ mode: "add", targets: [{ from: 5, to: 7 }] });
  });

  it("excludes empty carets from both directions", () => {
    expect(
      planToggleMarkTargets([mark(2, 2, true), mark(1, 3, false)]),
    ).toEqual({ mode: "add", targets: [{ from: 1, to: 3 }] });
    expect(
      planToggleMarkTargets([mark(2, 2, false), mark(1, 3, true)]),
    ).toEqual({ mode: "remove", targets: [{ from: 1, to: 3 }] });
  });

  it("is a no-op when all ranges are empty", () => {
    expect(
      planToggleMarkTargets([mark(2, 2, true), mark(6, 6, false)]),
    ).toEqual({ mode: "noop", targets: [] });
  });

  it("is a no-op for no ranges", () => {
    expect(planToggleMarkTargets([])).toEqual({ mode: "noop", targets: [] });
  });
});

describe("planBlockCommandTargets", () => {
  const paragraph = info(0, "paragraph", 1, 10);
  const heading = info(12, "heading", 13, 20);
  const table = info(22, "table", 23, 30);
  const quote = info(32, "blockquote", 33, 40);
  const code = info(42, "codeBlock", 43, 50);

  it("deduplicates blocks covered by multiple ranges", () => {
    const out = planBlockCommandTargets(
      [paragraph, heading],
      [
        { from: 2, to: 3 },
        { from: 8, to: 14 },
      ],
      "heading2",
    );
    expect(out.targets).toEqual([paragraph, heading]);
    expect(out.unsupported).toEqual([]);
    expect(out.allUnsupported).toBe(false);
  });

  it("skips tables while keeping supported targets", () => {
    const out = planBlockCommandTargets(
      [paragraph, table],
      [{ from: 1, to: 30 }],
      "paragraph",
    );
    expect(out.targets).toEqual([paragraph]);
    expect(out.unsupported).toEqual([table]);
    expect(out.allUnsupported).toBe(false);
  });

  it("marks a view as all-unsupported when only a table is covered", () => {
    const out = planBlockCommandTargets([table], [{ from: 23, to: 24 }], "heading1");
    expect(out.targets).toEqual([]);
    expect(out.unsupported).toEqual([table]);
    expect(out.allUnsupported).toBe(true);
  });

  it("skips code blocks for support commands", () => {
    const out = planBlockCommandTargets([code], [{ from: 43, to: 44 }], "paragraph");
    expect(out.targets).toEqual([]);
    expect(out.allUnsupported).toBe(true);
  });

  it("rejects turning a blockquote into a code block", () => {
    const out = planBlockCommandTargets(
      [quote, paragraph],
      [{ from: 33, to: 36 }],
      "codeBlock",
    );
    expect(out.targets).toEqual([]);
    expect(out.unsupported).toEqual([quote]);
    expect(out.allUnsupported).toBe(true);
  });

  it("allows turning a blockquote into a paragraph or heading", () => {
    const out = planBlockCommandTargets([quote], [{ from: 33, to: 36 }], "paragraph");
    expect(out.targets).toEqual([quote]);
    expect(out.allUnsupported).toBe(false);
  });

  it("does not treat a range outside every block as unsupported", () => {
    const out = planBlockCommandTargets([paragraph], [{ from: 11, to: 11 }], "paragraph");
    expect(out.targets).toEqual([]);
    expect(out.unsupported).toEqual([]);
    expect(out.allUnsupported).toBe(false);
  });

  it("returns an empty plan for no ranges", () => {
    expect(planBlockCommandTargets([paragraph], [], "heading1")).toEqual({
      targets: [],
      unsupported: [],
      allUnsupported: false,
    });
  });
});
