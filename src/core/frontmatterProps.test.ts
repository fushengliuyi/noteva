import { describe, expect, it } from "vitest";
import {
  addFrontmatterField,
  addFrontmatterTag,
  parseFrontmatterFields,
  removeFrontmatterField,
  removeFrontmatterTag,
  starterFrontmatter,
  updateFrontmatterField,
} from "./frontmatterProps";

const SAMPLE = [
  "title: 项目笔记",
  "tags: [项目/子主题, 想法]",
  "draft: false",
  "weight: 3",
  "date: 2026-12-18",
  "# a comment kept verbatim",
  "authors:",
  "  - Alice",
  "  - Bob",
  "nested:",
  "  key: value",
].join("\n");

describe("frontmatterProps", () => {
  it("parses supported scalar and tag types while keeping complex fields raw", () => {
    const fields = parseFrontmatterFields(SAMPLE);
    expect(fields.map((f) => [f.key, f.type])).toEqual([
      ["title", "text"],
      ["tags", "tags"],
      ["draft", "checkbox"],
      ["weight", "number"],
      ["date", "date"],
      ["authors", "complex"],
      ["nested", "complex"],
    ]);
    expect(fields[1].value).toEqual(["项目/子主题", "想法"]);
    expect(fields[2].value).toBe(false);
    expect(fields[3].value).toBe(3);
  });

  it("updates a single field without disturbing comments, order or unknown YAML", () => {
    const next = updateFrontmatterField(SAMPLE, "weight", 42);
    expect(next).toContain("weight: 42");
    expect(next).toContain("# a comment kept verbatim");
    expect(next).toContain("authors:\n  - Alice\n  - Bob");
    expect(next).toContain("nested:\n  key: value");
    expect(next.indexOf("title:")).toBeLessThan(next.indexOf("tags:"));
  });

  it("adds and removes tags while preserving the original inline/block style", () => {
    const added = addFrontmatterTag(SAMPLE, "tags", "新标签");
    expect(added).toContain("tags: [项目/子主题, 想法, 新标签]");
    const removed = removeFrontmatterTag(added, "tags", "#想法");
    expect(removed).toContain("tags: [项目/子主题, 新标签]");

    const block = "tags:\n  - alpha\n  - beta\nstatus: draft";
    const blockAdded = addFrontmatterTag(block, "tags", "gamma");
    expect(blockAdded).toContain("tags:\n  - alpha\n  - beta\n  - gamma");
    const blockRemoved = removeFrontmatterTag(blockAdded, "tags", "alpha");
    expect(blockRemoved).toContain("tags:\n  - beta\n  - gamma");
  });

  it("quotes ambiguous text values and adds new fields", () => {
    const added = addFrontmatterField(SAMPLE, "summary", "text", "a: b # c");
    expect(added).toContain('summary: "a: b # c"');
    const fields = parseFrontmatterFields(added);
    expect(fields.find((f) => f.key === "summary")?.value).toBe("a: b # c");
  });

  it("removes the whole block once the last property is deleted", () => {
    const single = "title: only";
    expect(removeFrontmatterField(single, "title")).toBe("");
    const two = removeFrontmatterField(SAMPLE, "authors");
    expect(two).not.toContain("authors:");
    expect(parseFrontmatterFields(two).map((f) => f.key)).toContain("nested");
  });

  it("creates a starter block and never edits complex fields in the card", () => {
    expect(starterFrontmatter("我的文档")).toBe("title: 我的文档");
    expect(starterFrontmatter()).toBe("tags: []");
    expect(updateFrontmatterField(SAMPLE, "authors", "x")).toBe(SAMPLE);
  });
});
