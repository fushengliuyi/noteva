import { describe, expect, it } from "vitest";
import { looksLikeMarkdown } from "./markdownPaste";

describe("looksLikeMarkdown", () => {
  it("accepts structural Markdown pasted from AI chats and READMEs", () => {
    expect(looksLikeMarkdown("# 标题\n\n正文段落")).toBe(true);
    expect(looksLikeMarkdown("## 二级标题")).toBe(true);
    expect(looksLikeMarkdown("- 事项一\n- 事项二")).toBe(true);
    expect(looksLikeMarkdown("* 星号列表")).toBe(true);
    expect(looksLikeMarkdown("1. 第一步\n2. 第二步")).toBe(true);
    expect(looksLikeMarkdown("- [ ] 待办\n- [x] 已完成")).toBe(true);
    expect(looksLikeMarkdown("```ts\nconst a = 1;\n```")).toBe(true);
    expect(looksLikeMarkdown("~~~\nplain fence\n~~~")).toBe(true);
    expect(looksLikeMarkdown("> 引用的一段话")).toBe(true);
    expect(looksLikeMarkdown("> [!NOTE]\n> 提示内容")).toBe(true);
    expect(looksLikeMarkdown("| 列1 | 列2 |\n| --- | --- |\n| a | b |")).toBe(true);
    expect(looksLikeMarkdown("---")).toBe(true);
  });

  it("accepts inline Markdown", () => {
    expect(looksLikeMarkdown("这里需要**重点**强调")).toBe(true);
    expect(looksLikeMarkdown("详见 [官方文档](https://example.com/guide)")).toBe(
      true,
    );
    expect(looksLikeMarkdown("使用 `pnpm dev` 启动开发服务器")).toBe(true);
    expect(looksLikeMarkdown("这段 ~~已废弃~~ 的内容")).toBe(true);
  });

  it("leaves ordinary prose untouched", () => {
    expect(looksLikeMarkdown("普通的一段话，没有任何 Markdown 语法。")).toBe(
      false,
    );
    expect(looksLikeMarkdown("会议时间 - 下午三点，地点 - 二楼会议室")).toBe(
      false,
    );
    expect(looksLikeMarkdown("单选 - 多选 - 判断")).toBe(false);
    expect(looksLikeMarkdown("a - b 的差值")).toBe(false);
  });

  it("does not treat stray # or dashes as Markdown", () => {
    expect(looksLikeMarkdown("C# 是一门编程语言")).toBe(false);
    expect(looksLikeMarkdown("#话题 今天讨论这个")).toBe(false);
    expect(looksLikeMarkdown("2024-2025 年度规划")).toBe(false);
  });

  it("leaves URLs and code snippets untouched", () => {
    expect(looksLikeMarkdown("https://example.com/some/path?q=1")).toBe(false);
    expect(
      looksLikeMarkdown("function foo() {\n  return 1;\n}\nfoo();"),
    ).toBe(false);
    expect(looksLikeMarkdown("const a = b ** 2;")).toBe(false);
    expect(looksLikeMarkdown("2 * 3 = 6")).toBe(false);
  });

  it("ignores empty and one-character payloads", () => {
    expect(looksLikeMarkdown("")).toBe(false);
    expect(looksLikeMarkdown("   \n  ")).toBe(false);
    expect(looksLikeMarkdown("-")).toBe(false);
    expect(looksLikeMarkdown("#")).toBe(false);
  });
});
