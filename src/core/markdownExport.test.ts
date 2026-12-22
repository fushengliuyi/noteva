import { describe, expect, it, vi } from "vitest";
import {
  completeMarkdownExport,
  EXPORT_CONFLICT_CODE,
  EXPORT_SAME_FILE_CODE,
  markdownExportErrorText,
  markdownExportFileName,
  markdownExportToast,
  planMarkdownExport,
  prepareMarkdownExportRequest,
} from "./markdownExport";

describe("planMarkdownExport", () => {
  it("text-only scope leaves markdown untouched and collects no attachments", () => {
    const markdown =
      "# 笔记\n\n![图](assets/a.png)\n\n![远程](https://example.com/a.png)\n";
    const plan = planMarkdownExport(markdown, ["a.png"], "text");
    expect(plan.content).toBe(markdown);
    expect(plan.attachments).toEqual([]);
  });

  it("copies only referenced local attachments and leaves remote/data URLs untouched", () => {
    const markdown = [
      "![本地](assets/a.png)",
      "![文档附件](./周报.assets/图.png)",
      "[共享附件](../shared/report.pdf)",
      "![远程](https://example.com/remote.png)",
      "![数据](data:image/png;base64,AAAA)",
      "[邮件](mailto:someone@example.com)",
      "[锚点](#section)",
    ].join("\n");
    const plan = planMarkdownExport(markdown, [], "all");
    expect(plan.attachments).toEqual([
      { sourceRef: "assets/a.png", fileName: "a.png" },
      { sourceRef: "周报.assets/图.png", fileName: "图.png" },
      { sourceRef: "../shared/report.pdf", fileName: "report.pdf" },
    ]);
    expect(plan.content).toContain("![本地](assets/a.png)");
    expect(plan.content).toContain("![文档附件](assets/图.png)");
    expect(plan.content).toContain("[共享附件](assets/report.pdf)");
    expect(plan.content).toContain("![远程](https://example.com/remote.png)");
    expect(plan.content).toContain("![数据](data:image/png;base64,AAAA)");
    expect(plan.content).toContain("[邮件](mailto:someone@example.com)");
    expect(plan.content).toContain("[锚点](#section)");
  });

  it("dedupes repeated references and normalizes ./ and Windows backslashes", () => {
    const markdown = [
      "![一](assets/a.png)",
      "![二](./assets/a.png)",
      "![三](assets\\a.png)",
      "![四](assets/./sub/../a.png)",
    ].join("\n");
    const plan = planMarkdownExport(markdown);
    expect(plan.attachments).toEqual([
      { sourceRef: "assets/a.png", fileName: "a.png" },
    ]);
    expect(plan.content).toBe(
      [
        "![一](assets/a.png)",
        "![二](assets/a.png)",
        "![三](assets/a.png)",
        "![四](assets/a.png)",
      ].join("\n"),
    );
  });

  it("adds (2)-style suffixes for existing and in-batch name conflicts", () => {
    const markdown = [
      "![一](one/photo.png)",
      "![二](two/photo.png)",
      "![三](three/photo.png)",
      "![四](four/photo.png)",
    ].join("\n");
    const plan = planMarkdownExport(markdown, ["photo.png", "PHOTO (2).PNG"]);
    expect(plan.attachments.map((item) => item.fileName)).toEqual([
      "photo (3).png",
      "photo (4).png",
      "photo (5).png",
      "photo (6).png",
    ]);
    expect(plan.content).toContain("![一](assets/photo%20%283%29.png)");
    expect(plan.content).toContain("![二](assets/photo%20%284%29.png)");
    expect(plan.content).toContain("![三](assets/photo%20%285%29.png)");
    expect(plan.content).toContain("![四](assets/photo%20%286%29.png)");
  });

  it("rewrites spaces, parentheses, Chinese and backslash paths safely", () => {
    const markdown = [
      "![中文](assets/报告(终).png)",
      "![编码](assets/%E6%8A%A5%E5%91%8A%20%281%29.png)",
      "![尖括号](<assets/图 1 (终).png>)",
      "![反斜杠](assets\\子目录\\图.png)",
      "![上级](../assets/图片.png)",
      "![点目录](./笔记.assets/插图.png)",
    ].join("\n");
    const plan = planMarkdownExport(markdown);
    expect(plan.attachments).toEqual([
      { sourceRef: "assets/报告(终).png", fileName: "报告(终).png" },
      { sourceRef: "assets/报告 (1).png", fileName: "报告 (1).png" },
      { sourceRef: "assets/图 1 (终).png", fileName: "图 1 (终).png" },
      { sourceRef: "assets/子目录/图.png", fileName: "图.png" },
      { sourceRef: "../assets/图片.png", fileName: "图片.png" },
      { sourceRef: "笔记.assets/插图.png", fileName: "插图.png" },
    ]);
    expect(plan.content).toContain("![中文](assets/报告%28终%29.png)");
    expect(plan.content).toContain(
      "![编码](assets/%E6%8A%A5%E5%91%8A%20%281%29.png)",
    );
    expect(plan.content).toContain("![尖括号](<assets/图 1 (终).png>)");
    expect(plan.content).toContain("![反斜杠](assets/图.png)");
    expect(plan.content).toContain("![上级](assets/图片.png)");
    expect(plan.content).toContain("![点目录](assets/插图.png)");
  });

  it("handles HTML images, reference definitions and wiki image embeds", () => {
    const markdown = [
      '<img src="assets/photo one.png" alt="x">',
      "[封面]: ./assets/cover.png \"标题\"",
      "![[图.png|300]]",
      "![[周报]]",
    ].join("\n");
    const plan = planMarkdownExport(markdown);
    expect(plan.attachments).toEqual([
      { sourceRef: "assets/photo one.png", fileName: "photo one.png" },
      { sourceRef: "assets/cover.png", fileName: "cover.png" },
      { sourceRef: "图.png", fileName: "图.png" },
    ]);
    expect(plan.content).toContain(
      '<img src="assets/photo%20one.png" alt="x">',
    );
    expect(plan.content).toContain('[封面]: assets/cover.png "标题"');
    expect(plan.content).toContain("![[assets/图.png|300]]");
    expect(plan.content).toContain("![[周报]]");
  });

  it("skips references inside frontmatter, code fences, inline code and comments", () => {
    const markdown = [
      "---",
      "cover: assets/front.png",
      "---",
      "`![inline](assets/inline.png)`",
      "```md",
      "![fenced](assets/fenced.png)",
      "```",
      "<!-- ![comment](assets/comment.png) -->",
      "![真实](assets/real.png)",
    ].join("\n");
    const plan = planMarkdownExport(markdown);
    expect(plan.attachments).toEqual([
      { sourceRef: "assets/real.png", fileName: "real.png" },
    ]);
    expect(plan.content).toContain("assets/front.png");
    expect(plan.content).toContain("assets/inline.png");
    expect(plan.content).toContain("assets/fenced.png");
    expect(plan.content).toContain("assets/comment.png");
    expect(plan.content).toContain("![真实](assets/real.png)");
  });

  it("skips CommonMark indented code blocks and blockquoted fences (P1-4)", () => {
    const markdown = [
      "    ![indented](assets/indented.png)",
      "",
      "> ~~~md",
      "> ![quoted](assets/quoted.png)",
      "> ~~~",
      "",
      "![real](assets/real.png)",
    ].join("\n");
    const plan = planMarkdownExport(markdown, ["indented.png", "quoted.png"]);
    expect(plan.attachments).toEqual([
      { sourceRef: "assets/real.png", fileName: "real.png" },
    ]);
    expect(plan.content).toContain(
      "    ![indented](assets/indented.png)",
    );
    expect(plan.content).toContain("> ![quoted](assets/quoted.png)");
    expect(plan.content).toContain("![real](assets/real.png)");
    expect(plan.content).not.toContain("%20%282%29");
  });

  it("skips nested blockquote fences, indented blockquote code and preserves lazy paragraphs", () => {
    const markdown = [
      "> > ```md",
      "> > ![nested](assets/nested.png)",
      "> > ```",
      "",
      ">     ![quote-indented](assets/quote-indented.png)",
      "",
      "正文",
      "    ![lazy](assets/lazy.png)",
      "",
      "> ~~~md",
      "> ![no-closing-in-quote](assets/open.png)",
      "",
      "![after](assets/after.png)",
    ].join("\n");
    const plan = planMarkdownExport(markdown);
    expect(plan.attachments.map((item) => item.sourceRef)).toEqual([
      "assets/lazy.png",
      "assets/after.png",
    ]);
    expect(plan.content).toContain("> > ![nested](assets/nested.png)");
    expect(plan.content).toContain(
      ">     ![quote-indented](assets/quote-indented.png)",
    );
    expect(plan.content).toContain("![lazy](assets/lazy.png)");
    // The fence inside the quote ends when the quote ends, so the reference
    // after the blank line is a real one.
    expect(plan.content).toContain("![after](assets/after.png)");
  });

  it("skips indented code blocks after thematic breaks and Setext headings (P1-4)", () => {
    const thematic = [
      "***",
      "    ![indented](assets/indented.png)",
      "",
      "![real](assets/real.png)",
    ].join("\n");
    const thematicPlan = planMarkdownExport(thematic, ["indented.png"]);
    expect(thematicPlan.attachments).toEqual([
      { sourceRef: "assets/real.png", fileName: "real.png" },
    ]);
    expect(thematicPlan.content).toContain(
      "    ![indented](assets/indented.png)",
    );
    expect(thematicPlan.content).toContain("![real](assets/real.png)");
    expect(thematicPlan.content).not.toContain("%20%282%29");

    const setext = [
      "Title",
      "---",
      "    ![indented](assets/indented.png)",
      "",
      "Title",
      "===",
      "    ![also-indented](assets/also-indented.png)",
    ].join("\n");
    const setextPlan = planMarkdownExport(setext, ["indented.png"]);
    expect(setextPlan.attachments).toEqual([]);
    expect(setextPlan.content).toBe(setext);
  });

  it("keeps list continuation paragraphs rewritable while protecting indented code (P2)", () => {
    const nested = [
      "- outer",
      "  - inner",
      "",
      "    ![nested](assets/nested.png)",
      "",
      "![real](assets/real.png)",
    ].join("\n");
    const nestedPlan = planMarkdownExport(nested, ["nested.png"]);
    expect(nestedPlan.attachments).toEqual([
      { sourceRef: "assets/nested.png", fileName: "nested (2).png" },
      { sourceRef: "assets/real.png", fileName: "real.png" },
    ]);
    expect(nestedPlan.content).toContain("assets/nested%20%282%29.png");
    expect(nestedPlan.content).toContain("![real](assets/real.png)");

    const bullet = "- item\n\n    ![x](assets/x.png)";
    expect(planMarkdownExport(bullet).attachments).toEqual([
      { sourceRef: "assets/x.png", fileName: "x.png" },
    ]);

    const ordered = "10. item\n\n    ![x](assets/x.png)";
    expect(planMarkdownExport(ordered).attachments).toEqual([
      { sourceRef: "assets/x.png", fileName: "x.png" },
    ]);

    const listCode = [
      "- item",
      "",
      "      ![code](assets/code.png)",
      "",
      "![real](assets/real.png)",
    ].join("\n");
    const listCodePlan = planMarkdownExport(listCode);
    expect(listCodePlan.attachments).toEqual([
      { sourceRef: "assets/real.png", fileName: "real.png" },
    ]);
    expect(listCodePlan.content).toContain(
      "      ![code](assets/code.png)",
    );
  });

  it("protects fences inside wide-indent list items and list blockquotes (P1)", () => {
    const nested = [
      "- outer",
      "  - inner",
      "",
      "    ~~~",
      "    ![fenced](assets/fenced.png)",
      "    ~~~",
      "",
      "![real](assets/real.png)",
    ].join("\n");
    const nestedPlan = planMarkdownExport(nested, ["fenced.png"]);
    expect(nestedPlan.attachments).toEqual([
      { sourceRef: "assets/real.png", fileName: "real.png" },
    ]);
    expect(nestedPlan.content).toContain(
      "    ![fenced](assets/fenced.png)",
    );
    expect(nestedPlan.content).not.toContain("fenced%20%282%29");

    const ordered = [
      "10. item",
      "",
      "    ~~~md",
      "    ![fenced](assets/fenced.png)",
      "    ~~~",
      "",
      "![real](assets/real.png)",
    ].join("\n");
    const orderedPlan = planMarkdownExport(ordered, ["fenced.png"]);
    expect(orderedPlan.attachments).toEqual([
      { sourceRef: "assets/real.png", fileName: "real.png" },
    ]);
    expect(orderedPlan.content).toContain(
      "    ![fenced](assets/fenced.png)",
    );

    const hundred = [
      "100. item",
      "",
      "     ~~~md",
      "     ![fenced](assets/fenced.png)",
      "     ~~~",
      "",
      "![real](assets/real.png)",
    ].join("\n");
    const hundredPlan = planMarkdownExport(hundred, ["fenced.png"]);
    expect(hundredPlan.attachments).toEqual([
      { sourceRef: "assets/real.png", fileName: "real.png" },
    ]);
    expect(hundredPlan.content).toContain(
      "     ![fenced](assets/fenced.png)",
    );

    const backtick = [
      "- outer",
      "  - inner",
      "",
      "    ````md",
      "    ![fenced](assets/fenced.png)",
      "    `````",
      "",
      "![real](assets/real.png)",
    ].join("\n");
    const backtickPlan = planMarkdownExport(backtick, ["fenced.png"]);
    expect(backtickPlan.attachments).toEqual([
      { sourceRef: "assets/real.png", fileName: "real.png" },
    ]);
    expect(backtickPlan.content).toContain(
      "    ![fenced](assets/fenced.png)",
    );

    const unclosed = [
      "- outer",
      "  - inner",
      "",
      "    ```md",
      "    ![fenced](assets/fenced.png)",
      "",
      "![real](assets/real.png)",
    ].join("\n");
    const unclosedPlan = planMarkdownExport(unclosed, ["fenced.png"]);
    expect(unclosedPlan.attachments).toEqual([
      { sourceRef: "assets/real.png", fileName: "real.png" },
    ]);
    expect(unclosedPlan.content).toContain(
      "    ![fenced](assets/fenced.png)",
    );

    const quoted = [
      "10. item",
      "",
      "    > ~~~",
      "    > ![x](assets/x.png)",
      "    > ~~~",
      "",
      "![real](assets/real.png)",
    ].join("\n");
    const quotedPlan = planMarkdownExport(quoted, ["x.png"]);
    expect(quotedPlan.attachments).toEqual([
      { sourceRef: "assets/real.png", fileName: "real.png" },
    ]);
    expect(quotedPlan.content).toContain("    > ![x](assets/x.png)");
  });

  it("keeps footnote continuation paragraphs rewritable and skips footnote reference definitions (P2)", () => {
    const simple = "[^1]: footnote text\n    ![x](assets/x.png)";
    expect(planMarkdownExport(simple).attachments).toEqual([
      { sourceRef: "assets/x.png", fileName: "x.png" },
    ]);
    const paragraph = "[^1]: 脚注说明\n    第一段\n    ![x](assets/x.png)";
    expect(planMarkdownExport(paragraph).attachments).toEqual([
      { sourceRef: "assets/x.png", fileName: "x.png" },
    ]);
    const blankContinuation = "[^1]: 脚注说明\n\n    ![x](assets/x.png)";
    expect(planMarkdownExport(blankContinuation).attachments).toEqual([
      { sourceRef: "assets/x.png", fileName: "x.png" },
    ]);
    const invalidDefinition =
      "[ref]: assets/ref.png extra words\n    ![x](assets/x.png)";
    expect(planMarkdownExport(invalidDefinition).attachments).toEqual([
      { sourceRef: "assets/x.png", fileName: "x.png" },
    ]);
    const footnoteBody = "正文[^a]\n\n[^a]: 第一条 **说明**\n";
    const footnotePlan = planMarkdownExport(footnoteBody);
    expect(footnotePlan.attachments).toEqual([]);
    expect(footnotePlan.content).toBe(footnoteBody);
  });

  it("keeps missing references in the plan and reports the missing count in toast text", () => {
    const markdown = "![存在](assets/a.png)\n![缺失](assets/missing.png)";
    const plan = planMarkdownExport(markdown);
    expect(plan.attachments).toEqual([
      { sourceRef: "assets/a.png", fileName: "a.png" },
      { sourceRef: "assets/missing.png", fileName: "missing.png" },
    ]);
    expect(markdownExportToast({ missing: 1 })).toEqual({
      message: "已导出，1 个图片或附件复制失败",
      type: "warning",
    });
    expect(markdownExportToast({ missing: 0 })).toEqual({
      message: "已导出 Markdown",
      type: "success",
    });
  });
});

describe("markdownExport helpers", () => {
  it("suggests .md names and maps Rust export rejection codes to user text", () => {
    expect(markdownExportFileName("周报.md")).toBe("周报.md");
    expect(markdownExportFileName("周报.markdown")).toBe("周报.md");
    expect(markdownExportFileName("周报")).toBe("周报.md");
    expect(markdownExportFileName("notes.txt")).toBe("notes.md");
    expect(
      markdownExportErrorText({ code: EXPORT_SAME_FILE_CODE, message: "raw" }),
    ).toBe("不能导出到当前文档所在位置，请改用「另存为」");
    expect(
      markdownExportErrorText({ code: EXPORT_CONFLICT_CODE, message: "raw" }),
    ).toBe("导出目标中存在同名附件，导出已取消，请重试导出");
    expect(markdownExportErrorText({ code: "OTHER", message: "磁盘已满" })).toBe(
      "导出失败：磁盘已满",
    );
  });

  it("prepares a detached export request without mutating the session", () => {
    const session = Object.freeze({
      content: "![图](assets/a.png)",
      path: "F:/notes/周报.md",
    });
    const request = prepareMarkdownExportRequest(
      session,
      "F:/export/周报.md",
      [],
      "all",
    );
    expect(request).toEqual({
      targetPath: "F:/export/周报.md",
      content: "![图](assets/a.png)",
      sourceDocPath: "F:/notes/周报.md",
      attachments: [{ sourceRef: "assets/a.png", fileName: "a.png" }],
    });
    expect(session).toEqual({
      content: "![图](assets/a.png)",
      path: "F:/notes/周报.md",
    });
  });
});

describe("completeMarkdownExport", () => {
  it("keeps the active session untouched and reports attachment failures", async () => {
    const session = Object.freeze({
      content: "![图](assets/a.png)",
      path: "F:/notes/周报.md",
    });
    const exportCopy = vi.fn().mockResolvedValue({ copied: 0, missing: 1 });
    const notify = vi.fn();

    const outcome = await completeMarkdownExport(
      session,
      { path: "F:/export/周报.md", existingAssets: ["a.png"] },
      "all",
      {
        exportCopy,
        notify,
        errorText: (err) => `导出失败：${String(err)}`,
      },
    );

    expect(outcome).toBe("exported");
    expect(exportCopy).toHaveBeenCalledWith({
      targetPath: "F:/export/周报.md",
      content: "![图](assets/a%20%282%29.png)",
      sourceDocPath: "F:/notes/周报.md",
      attachments: [{ sourceRef: "assets/a.png", fileName: "a (2).png" }],
    });
    expect(notify).toHaveBeenCalledWith(
      "已导出，1 个图片或附件复制失败",
      "warning",
    );
    // Frozen session proves the flow never mutates path/content/dirty state.
    expect(session).toEqual({
      content: "![图](assets/a.png)",
      path: "F:/notes/周报.md",
    });
  });

  it("surfaces the Rust same-file rejection with the Save As hint", async () => {
    const session = Object.freeze({ content: "# 原文", path: "F:/notes/a.md" });
    const notify = vi.fn();
    const outcome = await completeMarkdownExport(
      session,
      { path: "F:/notes/a.md", existingAssets: [] },
      "text",
      {
        exportCopy: vi
          .fn()
          .mockRejectedValue({ code: EXPORT_SAME_FILE_CODE, message: "raw" }),
        notify,
        errorText: markdownExportErrorText,
      },
    );
    expect(outcome).toBe("failed");
    expect(notify).toHaveBeenCalledWith(
      "不能导出到当前文档所在位置，请改用「另存为」",
      "error",
    );
    expect(session).toEqual({ content: "# 原文", path: "F:/notes/a.md" });
  });

  it("surfaces a late attachment conflict as a cancelled-export error toast", async () => {
    const session = Object.freeze({ content: "# 原文", path: "F:/notes/a.md" });
    const notify = vi.fn();
    const outcome = await completeMarkdownExport(
      session,
      { path: "F:/export/a.md", existingAssets: [] },
      "all",
      {
        exportCopy: vi
          .fn()
          .mockRejectedValue({ code: EXPORT_CONFLICT_CODE, message: "raw" }),
        notify,
        errorText: markdownExportErrorText,
      },
    );
    expect(outcome).toBe("failed");
    expect(notify).toHaveBeenCalledWith(
      "导出目标中存在同名附件，导出已取消，请重试导出",
      "error",
    );
  });

  it("reports a failed Markdown write as an error toast", async () => {
    const session = Object.freeze({ content: "# 原文", path: "F:/notes/a.md" });
    const notify = vi.fn();
    const outcome = await completeMarkdownExport(
      session,
      { path: "F:/export/a.md", existingAssets: [] },
      "all",
      {
        exportCopy: vi.fn().mockRejectedValue(new Error("disk full")),
        notify,
        errorText: (err) => `导出失败：${(err as Error).message}`,
      },
    );
    expect(outcome).toBe("failed");
    expect(notify).toHaveBeenCalledWith("导出失败：disk full", "error");
    expect(session).toEqual({ content: "# 原文", path: "F:/notes/a.md" });
  });
});
