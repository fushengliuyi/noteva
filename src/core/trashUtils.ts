import type { TrashEntry } from "../ipc/commands";
import { errorCodeOf, rawErrorMessage } from "./symlinkPresentation";

const DAY_MS = 86_400_000;

export type TrashSortOrder = "newest" | "oldest";

const TRASH_ERROR_MESSAGES: Record<string, string> = {
  TRASH_NOT_FOUND: "回收站条目不存在或已被删除",
  TRASH_SOURCE_MISSING: "要删除的文件或文件夹不存在",
  TRASH_LINK_UNSUPPORTED: "符号链接或目录联接不支持移入回收站",
  TRASH_NOT_AUTHORIZED: "尚未授权访问原位置，请先打开原文件夹或选择新位置",
  TRASH_PARENT_MISSING: "原位置文件夹不存在，请选择新位置",
  TRASH_TARGET_NOT_AUTHORIZED: "目标文件夹未授权或不存在",
  TRASH_PAYLOAD_MISSING: "回收站中的文件内容缺失，无法还原",
  TRASH_CONFLICT: "目标位置同名项目过多，无法自动重命名",
  TRASH_INVALID_RETENTION: "不支持的保留天数",
  TRASH_IO_ERROR: "回收站操作失败",
  TRASH_ERROR: "回收站操作失败",
  PATH_OUTSIDE_WORKSPACE: "尚未授权访问该位置",
};

/** Human-readable byte size for recycle-bin rows and the toolbar total. */
export function formatTrashSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const value = Math.floor(bytes);
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 * 1024 * 1024) {
    return `${(value / (1024 * 1024)).toFixed(2)} MB`;
  }
  return `${(value / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/** Retention label shown per row; `expiresAt === null` means never auto-purge. */
export function trashRemainingLabel(
  expiresAt: number | null,
  now: number = Date.now(),
): string {
  if (expiresAt === null) return "不自动清理";
  const diff = expiresAt - now;
  if (diff <= 0) return "已过期";
  if (diff < DAY_MS) return "不足 1 天";
  return `剩余 ${Math.ceil(diff / DAY_MS)} 天`;
}

/** Local absolute timestamp for deleted rows: YYYY-MM-DD HH:mm. */
export function formatTrashDeletedAt(ms: number): string {
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(
    date.getDate(),
  )} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Local calendar day used as the once-per-day cleanup marker. */
export function trashLocalDay(date: Date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(
    date.getDate(),
  )}`;
}

/** True when today's automatic expiry sweep has not run yet. */
export function shouldRunDailyCleanup(
  lastCleanupDay: string | null | undefined,
  today: string,
): boolean {
  if (!today) return false;
  return !lastCleanupDay || lastCleanupDay !== today;
}

/**
 * Case-insensitive match against display name or original path, then sort
 * newest/oldest by deletion time. Returns a fresh array and keeps equal
 * timestamps in their original order.
 */
export function filterAndSortTrash(
  entries: TrashEntry[],
  query: string,
  sortOrder: TrashSortOrder = "newest",
): TrashEntry[] {
  const needle = query.trim().toLowerCase();
  const indexed = entries
    .map((entry, index) => ({ entry, index }))
    .filter(({ entry }) => {
      if (!needle) return true;
      return (
        entry.displayName.toLowerCase().includes(needle) ||
        entry.originalPath.toLowerCase().includes(needle)
      );
    });
  indexed.sort((a, b) => {
    const delta =
      sortOrder === "oldest"
        ? a.entry.deletedAt - b.entry.deletedAt
        : b.entry.deletedAt - a.entry.deletedAt;
    return delta !== 0 ? delta : a.index - b.index;
  });
  return indexed.map(({ entry }) => entry);
}

/** Prefer the backend's localized message, then known-code copy, then fallback. */
export function trashErrorMessage(err: unknown, fallback: string): string {
  const code = errorCodeOf(err);
  const raw = rawErrorMessage(err).trim();
  const mapped = code ? TRASH_ERROR_MESSAGES[code] : undefined;
  const rawIsUsable =
    raw.length > 0 &&
    raw !== code &&
    raw !== "[object Object]" &&
    raw !== "undefined" &&
    raw !== "null";
  if (rawIsUsable) return raw;
  return mapped ?? fallback;
}
