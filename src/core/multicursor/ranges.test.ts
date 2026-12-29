// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  blocksFromStrings,
  collectMatches,
  expandOccurrenceSelection,
  findAllOccurrences,
  nextOccurrence,
  rangeText,
  textBetween,
  wordRangeAt,
  type TextDocument,
} from "./index";

function doc(...texts: string[]): TextDocument {
  return { blocks: blocksFromStrings(texts, 1) };
}

describe("word boundaries", () => {
  it("selects an English word with underscore and digits", () => {
    const d = doc("foo_bar1 baz");
    const range = wordRangeAt(d.blocks, 4);
    expect(range).toEqual({ from: 1, to: 9 });
    expect(rangeText(d, range!)).toBe("foo_bar1");
  });

  it("selects a continuous CJK run", () => {
    const d = doc("你好世界 hello");
    const range = wordRangeAt(d.blocks, 2);
    expect(range).toEqual({ from: 1, to: 5 });
    expect(rangeText(d, range!)).toBe("你好世界");
  });

  it("returns null on punctuation", () => {
    const d = doc("...");
    expect(wordRangeAt(d.blocks, 2)).toBeNull();
  });

  it("selects the word when the caret sits at its end", () => {
    const d = doc("alpha beta");
    expect(wordRangeAt(d.blocks, 6)).toEqual({ from: 1, to: 6 });
  });

  it("expands an empty selection and passes a non-empty selection through", () => {
    const d = doc("one two");
    expect(expandOccurrenceSelection(d, { from: 1, to: 1 })).toEqual({
      from: 1,
      to: 4,
    });
    expect(expandOccurrenceSelection(d, { from: 1, to: 3 })).toEqual({
      from: 1,
      to: 3,
    });
  });

  it("returns null for a caret outside any word", () => {
    const d = doc("...");
    expect(expandOccurrenceSelection(d, { from: 2, to: 2 })).toBeNull();
  });

  it("scans supplementary-plane Unicode letters by code point", () => {
    const d = doc("𠀀a 𠀁");
    // "𠀀a" occupies UTF-16 units 0..3 (from 1 to 4); the caret between the
    // surrogate pair and "a" must still expand to both code points.
    expect(wordRangeAt(d.blocks, 3)).toEqual({ from: 1, to: 4 });
    expect(wordRangeAt(d.blocks, 4)).toEqual({ from: 1, to: 4 });
    expect(wordRangeAt(d.blocks, 1)).toEqual({ from: 1, to: 4 });
    // Mid-pair caret snaps to the pair start without splitting the surrogate.
    expect(wordRangeAt(d.blocks, 2)).toEqual({ from: 1, to: 4 });
    const supplementary = wordRangeAt(d.blocks, 7);
    expect(supplementary).toEqual({ from: 5, to: 7 });
    expect(rangeText(d, supplementary!)).toBe("𠀁");
  });

  it("keeps surrogate-pair and combining-mark boundaries whole", () => {
    const d = doc("𠀀𠀁 a\u0301b");
    // Two adjacent supplementary letters: every caret boundary selects both
    // full code points (length 4 UTF-16 units), never half a surrogate pair.
    for (const local of [0, 1, 2, 3, 4]) {
      expect(wordRangeAt(d.blocks, 1 + local)).toEqual({ from: 1, to: 5 });
    }
    expect(rangeText(d, { from: 1, to: 5 })).toBe("𠀀𠀁");
    // Combining mark is not a word character; selection stops at whole code
    // points and never returns an orphan surrogate boundary.
    const withMark = wordRangeAt(d.blocks, 7);
    expect(withMark).toEqual({ from: 6, to: 7 });
    expect(rangeText(d, withMark!)).toBe("a");
    const afterB = wordRangeAt(d.blocks, 9);
    expect(afterB).toEqual({ from: 8, to: 9 });
    expect(rangeText(d, afterB!)).toBe("b");
  });
});

describe("nextOccurrence", () => {
  it("finds the next same word after the primary", () => {
    const d = doc("foo bar foo baz foo");
    const primary = { from: 1, to: 4 };
    expect(nextOccurrence(d, primary)).toEqual({ from: 9, to: 12 });
  });

  it("wraps to the start when no later match exists", () => {
    const d = doc("foo bar foo");
    const primary = { from: 9, to: 12 };
    expect(nextOccurrence(d, primary)).toEqual({ from: 1, to: 4 });
  });

  it("skips covered occurrences", () => {
    const d = doc("foo foo foo foo");
    const primary = { from: 1, to: 4 };
    const covered = [{ from: 5, to: 8 }];
    const hit = nextOccurrence(d, primary, { covered });
    expect(hit).toEqual({ from: 9, to: 12 });
    const all = nextOccurrence(d, primary, { covered: [...covered, hit!] });
    expect(all).toEqual({ from: 13, to: 16 });
  });

  it("returns null when every occurrence is covered", () => {
    const d = doc("foo foo");
    const primary = { from: 1, to: 4 };
    expect(
      nextOccurrence(d, primary, { covered: [{ from: 5, to: 8 }] }),
    ).toBeNull();
  });

  it("is case-sensitive", () => {
    const d = doc("Foo foo FOO");
    expect(nextOccurrence(d, { from: 1, to: 4 })).toBeNull();
  });

  it("does not match across text blocks", () => {
    const d = doc("alpha", "alpha beta");
    const hit = nextOccurrence(d, { from: 1, to: 6 });
    expect(hit).not.toBeNull();
    // block 1: "alpha" at 1..6, block 2 starts at 1 + 5 + 2 = 8
    expect(hit).toEqual({ from: 8, to: 13 });
  });

  it("does not cross a block boundary for a spanning query", () => {
    const d = doc("one", "two");
    expect(nextOccurrence(d, { from: 1, to: 8 })).toBeNull();
  });

  it("returns null when the caret has no word", () => {
    const d = doc("!!!");
    expect(nextOccurrence(d, { from: 2, to: 2 })).toBeNull();
  });

  it("supports disabling wrap", () => {
    const d = doc("foo foo");
    expect(nextOccurrence(d, { from: 5, to: 8 }, { wrap: false })).toBeNull();
  });

  it("searches from an empty caret after expanding the word", () => {
    const d = doc("cat dog cat");
    expect(nextOccurrence(d, { from: 2, to: 2 })).toEqual({ from: 9, to: 12 });
  });
});

describe("findAllOccurrences", () => {
  it("returns every other occurrence in document order", () => {
    const d = doc("foo bar foo baz foo");
    expect(findAllOccurrences(d, { from: 1, to: 4 })).toEqual([
      { from: 9, to: 12 },
      { from: 17, to: 20 },
    ]);
  });

  it("expands an empty caret to the word", () => {
    const d = doc("cat dog cat");
    expect(findAllOccurrences(d, { from: 2, to: 2 })).toEqual([
      { from: 9, to: 12 },
    ]);
  });

  it("skips already covered extras", () => {
    const d = doc("foo foo foo foo");
    expect(
      findAllOccurrences(d, { from: 1, to: 4 }, { covered: [{ from: 5, to: 8 }] }),
    ).toEqual([
      { from: 9, to: 12 },
      { from: 13, to: 16 },
    ]);
  });

  it("respects the limit", () => {
    const d = doc("foo foo foo foo foo");
    expect(
      findAllOccurrences(d, { from: 1, to: 4 }, { limit: 2 }),
    ).toHaveLength(2);
  });

  it("never overlaps matches", () => {
    const d = doc("aaaa");
    expect(findAllOccurrences(d, { from: 1, to: 3 })).toEqual([
      { from: 3, to: 5 },
    ]);
  });

  it("returns empty for a non-word caret or empty query", () => {
    const d = doc("!!!");
    expect(findAllOccurrences(d, { from: 2, to: 2 })).toEqual([]);
    expect(collectMatches(d, "")).toEqual([]);
  });
});

describe("textBetween", () => {
  it("joins text blocks with newlines and respects range bounds", () => {
    const d = doc("ab", "cd", "ef");
    // block1 1..3, block2 5..7, block3 9..11
    expect(textBetween(d, 1, 3)).toBe("ab");
    expect(textBetween(d, 1, 7)).toBe("ab\ncd");
    expect(textBetween(d, 2, 10)).toBe("b\ncd\ne");
    expect(textBetween(d, 3, 3)).toBe("");
  });
});
