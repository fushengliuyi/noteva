import { describe, expect, it } from "vitest";
import {
  compileFindRegex,
  expandRegexReplacement,
  findOccurrences,
  findRegexOccurrences,
  findRegexRangesInSpans,
  findRangesInSpans,
  type FindSpan,
} from "./find";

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

describe("findRangesInSpans", () => {
  /** Spans for `使用 **Noteva** 编辑器` inside a paragraph starting at doc pos 1. */
  const boldSpans: FindSpan[] = [
    { text: "使用 ", docFrom: 1 },
    { text: "Noteva", docFrom: 4 },
    { text: " 编辑器", docFrom: 10 },
  ];

  it("matches a phrase split by bold styling", () => {
    expect(findRangesInSpans(boldSpans, "使用 Noteva")).toEqual([
      { from: 1, to: 10 },
    ]);
  });

  it("matches across mixed inline styles", () => {
    // `先 *斜体* 再 `代码` 和 [链接](url) 文字`
    const spans: FindSpan[] = [
      { text: "先 ", docFrom: 1 },
      { text: "斜体", docFrom: 3 },
      { text: " 再 ", docFrom: 5 },
      { text: "代码", docFrom: 8 },
      { text: " 和 ", docFrom: 10 },
      { text: "链接", docFrom: 13 },
      { text: " 文字", docFrom: 15 },
    ];
    expect(findRangesInSpans(spans, "斜体 再 代码 和 链接")).toEqual([
      { from: 3, to: 15 },
    ]);
  });

  it("finds multiple hits and keeps original document offsets", () => {
    expect(findRangesInSpans(boldSpans, "使用")).toEqual([{ from: 1, to: 3 }]);
    expect(findRangesInSpans(boldSpans, "编辑器")).toEqual([
      { from: 11, to: 14 },
    ]);
  });

  it("never joins runs separated by a hard break", () => {
    // `line1` <hardBreak> `line2`: the break occupies one document position.
    const spans: FindSpan[] = [
      { text: "line1", docFrom: 1 },
      { text: "line2", docFrom: 7 },
    ];
    expect(findRangesInSpans(spans, "line1line2")).toEqual([]);
    expect(findRangesInSpans(spans, "line2")).toEqual([{ from: 7, to: 12 }]);
  });

  it("respects case sensitivity and empty input", () => {
    expect(findRangesInSpans(boldSpans, "noteva")).toHaveLength(1);
    expect(findRangesInSpans(boldSpans, "noteva", true)).toEqual([]);
    expect(findRangesInSpans(boldSpans, "")).toEqual([]);
    expect(findRangesInSpans([], "anything")).toEqual([]);
  });
});

describe("regex find", () => {
  it("reports invalid patterns as null instead of throwing", () => {
    expect(compileFindRegex("(", false)).toBeNull();
    expect(compileFindRegex("[a-", false)).toBeNull();
    expect(compileFindRegex("a+", false)).not.toBeNull();
    expect(compileFindRegex("", false)).toBeNull();
  });

  it("finds matches with case sensitivity", () => {
    expect(
      findRegexOccurrences("Noteva noteva", "notev.").map((m) => m.start),
    ).toEqual([0, 7]);
    expect(
      findRegexOccurrences("Noteva noteva", "notev.", true).map(
        (m) => m.start,
      ),
    ).toEqual([7]);
  });

  it("skips zero-width matches and always terminates", () => {
    // `.*` matches the line plus an empty string at the end of it.
    expect(findRegexOccurrences("abc\ndef", ".*").map((m) => m.groups[0])).toEqual([
      "abc",
      "def",
    ]);
    expect(findRegexOccurrences("aaa", "a*")).toHaveLength(1);
  });

  it("captures groups for replacements", () => {
    const [hit] = findRegexOccurrences("姓名：张三", "姓名：(\\S+)");
    expect(hit.groups).toEqual(["姓名：张三", "张三"]);
    expect(expandRegexReplacement(hit.groups, "$1 你好")).toBe("张三 你好");
    expect(expandRegexReplacement(["whole", "cap"], "[$&] $1 $2 $$")).toBe(
      "[whole] cap $2 $",
    );
  });

  it("matches across styled spans and keeps document offsets", () => {
    const spans: FindSpan[] = [
      { text: "使用 ", docFrom: 1 },
      { text: "Noteva", docFrom: 4 },
      { text: " 编辑器", docFrom: 10 },
    ];
    expect(findRegexRangesInSpans(spans, "使用\\s+(\\w+)")).toEqual([
      { from: 1, to: 10, groups: ["使用 Noteva", "Noteva"] },
    ]);
    expect(findRegexRangesInSpans(spans, "(")).toEqual([]);
  });
});
