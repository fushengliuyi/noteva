import { describe, expect, it } from "vitest";
import { findOccurrences } from "./find";

describe("findOccurrences", () => {
  it("finds all non-overlapping occurrences", () => {
    expect(findOccurrences("foo bar foo baz foo", "foo")).toEqual([
      { start: 0, end: 3 },
      { start: 8, end: 11 },
      { start: 16, end: 19 },
    ]);
  });

  it("is case-insensitive by default", () => {
    expect(findOccurrences("Noteva noteva NOTEVA", "noteva")).toHaveLength(3);
    expect(
      findOccurrences("Noteva noteva NOTEVA", "noteva", true),
    ).toEqual([{ start: 7, end: 13 }]);
  });

  it("returns offsets that index the original text", () => {
    const text = "Hello World";
    const [hit] = findOccurrences(text, "world");
    expect(text.slice(hit.start, hit.end)).toBe("World");
  });

  it("does not report overlapping hits", () => {
    expect(findOccurrences("aaa", "aa")).toEqual([{ start: 0, end: 2 }]);
  });

  it("handles CJK text and empty needles", () => {
    expect(findOccurrences("你好，世界。你好！", "你好")).toEqual([
      { start: 0, end: 2 },
      { start: 6, end: 8 },
    ]);
    expect(findOccurrences("anything", "")).toEqual([]);
  });
});
