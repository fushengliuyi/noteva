import { describe, expect, it } from "vitest";
import { countWords, estimateReadingMinutes, stripMarkdownForWordCount } from "./wordCount";

describe("countWords", () => {
  it("counts CJK characters and Latin/number words separately", () => {
    const stats = countWords("你好世界 hello world 2026");
    expect(stats.cjkChars).toBe(4);
    expect(stats.latinWords).toBe(3);
    expect(stats.words).toBe(7);
    expect(stats.readingMinutes).toBe(1);
  });

  it("strips YAML frontmatter entirely", () => {
    const md = [
      "---",
      "title: 我的笔记",
      "tags: [work, note]",
      "date: 2026-12-18",
      "---",
      "",
      "正文内容",
    ].join("\n");
    const stats = countWords(md);
    expect(stats.words).toBe(4);
    expect(stats.cjkChars).toBe(4);
  });

  it("ignores markdown syntax, URLs and link destinations", () => {
    const md =
      "# 标题\n\n**加粗** 与 [链接文字](https://example.com/a/b?x=1) 和 ![图片说明](./assets/a.png)\n\n- 列表项\n> 引用";
    const stats = countWords(md);
    // 标题(2) 加粗(2) 与(1) 链接文字(4) 和(1) 图片说明(4) 列表项(3) 引用(2)
    expect(stats.cjkChars).toBe(19);
    expect(stats.latinWords).toBe(0);
  });

  it("does not count code fence markers or info strings as words", () => {
    const md = "```ts\nconst answer = 42;\n```\n\n说明";
    const stats = countWords(md);
    // const / answer / 42 = 3 words, ts is the info string (dropped), 说明 = 2 CJK
    expect(stats.latinWords).toBe(3);
    expect(stats.cjkChars).toBe(2);
    expect(stats.words).toBe(5);
  });

  it("counts task list text without the checkbox markers", () => {
    const stats = countWords("- [x] 完成 A1 项\n- [ ] 待办");
    expect(stats.cjkChars).toBe(5);
    expect(stats.latinWords).toBe(1);
    expect(stats.words).toBe(6);
  });

  it("returns zero for empty or whitespace input", () => {
    expect(countWords("")).toEqual({
      words: 0,
      cjkChars: 0,
      latinWords: 0,
      readingMinutes: 0,
    });
    expect(estimateReadingMinutes(0)).toBe(0);
    expect(estimateReadingMinutes(401)).toBe(2);
  });

  it("keeps inline code content and wiki-link labels", () => {
    const cleaned = stripMarkdownForWordCount("用 `code` 和 [[目标|显示]]");
    expect(cleaned).toContain("code");
    expect(cleaned).toContain("显示");
    expect(cleaned).not.toContain("目标");
    expect(countWords("用 `code` 和 [[目标|显示]]").words).toBe(5);
  });
});
