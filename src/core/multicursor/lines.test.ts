// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  blocksFromStrings,
  collectLogicalLines,
  lineEndAt,
  logicalLineAt,
  splitLinesToCarets,
  type TextBlock,
  type TextDocument,
} from "./index";

function doc(...texts: string[]): TextDocument {
  return { blocks: blocksFromStrings(texts, 1) };
}

describe("collectLogicalLines", () => {
  it("treats a paragraph as one line", () => {
    const lines = collectLogicalLines(doc("hello world"));
    expect(lines).toEqual([
      { blockIndex: 0, from: 1, to: 12, kind: "text" },
    ]);
  });

  it("splits a textblock on inline hard breaks", () => {
    const lines = collectLogicalLines(doc("ab\ncd\nef"));
    expect(lines.map((l) => [l.from, l.to])).toEqual([
      [1, 3],
      [4, 6],
      [7, 9],
    ]);
  });

  it("splits a code block on newlines", () => {
    const blocks: TextBlock[] = [{ from: 5, text: "a\nbc\nd", kind: "code" }];
    expect(collectLogicalLines({ blocks }).map((l) => [l.from, l.to])).toEqual([
      [5, 6],
      [7, 9],
      [10, 11],
    ]);
  });

  it("does not create an extra line for a trailing newline", () => {
    const blocks: TextBlock[] = [{ from: 5, text: "a\n", kind: "code" }];
    expect(collectLogicalLines({ blocks })).toHaveLength(1);
  });

  it("produces one empty line for an empty block", () => {
    expect(collectLogicalLines(doc(""))).toEqual([
      { blockIndex: 0, from: 1, to: 1, kind: "text" },
    ]);
  });

  it("skips table and atomic blocks", () => {
    const blocks: TextBlock[] = [
      { from: 1, text: "para", kind: "text" },
      { from: 10, text: "cell", kind: "table" },
      { from: 20, text: "x", kind: "atomic" },
    ];
    expect(collectLogicalLines({ blocks })).toHaveLength(1);
  });

  it("maps a line-end position to its line and the next line start", () => {
    const d = doc("ab", "cd");
    const lines = collectLogicalLines(d);
    expect(logicalLineAt(lines, 3)).toEqual(lines[0]);
    expect(logicalLineAt(lines, 5)).toEqual(lines[1]);
  });
});

describe("splitLinesToCarets", () => {
  it("returns line-end carets for a selection spanning multiple lines", () => {
    const d = doc("one\ntwo\nthree");
    // one 1..4, two 5..8, three 9..14
    expect(splitLinesToCarets(d, [{ from: 1, to: 12 }])).toEqual([4, 8, 14]);
  });

  it("excludes a line when the selection stops exactly at its first character", () => {
    const d = doc("ab\ncd");
    // line1 1..3, break at 3, line2 4..6
    expect(splitLinesToCarets(d, [{ from: 1, to: 4 }])).toEqual([3]);
  });

  it("handles a reversed range like a forward range", () => {
    const d = doc("one\ntwo\nthree");
    expect(splitLinesToCarets(d, [{ from: 10, to: 2 }])).toEqual([4, 8, 14]);
  });

  it("spans multiple blocks", () => {
    const d = doc("ab", "cd");
    // block1 line 1..3, block2 line 5..7
    expect(splitLinesToCarets(d, [{ from: 1, to: 7 }])).toEqual([3, 7]);
  });

  it("returns empty for an empty caret", () => {
    const d = doc("hello");
    expect(splitLinesToCarets(d, [{ from: 3, to: 3 }])).toEqual([]);
  });

  it("returns empty for empty input", () => {
    expect(splitLinesToCarets(doc("hello"), [])).toEqual([]);
  });

  it("dedupes line ends shared by multiple ranges", () => {
    const d = doc("one\ntwo");
    expect(
      splitLinesToCarets(d, [
        { from: 1, to: 4 },
        { from: 2, to: 6 },
      ]),
    ).toEqual([4, 8]);
  });

  it("splits code block lines using newline characters", () => {
    const blocks: TextBlock[] = [{ from: 5, text: "aa\nbb", kind: "code" }];
    expect(splitLinesToCarets({ blocks }, [{ from: 5, to: 10 }])).toEqual([7, 10]);
  });

  it("ignores ranges inside tables", () => {
    const blocks: TextBlock[] = [{ from: 10, text: "cell", kind: "table" }];
    expect(splitLinesToCarets({ blocks }, [{ from: 10, to: 14 }])).toEqual([]);
  });

  it("treats a whole single line selection as its end caret", () => {
    const d = doc("hello");
    expect(splitLinesToCarets(d, [{ from: 1, to: 6 }])).toEqual([6]);
  });

  it("returns the line end for lineEndAt and null for an unknown position", () => {
    const d = doc("ab\ncd");
    expect(lineEndAt(d, 2)).toBe(3);
    expect(lineEndAt(d, 4)).toBe(6);
    expect(lineEndAt(d, 100)).toBeNull();
  });
});
