import { describe, expect, it } from "vitest";
import { decideAutoPair, isPairedBackspace, isWordChar } from "./pairing";

const base = { selectionEmpty: true, before: "", after: "", inCode: false };

describe("decideAutoPair — pair", () => {
  it.each([
    ["(", "("],
    ["[", "["],
    ["{", "{"],
    ['"', '"'],
    ["'", "'"],
  ])("pairs %j at an empty caret", (ch) => {
    expect(decideAutoPair({ ...base, char: ch })).toEqual({
      kind: "pair",
      open: ch,
      close: ch === "(" ? ")" : ch === "[" ? "]" : ch === "{" ? "}" : ch,
    });
  });

  it("does not pair an apostrophe inside a word", () => {
    expect(
      decideAutoPair({ ...base, char: "'", before: "don", after: "t" }),
    ).toEqual({ kind: "plain" });
  });

  it("pairs a quote after punctuation or whitespace", () => {
    expect(decideAutoPair({ ...base, char: '"', before: "a " })).toEqual({
      kind: "pair",
      open: '"',
      close: '"',
    });
  });
});

describe("decideAutoPair — wrap and skip", () => {
  it("wraps a selection in the same block", () => {
    expect(
      decideAutoPair({
        char: "(",
        selectionEmpty: false,
        before: "",
        after: "",
        inCode: false,
        singleBlockSelection: true,
      }),
    ).toEqual({ kind: "wrap", open: "(", close: ")" });
    expect(
      decideAutoPair({
        char: '"',
        selectionEmpty: false,
        before: "",
        after: "",
        inCode: false,
      }),
    ).toEqual({ kind: "wrap", open: '"', close: '"' });
  });

  it("does not wrap a cross-block selection (extension rejects it as plain)", () => {
    expect(
      decideAutoPair({
        char: "(",
        selectionEmpty: false,
        before: "",
        after: "",
        inCode: false,
        singleBlockSelection: false,
      }),
    ).toEqual({ kind: "pair", open: "(", close: ")" });
    expect(
      decideAutoPair({
        char: "'",
        selectionEmpty: false,
        before: "",
        after: "",
        inCode: false,
        singleBlockSelection: false,
      }),
    ).toEqual({ kind: "pair", open: "'", close: "'" });
  });

  it("skips a right delimiter already present under a collapsed caret", () => {
    for (const ch of [")", "]", "}", '"', "'"]) {
      expect(decideAutoPair({ ...base, char: ch, after: ch })).toEqual({
        kind: "skip",
      });
    }
  });

  it("inserts an unmatched closing delimiter as plain text", () => {
    expect(decideAutoPair({ ...base, char: ")", after: "" })).toEqual({ kind: "plain" });
    expect(
      decideAutoPair({ ...base, char: ")", selectionEmpty: false, after: ")" }),
    ).toEqual({ kind: "plain" });
  });
});

describe("decideAutoPair — exclusions and other chars", () => {
  it("stays plain inside code blocks or inline code", () => {
    for (const ch of ["(", "[", "{", '"', "'", ")"]) {
      expect(
        decideAutoPair({ ...base, char: ch, inCode: true, after: ")" }),
      ).toEqual({ kind: "plain" });
    }
  });

  it("returns plain for anything outside the ASCII pair set", () => {
    for (const ch of ["`", "<", ">", "（", "）", "a", "", "=="]) {
      expect(decideAutoPair({ ...base, char: ch })).toEqual({ kind: "plain" });
    }
  });
});

describe("isPairedBackspace and isWordChar", () => {
  it("matches every opening/closing pair and identical quotes", () => {
    expect(isPairedBackspace("(", ")")).toBe(true);
    expect(isPairedBackspace("[", "]")).toBe(true);
    expect(isPairedBackspace("{", "}")).toBe(true);
    expect(isPairedBackspace('"', '"')).toBe(true);
    expect(isPairedBackspace("'", "'")).toBe(true);
    expect(isPairedBackspace("a(", ")!")).toBe(true);
    expect(isPairedBackspace("(", "]")).toBe(false);
    expect(isPairedBackspace('"', "'")).toBe(false);
    expect(isPairedBackspace("", ")")).toBe(false);
    expect(isPairedBackspace("(", "")).toBe(false);
    expect(isPairedBackspace("a", ")")).toBe(false);
  });

  it("treats letters, digits, CJK and underscore as word chars", () => {
    expect(isWordChar("a")).toBe(true);
    expect(isWordChar("中")).toBe(true);
    expect(isWordChar("5")).toBe(true);
    expect(isWordChar("_")).toBe(true);
    expect(isWordChar(" ")).toBe(false);
    expect(isWordChar("")).toBe(false);
    expect(isWordChar("-")).toBe(false);
  });
});
