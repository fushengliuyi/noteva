/**
 * Migration import wizard pure functions and fixed Chinese copy (#58).
 * No DOM, no IPC: every user-visible string from PRD §9.6 lives here so the
 * modal and its tests share one vocabulary.
 */
import type {
  ImportAnalysis,
  ImportConflictPreview,
  ImportFailure,
  ImportFailureCode,
  ImportKind,
  ImportSkipReason,
  ImportSkippedEntry,
  ImportSummary,
} from "../ipc/commands";
import type { AuthorizedPath, FileNode } from "../types/workspace";
import { joinFolderPath } from "./paths";
import { errorCodeOf, rawErrorMessage } from "./symlinkPresentation";
import { TEMPLATE_NAME_CONFLICT_MESSAGE, createEntryErrorText } from "./template";

export type ImportWizardStep =
  | "source"
  | "preview"
  | "target"
  | "running"
  | "result";

export type ImportTargetChoice =
  | { kind: "in-folder"; relDir: string }
  | { kind: "external"; auth: AuthorizedPath };

export const IMPORT_COPY = {
  title: "从其他应用导入",
  menuLabel: "从其他应用导入…",
  runningTitle: "正在导入",
  resultHeader: "导入结果",
  steps: {
    source: "选择来源",
    preview: "预览",
    target: "目标位置",
  },
  shortSteps: {
    source: "来源",
    preview: "预览",
    target: "目标",
  },
  buttons: {
    cancel: "取消",
    previous: "上一步",
    next: "下一步",
    startImport: "开始导入",
    close: "关闭",
    done: "完成",
    reselect: "重新选择…",
    selectFolder: "选择文件夹…",
    selectTargetFolder: "选择目标文件夹…",
    selectOtherFolder: "选择其他文件夹…",
    createSubfolder: "新建子文件夹…",
    create: "创建",
    cancelImport: "取消导入",
    cancelling: "正在取消…",
    continueImport: "继续导入",
    revealInFileManager: "在文件管理器中显示",
    openTargetInTree: "在文件树中打开目标文件夹",
    copyFailedDetail: "复制失败明细",
  },
  dropzone: {
    title: "选择要导入的文件夹",
    hint: "点击下方按钮选择来源文件夹",
  },
  badges: {
    obsidian: "识别为 Obsidian 库",
    logseq: "识别为 Logseq 图谱",
    markdown: "普通 Markdown 目录",
  },
  basis: {
    obsidianPrefix: "Obsidian 库（检测到 ",
    logseqPrefix: "Logseq 图谱（检测到 ",
    obsidianMarker: ".obsidian/",
    logseqMarker: "logseq/",
    noMarker: "未检测到 Obsidian / Logseq 标记",
    markdownDirectoryHint:
      "将按 Typora、iA Writer 等 Markdown 目录的方式导入",
    markdownFull:
      "未检测到 Obsidian / Logseq 标记；将按 Typora、iA Writer 等 Markdown 目录的方式导入",
  },
  analyzing: "正在分析来源文件夹…",
  emptySource:
    "这个文件夹里没有可导入的 Markdown 文件或附件。",
  stats: {
    markdownFiles: "Markdown 文件",
    images: "图片",
    otherAttachments: "其他附件",
    attachmentsTotal: "附件合计",
    copyTotalSize: "复制总大小",
    folders: "文件夹",
    folderCount: (count: number) => `共 ${formatGroupedNumber(count)} 个文件夹`,
  },
  skipped: {
    heading: (total: number) => `将跳过的项目（${formatGroupedNumber(total)} 项）`,
    empty: "没有需要跳过的项目",
    more: (hidden: number) => `…等 ${formatGroupedNumber(hidden)} 项`,
    labels: {
      "app-config": "应用配置",
      hidden: "隐藏项",
      ignored: "忽略规则（node_modules、dist、target、缓存目录等）",
      symlink: "符号链接/目录联接",
      "too-large": "超过单文件上限 1 GiB",
      "too-deep": "目录层级超过 16 层",
      unreadable: "无法读取",
    } satisfies Record<ImportSkipReason, string>,
  },
  scanTruncated: (limit: number) =>
    `来源目录较大，预览仅统计了前 ${formatGroupedNumber(limit)} 项；实际导入会继续扫描并复制其余项，结果以完成汇总为准。`,
  conflict: {
    needTarget: "选择目标位置后计算同名冲突数",
    none: "目标中暂无同名冲突项",
    files: (count: number) =>
      `已有同名文件 ${formatGroupedNumber(count)} 个，默认自动改名（如 名称 (2).md），不会覆盖`,
    dirMerges: (count: number) => `同名目录 ${formatGroupedNumber(count)} 个将合并`,
    unsafe: (count: number) => `不可合并项 ${formatGroupedNumber(count)} 个`,
    tooLong: (count: number) =>
      `过长的目标路径 ${formatGroupedNumber(count)} 个将记入失败`,
  },
  target: {
    selectLabel: "导入目标位置",
    rootOption: (folderName: string) => `根目录（${folderName}）`,
    otherOption: (path: string) => `其他文件夹：${path}`,
    subfolderLabel: "子文件夹名称",
    noFolderHint:
      "尚未打开文件夹。请先选择一个目标文件夹（可在系统对话框里新建）；导入完成后可打开它查看。",
    summaryPrefix: "将导入到：",
    checking: "正在检查目标…",
  },
  skipExisting: {
    label: "跳过目标中已存在的文件（不改名，保留目标中的版本）",
    help: "不勾选时，同名文件会保留双方并自动改名为 名称 (2).md",
  },
  running: {
    scanning: "正在扫描来源文件夹…",
    visitedEntries: (count: number) => `已访问条目 ${formatGroupedNumber(count)}`,
    copyingFiles: (processed: number, total: number) =>
      `正在复制 ${formatGroupedNumber(processed)} / ${formatGroupedNumber(total)} 个文件`,
    renamedFailed: (renamed: number, failed: number) =>
      `已改名 ${formatGroupedNumber(renamed)} · 失败 ${formatGroupedNumber(failed)}`,
    progressLabel: "导入进度",
  },
  cancelConfirm: {
    title: "取消导入？",
    message: (processed: number, total: number) =>
      `已完成 ${formatGroupedNumber(processed)} / ${formatGroupedNumber(total)} 个文件。取消后会保留已导入的文件，并清理正在写入的临时文件。`,
  },
  result: {
    completed: "导入完成",
    completedWithFailures: (failedCount: number) =>
      `导入完成，但有 ${formatGroupedNumber(failedCount)} 个文件失败`,
    cancelled: "已取消导入",
    cancelledDescription: (done: number, notProcessed: number) =>
      `已完成 ${formatGroupedNumber(done)} 个文件；其余 ${formatGroupedNumber(notProcessed)} 个未处理（已导入的文件保留在目标中）。`,
    diskFull: "导入已中止：目标磁盘空间不足",
    diskFullDescription: (imported: number, notProcessed: number) =>
      `已完成 ${formatGroupedNumber(imported)} 个文件，${formatGroupedNumber(notProcessed)} 个未处理。请清理磁盘空间后重新导入。`,
    failed: "导入失败",
    targetLinePrefix: "已导入到：",
    stats: {
      imported: "成功导入",
      renamed: "其中自动改名",
      skippedExisting: "跳过已存在",
      skipped: "扫描时跳过",
      failed: "失败",
      bytesCopied: "复制大小",
    },
    dirsLine: (created: number, merged: number, renamed: number) =>
      `新建目录 ${formatGroupedNumber(created)} · 合并目录 ${formatGroupedNumber(merged)} · 改名目录 ${formatGroupedNumber(renamed)}`,
    failedDetailHeading: (count: number) =>
      `失败明细（${formatGroupedNumber(count)}）`,
    failedTruncated: (count: number) =>
      `仅显示前 200 条，共 ${formatGroupedNumber(count)} 条`,
    failedDetailSourcePrefix: "来源：",
    failedDetailTargetPrefix: "目标：",
  },
  toasts: {
    dropFolderOnly: "请拖入一个文件夹",
    revealUnavailable: "当前环境无法打开文件管理器",
    copiedFailedDetail: "已复制失败明细",
    copyFailedDetailFailed: "复制失败，请手动选择文本复制",
  },
  folderName: {
    empty: "请输入文件夹名称",
    tooLong: "文件夹名称不能超过 200 个字符",
    invalidChars: '文件夹名称不能包含 \\ / : * ? " < > | 或控制字符',
    notAllowed: "文件夹名称不能为 . 或 ..，且不能以句点结尾",
    reserved: "该名称为 Windows 保留名，请换一个名称",
  },
  folderCreate: {
    alreadyExists: "目标位置已存在同名文件夹，请换一个名称",
    invalidPath: "无法创建文件夹：名称或位置无效",
    ioError: "无法创建文件夹，请检查目标位置权限",
    outsideWorkspace: "目标位置不可用，请重新打开文件夹",
    fallback: "无法创建文件夹，请稍后重试",
  },
  aria: {
    close: "关闭导入向导",
    steps: "导入步骤",
  },
  errors: {
    pathOutsideWorkspace: "文件夹未授权，请重新选择文件夹",
    invalidPathTargetPrefix: "目标位置无效：",
    ioErrorPrefix: "文件操作失败：",
    lockPoisoned: "内部状态异常，请重试",
    fallback: "导入失败",
    invalidTargetPrefix: "目标位置无效：",
  },
  failureReasons: {
    IO_ERROR: "读写失败",
    NAME_CONFLICT: "同名项目过多，无法自动重命名",
    SOURCE_CHANGED: "来源文件已变化或不存在",
    TARGET_UNSAFE: "目标目录不安全或不可创建",
    PATH_TOO_LONG: "目标路径过长",
    INVALID_NAME: "文件名不合法",
  } satisfies Record<ImportFailureCode, string>,
} as const;

export const IMPORT_SKIP_GROUP_LIMIT = 8;
export const IMPORT_DEBOUNCE_MS = 250;
export const IMPORT_FAILURE_DETAIL_LIMIT = 200;
const MAX_FOLDER_NAME_CHARS = 200;

const RESERVED_WINDOWS_NAMES = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  "COM1",
  "COM2",
  "COM3",
  "COM4",
  "COM5",
  "COM6",
  "COM7",
  "COM8",
  "COM9",
  "LPT1",
  "LPT2",
  "LPT3",
  "LPT4",
  "LPT5",
  "LPT6",
  "LPT7",
  "LPT8",
  "LPT9",
]);

// eslint-disable-next-line no-control-regex
const INVALID_NAME_CHARS_RE = /[\u0000-\u001F\u007F-\u009F<>:"/\\|?*]/;

const SKIP_REASON_ORDER: ImportSkipReason[] = [
  "app-config",
  "hidden",
  "ignored",
  "symlink",
  "too-large",
  "too-deep",
  "unreadable",
];

/** 1024-based size text, e.g. `12.4 MB`; `0 B` for empty files. */
export function formatImportBytes(bytes: number): string {
  const safe = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (safe < 1024) return `${Math.round(safe)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = safe;
  let index = -1;
  do {
    value /= 1024;
    index += 1;
  } while (value >= 1024 && index < units.length - 1);
  return `${value.toFixed(1)} ${units[index]}`;
}

/** Thousands-grouped integer for counts and limits (`50,000`). */
export function formatGroupedNumber(value: number): string {
  const safe = Number.isFinite(value) ? Math.trunc(value) : 0;
  return String(safe).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

export function importKindBadge(kind: ImportKind): string {
  return IMPORT_COPY.badges[kind];
}

/**
 * Detection basis line from the library kind and the markers reported by the
 * backend (PRD §4.4): `.obsidian/`, `logseq/`, or `pages/ + journals/`.
 */
export function importKindBasis(kind: ImportKind, markers: readonly string[]): string {
  const copy = IMPORT_COPY.basis;
  if (kind === "obsidian") {
    const shown = markers.length > 0 ? markers : [copy.obsidianMarker];
    return `${copy.obsidianPrefix}${shown.join(" + ")}）`;
  }
  if (kind === "logseq") {
    const shown = markers.length > 0 ? markers : [copy.logseqMarker];
    return `${copy.logseqPrefix}${shown.join(" + ")}）`;
  }
  return copy.markdownFull;
}

export function importSkipReasonLabel(reason: ImportSkipReason): string {
  return IMPORT_COPY.skipped.labels[reason];
}

export function importFailureMessage(code: ImportFailureCode): string {
  return IMPORT_COPY.failureReasons[code];
}

/** Command-level IPC error -> Chinese text (PRD §8.6). */
export function importErrorMessage(err: unknown): string {
  const code = errorCodeOf(err);
  const raw = rawErrorMessage(err);
  switch (code) {
    case "PATH_OUTSIDE_WORKSPACE":
      return IMPORT_COPY.errors.pathOutsideWorkspace;
    case "IMPORT_ERROR": {
      // Backend message wins; an empty message must not leak the code itself.
      const message =
        err && typeof err === "object" && typeof (err as { message?: unknown }).message === "string"
          ? (err as { message: string }).message.trim()
          : "";
      return message || IMPORT_COPY.errors.fallback;
    }
    case "INVALID_PATH":
      return createEntryErrorText(err);
    case "IO_ERROR":
      return `${IMPORT_COPY.errors.ioErrorPrefix}${raw}`;
    case "LOCK_POISONED":
      return IMPORT_COPY.errors.lockPoisoned;
    default: {
      if (err instanceof Error) {
        const message = err.message.trim();
        if (message) return message;
      }
      const text = typeof raw === "string" ? raw.trim() : "";
      if (
        !text ||
        text === code ||
        (err instanceof Error && text === err.name)
      ) {
        return IMPORT_COPY.errors.fallback;
      }
      return text;
    }
  }
}

/** Target-side analysis errors prefix `INVALID_PATH` with the target hint. */
export function importTargetErrorMessage(err: unknown): string {
  const message = importErrorMessage(err);
  if (errorCodeOf(err) === "INVALID_PATH") {
    return `${IMPORT_COPY.errors.invalidTargetPrefix}${message}`;
  }
  return message;
}

/** Rust serializes `AppError::InvalidPath` as `Invalid path: <detail>`. */
const RUST_INVALID_PATH_PREFIX = "Invalid path: ";
/** `create_path_entry(kind="folder")` duplicate detail prefix. */
const RUST_TARGET_EXISTS_PREFIX = "Target already exists:";

/**
 * IPC error -> Chinese inline alert for creating an import subfolder. Mirrors
 * the real `create_path_entry` contract: duplicates arrive as `INVALID_PATH`
 * with `Target already exists: <absolute path>` and must never leak the raw
 * path or English text; `IO_ERROR` (permission/create failure) gets its own
 * Chinese hint instead of the raw `I/O error: …` sentence.
 */
export function importFolderCreateErrorText(err: unknown): string {
  const code = errorCodeOf(err);
  if (code === "INVALID_PATH") {
    const raw = rawErrorMessage(err);
    const detail = raw.startsWith(RUST_INVALID_PATH_PREFIX)
      ? raw.slice(RUST_INVALID_PATH_PREFIX.length).trim()
      : raw;
    return detail.startsWith(RUST_TARGET_EXISTS_PREFIX)
      ? IMPORT_COPY.folderCreate.alreadyExists
      : IMPORT_COPY.folderCreate.invalidPath;
  }
  if (code === "IO_ERROR") return IMPORT_COPY.folderCreate.ioError;
  if (code === "PATH_OUTSIDE_WORKSPACE") {
    return IMPORT_COPY.folderCreate.outsideWorkspace;
  }
  if (code === "LOCK_POISONED") return IMPORT_COPY.errors.lockPoisoned;
  return IMPORT_COPY.folderCreate.fallback;
}

export interface ImportSkippedGroup {
  reason: ImportSkipReason;
  label: string;
  total: number;
  /** First `IMPORT_SKIP_GROUP_LIMIT` entries of the group. */
  items: ImportSkippedEntry[];
  /** Remaining entries beyond the per-group cap. */
  hiddenCount: number;
  /** `…等 N 项` when some entries are hidden, else null. */
  moreLabel: string | null;
}

/**
 * Group skipped entries by reason in the fixed PRD §6.2 order. Paths are
 * ordered code-point first so output stays deterministic; each group shows at
 * most 8 entries and reports the rest through `moreLabel`.
 */
export function groupSkippedEntries(
  entries: readonly ImportSkippedEntry[],
): ImportSkippedGroup[] {
  const groups: ImportSkippedGroup[] = [];
  for (const reason of SKIP_REASON_ORDER) {
    const matching = entries
      .filter((entry) => entry.reason === reason)
      .slice()
      .sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
    if (matching.length === 0) continue;
    const items = matching.slice(0, IMPORT_SKIP_GROUP_LIMIT);
    const hiddenCount = matching.length - items.length;
    groups.push({
      reason,
      label: importSkipReasonLabel(reason),
      total: matching.length,
      items,
      hiddenCount,
      moreLabel:
        hiddenCount > 0 ? IMPORT_COPY.skipped.more(hiddenCount) : null,
    });
  }
  return groups;
}

export interface ImportConflictText {
  main: string;
  detail: string | null;
  clauses: string[];
}

/** Conflict row text for a preview with a target (null handled by callers). */
export function importConflictText(
  conflict: ImportConflictPreview,
): ImportConflictText {
  const copy = IMPORT_COPY.conflict;
  const clauses: string[] = [];
  if (conflict.existingDirMerges > 0) {
    clauses.push(copy.dirMerges(conflict.existingDirMerges));
  }
  if (conflict.targetUnsafeCount > 0) {
    clauses.push(copy.unsafe(conflict.targetUnsafeCount));
  }
  if (conflict.tooLongPathCount > 0) {
    clauses.push(copy.tooLong(conflict.tooLongPathCount));
  }
  const main =
    conflict.existingFileConflicts > 0
      ? copy.files(conflict.existingFileConflicts)
      : copy.none;
  return {
    main,
    detail: clauses.length > 0 ? clauses.join("；") : null,
    clauses,
  };
}

export function importScanTruncatedText(limit: number): string {
  return IMPORT_COPY.scanTruncated(limit);
}

export function importOtherAttachmentCount(analysis: ImportAnalysis): number {
  return Math.max(0, analysis.attachmentCount - analysis.imageCount);
}

export interface ImportResultHeading {
  title: string;
  description: string | null;
}

/** Result-view heading and optional description for a finished job or error. */
export function importResultHeading(
  summary: ImportSummary | null,
  runError: string | null,
): ImportResultHeading {
  const copy = IMPORT_COPY.result;
  if (runError !== null || !summary) {
    return { title: copy.failed, description: null };
  }
  if (summary.cancelled) {
    return {
      title: copy.cancelled,
      description: copy.cancelledDescription(
        summary.importedCount + summary.skippedExistingCount,
        summary.notProcessedCount,
      ),
    };
  }
  if (summary.abortedReason === "DISK_FULL") {
    return {
      title: copy.diskFull,
      description: copy.diskFullDescription(
        summary.importedCount,
        summary.notProcessedCount,
      ),
    };
  }
  if (summary.failedCount > 0) {
    return {
      title: copy.completedWithFailures(summary.failedCount),
      description: null,
    };
  }
  return { title: copy.completed, description: null };
}

/** Clipboard text for the failure detail copy button. */
export function buildFailedDetailText(
  sourceDir: string,
  targetDir: string,
  failed: readonly ImportFailure[],
): string {
  const copy = IMPORT_COPY.result;
  const lines = [
    `${copy.failedDetailSourcePrefix}${sourceDir}`,
    `${copy.failedDetailTargetPrefix}${targetDir}`,
  ];
  if (failed.length > 0) {
    lines.push("");
    for (const failure of failed) {
      lines.push(
        `${failure.relPath}：${importFailureMessage(failure.code)}（${failure.message}）`,
      );
    }
  }
  return lines.join("\n");
}

export type ImportFolderNameResult =
  | { ok: true; name: string }
  | { ok: false; message: string };

/**
 * Validate a single subfolder segment before `createPathEntry` (mirrors Rust
 * `validate_entry_name`: non-empty, ≤200 chars, no controls/invalid chars,
 * not `.`/`..`, no trailing dot, no Windows reserved device name).
 */
export function validateImportFolderName(raw: string): ImportFolderNameResult {
  const copy = IMPORT_COPY.folderName;
  const name = raw.trim();
  if (!name) return { ok: false, message: copy.empty };
  if ([...name].length > MAX_FOLDER_NAME_CHARS) {
    return { ok: false, message: copy.tooLong };
  }
  if (INVALID_NAME_CHARS_RE.test(name)) {
    return { ok: false, message: copy.invalidChars };
  }
  if (name === "." || name === ".." || name.endsWith(".")) {
    return { ok: false, message: copy.notAllowed };
  }
  const stem = (name.split(".")[0] ?? "").toUpperCase();
  if (RESERVED_WINDOWS_NAMES.has(stem)) {
    return { ok: false, message: copy.reserved };
  }
  return { ok: true, name };
}

export interface ImportTargetOption {
  relPath: string;
  /** Depth-indented relative path label (full-width spaces per level). */
  label: string;
  depth: number;
}

/**
 * Flat depth-first list of every real directory under the opened folder for
 * the import target picker. Unlike template targets, the top-level `模板`
 * folder is included; symlink/broken directories are skipped.
 */
export function listImportTargets(tree: readonly FileNode[]): ImportTargetOption[] {
  const options: ImportTargetOption[] = [];
  const visit = (nodes: readonly FileNode[], depth: number) => {
    for (const node of nodes) {
      if (!node.isDir) continue;
      if (node.isSymlink === true || node.linkBroken === true) continue;
      options.push({
        relPath: node.relPath,
        label: `${"\u3000".repeat(depth)}${node.relPath}`,
        depth,
      });
      if (node.children) visit(node.children, depth + 1);
    }
  };
  visit(tree, 0);
  return options;
}

export function importTargetAbsPath(
  folder: AuthorizedPath | null,
  choice: ImportTargetChoice | null,
): string | null {
  if (!choice) return null;
  if (choice.kind === "external") return choice.auth.path;
  if (!folder) return null;
  return joinFolderPath(folder.path, choice.relDir);
}

/** Bottom summary line on step 3: `将导入到：…` (empty string without target). */
export function importTargetDisplay(
  folder: AuthorizedPath | null,
  choice: ImportTargetChoice | null,
): string {
  const target = importTargetAbsPath(folder, choice);
  if (!target) return "";
  const prefix = IMPORT_COPY.target.summaryPrefix;
  if (choice?.kind === "external") return `${prefix}${choice.auth.path}`;
  if (!folder || !choice || choice.kind !== "in-folder") return "";
  const rel = choice.relDir.replace(/\\/g, "/");
  return `${prefix}${folder.name}${rel ? `/${rel}` : ""}`;
}

/** Parent relative directory for creating a subfolder inside the open folder. */
export function importSubfolderParentRelDir(
  choice: ImportTargetChoice | null,
): string {
  return choice?.kind === "in-folder" ? choice.relDir : "";
}

/** Normalize separators/trailing slash and compare case-insensitively. */
export function normalizeImportPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/**
 * True when `targetPath` is the opened folder itself or one of its
 * descendants (used by `onImported` to decide whether to refresh the tree).
 */
export function isPathInsideFolder(
  folderPath: string,
  targetPath: string,
): boolean {
  const root = normalizeImportPath(folderPath);
  const target = normalizeImportPath(targetPath);
  if (!root || !target) return false;
  return target === root || target.startsWith(`${root}/`);
}

/**
 * App-level completion decision after `onImported(summary, targetDir)`: refresh
 * the open folder only when the target is that folder or inside it; recents are
 * always refreshed.
 */
export function planImportCompletion(
  folderPath: string | null,
  targetDir: string,
): { refreshFolder: boolean; refreshRecents: boolean } {
  return {
    refreshFolder:
      folderPath !== null && isPathInsideFolder(folderPath, targetDir),
    refreshRecents: true,
  };
}

export const IMPORT_PALETTE_COMMAND_ID = "palette.import-other-app";

/** PRD §9.1 keywords for the command-palette entry (exact set and order). */
export const IMPORT_PALETTE_COMMAND_KEYWORDS = [
  "导入",
  "迁移",
  "从其他应用导入",
  "import",
  "obsidian",
  "logseq",
  "typora",
  "ia writer",
  "daoru",
] as const;

export interface ImportPaletteCommand {
  id: string;
  title: string;
  keywords: string[];
  run: () => void;
}

/**
 * Command-palette entry for AC-33, kept as a pure factory so its title,
 * keywords and "close palette, then open wizard" order are unit-testable.
 */
export function createImportPaletteCommand(handlers: {
  closePalette: () => void;
  openWizard: () => void;
}): ImportPaletteCommand {
  return {
    id: IMPORT_PALETTE_COMMAND_ID,
    title: IMPORT_COPY.menuLabel,
    keywords: [...IMPORT_PALETTE_COMMAND_KEYWORDS],
    run: () => {
      handlers.closePalette();
      handlers.openWizard();
    },
  };
}

/** Last path segment for `onOpenFolder({ name })`. */
export function importPathBaseName(path: string): string {
  const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "");
  const index = normalized.lastIndexOf("/");
  return index >= 0 ? normalized.slice(index + 1) : normalized;
}

/** Middle ellipsis (`前半…后半`) for long paths; full text goes in `title`. */
export function shortenMiddle(text: string, max = 44): string {
  const chars = Array.from(text);
  if (max < 3 || chars.length <= max) return text;
  const keep = max - 1;
  const head = Math.ceil(keep / 2);
  const tail = keep - head;
  return `${chars.slice(0, head).join("")}…${chars.slice(chars.length - tail).join("")}`;
}

/** Client-side job id; falls back when `crypto.randomUUID` is unavailable. */
export function generateImportJobId(): string {
  try {
    if (
      typeof globalThis.crypto !== "undefined" &&
      typeof globalThis.crypto.randomUUID === "function"
    ) {
      return globalThis.crypto.randomUUID();
    }
  } catch {
    // Fall through to the timestamp + random fallback.
  }
  return `import-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function importStepAnnouncement(step: ImportWizardStep): string {
  switch (step) {
    case "source":
      return `第 1 步，${IMPORT_COPY.steps.source}`;
    case "preview":
      return `第 2 步，${IMPORT_COPY.steps.preview}`;
    case "target":
      return `第 3 步，${IMPORT_COPY.steps.target}`;
    case "running":
      return IMPORT_COPY.runningTitle;
    case "result":
      return IMPORT_COPY.resultHeader;
  }
}

export function importStepTitle(step: ImportWizardStep): string {
  switch (step) {
    case "source":
      return IMPORT_COPY.steps.source;
    case "preview":
      return IMPORT_COPY.steps.preview;
    case "target":
      return IMPORT_COPY.steps.target;
    case "running":
      return IMPORT_COPY.runningTitle;
    case "result":
      return IMPORT_COPY.resultHeader;
  }
}

export { TEMPLATE_NAME_CONFLICT_MESSAGE };
