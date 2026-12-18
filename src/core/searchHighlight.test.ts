import { describe, expect, it } from "vitest";
import { splitHighlightSegments } from "./searchHighlight";

describe("splitHighlightSegments", () => {
  it("marks every case-insensitive occurrence", () => {
    expect(splitHighlightSegments("Hello hello HELLO", "hello")).toEqual([
      { text: "Hello", match: true },
      { text: " ", match: false },
      { text: "hello", match: true },
      { text: " ", match: false },
      { text: "HELLO", match: true },
    ]);
  });

  it("handles CJK matches and surrounding text", () => {
    expect(splitHighlightSegments("本周会议纪要待整理", "纪要")).toEqual([
      { text: "本周会议", match: false },
      { text: "纪要", match: true },
      { text: "待整理", match: false },
    ]);
  });

  it("returns the whole text as plain when the keyword is empty or absent", () => {
    expect(splitHighlightSegments("abc", "  ")).toEqual([
      { text: "abc", match: false },
    ]);
    expect(splitHighlightSegments("abc", "zzz")).toEqual([
      { text: "abc", match: false },
    ]);
  });

  it("handles matches at both edges", () => {
    expect(splitHighlightSegments("abcab", "ab")).toEqual([
      { text: "ab", match: true },
      { text: "c", match: false },
      { text: "ab", match: true },
    ]);
  });
});
