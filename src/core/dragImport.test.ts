// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FolderImportSummary, ImportFailure } from "../ipc/commands";
import {
  DRAG_IMPORT_COPY,
  buildDragImportConfirm,
  buildDragImportToast,
  dedupeDropPaths,
  dragImportErrorMessage,
  formatDragImportChip,
  gapPositionFromRatio,
  prefersReducedMotion,
  resolveExternalDropTarget,
  type ExternalDropTarget,
} from "./dragImport";

const ctx = { hasFolder: true, sidebarVisible: true };

function domRect(top: number, height: number): DOMRect {
  return {
    x: 0,
    y: top,
    top,
    left: 0,
    right: 200,
    bottom: top + height,
    width: 200,
    height,
    toJSON: () => ({}),
  } as DOMRect;
}

function buildRow(
  rowKind: string | null,
  relPath: string | null,
  top = 100,
  height = 40,
): { sidebar: HTMLElement; row: HTMLElement; hit: HTMLElement } {
  const sidebar = document.createElement("aside");
  sidebar.className = "sidebar";
  const row = document.createElement("div");
  row.className = "tree-row-wrap";
  if (rowKind !== null) row.setAttribute("data-row-kind", rowKind);
  if (relPath !== null) row.setAttribute("data-rel-path", relPath);
  Object.defineProperty(row, "getBoundingClientRect", {
    configurable: true,
    value: () => domRect(top, height),
  });
  const hit = document.createElement("span");
  row.appendChild(hit);
  sidebar.appendChild(row);
  document.body.appendChild(sidebar);
  return { sidebar, row, hit };
}

afterEach(() => {
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("gapPositionFromRatio", () => {
  it("splits a directory row into before 25%, middle 50% and after 25%", () => {
    expect(gapPositionFromRatio(0, true)).toBe("before");
    expect(gapPositionFromRatio(0.24, true)).toBe("before");
    expect(gapPositionFromRatio(0.25, true)).toBeNull();
    expect(gapPositionFromRatio(0.5, true)).toBeNull();
    expect(gapPositionFromRatio(0.75, true)).toBeNull();
    expect(gapPositionFromRatio(0.76, true)).toBe("after");
    expect(gapPositionFromRatio(1, true)).toBe("after");
    expect(gapPositionFromRatio(0.250001, true)).toBeNull();
    expect(gapPositionFromRatio(0.749999, true)).toBeNull();
  });

  it("splits a file row at 0.5 (0.49 before, 0.5 after)", () => {
    expect(gapPositionFromRatio(0, false)).toBe("before");
    expect(gapPositionFromRatio(0.49, false)).toBe("before");
    expect(gapPositionFromRatio(0.5, false)).toBe("after");
    expect(gapPositionFromRatio(1, false)).toBe("after");
  });
});

describe("resolveExternalDropTarget", () => {
  it("resolves the middle of a directory row as dir", () => {
    const { hit } = buildRow("dir", "docs", 100, 40);
    expect(resolveExternalDropTarget(hit, { x: 20, y: 120 }, ctx)).toEqual({
      kind: "dir",
      relPath: "docs",
    } satisfies ExternalDropTarget);
  });

  it("resolves directory row top/bottom 25% as gaps into the parent dir", () => {
    const { hit } = buildRow("dir", "docs/notes", 100, 40);
    expect(resolveExternalDropTarget(hit, { x: 20, y: 101 }, ctx)).toEqual({
      kind: "gap",
      relPath: "docs/notes",
      position: "before",
      destRelDir: "docs",
    });
    expect(resolveExternalDropTarget(hit, { x: 20, y: 140 }, ctx)).toEqual({
      kind: "gap",
      relPath: "docs/notes",
      position: "after",
      destRelDir: "docs",
    });
  });

  it("resolves root-level directory gaps with destRelDir = ''", () => {
    const { hit } = buildRow("dir", "docs", 100, 40);
    expect(resolveExternalDropTarget(hit, { x: 20, y: 100 }, ctx)).toEqual({
      kind: "gap",
      relPath: "docs",
      position: "before",
      destRelDir: "",
    });
    expect(resolveExternalDropTarget(hit, { x: 20, y: 139 }, ctx)).toEqual({
      kind: "gap",
      relPath: "docs",
      position: "after",
      destRelDir: "",
    });
  });

  it("resolves file row halves as gaps and keeps the nested parent dir", () => {
    const { hit } = buildRow("file", "docs/readme.md", 200, 20);
    expect(resolveExternalDropTarget(hit, { x: 20, y: 205 }, ctx)).toEqual({
      kind: "gap",
      relPath: "docs/readme.md",
      position: "before",
      destRelDir: "docs",
    });
    expect(resolveExternalDropTarget(hit, { x: 20, y: 210 }, ctx)).toEqual({
      kind: "gap",
      relPath: "docs/readme.md",
      position: "after",
      destRelDir: "docs",
    });
  });

  it("falls back to root for sidebar blank areas, filters, headers and pinned rows", () => {
    const sidebar = document.createElement("aside");
    sidebar.className = "sidebar";
    const blank = document.createElement("div");
    const pinned = document.createElement("div");
    pinned.className = "tree-row-wrap file-row pinned-row";
    sidebar.append(blank, pinned);
    document.body.appendChild(sidebar);
    expect(resolveExternalDropTarget(sidebar, { x: 5, y: 5 }, ctx)).toEqual({
      kind: "root",
    });
    expect(resolveExternalDropTarget(blank, { x: 5, y: 5 }, ctx)).toEqual({
      kind: "root",
    });
    expect(resolveExternalDropTarget(pinned, { x: 5, y: 5 }, ctx)).toEqual({
      kind: "root",
    });
  });

  it("returns null for main-area elements, missing hits, or unavailable sidebar", () => {
    const main = document.createElement("main");
    document.body.appendChild(main);
    expect(resolveExternalDropTarget(main, { x: 1, y: 1 }, ctx)).toBeNull();
    expect(resolveExternalDropTarget(null, { x: 1, y: 1 }, ctx)).toBeNull();

    const { hit } = buildRow("dir", "docs", 100, 40);
    expect(
      resolveExternalDropTarget(hit, { x: 20, y: 120 }, {
        hasFolder: false,
        sidebarVisible: true,
      }),
    ).toBeNull();
    expect(
      resolveExternalDropTarget(hit, { x: 20, y: 120 }, {
        hasFolder: true,
        sidebarVisible: false,
      }),
    ).toBeNull();
  });

  it("does not resolve rows outside any .sidebar", () => {
    const row = document.createElement("div");
    row.setAttribute("data-row-kind", "dir");
    row.setAttribute("data-rel-path", "docs");
    document.body.appendChild(row);
    expect(resolveExternalDropTarget(row, { x: 20, y: 120 }, ctx)).toBeNull();
  });

  it("treats a missing or empty relPath as root", () => {
    const missing = buildRow("dir", null, 100, 40);
    expect(resolveExternalDropTarget(missing.hit, { x: 20, y: 120 }, ctx)).toEqual({
      kind: "root",
    });
    const empty = buildRow("file", "", 100, 40);
    expect(resolveExternalDropTarget(empty.hit, { x: 20, y: 120 }, ctx)).toEqual({
      kind: "root",
    });
  });

  it("falls back to a before gap when rect.height <= 0 without throwing", () => {
    const dirRow = buildRow("dir", "docs/sub", 100, 0);
    expect(resolveExternalDropTarget(dirRow.hit, { x: 20, y: 120 }, ctx)).toEqual({
      kind: "gap",
      relPath: "docs/sub",
      position: "before",
      destRelDir: "docs",
    });
    const fileRow = buildRow("file", "docs/a.md", 100, 0);
    expect(resolveExternalDropTarget(fileRow.hit, { x: 20, y: 120 }, ctx)).toEqual({
      kind: "gap",
      relPath: "docs/a.md",
      position: "before",
      destRelDir: "docs",
    });
  });
});

describe("dedupeDropPaths", () => {
  it("dedupes case-insensitively after slash normalization and preserves first-seen order", () => {
    const paths = [
      "C:\\Users\\Me\\Note.md",
      "c:/users/me/note.md/",
      "D:/Docs\\B",
      "d:/docs/b//",
      "E:/C",
      "",
      "   ",
    ];
    expect(dedupeDropPaths(paths)).toEqual([
      "C:\\Users\\Me\\Note.md",
      "D:/Docs\\B",
      "E:/C",
    ]);
  });

  it("keeps separate top-level entries even when one is nested under another", () => {
    expect(dedupeDropPaths(["F:/Notes/a", "F:/Notes/a/b"])).toEqual([
      "F:/Notes/a",
      "F:/Notes/a/b",
    ]);
  });
});

describe("DRAG_IMPORT_COPY / confirmation / chip", () => {
  it("centralizes the chip text helper", () => {
    expect(formatDragImportChip("资料")).toBe("导入到「资料」");
    expect(DRAG_IMPORT_COPY.pillMainArea).toBe("松开以打开文件或文件夹");
  });

  it("builds a single-item confirmation from the base name", () => {
    expect(buildDragImportConfirm(["C:\\Users\\me\\note.md"], "资料")).toEqual({
      title: "导入「note.md」的副本到「资料」？",
      message: "原文件不会被移动。目标已有同名项时会自动改名。",
      confirmLabel: "导入副本",
      cancelLabel: "取消",
      destructive: false,
    });
  });

  it("lists up to three base names and appends 等 only when there are more", () => {
    const three = buildDragImportConfirm(
      ["C:/a/one.md", "C:/b/two/", "C:/c/three.md"],
      "资料",
    );
    expect(three.title).toBe("导入 3 个项目的副本到「资料」？");
    expect(three.message).toBe(
      "one.md、two、three.md。原文件不会被移动；目标已有同名项时会自动改名。",
    );
    expect(three.destructive).toBe(false);

    const four = buildDragImportConfirm(
      ["C:/a/one.md", "C:/b/two.md", "C:/c/three.md", "C:/d/four.md"],
      "资料",
    );
    expect(four.title).toBe("导入 4 个项目的副本到「资料」？");
    expect(four.message).toBe(
      "one.md、two.md、three.md 等。原文件不会被移动；目标已有同名项时会自动改名。",
    );
    expect(four.confirmLabel).toBe("导入副本");
    expect(four.cancelLabel).toBe("取消");
  });
});

function summary(
  overrides: Partial<FolderImportSummary> = {},
): FolderImportSummary {
  return {
    jobId: "drag-test",
    targetDir: "F:/Notes/资料",
    entriesTotal: 1,
    importedCount: 0,
    renamedCount: 0,
    renamedDirCount: 0,
    createdDirCount: 0,
    mergedDirCount: 0,
    skippedCount: 0,
    skipped: [],
    skippedTruncated: false,
    failed: [],
    failedCount: 0,
    failedTruncated: false,
    renamed: [],
    renamedTruncated: false,
    bytesCopied: 0,
    cancelled: false,
    abortedReason: null,
    notProcessedCount: 0,
    ...overrides,
  };
}

const FAILURE: ImportFailure = {
  relPath: "清单/bad.md",
  code: "SOURCE_CHANGED",
  message: "来源文件已变化或不存在",
};

describe("buildDragImportToast", () => {
  it("reports a clean import as success", () => {
    expect(
      buildDragImportToast(summary({ importedCount: 3 }), "资料"),
    ).toEqual({
      type: "success",
      message: "已导入 3 个文件到「资料」",
    });
  });

  it("reports renamed files and folders", () => {
    expect(
      buildDragImportToast(
        summary({ importedCount: 3, renamedCount: 1, renamedDirCount: 1 }),
        "资料",
      ),
    ).toEqual({
      type: "success",
      message: "已导入 3 个文件到「资料」（2 个已重命名）",
    });
  });

  it("reports mixed success with skips as success and lists each part", () => {
    expect(
      buildDragImportToast(
        summary({
          importedCount: 4,
          renamedCount: 1,
          skippedCount: 1000,
          skippedTruncated: true,
        }),
        "资料",
      ),
    ).toEqual({
      type: "success",
      message: "已导入 4 个文件到「资料」（1 个已重命名，跳过 1,000 项）",
    });
  });

  it("downgrades mixed success with failures to warning and shows the first failure", () => {
    const toast = buildDragImportToast(
      summary({
        importedCount: 2,
        renamedDirCount: 1,
        skippedCount: 3,
        failedCount: 5,
        failedTruncated: true,
        failed: [FAILURE],
      }),
      "资料",
    );
    expect(toast).toEqual({
      type: "warning",
      message:
        "已导入 2 个文件到「资料」（1 个已重命名，跳过 3 项，5 个失败）",
      detail: "如「清单/bad.md」：来源文件已变化或不存在",
    });
  });

  it("falls back to the failure-code label when the backend message is empty", () => {
    const toast = buildDragImportToast(
      summary({
        importedCount: 1,
        failedCount: 1,
        failed: [{ ...FAILURE, message: "  " }],
      }),
      "资料",
    );
    expect(toast).toEqual({
      type: "warning",
      message: "已导入 1 个文件到「资料」（1 个失败）",
      detail: "如「清单/bad.md」：来源文件已变化或不存在",
    });
  });

  it("reports folder-only imports and the merged-folder detail", () => {
    expect(
      buildDragImportToast(
        summary({ createdDirCount: 2, mergedDirCount: 1 }),
        "资料",
      ),
    ).toEqual({
      type: "success",
      message: "已在「资料」创建 2 个文件夹",
      detail: "（合并 1 个文件夹）",
    });
    expect(
      buildDragImportToast(summary({ createdDirCount: 2 }), "资料"),
    ).toEqual({
      type: "success",
      message: "已在「资料」创建 2 个文件夹",
    });
  });

  it("downgrades created folders with failures to warning and shows the first failure", () => {
    expect(
      buildDragImportToast(
        summary({ createdDirCount: 1, failedCount: 1, failed: [FAILURE] }),
        "资料",
      ),
    ).toEqual({
      type: "warning",
      message: "已在「资料」创建 1 个文件夹（1 个失败）",
      detail: "如「清单/bad.md」：来源文件已变化或不存在",
    });
  });

  it("reports created folders with skipped items as success without extra detail", () => {
    expect(
      buildDragImportToast(
        summary({ createdDirCount: 1, skippedCount: 4 }),
        "资料",
      ),
    ).toEqual({
      type: "success",
      message: "已在「资料」创建 1 个文件夹（跳过 4 项）",
    });
  });

  it("combines rename, skip and failure parts plus merged and first-failure detail for created folders", () => {
    expect(
      buildDragImportToast(
        summary({
          createdDirCount: 1,
          mergedDirCount: 1,
          renamedCount: 1,
          skippedCount: 3,
          failedCount: 2,
          failed: [FAILURE],
        }),
        "资料",
      ),
    ).toEqual({
      type: "warning",
      message:
        "已在「资料」创建 1 个文件夹（1 个已重命名，跳过 3 项，2 个失败）",
      detail:
        "（合并 1 个文件夹）；如「清单/bad.md」：来源文件已变化或不存在",
    });
  });

  it("falls back to the failure-code label for created folders when the backend message is empty", () => {
    expect(
      buildDragImportToast(
        summary({
          createdDirCount: 1,
          failedCount: 1,
          failed: [{ ...FAILURE, message: "  " }],
        }),
        "资料",
      ),
    ).toEqual({
      type: "warning",
      message: "已在「资料」创建 1 个文件夹（1 个失败）",
      detail: "如「清单/bad.md」：来源文件已变化或不存在",
    });
  });

  it("reports a skipped-only result as warning with the skipped count", () => {
    expect(
      buildDragImportToast(
        summary({
          skippedCount: 4,
          skipped: [{ relPath: ".hidden", reason: "hidden", isDir: false }],
        }),
        "资料",
      ),
    ).toEqual({
      type: "warning",
      message: "未导入任何项目到「资料」",
      detail: "跳过 4 项",
    });
  });

  it("reports a complete failure as error with the first failure detail", () => {
    expect(
      buildDragImportToast(
        summary({
          failedCount: 2,
          failed: [FAILURE],
          failedTruncated: true,
        }),
        "资料",
      ),
    ).toEqual({
      type: "error",
      message: "导入「资料」失败：2 个项目未能复制",
      detail: "如「清单/bad.md」：来源文件已变化或不存在",
    });
  });

  it("reports cancellation with imported and unprocessed counts", () => {
    expect(
      buildDragImportToast(
        summary({ importedCount: 2, notProcessedCount: 3, cancelled: true }),
        "资料",
      ),
    ).toEqual({
      type: "warning",
      message: "已取消导入",
      detail:
        "已复制 2 个文件到「资料」；其余 3 个未处理（已复制的文件保留在目标中）。",
    });
  });

  it("reports DISK_FULL abort with completed and unprocessed counts", () => {
    expect(
      buildDragImportToast(
        summary({
          importedCount: 2,
          notProcessedCount: 3,
          abortedReason: "DISK_FULL",
        }),
        "资料",
      ),
    ).toEqual({
      type: "error",
      message: "导入已中止：目标磁盘空间不足",
      detail:
        "已完成 2 个文件，3 个未处理。请清理磁盘空间后重新拖入。",
    });
  });

  it("prioritizes cancelled over DISK_FULL over normal failure statistics", () => {
    const cancelled = buildDragImportToast(
      summary({
        cancelled: true,
        abortedReason: "DISK_FULL",
        importedCount: 1,
        failedCount: 1,
        failed: [FAILURE],
        notProcessedCount: 2,
      }),
      "资料",
    );
    expect(cancelled.message).toBe("已取消导入");
    expect(cancelled.type).toBe("warning");

    const diskFull = buildDragImportToast(
      summary({
        abortedReason: "DISK_FULL",
        importedCount: 1,
        failedCount: 1,
        failed: [FAILURE],
        notProcessedCount: 2,
      }),
      "资料",
    );
    expect(diskFull.message).toBe("导入已中止：目标磁盘空间不足");
    expect(diskFull.type).toBe("error");
  });
});

describe("dragImportErrorMessage", () => {
  it("maps PATH_OUTSIDE_WORKSPACE to the dedicated authorization copy", () => {
    expect(
      dragImportErrorMessage({
        code: "PATH_OUTSIDE_WORKSPACE",
        message: "Path outside workspace: C:/secret",
      }),
    ).toBe(
      "拖入的文件或目标文件夹未获得访问授权，请重新拖入或重新打开文件夹",
    );
  });

  it("shows the backend Chinese message for IMPORT_ERROR", () => {
    expect(
      dragImportErrorMessage({
        code: "IMPORT_ERROR",
        message: "  不能把文件夹导入到它自己里面  ",
      }),
    ).toBe("不能把文件夹导入到它自己里面");
    expect(
      dragImportErrorMessage({ code: "IMPORT_ERROR", message: "  " }),
    ).toBe("导入失败");
  });

  it("maps LOCK_POISONED, IO_ERROR and unknown errors", () => {
    expect(
      dragImportErrorMessage({ code: "LOCK_POISONED", message: "poisoned" }),
    ).toBe("内部状态异常，请重试");
    expect(
      dragImportErrorMessage({ code: "IO_ERROR", message: "disk full" }),
    ).toBe("文件操作失败：disk full");
    expect(dragImportErrorMessage(new Error("disk full"))).toBe("导入失败");
    expect(
      dragImportErrorMessage({ code: "UNKNOWN_CODE", message: "details" }),
    ).toBe("导入失败");
    expect(dragImportErrorMessage(new Error("details"))).toBe("导入失败");
    expect(dragImportErrorMessage("details")).toBe("导入失败");
    expect(dragImportErrorMessage(null)).toBe("导入失败");
  });
});

describe("prefersReducedMotion", () => {
  it("reads window.matchMedia and defaults to false when unavailable", () => {
    const original = window.matchMedia;
    const stub = vi.fn().mockReturnValue({ matches: true });
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: stub,
    });
    expect(prefersReducedMotion()).toBe(true);
    expect(stub).toHaveBeenCalledWith("(prefers-reduced-motion: reduce)");

    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn().mockReturnValue({ matches: false }),
    });
    expect(prefersReducedMotion()).toBe(false);

    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: undefined,
    });
    expect(prefersReducedMotion()).toBe(false);
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: original,
    });
  });
});
