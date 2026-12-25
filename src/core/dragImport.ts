import type { FolderImportSummary } from "../ipc/commands";
import type { ToastType } from "./toastStore";
import { baseNameOf } from "./fileKind";
import { parentDirOf } from "./paths";
import { formatGroupedNumber, importFailureMessage, normalizeImportPath } from "./importWizard";
import { errorCodeOf, rawErrorMessage } from "./symlinkPresentation";

export type ExternalDropTarget =
  | { kind: "dir"; relPath: string }
  | {
      kind: "gap";
      relPath: string;
      position: "before" | "after";
      destRelDir: string;
    }
  | { kind: "root" };

export interface ExternalDragState {
  /** External OS drag is hovering anywhere over the window (full-page frame). */
  active: boolean;
  /** Sidebar drop target; null means main area or no sidebar context. */
  target: ExternalDropTarget | null;
  /** CSS pixels (devicePixelRatio already divided); positions the chip. */
  pointer: { x: number; y: number } | null;
}

export interface DragImportJobState {
  jobId: string;
  /** Relative destination directory inside the open folder ("" = root). */
  destRelDir: string;
  /** Display name of the destination directory. */
  destName: string;
  phase: "scanning" | "copying";
  processed: number;
  total: number;
  currentRelPath: string | null;
  cancelRequested: boolean;
}

export interface DragImportConfirm {
  title: string;
  message: string;
  confirmLabel: string;
  cancelLabel: string;
  destructive: false;
}

export interface DragImportToast {
  message: string;
  detail?: string;
  type: ToastType;
}

const fmt = formatGroupedNumber;

export const DRAG_IMPORT_COPY = {
  chip: { prefix: "导入到「", suffix: "」" },
  pillMainArea: "松开以打开文件或文件夹",
  confirm: {
    titleOne: (name: string, destName: string) =>
      `导入「${name}」的副本到「${destName}」？`,
    titleMany: (count: number, destName: string) =>
      `导入 ${count} 个项目的副本到「${destName}」？`,
    messageOne: "原文件不会被移动。目标已有同名项时会自动改名。",
    messageMany: (names: string, more: boolean) =>
      `${names}${more ? " 等" : ""}。原文件不会被移动；目标已有同名项时会自动改名。`,
    nameSeparator: "、",
    confirmLabel: "导入副本",
    cancelLabel: "取消",
  },
  progress: {
    scanning: "正在扫描来源…",
    copying: (destName: string) => `正在导入「${destName}」`,
    counter: (processed: number, total: number) =>
      `${fmt(processed)}/${fmt(total)}`,
    cancel: "取消",
    cancelling: "正在取消…",
    ariaLabel: "正在导入副本",
  },
  busy: "正在导入，请稍候",
  dialogOpen: "请先关闭当前对话框",
  toasts: {
    imported: (count: number, destName: string) =>
      `已导入 ${fmt(count)} 个文件到「${destName}」`,
    importedRenamed: (count: number, renamed: number, destName: string) =>
      `已导入 ${fmt(count)} 个文件到「${destName}」（${fmt(renamed)} 个已重命名）`,
    importedMixed: (
      count: number,
      destName: string,
      parts: readonly string[],
    ) => `已导入 ${fmt(count)} 个文件到「${destName}」（${parts.join("，")}）`,
    renamedPart: (count: number) => `${fmt(count)} 个已重命名`,
    skippedPart: (count: number) => `跳过 ${fmt(count)} 项`,
    failedPart: (count: number) => `${fmt(count)} 个失败`,
    foldersOnly: (count: number, destName: string) =>
      `已在「${destName}」创建 ${fmt(count)} 个文件夹`,
    foldersOnlyMixed: (
      count: number,
      destName: string,
      parts: readonly string[],
    ) =>
      `已在「${destName}」创建 ${fmt(count)} 个文件夹（${parts.join("，")}）`,
    foldersOnlyMergedDetail: (merged: number) =>
      `（合并 ${fmt(merged)} 个文件夹）`,
    allSkipped: (destName: string) => `未导入任何项目到「${destName}」`,
    skippedOnly: (count: number) => `跳过 ${fmt(count)} 项`,
    failedAll: (count: number, destName: string) =>
      `导入「${destName}」失败：${fmt(count)} 个项目未能复制`,
    firstFailure: (relPath: string, message: string) =>
      `如「${relPath}」：${message}`,
    cancelled: "已取消导入",
    cancelledDetail: (imported: number, notProcessed: number, destName: string) =>
      `已复制 ${fmt(imported)} 个文件到「${destName}」；其余 ${fmt(notProcessed)} 个未处理（已复制的文件保留在目标中）。`,
    diskFull: "导入已中止：目标磁盘空间不足",
    diskFullDetail: (imported: number, notProcessed: number) =>
      `已完成 ${fmt(imported)} 个文件，${fmt(notProcessed)} 个未处理。请清理磁盘空间后重新拖入。`,
  },
  errors: {
    pathOutsideWorkspace:
      "拖入的文件或目标文件夹未获得访问授权，请重新拖入或重新打开文件夹",
    lockPoisoned: "内部状态异常，请重试",
    ioPrefix: "文件操作失败：",
    fallback: "导入失败",
  },
} as const;

export function formatDragImportChip(destName: string): string {
  return `${DRAG_IMPORT_COPY.chip.prefix}${destName}${DRAG_IMPORT_COPY.chip.suffix}`;
}

/**
 * Directory row: top 25% -> before, bottom 25% -> after, middle 50% -> null
 * (drop into the directory). File row: upper half before, lower half after.
 */
export function gapPositionFromRatio(
  ratio: number,
  isDir: boolean,
): "before" | "after" | null {
  if (isDir) {
    if (ratio < 0.25) return "before";
    if (ratio > 0.75) return "after";
    return null;
  }
  return ratio < 0.5 ? "before" : "after";
}

/**
 * Pure DOM hit-testing for an external OS drag. The hook resolves `hit` via
 * `document.elementFromPoint` and supplies the current folder/sidebar context.
 */
export function resolveExternalDropTarget(
  hit: Element | null,
  point: { x: number; y: number },
  ctx: { hasFolder: boolean; sidebarVisible: boolean },
): ExternalDropTarget | null {
  if (!ctx.hasFolder || !ctx.sidebarVisible || !hit) return null;
  const sidebar = hit.closest(".sidebar");
  if (!sidebar) return null;

  const row = hit.closest("[data-row-kind][data-rel-path]");
  if (!row || !sidebar.contains(row)) return { kind: "root" };

  const relPath = row.getAttribute("data-rel-path") ?? "";
  if (!relPath.trim()) return { kind: "root" };

  const rect = row.getBoundingClientRect();
  const rowKind = row.getAttribute("data-row-kind");
  // A zero-height row cannot yield a meaningful ratio; fall back to the
  // file-row ratio=0 rule (always "before") without dividing by zero.
  const ratio = rect.height <= 0 ? 0 : (point.y - rect.top) / rect.height;

  if (rowKind === "dir" && rect.height > 0) {
    const position = gapPositionFromRatio(ratio, true);
    if (position === null) return { kind: "dir", relPath };
    return {
      kind: "gap",
      relPath,
      position,
      destRelDir: parentDirOf(relPath),
    };
  }

  if (rowKind === "file" || rowKind === "dir") {
    const position = gapPositionFromRatio(ratio, false);
    if (!position) return { kind: "root" };
    return {
      kind: "gap",
      relPath,
      position,
      destRelDir: parentDirOf(relPath),
    };
  }

  return { kind: "root" };
}

/** Drop paths, keeping the first occurrence in OS-provided order. */
export function dedupeDropPaths(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const path of paths) {
    if (!path || !path.trim()) continue;
    const key = normalizeImportPath(path);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(path);
  }
  return out;
}

export function prefersReducedMotion(): boolean {
  try {
    return (
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    );
  } catch {
    return false;
  }
}

function dropEntryName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  return baseNameOf(trimmed || path);
}

/** Confirmation options for the deduped top-level entries. */
export function buildDragImportConfirm(
  entries: readonly string[],
  destName: string,
): DragImportConfirm {
  const copy = DRAG_IMPORT_COPY.confirm;
  const count = entries.length;
  if (count === 1) {
    return {
      title: copy.titleOne(dropEntryName(entries[0]), destName),
      message: copy.messageOne,
      confirmLabel: copy.confirmLabel,
      cancelLabel: copy.cancelLabel,
      destructive: false,
    };
  }
  const names = entries
    .slice(0, 3)
    .map((entry) => dropEntryName(entry))
    .join(copy.nameSeparator);
  return {
    title: copy.titleMany(count, destName),
    message: copy.messageMany(names, count > 3),
    confirmLabel: copy.confirmLabel,
    cancelLabel: copy.cancelLabel,
    destructive: false,
  };
}

function firstFailureDetail(summary: FolderImportSummary): string | undefined {
  const first = summary.failed[0];
  if (!first) return undefined;
  const message = first.message.trim() || importFailureMessage(first.code);
  return DRAG_IMPORT_COPY.toasts.firstFailure(first.relPath, message);
}

/**
 * Summarize a FolderImportSummary (or command error handled by the caller)
 * into the sidebar drop-import toast. Priority: cancelled -> DISK_FULL ->
 * normal combination (§4.7).
 */
export function buildDragImportToast(
  summary: FolderImportSummary,
  destName: string,
): DragImportToast {
  const copy = DRAG_IMPORT_COPY.toasts;
  if (summary.cancelled) {
    return {
      type: "warning",
      message: copy.cancelled,
      detail: copy.cancelledDetail(
        summary.importedCount,
        summary.notProcessedCount,
        destName,
      ),
    };
  }
  if (summary.abortedReason === "DISK_FULL") {
    return {
      type: "error",
      message: copy.diskFull,
      detail: copy.diskFullDetail(
        summary.importedCount,
        summary.notProcessedCount,
      ),
    };
  }

  const exportedFiles = summary.importedCount;
  const renamed = summary.renamedCount + summary.renamedDirCount;
  if (exportedFiles > 0) {
    const skipped = summary.skippedCount;
    const failed = summary.failedCount;
    if (skipped === 0 && failed === 0) {
      return {
        type: "success",
        message:
          renamed > 0
            ? copy.importedRenamed(exportedFiles, renamed, destName)
            : copy.imported(exportedFiles, destName),
      };
    }
    const parts: string[] = [];
    if (renamed > 0) parts.push(copy.renamedPart(renamed));
    if (skipped > 0) parts.push(copy.skippedPart(skipped));
    if (failed > 0) parts.push(copy.failedPart(failed));
    const detail = failed > 0 ? firstFailureDetail(summary) : undefined;
    return {
      type: failed > 0 ? "warning" : "success",
      message: copy.importedMixed(exportedFiles, destName, parts),
      ...(detail ? { detail } : {}),
    };
  }

  if (summary.createdDirCount > 0) {
    const skipped = summary.skippedCount;
    const failed = summary.failedCount;
    if (skipped === 0 && failed === 0) {
      const detail =
        summary.mergedDirCount > 0
          ? copy.foldersOnlyMergedDetail(summary.mergedDirCount)
          : undefined;
      return {
        type: "success",
        message: copy.foldersOnly(summary.createdDirCount, destName),
        ...(detail ? { detail } : {}),
      };
    }
    const parts: string[] = [];
    if (renamed > 0) parts.push(copy.renamedPart(renamed));
    if (skipped > 0) parts.push(copy.skippedPart(skipped));
    if (failed > 0) parts.push(copy.failedPart(failed));
    const detailParts: string[] = [];
    if (summary.mergedDirCount > 0) {
      detailParts.push(copy.foldersOnlyMergedDetail(summary.mergedDirCount));
    }
    if (failed > 0) {
      const failureDetail = firstFailureDetail(summary);
      if (failureDetail) detailParts.push(failureDetail);
    }
    const detail = detailParts.length > 0 ? detailParts.join("；") : undefined;
    return {
      type: failed > 0 ? "warning" : "success",
      message: copy.foldersOnlyMixed(summary.createdDirCount, destName, parts),
      ...(detail ? { detail } : {}),
    };
  }

  if (summary.failedCount > 0) {
    const detail = firstFailureDetail(summary);
    return {
      type: "error",
      message: copy.failedAll(summary.failedCount, destName),
      ...(detail ? { detail } : {}),
    };
  }

  if (summary.skippedCount > 0) {
    return {
      type: "warning",
      message: copy.allSkipped(destName),
      detail: copy.skippedOnly(summary.skippedCount),
    };
  }

  return {
    type: "success",
    message: copy.imported(0, destName),
  };
}

/** Command-level IPC error -> user-facing Chinese message (§6.3 / §8.4). */
export function dragImportErrorMessage(err: unknown): string {
  const copy = DRAG_IMPORT_COPY.errors;
  const code = errorCodeOf(err);
  const raw = rawErrorMessage(err);
  switch (code) {
    case "PATH_OUTSIDE_WORKSPACE":
      return copy.pathOutsideWorkspace;
    case "IMPORT_ERROR": {
      const message =
        err &&
        typeof err === "object" &&
        typeof (err as { message?: unknown }).message === "string"
          ? (err as { message: string }).message.trim()
          : "";
      return message || copy.fallback;
    }
    case "LOCK_POISONED":
      return copy.lockPoisoned;
    case "IO_ERROR":
      return `${copy.ioPrefix}${raw}`;
    default:
      return copy.fallback;
  }
}
