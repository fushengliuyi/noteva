import { describe, expect, it } from "vitest";
import { outdentWidth } from "./codeIndent";

describe("outdentWidth", () => {
  it("removes one leading tab in a single step", () => {
    expect(outdentWidth("\tselect 1;", 0)).toBe(1);
  });

  it("removes up to two leading spaces", () => {
    expect(outdentWidth("select 1;", 0)).toBe(0);
    expect(outdentWidth(" select 1;", 0)).toBe(1);
    expect(outdentWidth("  select 1;", 0)).toBe(2);
    expect(outdentWidth("    select 1;", 0)).toBe(2);
    expect(outdentWidth(" \tselect 1;", 0)).toBe(1);
  });

  it("counts from the given line start inside a multi-line block", () => {
    const text = "select 1;\n\tselect 2;\n  select 3;";
    expect(outdentWidth(text, text.indexOf("\n") + 1)).toBe(1);
    expect(outdentWidth(text, text.indexOf("  select 3"))).toBe(2);
  });

  it("treats a position past the end as unindented", () => {
    expect(outdentWidth("", 0)).toBe(0);
    expect(outdentWidth("x", 5)).toBe(0);
  });
});
