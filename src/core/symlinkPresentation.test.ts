import { describe, expect, it } from "vitest";
import {
  BROKEN_SYMLINK_CODE,
  BROKEN_SYMLINK_MESSAGE,
  decideFileRowClick,
  errorCodeOf,
  fileLinkBadge,
  fileLinkState,
  fileRowTitle,
  formatFileActionError,
  isBrokenLink,
  isBrokenSymlinkError,
  rawErrorMessage,
} from "./symlinkPresentation";

describe("fileLinkState / fileLinkBadge", () => {
  it("classifies a plain file as having no link badge", () => {
    expect(fileLinkState({})).toBe("none");
    expect(fileLinkState({ isSymlink: false, linkBroken: false })).toBe("none");
    expect(fileLinkBadge({})).toBeNull();
  });

  it("marks a live symlink and labels it 符号链接", () => {
    const node = { isSymlink: true, linkBroken: false };
    expect(fileLinkState(node)).toBe("symlink");
    expect(isBrokenLink(node)).toBe(false);
    expect(fileLinkBadge(node)).toEqual({
      state: "symlink",
      label: "符号链接",
    });
  });

  it("marks a broken symlink and labels it 失效链接：目标不存在", () => {
    const node = { isSymlink: true, linkBroken: true };
    expect(fileLinkState(node)).toBe("broken");
    expect(isBrokenLink(node)).toBe(true);
    expect(fileLinkBadge(node)).toEqual({
      state: "broken",
      label: "失效链接：目标不存在",
    });
  });

  it("treats linkBroken as broken even when isSymlink is omitted", () => {
    expect(fileLinkState({ linkBroken: true })).toBe("broken");
    expect(fileLinkBadge({ linkBroken: true })?.state).toBe("broken");
  });
});

describe("fileRowTitle", () => {
  it("keeps the split-pane hint for plain and live symlink rows", () => {
    expect(fileRowTitle({ relPath: "a.md" })).toBe(
      "a.md（Ctrl+点击在右侧分屏打开）",
    );
    expect(
      fileRowTitle({ relPath: "link.md", isSymlink: true, linkBroken: false }),
    ).toBe("link.md（符号链接 · Ctrl+点击在右侧分屏打开）");
  });

  it("explains the broken state instead of the open hint", () => {
    expect(
      fileRowTitle({ relPath: "dead.md", isSymlink: true, linkBroken: true }),
    ).toBe("dead.md（失效链接：目标不存在）");
  });

  it("adds the pinned qualifier to both normal and broken rows", () => {
    expect(fileRowTitle({ relPath: "a.md" }, { pinned: true })).toBe(
      "a.md（置顶 · Ctrl+点击在右侧分屏打开）",
    );
    expect(
      fileRowTitle(
        { relPath: "link.md", isSymlink: true, linkBroken: false },
        { pinned: true },
      ),
    ).toBe("link.md（置顶 · 符号链接 · Ctrl+点击在右侧分屏打开）");
    expect(
      fileRowTitle(
        { relPath: "dead.md", isSymlink: true, linkBroken: true },
        { pinned: true },
      ),
    ).toBe("dead.md（置顶 · 失效链接：目标不存在）");
  });
});

describe("decideFileRowClick", () => {
  it("blocks broken links with the target-missing toast message", () => {
    expect(
      decideFileRowClick({ isSymlink: true, linkBroken: true }),
    ).toEqual({ kind: "blocked", message: "链接目标已不存在" });
    expect(
      decideFileRowClick(
        { isSymlink: true, linkBroken: true },
        { split: true },
      ),
    ).toEqual({ kind: "blocked", message: BROKEN_SYMLINK_MESSAGE });
  });

  it("opens plain files and live symlinks in the current pane", () => {
    expect(decideFileRowClick({})).toEqual({ kind: "open", split: false });
    expect(
      decideFileRowClick({ isSymlink: true, linkBroken: false }),
    ).toEqual({ kind: "open", split: false });
  });

  it("forwards Ctrl/Cmd+click as a split open for openable entries", () => {
    expect(decideFileRowClick({}, { split: true })).toEqual({
      kind: "open",
      split: true,
    });
    expect(
      decideFileRowClick({ isSymlink: true, linkBroken: false }, { split: true }),
    ).toEqual({ kind: "open", split: true });
  });
});

describe("BROKEN_SYMLINK error mapping", () => {
  const backendError = {
    code: BROKEN_SYMLINK_CODE,
    message: "Symlink target does not exist: C:/vault/dead.md",
    diskSha256: null,
  };

  it("reads Tauri's serialized error code", () => {
    expect(errorCodeOf(backendError)).toBe("BROKEN_SYMLINK");
    expect(errorCodeOf(new Error("x"))).toBeNull();
    expect(errorCodeOf(null)).toBeNull();
    expect(errorCodeOf("BROKEN_SYMLINK")).toBeNull();
    expect(isBrokenSymlinkError(backendError)).toBe(true);
    expect(isBrokenSymlinkError({ code: "PATH_OUTSIDE_WORKSPACE" })).toBe(false);
  });

  it("maps BROKEN_SYMLINK to the Chinese missing-target message", () => {
    expect(formatFileActionError("无法打开文件", backendError)).toBe(
      "无法打开文件：链接目标已不存在",
    );
    expect(formatFileActionError("保存失败", backendError)).toBe(
      "保存失败：链接目标已不存在",
    );
  });

  it("preserves the raw message for every other failure", () => {
    expect(
      formatFileActionError("无法打开文件", {
        code: "PATH_OUTSIDE_WORKSPACE",
        message: "Path access denied outside authorized workspace: C:/x",
      }),
    ).toBe(
      "无法打开文件：Path access denied outside authorized workspace: C:/x",
    );
    expect(formatFileActionError("无法打开文件", new Error("磁盘已满"))).toBe(
      "无法打开文件：磁盘已满",
    );
    expect(formatFileActionError("保存失败", "网络错误")).toBe(
      "保存失败：网络错误",
    );
  });

  it("falls back through message, code and string forms", () => {
    expect(rawErrorMessage({ message: "boom" })).toBe("boom");
    expect(rawErrorMessage({ code: "IO_ERROR" })).toBe("IO_ERROR");
    expect(rawErrorMessage("plain")).toBe("plain");
    expect(rawErrorMessage({ message: "  ", code: "IO_ERROR" })).toBe(
      "IO_ERROR",
    );
  });
});
