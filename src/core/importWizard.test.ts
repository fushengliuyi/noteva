import { describe, expect, it } from "vitest";
import type {
  ImportAnalysis,
  ImportFailure,
  ImportSkippedEntry,
  ImportSummary,
} from "../ipc/commands";
import type { AuthorizedPath, FileNode } from "../types/workspace";
import {
  IMPORT_COPY,
  IMPORT_PALETTE_COMMAND_ID,
  IMPORT_PALETTE_COMMAND_KEYWORDS,
  buildFailedDetailText,
  createImportPaletteCommand,
  formatGroupedNumber,
  formatImportBytes,
  generateImportJobId,
  groupSkippedEntries,
  importConflictText,
  importErrorMessage,
  importFailureMessage,
  importFolderCreateErrorText,
  importKindBadge,
  importKindBasis,
  importOtherAttachmentCount,
  importPathBaseName,
  importResultHeading,
  importScanTruncatedText,
  importStepAnnouncement,
  importStepTitle,
  importSubfolderParentRelDir,
  importTargetAbsPath,
  importTargetDisplay,
  importTargetErrorMessage,
  isPathInsideFolder,
  listImportTargets,
  normalizeImportPath,
  planImportCompletion,
  shortenMiddle,
  validateImportFolderName,
} from "./importWizard";

const FOLDER: AuthorizedPath = { path: "F:/Notes", isDir: true, name: "Notes" };

function skipped(relPath: string, reason: ImportSkippedEntry["reason"]): ImportSkippedEntry {
  return { relPath, reason, isDir: false };
}

function analysis(overrides: Partial<ImportAnalysis> = {}): ImportAnalysis {
  return {
    sourceDir: "F:/来源",
    kind: "markdown",
    markers: [],
    warnings: [],
    markdownCount: 0,
    markdownBytes: 0,
    imageCount: 0,
    attachmentCount: 0,
    attachmentBytes: 0,
    totalBytes: 0,
    dirCount: 0,
    hasImportable: true,
    skipped: [],
    skippedTotal: 0,
    skippedTruncated: false,
    scanTruncated: false,
    scanLimit: 50000,
    conflict: null,
    ...overrides,
  };
}

function summary(overrides: Partial<ImportSummary> = {}): ImportSummary {
  return {
    jobId: "job-1",
    sourceDir: "F:/来源",
    targetDir: "F:/Notes",
    kind: "markdown",
    cancelled: false,
    abortedReason: null,
    importedCount: 3,
    renamedCount: 0,
    renamedDirCount: 0,
    createdDirCount: 1,
    mergedDirCount: 0,
    skippedExistingCount: 0,
    skippedCount: 0,
    skipped: [],
    skippedTruncated: false,
    failed: [],
    failedCount: 0,
    failedTruncated: false,
    bytesCopied: 100,
    notProcessedCount: 0,
    ...overrides,
  };
}

function dirNode(
  name: string,
  relPath: string,
  children: FileNode[] = [],
  extra: Partial<FileNode> = {},
): FileNode {
  return {
    name,
    relPath,
    isDir: true,
    fileType: null,
    modifiedMs: 0,
    children,
    ...extra,
  };
}

function fileNode(name: string, relPath: string): FileNode {
  return { name, relPath, isDir: false, fileType: "md", modifiedMs: 0 };
}

describe("import wizard copy helpers", () => {
  it("maps badges and detection basis lines", () => {
    expect(importKindBadge("obsidian")).toBe(IMPORT_COPY.badges.obsidian);
    expect(importKindBadge("logseq")).toBe(IMPORT_COPY.badges.logseq);
    expect(importKindBadge("markdown")).toBe(IMPORT_COPY.badges.markdown);

    expect(importKindBasis("obsidian", [".obsidian/"])).toBe(
      "Obsidian 库（检测到 .obsidian/）",
    );
    expect(importKindBasis("logseq", ["logseq/"])).toBe(
      "Logseq 图谱（检测到 logseq/）",
    );
    expect(importKindBasis("logseq", ["pages/", "journals/"])).toBe(
      "Logseq 图谱（检测到 pages/ + journals/）",
    );
    expect(importKindBasis("markdown", [])).toBe(
      "未检测到 Obsidian / Logseq 标记；将按 Typora、iA Writer 等 Markdown 目录的方式导入",
    );
    expect(importKindBasis("obsidian", [])).toBe("Obsidian 库（检测到 .obsidian/）");
    expect(importKindBasis("logseq", [])).toBe("Logseq 图谱（检测到 logseq/）");
  });

  it("formats byte sizes and grouped counts", () => {
    expect(formatImportBytes(0)).toBe("0 B");
    expect(formatImportBytes(-5)).toBe("0 B");
    expect(formatImportBytes(Number.NaN)).toBe("0 B");
    expect(formatImportBytes(1023)).toBe("1023 B");
    expect(formatImportBytes(1024)).toBe("1.0 KB");
    expect(formatImportBytes(1536)).toBe("1.5 KB");
    expect(formatImportBytes(10 * 1024 * 1024)).toBe("10.0 MB");
    expect(formatGroupedNumber(0)).toBe("0");
    expect(formatGroupedNumber(999)).toBe("999");
    expect(formatGroupedNumber(50000)).toBe("50,000");
    expect(formatGroupedNumber(1234567)).toBe("1,234,567");
  });

  it("counts non-image attachments", () => {
    expect(
      importOtherAttachmentCount(
        analysis({ attachmentCount: 5, imageCount: 2 }),
      ),
    ).toBe(3);
    expect(
      importOtherAttachmentCount(
        analysis({ attachmentCount: 1, imageCount: 3 }),
      ),
    ).toBe(0);
  });

  it("produces every failure reason in Chinese", () => {
    expect(importFailureMessage("IO_ERROR")).toBe("读写失败");
    expect(importFailureMessage("NAME_CONFLICT")).toBe(
      "同名项目过多，无法自动重命名",
    );
    expect(importFailureMessage("SOURCE_CHANGED")).toBe(
      "来源文件已变化或不存在",
    );
    expect(importFailureMessage("TARGET_UNSAFE")).toBe(
      "目标目录不安全或不可创建",
    );
    expect(importFailureMessage("PATH_TOO_LONG")).toBe("目标路径过长");
    expect(importFailureMessage("INVALID_NAME")).toBe("文件名不合法");
  });
});

describe("import skipped grouping", () => {
  it("groups in the fixed PRD order, sorts paths and caps each group at 8", () => {
    const entries: ImportSkippedEntry[] = [
      skipped("z/unreadable", "unreadable"),
      skipped("b/hidden.md", "hidden"),
      ...Array.from({ length: 10 }, (_, i) =>
        skipped(`ignored/${String(i).padStart(2, "0")}`, "ignored"),
      ),
      skipped("a/hidden.md", "hidden"),
    ];
    const groups = groupSkippedEntries(entries);
    expect(groups.map((group) => group.reason)).toEqual([
      "hidden",
      "ignored",
      "unreadable",
    ]);
    expect(groups[0].label).toBe("隐藏项");
    expect(groups[0].items.map((entry) => entry.relPath)).toEqual([
      "a/hidden.md",
      "b/hidden.md",
    ]);
    expect(groups[0].moreLabel).toBeNull();

    const ignored = groups[1];
    expect(ignored.total).toBe(10);
    expect(ignored.items).toHaveLength(8);
    expect(ignored.items[0].relPath).toBe("ignored/00");
    expect(ignored.hiddenCount).toBe(2);
    expect(ignored.moreLabel).toBe("…等 2 项");

    expect(groups[2].label).toBe("无法读取");
    expect(groups[2].items).toHaveLength(1);
  });

  it("returns no groups for an empty list", () => {
    expect(groupSkippedEntries([])).toEqual([]);
  });
});

describe("import conflict and scan text", () => {
  it("describes file conflicts and optional clauses", () => {
    const zero = importConflictText({
      existingFileConflicts: 0,
      existingDirMerges: 0,
      targetUnsafeCount: 0,
      tooLongPathCount: 0,
    });
    expect(zero).toEqual({
      main: "目标中暂无同名冲突项",
      detail: null,
      clauses: [],
    });

    const full = importConflictText({
      existingFileConflicts: 1234,
      existingDirMerges: 2,
      targetUnsafeCount: 1,
      tooLongPathCount: 3,
    });
    expect(full.main).toBe(
      "已有同名文件 1,234 个，默认自动改名（如 名称 (2).md），不会覆盖",
    );
    expect(full.clauses).toEqual([
      "同名目录 2 个将合并",
      "不可合并项 1 个",
      "过长的目标路径 3 个将记入失败",
    ]);
    expect(full.detail).toBe(
      "同名目录 2 个将合并；不可合并项 1 个；过长的目标路径 3 个将记入失败",
    );
  });

  it("formats the scan-truncation warning with a grouped limit", () => {
    expect(importScanTruncatedText(50000)).toContain("50,000");
    expect(importScanTruncatedText(50000)).toContain("结果以完成汇总为准");
  });
});

describe("import result heading and detail text", () => {
  it("chooses heading and description per outcome", () => {
    expect(importResultHeading(null, "导入失败")).toEqual({
      title: "导入失败",
      description: null,
    });
    expect(importResultHeading(summary(), "boom")).toEqual({
      title: "导入失败",
      description: null,
    });
    expect(importResultHeading(summary(), null)).toEqual({
      title: "导入完成",
      description: null,
    });

    const cancelled = importResultHeading(
      summary({
        cancelled: true,
        importedCount: 2,
        skippedExistingCount: 1,
        notProcessedCount: 4,
      }),
      null,
    );
    expect(cancelled.title).toBe("已取消导入");
    expect(cancelled.description).toBe(
      "已完成 3 个文件；其余 4 个未处理（已导入的文件保留在目标中）。",
    );

    const diskFull = importResultHeading(
      summary({
        abortedReason: "DISK_FULL",
        importedCount: 5,
        notProcessedCount: 12,
      }),
      null,
    );
    expect(diskFull.title).toBe("导入已中止：目标磁盘空间不足");
    expect(diskFull.description).toBe(
      "已完成 5 个文件，12 个未处理。请清理磁盘空间后重新导入。",
    );

    const failed = importResultHeading(
      summary({ failedCount: 2, importedCount: 7 }),
      null,
    );
    expect(failed.title).toBe("导入完成，但有 2 个文件失败");
    expect(failed.description).toBeNull();
  });

  it("builds clipboard text for failed entries", () => {
    const failed: ImportFailure[] = [
      { relPath: "a/b.md", code: "IO_ERROR", message: "permission denied" },
      { relPath: "c.md", code: "PATH_TOO_LONG", message: "too long" },
    ];
    expect(buildFailedDetailText("F:/来源", "F:/Notes", failed)).toBe(
      [
        "来源：F:/来源",
        "目标：F:/Notes",
        "",
        "a/b.md：读写失败（permission denied）",
        "c.md：目标路径过长（too long）",
      ].join("\n"),
    );
    expect(buildFailedDetailText("F:/来源", "F:/Notes", [])).toBe(
      "来源：F:/来源\n目标：F:/Notes",
    );
  });
});

describe("import error message mapping", () => {
  it("maps IPC error codes to Chinese copy", () => {
    const codeError = (code: string, message: string) =>
      Object.assign(new Error(message), { code, message });
    expect(importErrorMessage(codeError("PATH_OUTSIDE_WORKSPACE", "x"))).toBe(
      "文件夹未授权，请重新选择文件夹",
    );
    expect(importErrorMessage(codeError("IMPORT_ERROR", "来源不能是目标"))).toBe(
      "来源不能是目标",
    );
    expect(importErrorMessage(codeError("IMPORT_ERROR", ""))).toBe("导入失败");
    expect(importErrorMessage(codeError("IO_ERROR", "disk"))).toBe(
      "文件操作失败：disk",
    );
    expect(importErrorMessage(codeError("LOCK_POISONED", "x"))).toBe(
      "内部状态异常，请重试",
    );
    expect(importErrorMessage(codeError("UNKNOWN", "自定义错误"))).toBe(
      "自定义错误",
    );
    expect(importErrorMessage(new Error(""))).toBe("导入失败");
    expect(importErrorMessage("some string")).toBe("some string");
    expect(
      importErrorMessage(codeError("INVALID_PATH", "Invalid path: Not a folder: F:/x")),
    ).toBe("目标位置不可用，请重新打开文件夹");
    expect(
      importErrorMessage(codeError("INVALID_PATH", "Invalid path: Name is too long")),
    ).toBe("标题无效：标题过长");
  });

  it("prefixes target-side INVALID_PATH errors once", () => {
    const err = Object.assign(new Error("Invalid path: Not a folder: F:/x"), {
      code: "INVALID_PATH",
      message: "Invalid path: Not a folder: F:/x",
    });
    expect(importTargetErrorMessage(err)).toBe(
      "目标位置无效：目标位置不可用，请重新打开文件夹",
    );
    expect(
      importTargetErrorMessage(
        Object.assign(new Error("目标文件夹不存在或不是文件夹"), {
          code: "IMPORT_ERROR",
          message: "目标文件夹不存在或不是文件夹",
        }),
      ),
    ).toBe("目标文件夹不存在或不是文件夹");
  });
});

describe("import subfolder create error mapping", () => {
  const codeError = (code: string, message: string) =>
    Object.assign(new Error(message), { code, message });

  it("maps real duplicate INVALID_PATH to Chinese without leaking path or English", () => {
    const duplicate = importFolderCreateErrorText(
      codeError(
        "INVALID_PATH",
        "Invalid path: Target already exists: F:/Notes/附件",
      ),
    );
    expect(duplicate).toBe("目标位置已存在同名文件夹，请换一个名称");
    expect(duplicate).not.toContain("Invalid path");
    expect(duplicate).not.toContain("Target already exists");
    expect(duplicate).not.toContain("F:/Notes");
    expect(duplicate).not.toMatch(/[A-Za-z]/);

    // A detail without the Rust prefix still maps to the duplicate hint.
    expect(
      importFolderCreateErrorText(
        codeError("INVALID_PATH", "Target already exists: F:/Notes/附件"),
      ),
    ).toBe(IMPORT_COPY.folderCreate.alreadyExists);
  });

  it("maps IO_ERROR and other create failures to fixed Chinese copy", () => {
    const io = importFolderCreateErrorText(
      codeError("IO_ERROR", "I/O error: 拒绝访问。 (os error 5)"),
    );
    expect(io).toBe("无法创建文件夹，请检查目标位置权限");
    expect(io).not.toContain("I/O error");
    expect(io).not.toMatch(/[A-Za-z]/);

    expect(
      importFolderCreateErrorText(
        codeError("INVALID_PATH", "Invalid path: Not a folder: F:/Notes"),
      ),
    ).toBe("无法创建文件夹：名称或位置无效");
    expect(
      importFolderCreateErrorText(codeError("PATH_OUTSIDE_WORKSPACE", "x")),
    ).toBe(IMPORT_COPY.folderCreate.outsideWorkspace);
    expect(importFolderCreateErrorText(codeError("LOCK_POISONED", "x"))).toBe(
      IMPORT_COPY.errors.lockPoisoned,
    );
    expect(importFolderCreateErrorText(new Error("boom"))).toBe(
      IMPORT_COPY.folderCreate.fallback,
    );
  });
});

describe("import command palette entry (AC-33)", () => {
  it("exposes the PRD title, exact keyword set and run order", () => {
    const calls: string[] = [];
    const command = createImportPaletteCommand({
      closePalette: () => calls.push("closePalette"),
      openWizard: () => calls.push("openWizard"),
    });
    expect(command.id).toBe("palette.import-other-app");
    expect(command.id).toBe(IMPORT_PALETTE_COMMAND_ID);
    expect(command.title).toBe("从其他应用导入…");
    expect(command.keywords).toEqual([
      "导入",
      "迁移",
      "从其他应用导入",
      "import",
      "obsidian",
      "logseq",
      "typora",
      "ia writer",
      "daoru",
    ]);
    expect(command.keywords).toEqual([...IMPORT_PALETTE_COMMAND_KEYWORDS]);

    command.run();
    expect(calls).toEqual(["closePalette", "openWizard"]);
  });
});

describe("import completion plan (AC-32)", () => {
  it("refreshes the open folder only for internal targets and always refreshes recents", () => {
    expect(planImportCompletion("F:/Notes", "F:/Notes")).toEqual({
      refreshFolder: true,
      refreshRecents: true,
    });
    expect(planImportCompletion("F:/Notes", "F:/Notes/模板/子目录")).toEqual({
      refreshFolder: true,
      refreshRecents: true,
    });
    expect(planImportCompletion("F:/Notes", "F:\\Notes\\notes")).toEqual({
      refreshFolder: true,
      refreshRecents: true,
    });
    expect(planImportCompletion("F:/Notes", "D:/Archive")).toEqual({
      refreshFolder: false,
      refreshRecents: true,
    });
    expect(planImportCompletion("F:/Notes", "F:/NotesBackup/a")).toEqual({
      refreshFolder: false,
      refreshRecents: true,
    });
    expect(planImportCompletion(null, "D:/Archive")).toEqual({
      refreshFolder: false,
      refreshRecents: true,
    });
  });
});

describe("validateImportFolderName", () => {
  it("accepts a trimmed valid segment", () => {
    expect(validateImportFolderName("  新目录  ")).toEqual({
      ok: true,
      name: "新目录",
    });
    expect(validateImportFolderName("Notes 2026")).toEqual({
      ok: true,
      name: "Notes 2026",
    });
    expect(validateImportFolderName("console")).toEqual({
      ok: true,
      name: "console",
    });
  });

  it("rejects empty, too long, invalid chars, dot forms and reserved names", () => {
    expect(validateImportFolderName("")).toEqual({
      ok: false,
      message: "请输入文件夹名称",
    });
    expect(validateImportFolderName("   ")).toEqual({
      ok: false,
      message: "请输入文件夹名称",
    });
    expect(validateImportFolderName("a".repeat(201))).toEqual({
      ok: false,
      message: "文件夹名称不能超过 200 个字符",
    });
    expect(validateImportFolderName("a".repeat(200))).toEqual({
      ok: true,
      name: "a".repeat(200),
    });

    for (const bad of [
      "a/b",
      "a\\b",
      "a:b",
      "a*b",
      "a?b",
      'a"b',
      "a<b",
      "a>b",
      "a|b",
      "a\u0007b",
    ]) {
      expect(validateImportFolderName(bad)).toEqual({
        ok: false,
        message: '文件夹名称不能包含 \\ / : * ? " < > | 或控制字符',
      });
    }

    for (const dot of [".", "..", "name.", "a."]) {
      expect(validateImportFolderName(dot)).toEqual({
        ok: false,
        message: "文件夹名称不能为 . 或 ..，且不能以句点结尾",
      });
    }

    for (const reserved of ["CON", "con", "PRN", "nul", "COM1", "lpt9", "CON.txt"]) {
      expect(validateImportFolderName(reserved)).toEqual({
        ok: false,
        message: "该名称为 Windows 保留名，请换一个名称",
      });
    }
  });
});

describe("import target helpers", () => {
  const tree: FileNode[] = [
    dirNode("模板", "模板", [fileNode("周报模板.md", "模板/周报模板.md")]),
    dirNode("notes", "notes", [
      dirNode("archive", "notes/archive", []),
      fileNode("a.md", "notes/a.md"),
    ]),
    dirNode("链接", "链接", [], { isSymlink: true }),
    dirNode("坏链", "坏链", [], { isSymlink: true, linkBroken: true }),
    fileNode("root.md", "root.md"),
  ];

  it("lists every real directory including the top-level 模板 folder", () => {
    const options = listImportTargets(tree);
    expect(options.map((option) => option.relPath)).toEqual([
      "模板",
      "notes",
      "notes/archive",
    ]);
    expect(options[0].label).toBe("模板");
    expect(options[2].label).toBe("\u3000notes/archive");
    expect(options[2].depth).toBe(1);
  });

  it("skips broken directories when not flagged as symlinks", () => {
    const options = listImportTargets([
      dirNode("broken", "broken", [], { linkBroken: true }),
      dirNode("ok", "ok", []),
    ]);
    expect(options.map((option) => option.relPath)).toEqual(["ok"]);
  });

  it("resolves absolute target paths and display text", () => {
    expect(importTargetAbsPath(FOLDER, null)).toBeNull();
    expect(importTargetAbsPath(null, null)).toBeNull();
    expect(
      importTargetAbsPath(FOLDER, { kind: "in-folder", relDir: "" }),
    ).toBe("F:/Notes");
    expect(
      importTargetAbsPath(FOLDER, { kind: "in-folder", relDir: "模板/sub" }),
    ).toBe("F:/Notes/模板/sub");
    expect(
      importTargetAbsPath(FOLDER, {
        kind: "external",
        auth: { path: "D:/Archive", isDir: true, name: "Archive" },
      }),
    ).toBe("D:/Archive");
    expect(importTargetAbsPath(null, { kind: "in-folder", relDir: "x" })).toBeNull();
  });

  it("formats the step 3 summary line", () => {
    expect(importTargetDisplay(FOLDER, { kind: "in-folder", relDir: "" })).toBe(
      "将导入到：Notes",
    );
    expect(
      importTargetDisplay(FOLDER, { kind: "in-folder", relDir: "模板/sub" }),
    ).toBe("将导入到：Notes/模板/sub");
    expect(
      importTargetDisplay(FOLDER, {
        kind: "external",
        auth: { path: "D:/Archive", isDir: true, name: "Archive" },
      }),
    ).toBe("将导入到：D:/Archive");
    expect(importTargetDisplay(FOLDER, null)).toBe("");
    expect(importTargetDisplay(null, null)).toBe("");
  });

  it("derives the subfolder parent from the current choice", () => {
    expect(importSubfolderParentRelDir(null)).toBe("");
    expect(importSubfolderParentRelDir({ kind: "in-folder", relDir: "" })).toBe(
      "",
    );
    expect(
      importSubfolderParentRelDir({ kind: "in-folder", relDir: "模板/sub" }),
    ).toBe("模板/sub");
    expect(
      importSubfolderParentRelDir({
        kind: "external",
        auth: { path: "D:/Archive", isDir: true, name: "Archive" },
      }),
    ).toBe("");
  });

  it("checks folder containment case- and separator-insensitively", () => {
    expect(isPathInsideFolder("F:/Notes", "F:/Notes")).toBe(true);
    expect(isPathInsideFolder("F:/Notes", "F:\\Notes\\模板")).toBe(true);
    expect(isPathInsideFolder("F:/Notes/", "f:/notes/sub")).toBe(true);
    expect(isPathInsideFolder("F:/Notes", "F:/Notes2")).toBe(false);
    expect(isPathInsideFolder("F:/Notes", "D:/Elsewhere")).toBe(false);
    expect(isPathInsideFolder("F:/Notes", "F:/NotesBackup/a")).toBe(false);
    expect(isPathInsideFolder("", "F:/Notes")).toBe(false);
    expect(isPathInsideFolder("F:/Notes", "")).toBe(false);
    expect(normalizeImportPath("F:\\Notes\\Sub\\")).toBe("f:/notes/sub");
  });

  it("extracts base names for external folder opens", () => {
    expect(importPathBaseName("F:/导入演示/导入目标")).toBe("导入目标");
    expect(importPathBaseName("F:\\导入演示\\导入目标\\")).toBe("导入目标");
    expect(importPathBaseName("导入目标")).toBe("导入目标");
  });
});

describe("import path and job helpers", () => {
  it("shortens long paths in the middle while keeping short ones intact", () => {
    expect(shortenMiddle("abc", 10)).toBe("abc");
    expect(shortenMiddle("abcdefghij", 10)).toBe("abcdefghij");
    const shortened = shortenMiddle("F:/very/long/path/with/many/segments/file.md", 20);
    expect(Array.from(shortened)).toHaveLength(20);
    expect(shortened).toContain("…");
    expect(shortened.startsWith("F:/very")).toBe(true);
    expect(shortened.endsWith("file.md")).toBe(true);
    expect(shortenMiddle("abcdef", 3)).toBe("a…f");
  });

  it("generates distinct non-empty job ids", () => {
    const first = generateImportJobId();
    const second = generateImportJobId();
    expect(first.length).toBeGreaterThan(0);
    expect(second.length).toBeGreaterThan(0);
    expect(first).not.toBe(second);
  });

  it("builds step titles and live announcements", () => {
    expect(importStepTitle("source")).toBe("选择来源");
    expect(importStepTitle("preview")).toBe("预览");
    expect(importStepTitle("target")).toBe("目标位置");
    expect(importStepTitle("running")).toBe("正在导入");
    expect(importStepTitle("result")).toBe("导入结果");
    expect(importStepAnnouncement("source")).toBe("第 1 步，选择来源");
    expect(importStepAnnouncement("preview")).toBe("第 2 步，预览");
    expect(importStepAnnouncement("target")).toBe("第 3 步，目标位置");
    expect(importStepAnnouncement("running")).toBe("正在导入");
    expect(importStepAnnouncement("result")).toBe("导入结果");
  });
});
