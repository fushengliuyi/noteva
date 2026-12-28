import { describe, expect, it } from "vitest";
import { codeBlockLineCount, codeBlockLineNumbers } from "./codeBlockDisplay";
import { languageDisplayLabel } from "../editors/extensions/lowlight";

describe("codeBlockLineCount", () => {
  it("counts an empty block as one line", () => {
    expect(codeBlockLineCount("")).toBe(1);
  });

  it("counts logical lines, including the empty line after a trailing newline", () => {
    expect(codeBlockLineCount("a")).toBe(1);
    expect(codeBlockLineCount("a\nb")).toBe(2);
    expect(codeBlockLineCount("a\n")).toBe(2);
    expect(codeBlockLineCount("\n\n")).toBe(3);
  });
});

describe("codeBlockLineNumbers", () => {
  it("returns 1-based labels for each line", () => {
    expect(codeBlockLineNumbers("")).toEqual(["1"]);
    expect(codeBlockLineNumbers("a")).toEqual(["1"]);
    expect(codeBlockLineNumbers("a\nb\nc")).toEqual(["1", "2", "3"]);
  });

  it("caps the number of generated labels at 5000 by default", () => {
    const big = Array(6000).fill("x").join("\n");
    const labels = codeBlockLineNumbers(big);
    expect(labels).toHaveLength(5000);
    expect(labels[0]).toBe("1");
    expect(labels[4999]).toBe("5000");
  });

  it("honors a custom cap", () => {
    expect(codeBlockLineNumbers("a\nb\nc\nd", 2)).toEqual(["1", "2"]);
    expect(codeBlockLineNumbers("a", 0)).toEqual([]);
  });
});

describe("languageDisplayLabel", () => {
  it("maps empty and plain-text aliases to 纯文本 regardless of case", () => {
    for (const lang of ["", "text", "TEXT", "plaintext", "PlainText", "txt", "plain"]) {
      expect(languageDisplayLabel(lang)).toBe("纯文本");
    }
  });

  it("uses curated labels for known languages", () => {
    expect(languageDisplayLabel("mermaid")).toBe("Mermaid");
    expect(languageDisplayLabel("sql")).toBe("SQL");
    expect(languageDisplayLabel("javascript")).toBe("JavaScript");
  });

  it("keeps unknown languages honest and returns them unchanged", () => {
    expect(languageDisplayLabel("rust")).toBe("rust");
    expect(languageDisplayLabel("c++")).toBe("c++");
  });
});
