import { describe, expect, it } from "vitest";
import {
  extractBodyTags,
  extractFrontmatterTags,
  extractTags,
  parseTagFilter,
  tagAtTextOffset,
  tagMatchesQuery,
  tagsMatchQuery,
} from "./tags";

describe("tags", () => {
  it("ignores code blocks, inline code and URL anchors", () => {
    const md = [
      "# 标题",
      "",
      "正文 #项目/子主题 和 #想法，链接 [x](https://example.com/#frag) 还有 #标签。",
      "行内 `#不是标签` 以及 https://a.test/#anchor 和 www.b.test/#x",
      "```js",
      "const color = '#ff0000'; // #code-tag",
      "```",
      "~~~",
      "#tilde-code",
      "~~~",
      "[[笔记#章节]] #尾随",
    ].join("\n");
    expect(extractBodyTags(md)).toEqual([
      "项目/子主题",
      "想法",
      "标签",
      "尾随",
    ]);
  });

  it("combines frontmatter tags with body tags, deduping case-insensitively", () => {
    const md = [
      "---",
      "tags: [Alpha, 项目/子主题]",
      "---",
      "",
      "正文 #alpha #beta",
    ].join("\n");
    expect(extractFrontmatterTags(md)).toEqual(["Alpha", "项目/子主题"]);
    expect(extractTags(md)).toEqual(["Alpha", "项目/子主题", "beta"]);
  });

  it("recognizes #tag and tag:tag queries", () => {
    expect(parseTagFilter("#项目")).toEqual({ query: "项目" });
    expect(parseTagFilter("  tag:子主题 ")).toEqual({ query: "子主题" });
    expect(parseTagFilter("#")).toEqual({ query: "" });
    expect(parseTagFilter("yema")).toBeNull();
  });

  it("supports hierarchical prefix matching", () => {
    expect(tagMatchesQuery("项目/子主题", "项目")).toBe(true);
    expect(tagMatchesQuery("项目/子主题", "项目/子")).toBe(true);
    expect(tagMatchesQuery("项目/子主题", "其他")).toBe(false);
    expect(tagsMatchQuery(["项目/子主题"], "项目/")).toBe(true);
    expect(tagsMatchQuery(["项目/子主题"], "")).toBe(false);
  });

  it("finds the tag token at a click offset", () => {
    const text = "看看 #项目/子主题 和 #想法";
    expect(tagAtTextOffset(text, 8)).toBe("项目/子主题");
    expect(tagAtTextOffset(text, text.indexOf("#想法") + 2)).toBe("想法");
    expect(tagAtTextOffset(text, 0)).toBeNull();
  });
});
