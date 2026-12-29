// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  assignPastedLines,
  blocksFromStrings,
  layoutCopyText,
  normalizeClipboardText,
  planPasteEdits,
  type TextDocument,
} from "./index";

function doc(...texts: string[]): TextDocument {
  return { blocks: blocksFromStrings(texts, 1) };
}

describe("layoutCopyText", () => {
  it("joins non-empty ranges in document order even when given unsorted", () => {
    // "hello" 1..6, " " 6..7, "world" 7..12
    const d = doc("hello world");
    expect(
      layoutCopyText(d, [
        { from: 7, to: 12 },
        { from: 1, to: 6 },
      ]),
    ).toBe("hello\nworld");
  });

  it("copies the whole logical line for an empty caret", () => {
    const d = doc("hello\nworld\nbye");
    expect(layoutCopyText(d, [{ from: 9, to: 9 }])).toBe("world");
  });

  it("de-duplicates multiple empty carets on the same line", () => {
    const d = doc("hello world");
    expect(
      layoutCopyText(d, [
        { from: 2, to: 2 },
        { from: 6, to: 6 },
      ]),
    ).toBe("hello world");
  });

  it("mixes non-empty ranges and empty caret lines", () => {
    const d = doc("ab\ncd");
    expect(
      layoutCopyText(d, [
        { from: 5, to: 5 },
        { from: 1, to: 3 },
      ]),
    ).toBe("ab\ncd");
  });

  it("joins text across blocks with a newline for a non-empty range", () => {
    const d = doc("ab", "cd"); // block1 1..3, block2 5..7
    expect(layoutCopyText(d, [{ from: 1, to: 7 }])).toBe("ab\ncd");
  });

  it("returns an empty string when no range maps to a line", () => {
    const d = {
      blocks: [{ from: 10, text: "cell", kind: "table" as const }],
    };
    expect(layoutCopyText(d, [{ from: 10, to: 10 }])).toBe("");
  });

  it("handles reversed non-empty ranges", () => {
    const d = doc("abcdef");
    expect(layoutCopyText(d, [{ from: 4, to: 1 }])).toBe("abc");
  });
});

describe("normalizeClipboardText", () => {
  it("normalizes CRLF and bare CR to LF", () => {
    expect(normalizeClipboardText("a\r\nb\rc")).toBe("a\nb\nc");
  });

  it("removes exactly one trailing newline", () => {
    expect(normalizeClipboardText("a\n")).toBe("a");
    expect(normalizeClipboardText("a\n\n")).toBe("a\n");
    expect(normalizeClipboardText("a\r\n")).toBe("a");
  });

  it("turns a lone newline or empty text into an empty string", () => {
    expect(normalizeClipboardText("\n")).toBe("");
    expect(normalizeClipboardText("")).toBe("");
    expect(normalizeClipboardText("\r\n")).toBe("");
  });

  it("keeps internal and leading newlines intact", () => {
    expect(normalizeClipboardText("\na\nb")).toBe("\na\nb");
    expect(normalizeClipboardText("a\nb")).toBe("a\nb");
  });

  it("tolerates non-string input defensively", () => {
    expect(normalizeClipboardText(undefined as unknown as string)).toBe("");
  });
});

describe("planPasteEdits", () => {
  it("distributes one clipboard line per range in document order", () => {
    const plan = planPasteEdits(
      doc("hello"),
      [
        { from: 4, to: 4 },
        { from: 1, to: 1 },
      ],
      "X\nY",
    );
    expect(plan).toEqual({
      kind: "lines",
      edits: [
        { from: 1, to: 1, insert: "X" },
        { from: 4, to: 4, insert: "Y" },
      ],
    });
  });

  it("forgives CRLF and one trailing newline when counting lines", () => {
    const plan = planPasteEdits(
      doc("hello"),
      [
        { from: 1, to: 1 },
        { from: 3, to: 3 },
      ],
      "X\r\nY\r\n",
    );
    expect(plan.kind).toBe("lines");
    expect(plan.edits.map((e) => e.insert)).toEqual(["X", "Y"]);
  });

  it("allows empty clipboard lines as placeholders", () => {
    const plan = planPasteEdits(
      doc("abc"),
      [
        { from: 1, to: 1 },
        { from: 2, to: 2 },
        { from: 3, to: 3 },
      ],
      "X\n\nY",
    );
    expect(plan).toEqual({
      kind: "lines",
      edits: [
        { from: 1, to: 1, insert: "X" },
        { from: 2, to: 2, insert: "" },
        { from: 3, to: 3, insert: "Y" },
      ],
    });
  });

  it("falls back to whole text when the line count does not match", () => {
    const plan = planPasteEdits(
      doc("hello"),
      [
        { from: 1, to: 1 },
        { from: 3, to: 3 },
      ],
      "X\r\nY\r\nZ",
    );
    expect(plan).toEqual({
      kind: "whole",
      edits: [
        { from: 1, to: 1, insert: "X\nY\nZ" },
        { from: 3, to: 3, insert: "X\nY\nZ" },
      ],
    });
  });

  it("pastes a single line into every range as whole text", () => {
    const plan = planPasteEdits(
      doc("hello"),
      [
        { from: 1, to: 2 },
        { from: 4, to: 5 },
      ],
      "only\n",
    );
    expect(plan).toEqual({
      kind: "whole",
      edits: [
        { from: 1, to: 2, insert: "only" },
        { from: 4, to: 5, insert: "only" },
      ],
    });
  });

  it("falls back for empty clipboard text", () => {
    expect(
      planPasteEdits(doc("hello"), [{ from: 1, to: 1 }, { from: 3, to: 3 }], ""),
    ).toEqual({ kind: "fallback", edits: [] });
    expect(
      planPasteEdits(doc("hello"), [{ from: 1, to: 1 }, { from: 3, to: 3 }], "\n"),
    ).toEqual({ kind: "fallback", edits: [] });
  });

  it("falls back when there are no ranges", () => {
    expect(planPasteEdits(doc("hello"), [], "X\nY")).toEqual({
      kind: "fallback",
      edits: [],
    });
  });

  it("uses whole text for a single range even with multiple clipboard lines", () => {
    const plan = planPasteEdits(doc("hello"), [{ from: 2, to: 3 }], "a\nb");
    expect(plan).toEqual({
      kind: "whole",
      edits: [{ from: 2, to: 3, insert: "a\nb" }],
    });
  });

  it("sorts reversed and unsorted ranges before assigning lines", () => {
    const plan = planPasteEdits(
      doc("hello"),
      [
        { from: 5, to: 4 },
        { from: 1, to: 1 },
      ],
      "first\nsecond",
    );
    expect(plan).toEqual({
      kind: "lines",
      edits: [
        { from: 1, to: 1, insert: "first" },
        { from: 4, to: 5, insert: "second" },
      ],
    });
  });
});

describe("assignPastedLines re-export compatibility", () => {
  it("matches the stage-1 contract", () => {
    expect(assignPastedLines("a\r\nb\r\n", 2)).toEqual(["a", "b"]);
    expect(assignPastedLines("a\nb", 2)).toEqual(["a", "b"]);
    expect(assignPastedLines("a\nb", 3)).toBeNull();
    expect(assignPastedLines("a", 1)).toBeNull();
    expect(assignPastedLines("", 2)).toBeNull();
  });
});
