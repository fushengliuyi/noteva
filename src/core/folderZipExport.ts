import type {
  FolderZipProgress,
  FolderZipSkipReason,
  FolderZipSummary,
} from "../ipc/commands";
import type { ToastType } from "./toastStore";
import { formatGroupedNumber } from "./importWizard";
import { errorCodeOf, rawErrorMessage } from "./symlinkPresentation";

/** In-flight progress shown in the status bar (#53, PRD §10.2). */
export interface FolderZipJobState {
  jobId: string;
  folderName: string;
  phase: "scanning" | "writing";
  processed: number;
  total: number;
  currentRelPath: string | null;
  cancelRequested: boolean;
}

export interface FolderZipToast {
  message: string;
  detail?: string;
  type: ToastType;
}

const fmt = formatGroupedNumber;

/** Centralized copy for the folder ZIP export UI (PRD §4.7 / §10.4). */
export const FOLDER_ZIP_COPY = {
  menuSection: "文件夹",
  menuLabel: "导出文件夹为 ZIP…",
  menuBusyValue: "正在导出…",
  palette: {
    needFolder: "需文件夹",
    exporting: "导出中",
  },
  dialogTitle: "导出文件夹为 ZIP",
  needFolder: "请先打开一个文件夹",
  desktopOnly: "导出文件夹为 ZIP 仅在桌面版可用",
  busy: "正在导出，请稍候",
  progress: {
    ariaLabel: "正在导出文件夹",
    scanning: "正在扫描…",
    writing: (name: string) => `正在导出「${name}」`,
    counter: (processed: number, total: number) =>
      `${fmt(processed)}/${fmt(total)}`,
    cancel: "取消",
    cancelling: "正在取消…",
  },
  toasts: {
    success: (folder: string, zip: string) =>
      `已导出「${folder}」到「${zip}」`,
    detail: (files: number, dirs: number, size: string) =>
      `${fmt(files)} 个文件、${fmt(dirs)} 个文件夹，共 ${size}`,
    emptyFolder: (folder: string, zip: string) =>
      `已导出空文件夹「${folder}」到「${zip}」`,
    emptyFolderDetail: "ZIP 内仅包含根目录条目",
    skipped: (folder: string, zip: string, count: number) =>
      `已导出「${folder}」到「${zip}」（跳过 ${fmt(count)} 项）`,
    skippedDetail: (relPath: string, label: string) =>
      `如「${relPath}」：${label}`,
    ignoredSuffix: (count: number) =>
      `；另有 ${fmt(count)} 个忽略项未包含`,
    truncatedSuffix: "（仅列出前 200 项）",
    allSkipped: (count: number) =>
      `未导出任何文件（跳过 ${fmt(count)} 项）`,
    cancelled: "已取消导出",
    cancelledDetail: "未生成 ZIP 文件，临时文件已清理。",
    cancelledDetailPartial: (count: number) =>
      `已完成 ${fmt(count)} 个文件的写入，但未发布。`,
    diskFull: "导出失败：目标磁盘空间不足",
    diskFullDetail:
      "未生成 ZIP 文件，临时文件已清理；请清理磁盘空间后重试。",
    zipTooLarge: "文件夹过大，无法导出为 ZIP",
    zipTooLargeDetail:
      "超过 ZIP 格式上限（4 GiB 或 65535 个条目），未生成 ZIP 文件。",
  },
  revealAction: "在资源管理器中显示",
  revealFailed: "无法打开所在文件夹",
  errors: {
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
  },
} as const;

export const FOLDER_ZIP_SKIP_LABELS: Record<FolderZipSkipReason, string> = {
  symlink: "符号链接或联接",
  tooLarge: "文件超过 1 GiB",
  tooDeep: "目录层级超过 16 层",
  unreadable: "无法读取",
  invalidName: "文件名不合法或非 UTF-8",
};

/** Human-readable binary byte size (PRD §4.7). */
export function formatByteSize(bytes: number): string {
  const safe = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (safe < 1024) return `${Math.round(safe)} B`;
  if (safe < 1024 * 1024) {
    return `${(Math.floor((safe / 1024) * 10) / 10).toFixed(1)} KB`;
  }
  if (safe < 1024 * 1024 * 1024) {
    return `${(Math.floor((safe / (1024 * 1024)) * 10) / 10).toFixed(1)} MB`;
  }
  return `${(Math.floor((safe / (1024 * 1024 * 1024)) * 100) / 100).toFixed(2)} GB`;
}

export function defaultZipFileName(folderName: string): string {
  return `${folderName}.zip`;
}

function skippedDetail(summary: FolderZipSummary): string | undefined {
  const first = summary.skipped[0];
  let detail = first
    ? FOLDER_ZIP_COPY.toasts.skippedDetail(
        first.relPath,
        FOLDER_ZIP_SKIP_LABELS[first.reason] ?? FOLDER_ZIP_SKIP_LABELS.unreadable,
      )
    : "";
  if (summary.ignoredCount > 0) {
    const suffix = FOLDER_ZIP_COPY.toasts.ignoredSuffix(summary.ignoredCount);
    detail = detail ? `${detail}${suffix}` : suffix.replace(/^；/, "");
  }
  if (summary.skippedTruncated) {
    detail = `${detail}${FOLDER_ZIP_COPY.toasts.truncatedSuffix}`;
  }
  return detail || undefined;
}

/** Build the result toast from a completed export summary (PRD §4.7). */
export function buildFolderZipToast(
  summary: FolderZipSummary,
  folderName: string,
  zipName: string,
): FolderZipToast {
  const copy = FOLDER_ZIP_COPY.toasts;
  if (summary.cancelled) {
    return {
      type: "warning",
      message: copy.cancelled,
      detail:
        summary.filesCount > 0
          ? copy.cancelledDetailPartial(summary.filesCount)
          : copy.cancelledDetail,
    };
  }
  if (summary.abortedReason === "diskFull") {
    return {
      type: "error",
      message: copy.diskFull,
      detail: copy.diskFullDetail,
    };
  }
  if (summary.abortedReason === "zipTooLarge") {
    return {
      type: "error",
      message: copy.zipTooLarge,
      detail: copy.zipTooLargeDetail,
    };
  }

  const hasContent = summary.filesCount + summary.dirsCount > 0;
  if (summary.skippedCount > 0) {
    const detail = skippedDetail(summary);
    return {
      type: "warning",
      message: hasContent
        ? copy.skipped(folderName, zipName, summary.skippedCount)
        : copy.allSkipped(summary.skippedCount),
      ...(detail ? { detail } : {}),
    };
  }
  if (!hasContent) {
    const detail =
      summary.ignoredCount > 0
        ? `${copy.emptyFolderDetail}${copy.ignoredSuffix(summary.ignoredCount)}`
        : copy.emptyFolderDetail;
    return {
      type: "success",
      message: copy.emptyFolder(folderName, zipName),
      detail,
    };
  }
  return {
    type: "success",
    message: copy.success(folderName, zipName),
    detail: copy.detail(
      summary.filesCount,
      summary.dirsCount,
      formatByteSize(summary.zipBytes),
    ),
  };
}

function exportErrorMessage(err: unknown): string {
  if (err && typeof err === "object") {
    const message = (err as { message?: unknown }).message;
    if (typeof message === "string" && message.trim()) return message.trim();
  }
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  return "";
}

/** Command-level IPC error -> user-facing Chinese message (PRD §8.3). */
export function folderZipErrorMessage(err: unknown): string {
  const copy = FOLDER_ZIP_COPY.errors;
  const code = errorCodeOf(err);
  const raw = rawErrorMessage(err);
  switch (code) {
    case "PATH_OUTSIDE_WORKSPACE": {
      const message = exportErrorMessage(err);
      return /\btarget\b/i.test(message)
        ? copy.targetNotAuthorized
        : copy.sourceNotAuthorized;
    }
    case "INVALID_PATH": {
      const message = exportErrorMessage(err);
      return /文件夹不存在|不是目录/.test(message)
        ? copy.sourceMissing
        : copy.targetInvalid;
    }
    case "EXPORT_ERROR": {
      const message = exportErrorMessage(err);
      return message && message !== "EXPORT_ERROR" ? message : copy.fallback;
    }
    case "LOCK_POISONED":
      return copy.lockPoisoned;
    case "IO_ERROR":
      return `${copy.ioErrorPrefix}${raw}`;
    default:
      return copy.fallback;
  }
}

/** Merge one progress event into the active job, preserving cancel state. */
export function resolveFolderZipProgress(
  prev: FolderZipJobState,
  incoming: FolderZipProgress,
): FolderZipJobState {
  if (incoming.jobId !== prev.jobId) return prev;
  return {
    ...prev,
    phase: incoming.phase,
    processed: incoming.processed,
    total: incoming.total,
    currentRelPath: incoming.currentRelPath,
  };
}
