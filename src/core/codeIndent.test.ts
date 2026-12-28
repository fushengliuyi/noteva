import { describe, expect, it } from "vitest";
import { indentText, indentWidth, outdentWidth } from "./codeIndent";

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

  it("maps each unit to its literal indent text and space width", () => {
    expect(indentText("2")).toBe("  ");
    expect(indentText("4")).toBe("    ");
    expect(indentText("tab")).toBe("\t");
    expect(indentWidth("2")).toBe(2);
    expect(indentWidth("4")).toBe(4);
    expect(indentWidth("tab")).toBe(4);
  });

  it("removes up to four leading spaces in the 4-space unit", () => {
    expect(outdentWidth("    x", 0, "4")).toBe(4);
    expect(outdentWidth("      x", 0, "4")).toBe(4);
    expect(outdentWidth("  x", 0, "4")).toBe(2);
    expect(outdentWidth(" \t x", 0, "4")).toBe(1);
  });

  it("consumes one leading tab first in every unit mode", () => {
    expect(outdentWidth("\tx", 0, "2")).toBe(1);
    expect(outdentWidth("\tx", 0, "4")).toBe(1);
    expect(outdentWidth("\tx", 0, "tab")).toBe(1);
  });

  it("treats tab mode spaces with a four-space outdent width", () => {
    expect(outdentWidth("    x", 0, "tab")).toBe(4);
    expect(outdentWidth("  x", 0, "tab")).toBe(2);
    expect(outdentWidth("", 0, "tab")).toBe(0);
  });

  it("supports outdent on a later line with a chosen unit", () => {
    const text = "a\n    b\n  c";
    expect(outdentWidth(text, text.indexOf("\n") + 1, "4")).toBe(4);
    expect(outdentWidth(text, text.indexOf("\n", text.indexOf("\n") + 1) + 1, "4")).toBe(2);
  });

  it("falls back to the default two-space unit when the unit is omitted", () => {
    expect(outdentWidth("    x", 0, "2")).toBe(2);
    expect(outdentWidth("    x", 0)).toBe(2);
  });
});
