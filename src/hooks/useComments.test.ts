import { describe, expect, it } from "vitest";
import type { DocumentSession } from "../types/document";
import { getCommentCreationBlockReason } from "./useComments";

function session(overrides: Partial<DocumentSession> = {}): DocumentSession {
  return {
    key: "F:/Notes/welcome.md",
    path: "F:/Notes/welcome.md",
    fileName: "welcome.md",
    extension: "md",
    editorKind: "md",
    content: "# Welcome",
    diskSha256: "hash",
    encoding: "utf-8",
    eol: "lf",
    sizeBytes: 9,
    isLargeFile: false,
    isDirty: false,
    pinned: false,
    reloadVersion: 0,
    saveState: "clean",
    lastSavedAt: null,
    ...overrides,
  };
}

describe("getCommentCreationBlockReason", () => {
  it("allows comment creation for a saved nested markdown document", () => {
    expect(getCommentCreationBlockReason(session(), false, false)).toBeNull();
    expect(getCommentCreationBlockReason(session(), false)).toBeNull();
  });

  it("blocks comment creation in immersive focus mode", () => {
    expect(getCommentCreationBlockReason(session(), false, true)).toBe(
      "沉浸专注模式下不可添加评论",
    );
  });

  it("keeps existing block reasons and their priority ahead of focus mode", () => {
    expect(getCommentCreationBlockReason(null, false, true)).toBe(
      "请先打开 Markdown 文档",
    );
    expect(
      getCommentCreationBlockReason(
        session({ editorKind: "code" }),
        false,
        true,
      ),
    ).toBe("仅支持 Markdown 文档");
    expect(
      getCommentCreationBlockReason(session({ path: null }), false, true),
    ).toBe("请先保存文档后再添加评论");
    expect(
      getCommentCreationBlockReason(
        session({ isLargeFile: true }),
        false,
        true,
      ),
    ).toBe("大文件只读保护模式下不启用评论");
    expect(
      getCommentCreationBlockReason(session(), true, true),
    ).toBe("阅读模式下不可添加评论");
  });
});
