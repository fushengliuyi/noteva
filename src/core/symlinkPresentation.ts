/**
 * Sidebar and error-message presentation for symbolic-link entries (#68).
 *
 * The Rust scanner reports `isSymlink` / `linkBroken` on `FileNode`. Broken
 * links stay in the tree so they can still be renamed or trashed, but must
 * never be opened: the backend rejects them with `BROKEN_SYMLINK`, and the
 * sidebar short-circuits before `openPath` so no empty tab is created.
 */
import type { FileNode } from "../types/workspace";

export const BROKEN_SYMLINK_CODE = "BROKEN_SYMLINK";
export const BROKEN_SYMLINK_MESSAGE = "链接目标已不存在";

export type FileLinkState = "none" | "symlink" | "broken";

export interface FileLinkBadgeInfo {
  state: Exclude<FileLinkState, "none">;
  /** Tooltip / accessible name: 「符号链接」 or 「失效链接：目标不存在」. */
  label: string;
}

type LinkFlags = Pick<FileNode, "isSymlink" | "linkBroken">;

/** `linkBroken` wins even if a caller omits `isSymlink`. */
export function fileLinkState(node: LinkFlags): FileLinkState {
  if (node.linkBroken === true) return "broken";
  if (node.isSymlink === true) return "symlink";
  return "none";
}

export function fileLinkBadge(node: LinkFlags): FileLinkBadgeInfo | null {
  const state = fileLinkState(node);
  if (state === "broken") {
    return { state, label: "失效链接：目标不存在" };
  }
  if (state === "symlink") {
    return { state, label: "符号链接" };
  }
  return null;
}

export function isBrokenLink(node: LinkFlags): boolean {
  return fileLinkState(node) === "broken";
}

/** Tooltip for a sidebar file row; broken links explain why they are muted. */
export function fileRowTitle(
  node: Pick<FileNode, "relPath" | "isSymlink" | "linkBroken">,
  options: { pinned?: boolean } = {},
): string {
  const state = fileLinkState(node);
  if (state === "broken") {
    const qualifiers = options.pinned
      ? "置顶 · 失效链接：目标不存在"
      : "失效链接：目标不存在";
    return `${node.relPath}（${qualifiers}）`;
  }
  const parts: string[] = [];
  if (options.pinned) parts.push("置顶");
  if (state === "symlink") parts.push("符号链接");
  parts.push("Ctrl+点击在右侧分屏打开");
  return `${node.relPath}（${parts.join(" · ")}）`;
}

export type FileRowClickDecision =
  | { kind: "open"; split: boolean }
  | { kind: "blocked"; message: string };

/**
 * Decide what a sidebar file click does. Broken links never call `openPath`
 * so the app does not create an empty tab or echo a raw IPC error.
 */
export function decideFileRowClick(
  node: LinkFlags,
  modifiers: { split?: boolean } = {},
): FileRowClickDecision {
  if (isBrokenLink(node)) {
    return { kind: "blocked", message: BROKEN_SYMLINK_MESSAGE };
  }
  return { kind: "open", split: modifiers.split === true };
}

export function errorCodeOf(err: unknown): string | null {
  if (!err || typeof err !== "object") return null;
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" && code ? code : null;
}

export function isBrokenSymlinkError(err: unknown): boolean {
  return errorCodeOf(err) === BROKEN_SYMLINK_CODE;
}

/** Raw text of an IPC rejection; Tauri errors are plain `{ code, message }`. */
export function rawErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (err && typeof err === "object") {
    const { message, code } = err as { message?: unknown; code?: unknown };
    if (typeof message === "string" && message.trim()) return message;
    if (typeof code === "string" && code) return code;
  }
  return String(err);
}

/**
 * User-facing toast text for a failed file action. `BROKEN_SYMLINK` becomes
 * plain Chinese instead of leaking the backend's English sentence.
 */
export function formatFileActionError(action: string, err: unknown): string {
  if (isBrokenSymlinkError(err)) return `${action}：${BROKEN_SYMLINK_MESSAGE}`;
  return `${action}：${rawErrorMessage(err)}`;
}
