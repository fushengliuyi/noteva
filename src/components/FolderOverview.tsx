import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { createPortal } from "react-dom";
import {
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Columns2,
  Copy,
  FileCode2,
  FileText,
  Folder,
  FolderOpen,
  LayoutGrid,
  List,
  Pin,
  PinOff,
  RefreshCw,
  Star,
} from "lucide-react";
import { normalizePath } from "../app/appSupport";
import { isKeyRecording } from "../core/keyRecording";
import { baseNameOfPath, rootKeyOf } from "../core/folderRoots";
import {
  absDirOf,
  breadcrumbSegments,
  formatOverviewSize,
  formatOverviewTime,
  formatOverviewWords,
  joinRelDir,
  matchesOverviewFilter,
  overviewFileAbsPath,
  overviewFileTitle,
  overviewFileWordCount,
  partitionPinned,
  resolveOverviewSort,
  sortOverviewFolders,
} from "../core/folderOverview";
import { ipc } from "../ipc/bridge";
import type {
  DocumentSession,
  FolderOverviewFile,
  FolderOverviewFolder,
  FolderOverviewPayload,
  FolderOverviewPrefs,
  OverviewSortKey,
} from "../types/document";
import type { FolderRoot } from "../types/workspace";
import type { PaneId } from "../core/paneLayout";

export interface FolderOverviewProps {
  paneId: PaneId;
  tab: DocumentSession;
  roots: readonly FolderRoot[];
  /** Current pane is visible/focused; a hidden split pane does not re-fetch. */
  visible?: boolean;
  /** Bumped after scans, saves and file operations to refresh silently. */
  overviewRevision?: number;
  prefs: FolderOverviewPrefs;
  pinnedPaths: readonly string[];
  onOpenPath: (absPath: string, opts?: { split?: boolean }) => void;
  /** Right-click "open in split": reuse an existing tab or open a new one. */
  onOpenInSplitPath: (absPath: string) => void;
  onTogglePinned: (absPath: string, pinned: boolean) => void | Promise<void>;
  onCloseTab: (tabKey: string) => void;
  onRevealPath: (absPath: string) => void | Promise<void>;
  onCopyPath: (absPath: string) => void | Promise<void>;
  onSetViewMode: (
    mode: FolderOverviewPrefs["viewMode"],
  ) => void | Promise<void>;
  onToggleSort: (
    absDirKey: string,
    key: OverviewSortKey,
  ) => void | Promise<void>;
  onNavigate: (tabKey: string, relDir: string) => void;
  showToast?: (
    message: string,
    action?: { label: string; onClick: () => void } | null,
    options?: { type?: "info" | "success" | "warning" | "error"; detail?: string },
  ) => void;
}

function cleanErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? "");
  return raw.replace(/^Error:\s*/i, "").trim() || "未知错误";
}

function overviewDirHint(
  file: FolderOverviewFile,
  relDir: string,
  recursive: boolean,
): string {
  if (!recursive) return "";
  const relPath = file.relPath.replace(/\\/g, "/");
  const slash = relPath.lastIndexOf("/");
  if (slash < 0) return "";
  const parent = relPath.slice(0, slash);
  const base = relDir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!base) return parent;
  if (parent.toLowerCase() === base.toLowerCase()) return "";
  if (parent.toLowerCase().startsWith(`${base.toLowerCase()}/`)) {
    return parent.slice(base.length + 1);
  }
  return parent;
}

function OverviewFileTypeIcon({ file }: { file: FolderOverviewFile }) {
  if (file.kind === "markdown") {
    return <FileText size={14} className="icon-md" />;
  }
  return <FileCode2 size={14} className="icon-code" />;
}

function fileSummaryText(file: FolderOverviewFile): string {
  if (file.summary !== null && file.summary.trim() !== "") return file.summary;
  return file.readable ? "空文件" : "无法读取该文件";
}

function fileShowsTypeChip(file: FolderOverviewFile): boolean {
  if (file.kind === "markdown") return false;
  return file.fileType !== "md" && file.fileType !== "markdown";
}

function fileTypeChipLabel(file: FolderOverviewFile): string {
  return (file.fileType || "txt").toUpperCase();
}

function fileWordLabel(file: FolderOverviewFile): string {
  return formatOverviewWords(
    overviewFileWordCount(file),
    file.wordCountTruncated,
  );
}

interface FileCardProps {
  file: FolderOverviewFile;
  absPath: string;
  relDir: string;
  recursive: boolean;
  pinned: boolean;
  onOpen: (absPath: string, split: boolean) => void;
  onTogglePinned: (absPath: string, pinned: boolean) => void;
  onContextMenu: (event: ReactMouseEvent, file: FolderOverviewFile) => void;
}

const OverviewFileCard = memo(function OverviewFileCard({
  file,
  absPath,
  relDir,
  recursive,
  pinned,
  onOpen,
  onTogglePinned,
  onContextMenu,
}: FileCardProps) {
  const title = overviewFileTitle(file);
  const dirHint = overviewDirHint(file, relDir, recursive);
  const summary = fileSummaryText(file);
  const summaryIsPlaceholder =
    file.summary === null || file.summary.trim() === "";
  const showChip = fileShowsTypeChip(file);
  return (
    <div
      role="link"
      tabIndex={0}
      className={`overview-card${pinned ? " is-pinned" : ""}`}
      onClick={(event) => onOpen(absPath, event.ctrlKey || event.metaKey)}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key !== "Enter") return;
        event.preventDefault();
        onOpen(absPath, event.ctrlKey || event.metaKey);
      }}
      onContextMenu={(event) => onContextMenu(event, file)}
    >
      <div className="overview-card-head">
        <span className="overview-card-title" title={file.name}>
          {title}
        </span>
        {showChip && (
          <span className="overview-type-chip">{fileTypeChipLabel(file)}</span>
        )}
        <button
          type="button"
          className={`overview-star${pinned ? " is-pinned" : ""}`}
          aria-label={pinned ? "取消固定" : "固定文档"}
          aria-pressed={pinned}
          title={pinned ? "取消固定" : "固定文档"}
          onClick={(event) => {
            event.stopPropagation();
            onTogglePinned(absPath, !pinned);
          }}
          onKeyDown={(event) => event.stopPropagation()}
        >
          <Star size={13} fill={pinned ? "currentColor" : "none"} />
        </button>
      </div>
      {dirHint && (
        <div className="overview-card-path" title={dirHint}>
          {dirHint}
        </div>
      )}
      <p
        className={`overview-card-summary${
          summaryIsPlaceholder ? " is-placeholder" : ""
        }`}
        title={file.summaryTruncated ? "摘要按前 16 KB 截取" : undefined}
      >
        {summary}
      </p>
      <div className="overview-card-meta">
        <span>{formatOverviewTime(file.modifiedMs)}</span>
        {file.kind === "markdown" && (
          <>
            <span className="overview-meta-sep">·</span>
            <span
              title={
                file.wordCountTruncated ? "按前 16 KB 估算" : undefined
              }
            >
              {fileWordLabel(file) === "—" ? "—" : `${fileWordLabel(file)} 字`}
            </span>
          </>
        )}
      </div>
    </div>
  );
});

interface FolderCardProps {
  folder: FolderOverviewFolder;
  relDir: string;
  onNavigateFolder: (relDir: string) => void;
}

const OverviewFolderCard = memo(function OverviewFolderCard({
  folder,
  relDir,
  onNavigateFolder,
}: FolderCardProps) {
  const targetRel = folder.relDir || joinRelDir(relDir, folder.name);
  const noteCount = `${folder.noteCount}${
    folder.noteCountTruncated ? "+" : ""
  } 篇笔记`;
  return (
    <div
      role="button"
      tabIndex={0}
      className="overview-card overview-folder-card"
      onClick={() => onNavigateFolder(targetRel)}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key !== "Enter") return;
        event.preventDefault();
        onNavigateFolder(targetRel);
      }}
    >
      <div className="overview-folder-head">
        <Folder size={15} className="icon-dir" />
        <span className="overview-card-title" title={folder.name}>
          {folder.name}
        </span>
      </div>
      <div className="overview-folder-count">{noteCount}</div>
      <div className="overview-card-meta">
        <span>{formatOverviewTime(folder.modifiedMs)}</span>
      </div>
    </div>
  );
});

type FileRowProps = FileCardProps;

const OverviewFileRow = memo(function OverviewFileRow({
  file,
  absPath,
  relDir,
  recursive,
  pinned,
  onOpen,
  onTogglePinned,
  onContextMenu,
}: FileRowProps) {
  const dirHint = overviewDirHint(file, relDir, recursive);
  const wordCell =
    file.kind === "markdown" ? fileWordLabel(file) : "—";
  return (
    <div
      role="row"
      tabIndex={0}
      className="overview-row overview-file-row"
      onClick={(event) => onOpen(absPath, event.ctrlKey || event.metaKey)}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key !== "Enter") return;
        event.preventDefault();
        onOpen(absPath, event.ctrlKey || event.metaKey);
      }}
      onContextMenu={(event) => onContextMenu(event, file)}
    >
      {pinned && (
        <span className="overview-row-pin" aria-label="已置顶">
          <Star size={11} fill="currentColor" />
        </span>
      )}
      <div className="overview-cell overview-cell-name" role="gridcell">
        <OverviewFileTypeIcon file={file} />
        <span className="overview-row-title" title={file.name}>
          {file.name}
        </span>
        {dirHint && (
          <span className="overview-row-path" title={dirHint}>
            {dirHint}
          </span>
        )}
        <button
          type="button"
          className={`overview-star overview-row-star${
            pinned ? " is-pinned" : ""
          }`}
          aria-label={pinned ? "取消固定" : "固定文档"}
          aria-pressed={pinned}
          title={pinned ? "取消固定" : "固定文档"}
          onClick={(event) => {
            event.stopPropagation();
            onTogglePinned(absPath, !pinned);
          }}
          onKeyDown={(event) => event.stopPropagation()}
        >
          <Star size={13} fill={pinned ? "currentColor" : "none"} />
        </button>
      </div>
      <div className="overview-cell" role="gridcell">
        {formatOverviewTime(file.modifiedMs)}
      </div>
      <div className="overview-cell" role="gridcell">
        {formatOverviewSize(file.sizeBytes)}
      </div>
      <div
        className="overview-cell"
        role="gridcell"
        title={file.wordCountTruncated ? "按前 16 KB 估算" : undefined}
      >
        {wordCell}
      </div>
    </div>
  );
});

interface FolderRowProps {
  folder: FolderOverviewFolder;
  relDir: string;
  onNavigateFolder: (relDir: string) => void;
}

const OverviewFolderRow = memo(function OverviewFolderRow({
  folder,
  relDir,
  onNavigateFolder,
}: FolderRowProps) {
  const targetRel = folder.relDir || joinRelDir(relDir, folder.name);
  return (
    <div
      role="row"
      tabIndex={0}
      className="overview-row overview-folder-row"
      onClick={() => onNavigateFolder(targetRel)}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key !== "Enter") return;
        event.preventDefault();
        onNavigateFolder(targetRel);
      }}
    >
      <div className="overview-cell overview-cell-name" role="gridcell">
        <Folder size={14} className="icon-dir" />
        <span className="overview-row-title" title={folder.name}>
          {folder.name}
        </span>
        <span className="overview-row-count">
          {`${folder.noteCount}${folder.noteCountTruncated ? "+" : ""} 篇笔记`}
        </span>
      </div>
      <div className="overview-cell" role="gridcell">
        {formatOverviewTime(folder.modifiedMs)}
      </div>
      <div className="overview-cell" role="gridcell">
        —
      </div>
      <div className="overview-cell" role="gridcell">
        —
      </div>
    </div>
  );
});

interface OverviewContextMenuState {
  x: number;
  y: number;
  file: FolderOverviewFile;
}

const SORT_COLUMNS: Array<{ key: OverviewSortKey; label: string }> = [
  { key: "name", label: "名称" },
  { key: "modified", label: "修改时间" },
  { key: "size", label: "大小" },
  { key: "words", label: "字数" },
];

export function FolderOverview({
  paneId,
  tab,
  roots,
  visible = true,
  overviewRevision = 0,
  prefs,
  pinnedPaths,
  onOpenPath,
  onOpenInSplitPath,
  onTogglePinned,
  onCloseTab,
  onRevealPath,
  onCopyPath,
  onSetViewMode,
  onToggleSort,
  onNavigate,
  showToast,
}: FolderOverviewProps) {
  const overview = tab.overview;
  const storedRootPath = overview?.rootPath ?? "";
  const relDir = overview?.relDir ?? "";
  const root = useMemo(
    () =>
      roots.find(
        (item) => rootKeyOf(item.path) === rootKeyOf(storedRootPath),
      ) ?? null,
    [roots, storedRootPath],
  );
  const rootMissing = !overview || !root;
  const rootPath = root?.path ?? storedRootPath;
  const rootName = root?.name || baseNameOfPath(storedRootPath);
  const absDirKey = useMemo(
    () => (rootPath ? normalizePath(absDirOf(rootPath, relDir)) : ""),
    [rootPath, relDir],
  );
  const sort = useMemo(
    () => resolveOverviewSort(prefs, absDirKey),
    [prefs, absDirKey],
  );
  const viewMode: FolderOverviewPrefs["viewMode"] = prefs.viewMode;

  const [data, setData] = useState<FolderOverviewPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [includeSubfolders, setIncludeSubfolders] = useState(false);
  const [manualRefresh, setManualRefresh] = useState(0);
  const [focusSeq, setFocusSeq] = useState(0);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const hasDataRef = useRef(false);
  const loadedTargetRef = useRef<string | null>(null);
  const errorToastedRef = useRef(false);
  const lastFocusSyncRef = useRef(0);
  const [menu, setMenu] = useState<OverviewContextMenuState | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!visible || rootMissing) return;
    const onFocus = () => {
      const now = Date.now();
      if (now - lastFocusSyncRef.current < 500) return;
      lastFocusSyncRef.current = now;
      setFocusSeq((n) => n + 1);
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [visible, rootMissing]);

  useEffect(() => {
    if (!visible) return;
    if (rootMissing) {
      hasDataRef.current = false;
      loadedTargetRef.current = null;
      setData(null);
      setError(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    const targetSig = `${normalizePath(rootPath)}::${relDir}::${
      includeSubfolders ? "rec" : "flat"
    }`;
    const switchingTarget =
      loadedTargetRef.current !== targetSig || !hasDataRef.current;
    if (switchingTarget) {
      setLoading(true);
    }
    setError(null);
    void ipc
      .readFolderOverview(rootPath, relDir, {
        includeSummaries: true,
        recursive: includeSubfolders,
      })
      .then((payload) => {
        if (cancelled) return;
        hasDataRef.current = true;
        loadedTargetRef.current = targetSig;
        errorToastedRef.current = false;
        setData(payload);
        setError(null);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        hasDataRef.current = false;
        const message = cleanErrorMessage(err);
        setData(null);
        setError(message);
        setLoading(false);
        if (!errorToastedRef.current) {
          errorToastedRef.current = true;
          showToast?.("无法读取文件夹概览", null, {
            type: "error",
            detail: message,
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [
    visible,
    rootMissing,
    rootPath,
    relDir,
    includeSubfolders,
    overviewRevision,
    manualRefresh,
    focusSeq,
    showToast,
  ]);

  // Context menu positioning, focus and dismissal.
  useLayoutEffect(() => {
    if (!menu) return;
    const el = menuRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    let left = menu.x;
    let top = menu.y;
    if (left + rect.width > window.innerWidth - 6) {
      left = Math.max(6, window.innerWidth - rect.width - 6);
    }
    if (top + rect.height > window.innerHeight - 6) {
      top = Math.max(6, window.innerHeight - rect.height - 6);
    }
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
    const first = el.querySelector<HTMLButtonElement>(
      'button[role="menuitem"]:not(:disabled)',
    );
    first?.focus();
  }, [menu]);

  useEffect(() => {
    if (!menu) return;
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target;
      if (target instanceof Node && menuRef.current?.contains(target)) return;
      setMenu(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (isKeyRecording()) return;
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setMenu(null);
    };
    const close = () => setMenu(null);
    window.addEventListener("mousedown", onMouseDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("mousedown", onMouseDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("blur", close);
    };
  }, [menu]);

  const pinnedSet = useMemo(
    () => new Set(pinnedPaths.map((item) => normalizePath(item))),
    [pinnedPaths],
  );

  const normalizedQuery = query.trim();
  const folders = useMemo(() => {
    if (includeSubfolders) return [];
    const source = data?.folders ?? [];
    return sortOverviewFolders(
      source.filter((folder) => matchesOverviewFilter(folder, normalizedQuery)),
    );
  }, [data?.folders, includeSubfolders, normalizedQuery]);
  const files = useMemo(() => {
    const source = data?.files ?? [];
    return source.filter((file) => matchesOverviewFilter(file, normalizedQuery));
  }, [data?.files, normalizedQuery]);
  const { pinned: pinnedFiles, unpinned: unpinnedFiles } = useMemo(
    () => partitionPinned(files, pinnedPaths, rootPath, sort),
    [files, pinnedPaths, rootPath, sort],
  );

  const clearFilterAndScrollTop = useCallback(() => {
    setQuery("");
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, []);

  const navigateFolder = useCallback(
    (targetRel: string) => {
      clearFilterAndScrollTop();
      onNavigate(tab.key, targetRel);
    },
    [clearFilterAndScrollTop, onNavigate, tab.key],
  );

  const handleOpenFile = useCallback(
    (absPath: string, split: boolean) => {
      onOpenPath(absPath, split ? { split: true } : undefined);
    },
    [onOpenPath],
  );

  const handleTogglePinned = useCallback(
    (absPath: string, next: boolean) => {
      void onTogglePinned(absPath, next);
    },
    [onTogglePinned],
  );

  const handleContextMenu = useCallback(
    (event: ReactMouseEvent, file: FolderOverviewFile) => {
      event.preventDefault();
      event.stopPropagation();
      setMenu({ x: event.clientX, y: event.clientY, file });
    },
    [],
  );

  const handleRefresh = useCallback(() => {
    setManualRefresh((n) => n + 1);
  }, []);

  const handleToggleSort = useCallback(
    (key: OverviewSortKey) => {
      void onToggleSort(absDirKey, key);
    },
    [absDirKey, onToggleSort],
  );

  const handleSetViewMode = useCallback(
    (mode: FolderOverviewPrefs["viewMode"]) => {
      void onSetViewMode(mode);
    },
    [onSetViewMode],
  );

  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const el = menuRef.current;
    if (!el) return;
    const items = Array.from(
      el.querySelectorAll<HTMLButtonElement>(
        'button[role="menuitem"]:not(:disabled)',
      ),
    );
    if (items.length === 0) return;
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      items[(current + 1) % items.length].focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      items[
        (current <= 0 ? items.length : current) - 1
      ].focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      items[0].focus();
    } else if (event.key === "End") {
      event.preventDefault();
      items[items.length - 1].focus();
    }
  };

  const renderMenu = () => {
    if (!menu) return null;
    const file = menu.file;
    const absPath = overviewFileAbsPath(rootPath, file);
    const pinned = pinnedSet.has(normalizePath(absPath));
    const run = (action: () => void) => {
      setMenu(null);
      action();
    };
    return createPortal(
      <div
        ref={menuRef}
        className="tab-menu overview-menu"
        role="menu"
        style={{ left: menu.x, top: menu.y }}
        onKeyDown={handleMenuKeyDown}
        onContextMenu={(event) => event.preventDefault()}
      >
        <button
          type="button"
          role="menuitem"
          className="tab-menu-item"
          onClick={() =>
            run(() => onOpenPath(absPath, undefined))
          }
        >
          <span className="tab-menu-icon">
            <FileText size={14} />
          </span>
          <span className="tab-menu-label">打开</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="tab-menu-item"
          onClick={() =>
            run(() => onOpenInSplitPath(absPath))
          }
        >
          <span className="tab-menu-icon">
            <Columns2 size={14} />
          </span>
          <span className="tab-menu-label">向右分屏打开</span>
        </button>
        <div className="tab-menu-sep" role="separator" />
        <button
          type="button"
          role="menuitem"
          className="tab-menu-item"
          onClick={() =>
            run(() => handleTogglePinned(absPath, !pinned))
          }
        >
          <span className="tab-menu-icon">
            {pinned ? <PinOff size={14} /> : <Pin size={14} />}
          </span>
          <span className="tab-menu-label">
            {pinned ? "取消固定" : "固定"}
          </span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="tab-menu-item"
          onClick={() => run(() => void onRevealPath(absPath))}
        >
          <span className="tab-menu-icon">
            <FolderOpen size={14} />
          </span>
          <span className="tab-menu-label">在资源管理器中显示</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="tab-menu-item"
          onClick={() => run(() => void onCopyPath(absPath))}
        >
          <span className="tab-menu-icon">
            <Copy size={14} />
          </span>
          <span className="tab-menu-label">复制文件路径</span>
        </button>
      </div>,
      document.body,
    );
  };

  const segments = breadcrumbSegments(rootName, relDir);
  const rawEmpty =
    data !== null && data.folders.length === 0 && data.files.length === 0;
  const hasVisibleItems =
    folders.length + pinnedFiles.length + unpinnedFiles.length > 0;
  const activePaneVisible = visible;

  const renderContent = () => {
    if (rootMissing) {
      return (
        <div className="overview-state" role="alert">
          <FolderOpen size={34} className="overview-state-icon" />
          <p className="overview-state-title">该文件夹已移除</p>
          <button
            type="button"
            className="overview-action-btn"
            onClick={() => onCloseTab(tab.key)}
          >
            关闭标签
          </button>
        </div>
      );
    }
    if (loading) {
      return (
        <div className="overview-state overview-loading" role="status">
          <p>正在读取文件夹概览…</p>
        </div>
      );
    }
    if (error) {
      return (
        <div className="overview-state overview-error" role="alert">
          <p className="overview-state-title">无法读取该文件夹概览</p>
          <p className="overview-state-detail">{error}</p>
          <div className="overview-state-actions">
            <button
              type="button"
              className="overview-action-btn"
              onClick={() => setManualRefresh((n) => n + 1)}
            >
              重试
            </button>
            {relDir !== "" && (
              <button
                type="button"
                className="overview-action-btn secondary"
                onClick={() => navigateFolder("")}
              >
                返回根目录
              </button>
            )}
          </div>
        </div>
      );
    }
    if (rawEmpty && normalizedQuery === "") {
      return (
        <div className="overview-state overview-empty">
          <FolderOpen size={34} className="overview-state-icon" />
          <p className="overview-state-title">这个文件夹里还没有笔记</p>
          <p className="overview-state-detail">
            新建 .md 文档后会显示在这里
          </p>
        </div>
      );
    }
    if (data && !hasVisibleItems) {
      return (
        <div className="overview-state overview-filter-empty">
          <p className="overview-state-title">
            {`没有匹配「${normalizedQuery}」的笔记`}
          </p>
          <p className="overview-state-detail">
            试试其他关键字，或关闭「含子文件夹」
          </p>
          <button
            type="button"
            className="overview-action-btn"
            onClick={() => setQuery("")}
          >
            清空筛选
          </button>
        </div>
      );
    }
    if (!data) return null;

    if (viewMode === "list") {
      return (
        <div className="overview-list" role="grid" aria-label="文件夹概览列表">
          <div className="overview-list-head" role="row">
            {SORT_COLUMNS.map((column) => {
              const active = sort.key === column.key;
              const ariaSort = active
                ? sort.dir === "asc"
                  ? "ascending"
                  : "descending"
                : "none";
              return (
                <div
                  key={column.key}
                  role="columnheader"
                  aria-sort={ariaSort}
                  className={`overview-list-head-cell${
                    column.key === "name" ? " overview-cell-name" : ""
                  }`}
                >
                  <button
                    type="button"
                    className="overview-sort-btn"
                    title={`按${column.label}排序`}
                    onClick={() => handleToggleSort(column.key)}
                  >
                    <span>{column.label}</span>
                    {active &&
                      (sort.dir === "asc" ? (
                        <ChevronUp size={12} />
                      ) : (
                        <ChevronDown size={12} />
                      ))}
                  </button>
                </div>
              );
            })}
          </div>
          <div className="overview-list-body">
            {pinnedFiles.map((file) => {
              const absPath = overviewFileAbsPath(rootPath, file);
              return (
                <OverviewFileRow
                  key={`pin:${file.relPath}`}
                  file={file}
                  absPath={absPath}
                  relDir={relDir}
                  recursive={includeSubfolders}
                  pinned={true}
                  onOpen={handleOpenFile}
                  onTogglePinned={handleTogglePinned}
                  onContextMenu={handleContextMenu}
                />
              );
            })}
            {folders.map((folder) => (
              <OverviewFolderRow
                key={`dir:${folder.relDir || folder.name}`}
                folder={folder}
                relDir={relDir}
                onNavigateFolder={navigateFolder}
              />
            ))}
            {unpinnedFiles.map((file) => {
              const absPath = overviewFileAbsPath(rootPath, file);
              return (
                <OverviewFileRow
                  key={file.relPath}
                  file={file}
                  absPath={absPath}
                  relDir={relDir}
                  recursive={includeSubfolders}
                  pinned={false}
                  onOpen={handleOpenFile}
                  onTogglePinned={handleTogglePinned}
                  onContextMenu={handleContextMenu}
                />
              );
            })}
          </div>
        </div>
      );
    }

    return (
      <>
        {pinnedFiles.length > 0 && (
          <section className="overview-section">
            <h3 className="overview-section-title">置顶</h3>
            <div className="overview-grid">
              {pinnedFiles.map((file) => {
                const absPath = overviewFileAbsPath(rootPath, file);
                return (
                  <OverviewFileCard
                    key={`pin:${file.relPath}`}
                    file={file}
                    absPath={absPath}
                    relDir={relDir}
                    recursive={includeSubfolders}
                    pinned={true}
                    onOpen={handleOpenFile}
                    onTogglePinned={handleTogglePinned}
                    onContextMenu={handleContextMenu}
                  />
                );
              })}
            </div>
          </section>
        )}
        {folders.length > 0 && (
          <section className="overview-section">
            <div className="overview-grid">
              {folders.map((folder) => (
                <OverviewFolderCard
                  key={`dir:${folder.relDir || folder.name}`}
                  folder={folder}
                  relDir={relDir}
                  onNavigateFolder={navigateFolder}
                />
              ))}
            </div>
          </section>
        )}
        {unpinnedFiles.length > 0 && (
          <section className="overview-section">
            <div className="overview-grid">
              {unpinnedFiles.map((file) => {
                const absPath = overviewFileAbsPath(rootPath, file);
                return (
                  <OverviewFileCard
                    key={file.relPath}
                    file={file}
                    absPath={absPath}
                    relDir={relDir}
                    recursive={includeSubfolders}
                    pinned={false}
                    onOpen={handleOpenFile}
                    onTogglePinned={handleTogglePinned}
                    onContextMenu={handleContextMenu}
                  />
                );
              })}
            </div>
          </section>
        )}
      </>
    );
  };

  const shownCount = data ? data.files.length + data.folders.length : 0;
  const totalCount = data ? data.totalFiles + data.totalFolders : 0;

  return (
    <div
      className="folder-overview"
      ref={scrollRef}
      data-pane={paneId}
      hidden={!activePaneVisible}
    >
      <div className="overview-header">
        <nav className="overview-breadcrumb" aria-label="目录路径">
          {segments.map((segment, index) => {
            const isLast = index === segments.length - 1;
            const content = (
              <>
                {index === 0 && (
                  <LayoutGrid size={13} className="icon-overview" />
                )}
                <span>{segment.label}</span>
              </>
            );
            return (
              <span className="overview-crumb-wrap" key={`${segment.relDir}`}>
                {index > 0 && (
                  <ChevronRight size={12} className="overview-crumb-sep" />
                )}
                {isLast ? (
                  <span
                    className="overview-crumb is-current"
                    aria-current="page"
                  >
                    {content}
                  </span>
                ) : (
                  <button
                    type="button"
                    className="overview-crumb"
                    onClick={() => navigateFolder(segment.relDir)}
                  >
                    {content}
                  </button>
                )}
              </span>
            );
          })}
        </nav>
        <div className="overview-controls">
          <input
            type="search"
            className="overview-filter"
            placeholder="筛选文件名或路径…"
            aria-label="筛选笔记"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                setQuery("");
              }
            }}
          />
          <label className="overview-scope">
            <input
              type="checkbox"
              checked={includeSubfolders}
              onChange={(event) => setIncludeSubfolders(event.target.checked)}
            />
            <span>含子文件夹</span>
          </label>
          <button
            type="button"
            className="overview-icon-btn"
            aria-label="刷新"
            title="刷新"
            onClick={handleRefresh}
          >
            <RefreshCw size={14} />
          </button>
          <div className="overview-view-toggle" role="group" aria-label="视图切换">
            <button
              type="button"
              className={`overview-view-btn${
                viewMode === "card" ? " is-active" : ""
              }`}
              aria-label="卡片视图"
              aria-pressed={viewMode === "card"}
              title="卡片视图"
              onClick={() => handleSetViewMode("card")}
            >
              <LayoutGrid size={14} />
            </button>
            <button
              type="button"
              className={`overview-view-btn${
                viewMode === "list" ? " is-active" : ""
              }`}
              aria-label="列表视图"
              aria-pressed={viewMode === "list"}
              title="列表视图"
              onClick={() => handleSetViewMode("list")}
            >
              <List size={14} />
            </button>
          </div>
        </div>
      </div>
      <div className="overview-body">{renderContent()}</div>
      {!rootMissing &&
        !loading &&
        !error &&
        data?.truncated && (
          <div className="overview-truncated-note">
            {`仅显示前 ${shownCount} 项（共 ${totalCount} 项）`}
          </div>
        )}
      {renderMenu()}
    </div>
  );
}
