import type {
  DocumentSession,
  ImagePlacement,
  PageWidthMode,
} from "../types/document";

export const CRASH_WAL_DEBOUNCE_MS = 400;
export const AUTO_SAVE_DEBOUNCE_MS = 1500;
export const SESSION_SAVE_DEBOUNCE_MS = 800;
export const CLOSED_TAB_STACK_LIMIT = 20;
export const APPEARANCE_MIRROR_KEY = "noteva-appearance";
export const KEYBINDINGS_MIRROR_KEY = "noteva-keybindings";
export const QUICK_NOTE_MIRROR_KEY = "noteva-quick-note";
export const QUICK_NOTE_DRAFT_KEY = "noteva-quick-note-draft";
export const CUSTOM_THEME_CACHE_KEY = "noteva-custom-theme-cache";
export const LEGACY_THEME_KEY = "noteva-theme";

export const PANEL_WIDTH_KEY = "noteva-panel-widths";
export const AUTO_CHECK_UPDATES_KEY = "noteva-auto-check-updates";
export const PAGE_WIDTH_KEY = "noteva-page-width";
export const EDITOR_ZOOM_KEY = "noteva-editor-zoom";
export const DOC_INFO_ROW_KEY = "noteva-doc-info-row";
export const IMAGE_PLACEMENT_KEY = "noteva-image-placement";
export const COMMENTS_OPEN_MODE_KEY = "noteva-comments-open-mode";
export const IMAGE_PLACEMENT_LABELS: Record<ImagePlacement, string> = {
  beside: "跟随文档",
  assets: "共享 assets",
};
export const IMAGE_PLACEMENT_HINTS: Record<ImagePlacement, string> = {
  beside: "文档同名 .assets 文件夹",
  assets: "文档旁的 assets 文件夹",
};
export const UPDATE_CHECK_DELAY_MS = 4000;
export const PANEL_DEFAULTS = { sidebar: 258, right: 276 };
export const PANEL_MIN = { sidebar: 200, right: 220 };
export const PANEL_MAX = { sidebar: 460, right: 520 };
export const PAGE_WIDTH_ORDER: PageWidthMode[] = ["standard", "wide", "full"];
export const PAGE_WIDTH_LABELS: Record<PageWidthMode, string> = {
  standard: "标准",
  wide: "宽幅",
  full: "全宽",
};
export const PAGE_WIDTH_CSS: Record<PageWidthMode, string> = {
  standard: "780px",
  wide: "980px",
  full: "100%",
};
export const EDITOR_ZOOM_MIN = 0.8;
export const EDITOR_ZOOM_MAX = 1.6;
export const EDITOR_ZOOM_STEP = 0.05;

export function loadDocInfoRow(): boolean {
  try {
    return localStorage.getItem(DOC_INFO_ROW_KEY) === "true";
  } catch {
    return false;
  }
}

export function saveDocInfoRow(value: boolean): void {
  try {
    localStorage.setItem(DOC_INFO_ROW_KEY, value ? "true" : "false");
  } catch {
    // Persistence is a convenience; ignore storage failures.
  }
}

export function loadPageWidth(): PageWidthMode {
  try {
    const raw = localStorage.getItem(PAGE_WIDTH_KEY);
    return raw === "wide" || raw === "full" ? raw : "standard";
  } catch {
    return "standard";
  }
}

export function loadImagePlacement(): ImagePlacement {
  try {
    return localStorage.getItem(IMAGE_PLACEMENT_KEY) === "assets"
      ? "assets"
      : "beside";
  } catch {
    return "beside";
  }
}

export function saveImagePlacement(value: ImagePlacement): void {
  try {
    localStorage.setItem(IMAGE_PLACEMENT_KEY, value);
  } catch {
    // Persistence is a convenience; ignore storage failures.
  }
}

export function nextImagePlacement(current: ImagePlacement): ImagePlacement {
  return current === "beside" ? "assets" : "beside";
}

export function loadEditorZoom(): number {
  try {
    const stored = localStorage.getItem(EDITOR_ZOOM_KEY);
    // Number(null) is 0, so guard the missing key before clamping.
    if (stored === null) return 1;
    const raw = Number(stored);
    if (!Number.isFinite(raw)) return 1;
    return clampWidth(raw, EDITOR_ZOOM_MIN, EDITOR_ZOOM_MAX);
  } catch {
    return 1;
  }
}

export function clampWidth(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

export function loadPanelWidth(key: "sidebar" | "right"): number {
  try {
    const raw = localStorage.getItem(PANEL_WIDTH_KEY);
    if (!raw) return PANEL_DEFAULTS[key];
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return PANEL_DEFAULTS[key];
    const value = (parsed as Record<string, unknown>)[key];
    if (typeof value !== "number" || Number.isNaN(value)) {
      return PANEL_DEFAULTS[key];
    }
    return clampWidth(value, PANEL_MIN[key], PANEL_MAX[key]);
  } catch {
    return PANEL_DEFAULTS[key];
  }
}

export function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").toLowerCase();
}

export function pathIsUnder(target: string, base: string): boolean {
  const t = normalizePath(target);
  const b = normalizePath(base);
  return t === b || t.startsWith(`${b}/`);
}

/** Image formats that can be archived into `assets/` when dropped. */
export const DROPPABLE_IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif", "svg"]);

export function replacePathPrefix(target: string, oldBase: string, newBase: string): string {
  if (!pathIsUnder(target, oldBase)) return target;
  return `${newBase}${target.replace(/\\/g, "/").slice(oldBase.replace(/\\/g, "/").length)}`;
}

export function untitledSeqOf(key: string): number | null {
  const match = /^untitled:(\d+)$/.exec(key);
  return match ? Number(match[1]) : null;
}

export interface UntitledSessionSeed {
  /** Suggested file name (defaults to `未命名-<seq>.md`). */
  fileName?: string;
  /**
   * Initial Markdown text (defaults to empty). Passing a seed always creates
   * the buffer dirty, even when `content` is empty (template creation, E5).
   */
  content?: string;
  /** UTF-8 byte length of `content`; defaults to 0 like an empty buffer. */
  sizeBytes?: number;
}

export function createUntitledSession(
  seq: number,
  initial?: UntitledSessionSeed,
): DocumentSession {
  const content = initial?.content ?? "";
  // Seeded buffers come from template creation: always start dirty, even for
  // an empty render (zero-byte template or only `{{cursor}}`), per PRD §8.4/E5.
  const isDirty = initial !== undefined;
  return {
    key: `untitled:${seq}`,
    path: null,
    fileName: initial?.fileName ?? `未命名-${seq}.md`,
    extension: "md",
    editorKind: "md",
    content,
    diskSha256: "",
    encoding: "utf-8",
    eol: "lf",
    sizeBytes: initial?.sizeBytes ?? 0,
    isLargeFile: false,
    isDirty,
    pinned: false,
    reloadVersion: 0,
    saveState: isDirty ? "dirty" : "clean",
    lastSavedAt: null,
  };
}

export type RightPanelTab = "none" | "outline" | "comments";

export type CommentsOpenMode = "standard" | "on-demand";

export function loadCommentsOpenMode(): CommentsOpenMode {
  try {
    return localStorage.getItem(COMMENTS_OPEN_MODE_KEY) === "on-demand"
      ? "on-demand"
      : "standard";
  } catch {
    return "standard";
  }
}

export function saveCommentsOpenMode(mode: CommentsOpenMode): void {
  try {
    localStorage.setItem(COMMENTS_OPEN_MODE_KEY, mode);
  } catch {
    // Persistence is a convenience; ignore storage failures.
  }
}
