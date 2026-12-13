import { describe, expect, it } from "vitest";
import type { DocumentSession } from "../types/document";
import { buildStandaloneHtml, inlineLocalImages } from "./exportUtils";

function session(content: string, path: string | null = null): DocumentSession {
  return {
    key: path ?? "untitled:1",
    path,
    fileName: "note.md",
    extension: "md",
    editorKind: "md",
    content,
    diskSha256: "",
    encoding: "utf-8",
    eol: "lf",
    sizeBytes: 0,
    isLargeFile: false,
    isDirty: false,
    reloadVersion: 0,
    saveState: "clean",
    lastSavedAt: null,
  };
}

describe("buildStandaloneHtml", () => {
  it("styles callouts, task lists, and aligned tables", () => {
    const html = buildStandaloneHtml(
      session(
        [
          "> [!TIP]",
          "> 提示内容",
          "",
          "- [x] 完成项",
          "- [ ] 未完成",
          "",
          "| 左 | 中 | 右 |",
          "| :-- | :-: | --: |",
          "| a | b | c |",
        ].join("\n"),
      ),
    );
    expect(html).toContain('blockquote[data-callout="tip"]');
    expect(html).toContain('ul[data-type="taskList"]');
    expect(html).toContain('th[data-align="center"]');
    expect(html).toContain('td[data-align="right"]');
    // Callouts carry a Chinese type title above their content.
    expect(html).toContain('blockquote[data-callout="info"]::before');
    expect(html).toContain('content: "提示"');
    expect(html).toContain('content: "危险"');
  });
});

describe("inlineLocalImages", () => {
  it("inlines relative images and leaves remote ones alone", async () => {
    const seen: [string, string][] = [];
    const body =
      '<p><img src="assets/pic.png" alt="p"></p>' +
      '<p><img src="https://example.com/x.png"></p>';
    const out = await inlineLocalImages(
      body,
      "C:/docs/note.md",
      async (docPath, relPath) => {
        seen.push([docPath, relPath]);
        return "data:image/png;base64,AAAA";
      },
    );
    expect(seen).toEqual([["C:/docs/note.md", "assets/pic.png"]]);
    expect(out).toContain('src="data:image/png;base64,AAAA"');
    expect(out).toContain('src="https://example.com/x.png"');
  });

  it("passes the raw src and keeps the original on failure", async () => {
    const seen: [string, string][] = [];
    const body = '<img src="./assets/%E5%9B%BE%20%E7%89%87.png">';
    const out = await inlineLocalImages(
      body,
      "C:/docs/note.md",
      async (docPath, relPath) => {
        seen.push([docPath, relPath]);
        throw new Error("denied");
      },
    );
    expect(seen).toEqual([
      ["C:/docs/note.md", "./assets/%E5%9B%BE%20%E7%89%87.png"],
    ]);
    expect(out).toContain("./assets/%E5%9B%BE%20%E7%89%87.png");
  });
});
