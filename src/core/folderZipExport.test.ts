import { describe, expect, it } from "vitest";
import type { FolderZipProgress, FolderZipSummary } from "../ipc/commands";
import {
  FOLDER_ZIP_COPY,
  FOLDER_ZIP_SKIP_LABELS,
  buildFolderZipToast,
  defaultZipFileName,
  folderZipErrorMessage,
  formatByteSize,
  resolveFolderZipProgress,
  type FolderZipJobState,
} from "./folderZipExport";

function summary(overrides: Partial<FolderZipSummary> = {}): FolderZipSummary {
  return {
    jobId: "zip-1",
    sourceDir: "F:/Notes/日志",
    targetPath: "F:/Notes/日志.zip",
    rootName: "日志",
    filesCount: 3,
    dirsCount: 2,
    bytesTotal: 1000,
    zipBytes: 512,
    ignoredCount: 0,
    skippedCount: 0,
    skipped: [],
    skippedTruncated: false,
    cancelled: false,
    abortedReason: null,
    notProcessedCount: 0,
    ...overrides,
  };
}

function job(overrides: Partial<FolderZipJobState> = {}): FolderZipJobState {
  return {
    jobId: "zip-1",
    folderName: "日志",
    phase: "scanning",
    processed: 0,
    total: 0,
    currentRelPath: null,
    cancelRequested: false,
    ...overrides,
  };
}

function progress(overrides: Partial<FolderZipProgress> = {}): FolderZipProgress {
  return {
    jobId: "zip-1",
    phase: "scanning",
    processed: 12,
    total: 0,
    currentRelPath: "a.md",
    bytesDone: 0,
    bytesTotal: 500,
    ...overrides,
  };
}

describe("folderZipExport formatting helpers", () => {
  it("formats byte sizes with binary scaling", () => {
    expect(formatByteSize(0)).toBe("0 B");
    expect(formatByteSize(1023)).toBe("1023 B");
    expect(formatByteSize(1024)).toBe("1.0 KB");
    expect(formatByteSize(1536)).toBe("1.5 KB");
    expect(formatByteSize(1024 * 1024 - 1)).toBe("1023.9 KB");
    expect(formatByteSize(1024 * 1024)).toBe("1.0 MB");
    expect(formatByteSize(1.5 * 1024 * 1024)).toBe("1.5 MB");
    expect(formatByteSize(1024 * 1024 * 1024 - 1)).toBe("1023.9 MB");
    expect(formatByteSize(1024 * 1024 * 1024)).toBe("1.00 GB");
    expect(formatByteSize(2.5 * 1024 * 1024 * 1024)).toBe("2.50 GB");
    expect(formatByteSize(-1)).toBe("0 B");
    expect(formatByteSize(Number.NaN)).toBe("0 B");
  });

  it("derives the default dialog file name from the folder name", () => {
    expect(defaultZipFileName("日志")).toBe("日志.zip");
    expect(defaultZipFileName("My Notes")).toBe("My Notes.zip");
  });

  it("exposes all skip reason labels", () => {
    expect(FOLDER_ZIP_SKIP_LABELS).toEqual({
      symlink: "符号链接或联接",
      tooLarge: "文件超过 1 GiB",
      tooDeep: "目录层级超过 16 层",
      unreadable: "无法读取",
      invalidName: "文件名不合法或非 UTF-8",
    });
  });
});

describe("buildFolderZipToast", () => {
  it("reports a successful export with grouped counts and zip size", () => {
    const toast = buildFolderZipToast(
      summary({
        filesCount: 1234,
        dirsCount: 12,
        zipBytes: 1024 * 1024,
      }),
      "日志",
      "日志.zip",
    );
    expect(toast).toEqual({
      type: "success",
      message: "已导出「日志」到「日志.zip」",
      detail: "1,234 个文件、12 个文件夹，共 1.0 MB",
    });
  });

  it("reports an exported empty folder", () => {
    const toast = buildFolderZipToast(
      summary({ filesCount: 0, dirsCount: 0, zipBytes: 120 }),
      "空目录",
      "空目录.zip",
    );
    expect(toast).toEqual({
      type: "success",
      message: "已导出空文件夹「空目录」到「空目录.zip」",
      detail: "ZIP 内仅包含根目录条目",
    });
  });

  it("reports ignored items when a folder only contains ignored entries", () => {
    const toast = buildFolderZipToast(
      summary({
        filesCount: 0,
        dirsCount: 0,
        skippedCount: 0,
        skipped: [],
        ignoredCount: 3,
      }),
      "空目录",
      "空目录.zip",
    );
    expect(toast).toEqual({
      type: "success",
      message: "已导出空文件夹「空目录」到「空目录.zip」",
      detail: "ZIP 内仅包含根目录条目；另有 3 个忽略项未包含",
    });
  });

  it("groups ignored counts with thousands separators for ignored-only folders", () => {
    const toast = buildFolderZipToast(
      summary({
        filesCount: 0,
        dirsCount: 0,
        skippedCount: 0,
        skipped: [],
        ignoredCount: 1500,
      }),
      "空目录",
      "空目录.zip",
    );
    expect(toast.type).toBe("success");
    expect(toast.message).toBe("已导出空文件夹「空目录」到「空目录.zip」");
    expect(toast.detail).toBe(
      "ZIP 内仅包含根目录条目；另有 1,500 个忽略项未包含",
    );
  });

  it("lists the first skipped entry and appends ignored and truncation suffixes", () => {
    const toast = buildFolderZipToast(
      summary({
        skippedCount: 3,
        skipped: [
          { relPath: "link/a.txt", reason: "symlink", isDir: false },
          { relPath: "big.bin", reason: "tooLarge", isDir: false },
          { relPath: "deep", reason: "tooDeep", isDir: true },
        ],
        ignoredCount: 5,
        skippedTruncated: true,
      }),
      "日志",
      "日志.zip",
    );
    expect(toast).toEqual({
      type: "warning",
      message: "已导出「日志」到「日志.zip」（跳过 3 项）",
      detail: "如「link/a.txt」：符号链接或联接；另有 5 个忽略项未包含（仅列出前 200 项）",
    });
  });

  it("handles one skipped entry without extra suffixes", () => {
    const toast = buildFolderZipToast(
      summary({
        skippedCount: 1,
        skipped: [
          { relPath: "missing.md", reason: "unreadable", isDir: false },
        ],
      }),
      "日志",
      "日志.zip",
    );
    expect(toast.detail).toBe("如「missing.md」：无法读取");
    expect(toast.type).toBe("warning");
  });

  it("handles a truncated 200-entry skip list and still shows only the first entry", () => {
    const skipped = Array.from({ length: 200 }, (_, index) => ({
      relPath: `bad-${index}.md`,
      reason: "invalidName" as const,
      isDir: false,
    }));
    const toast = buildFolderZipToast(
      summary({
        skippedCount: 350,
        skipped,
        skippedTruncated: true,
      }),
      "日志",
      "日志.zip",
    );
    expect(toast.message).toBe("已导出「日志」到「日志.zip」（跳过 350 项）");
    expect(toast.detail).toBe("如「bad-0.md」：文件名不合法或非 UTF-8（仅列出前 200 项）");
  });

  it("appends ignored items even without a listed skip entry", () => {
    const toast = buildFolderZipToast(
      summary({ skippedCount: 2, skipped: [], ignoredCount: 4 }),
      "日志",
      "日志.zip",
    );
    expect(toast.detail).toBe("另有 4 个忽略项未包含");
  });

  it("reports all skipped when no content was written", () => {
    const toast = buildFolderZipToast(
      summary({
        filesCount: 0,
        dirsCount: 0,
        skippedCount: 4,
        skipped: [{ relPath: "x", reason: "tooDeep", isDir: true }],
      }),
      "日志",
      "日志.zip",
    );
    expect(toast).toEqual({
      type: "warning",
      message: "未导出任何文件（跳过 4 项）",
      detail: "如「x」：目录层级超过 16 层",
    });
  });

  it("reports cancellation without written files", () => {
    const toast = buildFolderZipToast(
      summary({
        cancelled: true,
        filesCount: 0,
        dirsCount: 0,
        skippedCount: 2,
      }),
      "日志",
      "日志.zip",
    );
    expect(toast).toEqual({
      type: "warning",
      message: "已取消导出",
      detail: "未生成 ZIP 文件，临时文件已清理。",
    });
  });

  it("reports cancellation after some files were written", () => {
    const toast = buildFolderZipToast(
      summary({ cancelled: true, filesCount: 42, notProcessedCount: 7 }),
      "日志",
      "日志.zip",
    );
    expect(toast).toEqual({
      type: "warning",
      message: "已取消导出",
      detail: "已完成 42 个文件的写入，但未发布。",
    });
  });

  it("reports disk-full aborts before skipped or success branches", () => {
    const toast = buildFolderZipToast(
      summary({
        abortedReason: "diskFull",
        skippedCount: 1,
        filesCount: 0,
        dirsCount: 0,
      }),
      "日志",
      "日志.zip",
    );
    expect(toast).toEqual({
      type: "error",
      message: "导出失败：目标磁盘空间不足",
      detail: "未生成 ZIP 文件，临时文件已清理；请清理磁盘空间后重试。",
    });
  });

  it("defensively maps the zipTooLarge abort reason", () => {
    const toast = buildFolderZipToast(
      summary({ abortedReason: "zipTooLarge" }),
      "日志",
      "日志.zip",
    );
    expect(toast).toEqual({
      type: "error",
      message: "文件夹过大，无法导出为 ZIP",
      detail: "超过 ZIP 格式上限（4 GiB 或 65535 个条目），未生成 ZIP 文件。",
    });
  });

  it("keeps all UI copy in the centralized copy object", () => {
    expect(FOLDER_ZIP_COPY.menuSection).toBe("文件夹");
    expect(FOLDER_ZIP_COPY.progress.writing("日志")).toBe("正在导出「日志」");
    expect(FOLDER_ZIP_COPY.progress.counter(1200, 3000)).toBe("1,200/3,000");
    expect(FOLDER_ZIP_COPY.toasts.detail(3, 1, "1.0 KB")).toBe(
      "3 个文件、1 个文件夹，共 1.0 KB",
    );
  });
});

describe("folderZipErrorMessage", () => {
  it("maps authorization errors to Chinese copy", () => {
    expect(
      folderZipErrorMessage({
        code: "PATH_OUTSIDE_WORKSPACE",
        message: "Path access denied outside authorized workspace: F:/x",
      }),
    ).toBe("没有权限访问该文件夹，请重新打开文件夹后再试");
    expect(
      folderZipErrorMessage({
        code: "PATH_OUTSIDE_WORKSPACE",
        message:
          "Path access denied outside authorized workspace: F:/Notes/out.zip",
      }),
    ).toBe("没有权限访问该文件夹，请重新打开文件夹后再试");
  });

  it("maps invalid path errors to target invalid by default", () => {
    expect(
      folderZipErrorMessage({
        code: "INVALID_PATH",
        message: "Invalid path: Target is a folder: F:/Notes/out",
      }),
    ).toBe("目标位置无效，请重新选择保存位置");
    expect(folderZipErrorMessage({ code: "INVALID_PATH" })).toBe(
      "目标位置无效，请重新选择保存位置",
    );
    expect(
      folderZipErrorMessage({
        code: "INVALID_PATH",
        message: "文件夹不存在或不是目录",
      }),
    ).toBe("文件夹不存在或已被移动");
  });

  it("passes through EXPORT_ERROR Chinese messages verbatim", () => {
    expect(
      folderZipErrorMessage({
        code: "EXPORT_ERROR",
        message:
          "不能把 ZIP 保存到正在导出的文件夹内部，请选择其他位置",
      }),
    ).toBe("不能把 ZIP 保存到正在导出的文件夹内部，请选择其他位置");
    expect(
      folderZipErrorMessage({
        code: "EXPORT_ERROR",
        message: "目标文件无法写入（可能被其他程序占用或只读）",
      }),
    ).toBe("目标文件无法写入（可能被其他程序占用或只读）");
  });

  it("falls back for empty or missing EXPORT_ERROR messages", () => {
    expect(folderZipErrorMessage({ code: "EXPORT_ERROR" })).toBe(
      "导出失败，请重试",
    );
    expect(
      folderZipErrorMessage({ code: "EXPORT_ERROR", message: "EXPORT_ERROR" }),
    ).toBe("导出失败，请重试");
  });

  it("maps lock, I/O and unknown errors", () => {
    expect(folderZipErrorMessage({ code: "LOCK_POISONED" })).toBe(
      "导出失败，请重试",
    );
    expect(
      folderZipErrorMessage({ code: "IO_ERROR", message: "disk busy" }),
    ).toBe("导出失败：disk busy");
    expect(folderZipErrorMessage(new Error("boom"))).toBe("导出失败，请重试");
    expect(folderZipErrorMessage(null)).toBe("导出失败，请重试");
  });

  it("contains the full §8.3 copy table", () => {
    expect(FOLDER_ZIP_COPY.errors).toMatchObject({
      sourceNotAuthorized: "没有权限访问该文件夹，请重新打开文件夹后再试",
      targetNotAuthorized: "目标位置未获得授权，请重新选择保存位置",
      sourceMissing: "文件夹不存在或已被移动",
      targetInvalid: "目标位置无效，请重新选择保存位置",
      writeFailed: "无法写入目标位置，请检查文件夹权限后重试",
      diskFull: "导出失败：目标磁盘空间不足",
      targetLocked: "目标文件无法写入（可能被其他程序占用或只读）",
      zipTooLarge: "文件夹过大，无法导出为 ZIP",
      lockPoisoned: "导出失败，请重试",
      ioErrorPrefix: "导出失败：",
      fallback: "导出失败，请重试",
    });
    expect(FOLDER_ZIP_COPY.desktopOnly).toBe(
      "导出文件夹为 ZIP 仅在桌面版可用",
    );
  });
});

describe("resolveFolderZipProgress", () => {
  it("ignores events for another job id and returns the previous state", () => {
    const prev = job({ processed: 3, total: 10, cancelRequested: true });
    expect(resolveFolderZipProgress(prev, progress({ jobId: "zip-other" }))).toBe(
      prev,
    );
  });

  it("applies phase, total, processed and current path updates", () => {
    const prev = job({ phase: "scanning", processed: 1, total: 0 });
    const next = resolveFolderZipProgress(
      prev,
      progress({
        phase: "writing",
        processed: 0,
        total: 20,
        currentRelPath: "dir/a.md",
      }),
    );
    expect(next).toEqual({
      ...prev,
      phase: "writing",
      processed: 0,
      total: 20,
      currentRelPath: "dir/a.md",
    });
  });

  it("preserves cancelRequested while progress keeps arriving", () => {
    const prev = job({
      phase: "writing",
      processed: 4,
      total: 10,
      cancelRequested: true,
    });
    const next = resolveFolderZipProgress(
      prev,
      progress({
        jobId: "zip-1",
        phase: "writing",
        processed: 5,
        total: 10,
        currentRelPath: "b.md",
      }),
    );
    expect(next.cancelRequested).toBe(true);
    expect(next.processed).toBe(5);
    expect(next.folderName).toBe("日志");
    expect(next.jobId).toBe("zip-1");
  });
});
