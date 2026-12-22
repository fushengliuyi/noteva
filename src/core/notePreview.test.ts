import { describe, expect, it } from "vitest";
import { renderNotePreviewHtml } from "./notePreview";

describe("renderNotePreviewHtml", () => {
  it("renders the markdown body without frontmatter", () => {
    const html = renderNotePreviewHtml(
      "---\ntitle: 周报\nsecret: hidden\n---\n# 标题\n\n- 事项一\n- 事项二\n",
    );
    expect(html).toContain("<h1");
    expect(html).toContain("标题");
    expect(html).toContain("<li");
    expect(html).toContain("事项一");
    expect(html).not.toContain("secret: hidden");
    expect(html).not.toContain("title: 周报");
  });

  it("returns an empty string for empty markdown", () => {
    expect(renderNotePreviewHtml("")).toBe("");
    expect(renderNotePreviewHtml("---\nfoo: bar\n---\n")).toBe("");
  });

  it("renders nested note embeds as static cards without recursion markers", () => {
    const html = renderNotePreviewHtml("![[周报#进展|摘要]]\n");
    expect(html).toContain('class="noteva-preview-embed"');
    expect(html).toContain("摘要");
    expect(html).toContain("周报#进展");
    expect(html).toContain("嵌套嵌入");
    expect(html).not.toContain('data-type="note-embed"');
    expect(html).not.toContain("noteva-note-embed");
    expect(html).not.toContain("<button");
    expect(html).not.toContain("<a");
    expect(html).not.toContain("<img");
  });

  it("labels an unlabeled nested embed with its target", () => {
    const html = renderNotePreviewHtml("![[项目笔记]]\n");
    expect(html).toContain('class="noteva-preview-embed"');
    expect(html).toContain("项目笔记");
    expect(html).toContain("嵌套嵌入 · 预览中不展开");
  });

  it("replaces images with inert placeholders and drops resource attributes", () => {
    const html = renderNotePreviewHtml(
      [
        "![架构图](assets/arch.png)",
        "![](sub/流程.png)",
        "![远程图](https://example.com/pic.png)",
        "",
        '<img src="https://example.com/raw.png" alt="raw" onerror="alert(1)">',
        "",
      ].join("\n"),
    );
    expect(html).not.toContain("<img");
    expect(html).not.toContain("example.com");
    expect(html).not.toContain("assets/");
    expect(html).not.toContain("sub/");
    expect(html).not.toMatch(/\b(?:src|srcset|href)\s*=/i);
    expect(html).not.toContain("onerror");
    expect(html).toContain("noteva-preview-media");
    expect(html).toContain('data-preview-placeholder="image"');
    expect(html).toContain("架构图");
    expect(html).toContain("流程.png");
    expect(html).toContain("raw");
  });

  it("neutralizes links while keeping their formatted text", () => {
    const html = renderNotePreviewHtml(
      "[**链接**文字](https://example.com/path) 与 [相对](./other.md)\n",
    );
    expect(html).not.toContain("<a");
    expect(html).not.toContain("href");
    expect(html).not.toContain("example.com");
    expect(html).not.toContain("other.md");
    expect(html).toContain('class="noteva-preview-link"');
    expect(html).toContain("<strong>链接</strong>");
    expect(html).toContain("文字");
    expect(html).toContain("相对");
  });

  it("strips scripts, frames, handlers, and form controls from raw html", () => {
    const html = renderNotePreviewHtml(
      [
        "<script>alert(1)</script>",
        "",
        '<iframe src="https://evil.example/frame"></iframe>',
        "",
        '<div onclick="steal()">可点击块</div>',
        "",
        '<a href="https://example.com/raw-link">原始链接</a>',
        "",
        '<input type="text" value="x">',
        "",
        '<img src="https://example.com/track.png" onerror="alert(2)">',
        "",
      ].join("\n"),
    );
    expect(html).not.toContain("<script");
    expect(html).not.toContain("alert(1)");
    expect(html).not.toContain("<iframe");
    expect(html).not.toContain("evil.example");
    expect(html).not.toContain("onclick");
    expect(html).not.toContain("onerror");
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("example.com");
    expect(html).not.toContain("<input");
    expect(html).not.toContain("<img");
    expect(html).toContain("可点击块");
    expect(html).toContain("原始链接");
  });

  it("keeps task lists static without live checkboxes", () => {
    const html = renderNotePreviewHtml("- [x] 完成\n- [ ] 未完成\n");
    expect(html).toContain('data-type="taskList"');
    expect(html).toContain('data-checked="true"');
    expect(html).toContain("完成");
    expect(html).not.toContain("<input");
  });

  it("keeps fenced code literal instead of executing embeds inside it", () => {
    const html = renderNotePreviewHtml(
      "```\n![[周报]]\n<script>alert(1)</script>\n```\n",
    );
    expect(html).toContain("<pre");
    expect(html).toContain("![[周报]]");
    expect(html).not.toContain("noteva-preview-embed");
    expect(html).not.toContain("<script");
  });
});
