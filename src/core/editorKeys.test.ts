import { describe, expect, it } from "vitest";
import { shouldExitTrailingCodeBlock } from "./editorKeys";

const base = {
  depth: 1,
  index: 1,
  docChildCount: 2,
  parentOffset: 6,
  contentSize: 6,
  text: "a = 1\n",
};

describe("shouldExitTrailingCodeBlock", () => {
  it("exits on the trailing empty line of a trailing top-level code block", () => {
    expect(shouldExitTrailingCodeBlock(base)).toBe(true);
  });

  it("never exits mid-line or when the code does not end with a newline", () => {
    expect(shouldExitTrailingCodeBlock({ ...base, parentOffset: 3 })).toBe(false);
    expect(shouldExitTrailingCodeBlock({ ...base, text: "a = 1" })).toBe(false);
  });

  it("never exits when the code block is not the last top-level block", () => {
    expect(shouldExitTrailingCodeBlock({ ...base, index: 0 })).toBe(false);
  });

  it("never exits nested code blocks (e.g. inside a quote)", () => {
    expect(shouldExitTrailingCodeBlock({ ...base, depth: 2 })).toBe(false);
  });

  it("handles an empty trailing code block after a newline only", () => {
    // "" has no newline: the first Enter just adds one.
    expect(
      shouldExitTrailingCodeBlock({
        ...base,
        text: "",
        parentOffset: 0,
        contentSize: 0,
      }),
    ).toBe(false);
    // "\n": the caret is on the trailing empty line, Enter exits.
    expect(
      shouldExitTrailingCodeBlock({
        ...base,
        text: "\n",
        parentOffset: 1,
        contentSize: 1,
      }),
    ).toBe(true);
  });
});
