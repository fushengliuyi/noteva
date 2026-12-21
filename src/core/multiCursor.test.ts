import { describe, expect, it } from "vitest";
import {
  assignPastedLines,
  formatSelectionCount,
  planMultiCursorPaste,
  splitSelectionByLine,
} from "./multiCursor";

describe("splitSelectionByLine", () => {
  it("splits a multi-line selection into one caret at the end of every line", () => {
    const doc = "one\ntwo\nthree";
    expect(splitSelectionByLine(doc, [{ from: 0, to: doc.length }])).toEqual([
      3, 7, 13,
    ]);
  });

  it("does not include a line when the selection stops at its first character", () => {
    const doc = "alpha\nbeta\ngamma";
    // 0..11 covers "alpha\nbeta\n", ending at the first character of "gamma".
    expect(splitSelectionByLine(doc, [{ from: 0, to: 11 }])).toEqual([5, 10]);
  });

  it("includes the final line when the selection reaches into it", () => {
    const doc = "one\ntwo\nthree";
    // 1..9 starts inside "one" and covers the "t" of "three".
    expect(splitSelectionByLine(doc, [{ from: 1, to: 9 }])).toEqual([
      3, 7, 13,
    ]);
  });

  it("places a caret at the end of the line for an empty single-cursor range", () => {
    const doc = "hello\nworld";
    expect(splitSelectionByLine(doc, [{ from: 2, to: 2 }])).toEqual([5]);
  });

  it("merges duplicate line ends and returns positions in document order", () => {
    const doc = "one\ntwo\nthree";
    expect(
      splitSelectionByLine(doc, [
        { from: 4, to: doc.length },
        { from: 0, to: 4 },
      ]),
    ).toEqual([3, 7, 13]);
  });

  it("normalizes reversed ranges", () => {
    const doc = "one\ntwo\nthree";
    expect(
      splitSelectionByLine(doc, [{ from: doc.length, to: 0 }]),
    ).toEqual([3, 7, 13]);
  });

  it("understands CRLF line breaks and excludes a line stopped at its start", () => {
    const doc = "a\r\nb\r\nc";
    expect(splitSelectionByLine(doc, [{ from: 0, to: doc.length }])).toEqual([
      1, 4, 7,
    ]);
    expect(splitSelectionByLine(doc, [{ from: 0, to: 3 }])).toEqual([1]);
  });

  it("does not add a caret on a trailing empty line when selecting to the end of the document", () => {
    const doc = "a\nb\n";
    expect(splitSelectionByLine(doc, [{ from: 0, to: doc.length }])).toEqual([
      1, 3,
    ]);
  });

  it("keeps empty inner lines as caret targets", () => {
    const doc = "a\n\nb";
    // Selecting "a\n\n" stops at the first character of "b".
    expect(splitSelectionByLine(doc, [{ from: 0, to: 3 }])).toEqual([1, 2]);
  });

  it("clamps out-of-range positions and tolerates an empty range list", () => {
    expect(splitSelectionByLine("abc", [{ from: 0, to: 99 }])).toEqual([3]);
    expect(splitSelectionByLine("abc", [])).toEqual([]);
  });
});

describe("assignPastedLines", () => {
  it("assigns one line per caret when the counts match", () => {
    expect(assignPastedLines("foo\nbar", 2)).toEqual(["foo", "bar"]);
    expect(assignPastedLines("l1\nl2\nl3", 3)).toEqual(["l1", "l2", "l3"]);
  });

  it("returns null when the line count does not match the caret count", () => {
    expect(assignPastedLines("foo\nbar", 3)).toBeNull();
    expect(assignPastedLines("foo", 2)).toBeNull();
    expect(assignPastedLines("foo\nbar\nbaz", 2)).toBeNull();
  });

  it("forgives a single trailing newline and normalizes CRLF/CR", () => {
    expect(assignPastedLines("foo\nbar\n", 2)).toEqual(["foo", "bar"]);
    expect(assignPastedLines("foo\r\nbar\rbaz", 3)).toEqual([
      "foo",
      "bar",
      "baz",
    ]);
  });

  it("keeps empty lines in the middle of the clipboard", () => {
    expect(assignPastedLines("a\n\nc", 3)).toEqual(["a", "", "c"]);
    expect(assignPastedLines("\n", 2)).toEqual(["", ""]);
  });

  it("does nothing for a single caret, empty text or invalid counts", () => {
    expect(assignPastedLines("foo", 1)).toBeNull();
    expect(assignPastedLines("foo\nbar", 1)).toBeNull();
    expect(assignPastedLines("", 2)).toBeNull();
    expect(assignPastedLines("a\nb", Number.NaN)).toBeNull();
    expect(assignPastedLines("a\nb", Number.POSITIVE_INFINITY)).toBeNull();
  });

  it("floors fractional caret counts", () => {
    expect(assignPastedLines("a\nb", 2.9)).toEqual(["a", "b"]);
  });
});

describe("planMultiCursorPaste", () => {
  it("assigns lines in document order and shifts later carets past earlier insertions", () => {
    // doc: "top\nmid\nbottom" — carets at the start of line 1 and line 2.
    const plan = planMultiCursorPaste(
      [
        { from: 0, to: 0 },
        { from: 4, to: 4 },
      ],
      "X\nLONGER",
    );
    expect(plan).toEqual({
      edits: [
        { from: 0, to: 0, insert: "X" },
        { from: 4, to: 4, insert: "LONGER" },
      ],
      carets: [1, 11],
      mainIndex: 0,
    });
  });

  it("accounts for replacements that shrink the document", () => {
    // Replace "top" with "a" and "mid" with "bb".
    const plan = planMultiCursorPaste(
      [
        { from: 0, to: 3 },
        { from: 4, to: 7 },
      ],
      "a\nbb",
    );
    expect(plan).toEqual({
      edits: [
        { from: 0, to: 3, insert: "a" },
        { from: 4, to: 7, insert: "bb" },
      ],
      carets: [1, 4],
      mainIndex: 0,
    });
  });

  it("sorts unsorted ranges by position and maps the main index through the sort", () => {
    const plan = planMultiCursorPaste(
      [
        { from: 4, to: 4 },
        { from: 0, to: 0 },
      ],
      "first\nsecond",
    );
    expect(plan?.edits).toEqual([
      { from: 0, to: 0, insert: "first" },
      { from: 4, to: 4, insert: "second" },
    ]);
    expect(plan?.carets).toEqual([5, 15]);
    // Input main index 0 pointed at the caret at position 4, now second.
    expect(plan?.mainIndex).toBe(1);
  });

  it("returns null for mismatched line counts or fewer than two ranges", () => {
    expect(
      planMultiCursorPaste(
        [
          { from: 0, to: 0 },
          { from: 4, to: 4 },
        ],
        "one\ntwo\nthree",
      ),
    ).toBeNull();
    expect(planMultiCursorPaste([{ from: 0, to: 0 }], "one")).toBeNull();
    expect(
      planMultiCursorPaste(
        [
          { from: 0, to: 0 },
          { from: 4, to: 4 },
        ],
        "",
      ),
    ).toBeNull();
  });
});

describe("formatSelectionCount", () => {
  it("announces only genuine multi-cursor states", () => {
    expect(formatSelectionCount(0)).toBe("");
    expect(formatSelectionCount(1)).toBe("");
    expect(formatSelectionCount(-3)).toBe("");
    expect(formatSelectionCount(Number.NaN)).toBe("");
  });

  it("formats two or more ranges", () => {
    expect(formatSelectionCount(2)).toBe("多光标：2 个选区");
    expect(formatSelectionCount(10)).toBe("多光标：10 个选区");
    expect(formatSelectionCount(3.8)).toBe("多光标：3 个选区");
  });
});
