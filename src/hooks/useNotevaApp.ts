import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import {
  baseNameOf,
  editorKindFor,
  extensionOf,
  isMarkdownPath,
} from "../core/fileKind";
import {
  extractOutline,
  outlineOccurrence,
  setOutlinePanelVisible,
} from "../core/outline";
import { chooseAction, confirmAction } from "../components/ConfirmDialog";
import {
  prepareSessionForClose,
  prepareWindowClose,
  type UnsavedChoice,
} from "../core/closeGuard";
import type { SaveOutcome } from "../core/saveQueue";
import {
  inferToastType,
  pushToast,
  type ToastType,
} from "../core/toastStore";
import {
  activePaneKey,
  addTabToPane,
  addTabToPaneBackground,
  createDefaultPaneLayout,
  cyclePaneTab,
  isSplitOpen,
  layoutFromSnapshot,
  openInSplit,
  removeKeyFromPane,
  removeKeysFromLayout,
  reorderPaneKeys,
  reorderPinnedInLayout,
  replaceKeyInLayout,
  scrollPositionKey,
  selectPaneTab,
  selectPaneTabs,
  type DropPlacement,
  type PaneId,
  type PaneLayout,
} from "../core/paneLayout";
import { joinFolderPath, parentDirOf, resolveDocumentLink } from "../core/paths";
import {
  defaultSidebarSortPrefs,
  normalizeSortPrefs,
  normalizeTreePath,
  type FolderSortOverride,
  type SidebarSortMode,
  type SidebarSortPrefs,
} from "../core/fileTreeSort";
import {
  completeMarkdownExport,
  markdownExportErrorText,
  markdownExportFileName,
  type MarkdownExportScope,
} from "../core/markdownExport";
import { resolveWikiNote } from "../core/wikiLinks";
import {
  applyRelocatedFilesToTabs,
  findOpenTabForRelocatedFile,
  reverseAssetMoves,
} from "../core/relocation";
import { formatFileActionError } from "../core/symlinkPresentation";
import { editorDocKey } from "../editors/EditorHost";
import { ipc, resolveLocalImageUrl } from "../ipc/bridge";
import { attachmentArchiveMessage } from "../core/attachmentPath";
import type {
  CrashDraftRecord,
  DiskFingerprint,
  DocumentSession,
  FileEncoding,
  FileEol,
  OutlineItem,
  ImagePlacement,
  PageWidthMode,
  RelocatedFile,
  SessionSnapshot,
  ThemeMode,
} from "../types/document";
import type {
  AuthorizedPath,
  FileNode,
  RecentFile,
  UnusedAsset,
  WorkspaceNote,
} from "../types/workspace";
import type { MarkdownExportLocation } from "../ipc/commands";
import {
  CLOSED_TAB_STACK_LIMIT,
  DROPPABLE_IMAGE_EXTS,
  EDITOR_ZOOM_KEY,
  EDITOR_ZOOM_MAX,
  EDITOR_ZOOM_MIN,
  IMAGE_PLACEMENT_HINTS,
  IMAGE_PLACEMENT_LABELS,
  PANEL_WIDTH_KEY,
  PAGE_WIDTH_CSS,
  PAGE_WIDTH_KEY,
  PAGE_WIDTH_LABELS,
  PAGE_WIDTH_ORDER,
  THEME_CYCLE,
  createUntitledSession,
  loadEditorZoom,
  loadImagePlacement,
  loadPageWidth,
  loadPanelWidth,
  nextImagePlacement,
  normalizePath,
  pathIsUnder,
  replacePathPrefix,
  saveImagePlacement,
  type RightPanelTab,
} from "../app/appSupport";
import {
  HTML_BLOCK_LOAD_SOURCE_EVENT,
  htmlSourceLoadErrorMessage,
} from "../core/htmlBlock";
import { useAppUpdater } from "./useAppUpdater";
import { useAutoSave } from "./useAutoSave";
import { useExternalSync } from "./useExternalSync";
import { useHotExit } from "./useHotExit";
import { useGlobalShortcuts } from "./useGlobalShortcuts";

/** Trailing debounce for refreshing the open outline while typing. */
const OUTLINE_REFRESH_MS = 50;

function sameOutlineItems(a: OutlineItem[], b: OutlineItem[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (
      x.id !== y.id ||
      x.label !== y.label ||
      x.level !== y.level ||
      x.line !== y.line ||
      x.kind !== y.kind
    ) {
      return false;
    }
  }
  return true;
}

async function chooseUnsavedCloseAction(
  session: DocumentSession,
  outcome: SaveOutcome,
): Promise<UnsavedChoice> {
  if (outcome.status === "saved" || outcome.status === "skipped") {
    return "cancel";
  }
  const conflict = outcome.status === "conflict";
  const reason = conflict
    ? "该文件已被外部程序修改，保存已暂停以避免覆盖。"
    : "保存失败，修改尚未写入磁盘。";
  const message = outcome.message;
  const choice = await chooseAction<UnsavedChoice>({
    title: conflict ? "外部变更冲突" : "保存失败",
    message: `「${session.fileName}」${reason}${message ? `\n${message}` : ""}\n\n请选择处理方式：`,
    actions: [
      { value: "retry", label: "重试保存" },
      { value: "overwrite", label: "强制覆盖", tone: "danger" },
      { value: "save-as", label: "另存为…" },
      { value: "discard", label: "丢弃修改", tone: "danger" },
      { value: "cancel", label: "取消", tone: "primary" },
    ],
  });
  return choice ?? "cancel";
}

async function confirmDiscardClose(session: DocumentSession): Promise<boolean> {
  return confirmAction({
    title: "丢弃未保存的修改？",
    message: `「${session.fileName}」的更改尚未保存，丢弃后无法恢复。`,
    confirmLabel: "丢弃并关闭",
    cancelLabel: "取消",
    destructive: true,
  });
}

async function confirmUntitledClose(session: DocumentSession): Promise<boolean> {
  return confirmAction({
    title: "关闭未保存的文档？",
    message: `「${session.fileName}」尚未保存，关闭后将丢失内容。`,
    confirmLabel: "关闭",
    cancelLabel: "继续编辑",
    destructive: true,
  });
}

async function confirmUntitledWindowClose(
  sessions: DocumentSession[],
): Promise<boolean> {
  const names = sessions.map((session) => `「${session.fileName}」`).join("、");
  return confirmAction({
    title: "关闭窗口？",
    message: `以下未命名文档尚未保存，关闭窗口将丢失内容：\n${names}\n\n确定仍要关闭吗？`,
    confirmLabel: "关闭窗口",
    cancelLabel: "继续编辑",
    destructive: true,
  });
}

/**
 * Resolve the active session from the freshest tabs snapshot. Export/copy
 * actions run outside React render, so they must flush deferred editor
 * markdown first and never read a stale `activeSession` closure.
 */
export function resolveActiveSessionLive(
  flushPendingContent: () => DocumentSession[],
  activeKey: string | null,
): DocumentSession | null {
  const latestTabs = flushPendingContent();
  return latestTabs.find((tab) => tab.key === activeKey) ?? null;
}

export function useNotevaApp() {
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [sidebarWidth, setSidebarWidth] = useState<number>(() =>
    loadPanelWidth("sidebar"),
  );
  const [rightWidth, setRightWidth] = useState<number>(() =>
    loadPanelWidth("right"),
  );
  const [rightPanel, setRightPanel] = useState<RightPanelTab>("none");
  const [focusMode, setFocusMode] = useState(false);
  const [focusExitVisible, setFocusExitVisible] = useState(false);
  const focusExitTimerRef = useRef<number | null>(null);
  const [paragraphFocus, setParagraphFocus] = useState(false);
  const [typewriterMode, setTypewriterMode] = useState(false);
  const [pageWidth, setPageWidth] = useState<PageWidthMode>(loadPageWidth);
  const [editorZoom, setEditorZoom] = useState<number>(loadEditorZoom);
  const [imagePlacement, setImagePlacementState] =
    useState<ImagePlacement>(loadImagePlacement);
  const [theme, setTheme] = useState<ThemeMode>(() => {
    const saved = localStorage.getItem("noteva-theme") as ThemeMode | null;
    return saved && THEME_CYCLE.includes(saved) ? saved : "paper";
  });

  const [folder, setFolder] = useState<AuthorizedPath | null>(null);
  const [tree, setTree] = useState<FileNode[]>([]);
  const [folderLoading, setFolderLoading] = useState(false);
  const [recentFiles, setRecentFiles] = useState<RecentFile[]>([]);

  const [tabs, setTabs] = useState<DocumentSession[]>([]);
  const [paneLayout, setPaneLayout] = useState<PaneLayout>(createDefaultPaneLayout);
  const [markdownSourceMode, setMarkdownSourceMode] = useState(false);
  const [crashDrafts, setCrashDrafts] = useState<CrashDraftRecord[]>([]);

  const [searchModal, setSearchModal] = useState<"closed" | "files" | "content">(
    "closed",
  );
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [readingMode, setReadingMode] = useState(false);
  const [searchSeed, setSearchSeed] = useState("");
  const [pinnedPaths, setPinnedPaths] = useState<string[]>([]);
  const [sidebarSortPrefs, setSidebarSortPrefs] = useState<SidebarSortPrefs>(
    defaultSidebarSortPrefs,
  );
  const sidebarSortPrefsRef = useRef<SidebarSortPrefs>(sidebarSortPrefs);
  const [unusedScan, setUnusedScan] = useState<{
    folderPath: string;
    folderName: string;
    assets: UnusedAsset[];
  } | null>(null);
  const [unusedTrashing, setUnusedTrashing] = useState(false);
  const [dragActive, setDragActive] = useState(false);


  const [jumpToLine, setJumpToLine] = useState<{
    line: number;
    seq: number;
    keyword?: string;
  } | null>(null);
  const [selectedText, setSelectedText] = useState("");
  const [activeOutlineIndex, setActiveOutlineIndex] = useState(-1);
  const [jumpToHeadingText, setJumpToHeadingText] = useState<{
    text: string;
    occurrence: number;
    seq: number;
  } | null>(null);
  /** Drag-drop image archived into assets/, waiting to be inserted at the caret. */
  const [pendingImageInsert, setPendingImageInsert] = useState<{
    src: string;
    mdSrc: string | null;
    alt: string;
    seq: number;
    docKey: string;
  } | null>(null);
  const imageInsertSeqRef = useRef(0);

  const activeKey = activePaneKey(paneLayout);

  // A switched editor keeps its selection; the status bar must not report the
  // previously active document's selection.
  useEffect(() => {
    setSelectedText("");
    setActiveOutlineIndex(-1);
  }, [activeKey, markdownSourceMode]);
  const splitOpen = isSplitOpen(paneLayout);
  const activeSession = useMemo(
    () => tabs.find((t) => t.key === activeKey) ?? null,
    [tabs, activeKey],
  );
  const leftTabs = useMemo(
    () => selectPaneTabs(tabs, paneLayout.left.keys),
    [tabs, paneLayout.left.keys],
  );

  /** Markdown notes in the open folder for [[wiki-link]] completion. */
  const workspaceNotes = useMemo<WorkspaceNote[]>(() => {
    if (!folder) return [];
    const base = folder.path.replace(/[\\/]+$/, "");
    const notes: WorkspaceNote[] = [];
    const walk = (nodes: FileNode[]) => {
      for (const node of nodes) {
        if (node.isDir) {
          if (node.children) walk(node.children);
        } else if (isMarkdownPath(node.name)) {
          notes.push({
            relPath: node.relPath,
            fileName: node.name,
            title: node.name.replace(/\.(md|markdown)$/i, ""),
            absolutePath: `${base}/${node.relPath}`,
          });
        }
      }
    };
    walk(tree);
    notes.sort((a, b) =>
      a.relPath.localeCompare(b.relPath, "zh-Hans-CN", {
        numeric: true,
        sensitivity: "base",
      }),
    );
    return notes;
  }, [folder, tree]);

  const tabsRef = useRef<DocumentSession[]>(tabs);
  tabsRef.current = tabs;
  const paneLayoutRef = useRef<PaneLayout>(paneLayout);
  paneLayoutRef.current = paneLayout;
  const activePaneRef = useRef<PaneId>(paneLayout.activePane);
  activePaneRef.current = paneLayout.activePane;
  const activeSessionRef = useRef<DocumentSession | null>(activeSession);
  activeSessionRef.current = activeSession;
  const markdownSourceModeRef = useRef(markdownSourceMode);
  markdownSourceModeRef.current = markdownSourceMode;
  const activeKeyRef = useRef<string | null>(activeKey);
  activeKeyRef.current = activeKey;
  const folderRef = useRef<AuthorizedPath | null>(folder);
  folderRef.current = folder;
  const workspaceNotesRef = useRef<WorkspaceNote[]>(workspaceNotes);
  workspaceNotesRef.current = workspaceNotes;
  const stageRef = useRef<HTMLDivElement | null>(null);
  // Per-document scroll memory keyed by pane + tab key, so the same document
  // open in both panes keeps two independent reading positions. Persisted in
  // the Hot Exit snapshot (AppData only).
  const scrollPositionsRef = useRef<Map<string, number>>(new Map());
  const scrollPersistTimerRef = useRef<number | null>(null);

  /**
   * Synchronous pane-layout commit: refs update immediately (handlers often
   * read them right after), then React renders. An updater returning the same
   * layout reference is a no-op so focus events on the active pane stay cheap.
   */
  const applyPaneLayout = useCallback(
    (updater: (layout: PaneLayout) => PaneLayout) => {
      const current = paneLayoutRef.current;
      const proposed = updater(current);
      if (proposed === current) return;
      // Normalize in place; the helper returns a fresh coherent layout.
      const next =
        proposed.left === current.left &&
        proposed.right === current.right &&
        proposed.activePane === current.activePane &&
        proposed.ratio === current.ratio
          ? current
          : proposed;
      paneLayoutRef.current = next;
      activePaneRef.current = next.activePane;
      activeKeyRef.current = activePaneKey(next);
      setPaneLayout(next);
    },
    [],
  );

  const untitledSeqRef = useRef(0);
  // Debounced WAL/auto-save timers keyed by tab key. A single shared timer let a
  // quick edit in one tab cancel the pending write of another, so switching tabs
  // could silently drop that tab's save/WAL.
  const walTimersRef = useRef<Map<string, number>>(new Map());
  const saveTimersRef = useRef<Map<string, number>>(new Map());
  // Last known on-disk state per open document (keyed by normalized path).
  // Written on every read/write, compared on window focus so external edits
  // are noticed without a filesystem watcher and without polling.
  const diskFingerprintsRef = useRef<Map<string, DiskFingerprint>>(new Map());
  // Paths with a save in flight. The focus check skips them so Noteva's own
  // write is never mistaken for an external change (state updates are async
  // and `saveState: "saving"` may not have rendered yet).
  const savingPathsRef = useRef<Set<string>>(new Set());
  const sidebarOpenRef = useRef(sidebarOpen);
  sidebarOpenRef.current = sidebarOpen;
  // Hot Exit: the session snapshot must not be written before the previous
  // one has been read and restored, or startup would erase it.
  const sessionReadyRef = useRef(false);
  // Most recently closed buffers, for Ctrl+Shift+T (Sublime-style).
  const closedTabsRef = useRef<DocumentSession[]>([]);
  // handleCloseTab is defined below the keyboard effect; the effect calls it
  // through this ref so a stale closure can never bind to an old tab list.
  const handleCloseTabRef = useRef<(key: string | null) => void>(() => {});

  const showToast = useCallback(
    (
      msg: string,
      action?: { label: string; onClick: () => void } | null,
      options?: { type?: ToastType; detail?: string; duration?: number },
    ) => {
      pushToast({
        message: msg,
        type: options?.type ?? inferToastType(msg),
        detail: options?.detail,
        action: action ?? undefined,
        duration: options?.duration,
      });
    },
    [],
  );


  /**
   * Hot Exit snapshot: the open folder, every tab's identity and unsaved
   * buffer, and the active tab. Clean file tabs store no content (they are
   * re-read from disk on the next launch); dirty named tabs and untitled
   * buffers keep their text so nothing typed can be lost on quit. The whole
   * snapshot lives in AppData behind `save_session`.
   */
  const { persistSessionNow, handleScrollTopChange, migrateScrollPositions } = useHotExit({
    tabs,
    paneLayout,
    folder,
    sidebarOpen,
    sessionReadyRef,
    tabsRef,
    paneLayoutRef,
    activeKeyRef,
    folderRef,
    sidebarOpenRef,
    scrollPositionsRef,
    scrollPersistTimerRef,
  });

  const {
    autoCheckUpdates,
    checkingUpdates,
    updateInfo,
    updateOpen,
    setUpdateOpen,
    updatePhase,
    updateProgress,
    updateError,
    checkUpdates,
    handleInstallUpdate,
    handleCloseUpdate,
    handleToggleAutoCheckUpdates,
  } = useAppUpdater(showToast);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    localStorage.setItem("noteva-theme", theme);
  }, [theme]);

  // Reading width and text zoom are CSS variables, so changing them re-flows
  // the current editor without remounting TipTap/CodeMirror or losing the caret.
  useEffect(() => {
    const root = document.documentElement;
    root.style.setProperty("--editor-max-width", PAGE_WIDTH_CSS[pageWidth]);
    root.style.setProperty("--editor-font-scale", String(editorZoom));
    try {
      localStorage.setItem(PAGE_WIDTH_KEY, pageWidth);
      localStorage.setItem(EDITOR_ZOOM_KEY, String(editorZoom));
    } catch {
      // Persistence is a convenience; ignore storage failures.
    }
  }, [pageWidth, editorZoom]);

  const cycleImagePlacement = useCallback(() => {
    const next = nextImagePlacement(loadImagePlacement());
    saveImagePlacement(next);
    setImagePlacementState(next);
    showToast(`图片存放位置：${IMAGE_PLACEMENT_LABELS[next]}`);
  }, [showToast]);

  const adjustEditorZoom = useCallback(
    (delta: number) => {
      const next =
        Math.round(
          Math.min(
            EDITOR_ZOOM_MAX,
            Math.max(EDITOR_ZOOM_MIN, editorZoom + delta),
          ) * 100,
        ) / 100;
      if (next === editorZoom) return;
      setEditorZoom(next);
      showToast(`正文字号 ${Math.round(next * 100)}%`);
    },
    [editorZoom, showToast],
  );

  const resetEditorZoom = useCallback(() => {
    setEditorZoom(1);
    showToast("正文字号已重置为 100%");
  }, [showToast]);

  const revealFocusExit = useCallback(() => {
    if (focusExitTimerRef.current !== null) {
      window.clearTimeout(focusExitTimerRef.current);
      focusExitTimerRef.current = null;
    }
    setFocusExitVisible(true);
  }, []);

  const scheduleFocusExitHide = useCallback(() => {
    if (focusExitTimerRef.current !== null) {
      window.clearTimeout(focusExitTimerRef.current);
    }
    focusExitTimerRef.current = window.setTimeout(() => {
      focusExitTimerRef.current = null;
      setFocusExitVisible(false);
    }, 400);
  }, []);

  // Immersive focus: hovering the top edge reveals the exit chip, which fades
  // back out ~400ms after the pointer leaves it.
  useEffect(() => {
    if (!focusMode) {
      setFocusExitVisible(false);
      return;
    }
    const onMove = (e: MouseEvent) => {
      if (e.clientY <= 18) revealFocusExit();
      else if (focusExitVisible) scheduleFocusExitHide();
    };
    window.addEventListener("mousemove", onMove);
    return () => window.removeEventListener("mousemove", onMove);
  }, [focusMode, focusExitVisible, revealFocusExit, scheduleFocusExitHide]);

  useEffect(
    () => () => {
      if (focusExitTimerRef.current !== null) {
        window.clearTimeout(focusExitTimerRef.current);
        focusExitTimerRef.current = null;
      }
    },
    [],
  );

  const cyclePageWidth = useCallback(() => {
    const next =
      PAGE_WIDTH_ORDER[
        (PAGE_WIDTH_ORDER.indexOf(pageWidth) + 1) % PAGE_WIDTH_ORDER.length
      ];
    setPageWidth(next);
    showToast(`页宽：${PAGE_WIDTH_LABELS[next]}`);
  }, [pageWidth, showToast]);

  useEffect(() => {
    const name = activeSession?.fileName;
    document.title = name
      ? `${activeSession?.isDirty ? "• " : ""}${name} — Noteva`
      : "Noteva";
  }, [activeSession?.fileName, activeSession?.isDirty]);

  // Outline is derived only while its drawer is actually visible. Typing in a
  // long document feeds a live overlay map instead of rebuilding the outline;
  // when the drawer is open the overlay is refreshed on a short trailing timer,
  // and identity changes (open, tab switch, extension, reload) recompute
  // immediately from the latest content.
  const outlineVisible = rightPanel === "outline" && !focusMode;
  const outlineContent = activeSession?.content;
  const outlineExtension = activeSession?.extension;
  const outlineActiveKey = activeSession?.key ?? null;
  const outlineReloadVersion = activeSession?.reloadVersion ?? 0;
  const [outlineItems, setOutlineItems] = useState<OutlineItem[]>([]);
  const outlineItemsRef = useRef<OutlineItem[]>(outlineItems);
  const outlineVisibleRef = useRef(outlineVisible);
  outlineVisibleRef.current = outlineVisible;
  const outlineActiveKeyRef = useRef(outlineActiveKey);
  outlineActiveKeyRef.current = outlineActiveKey;
  const outlineTimerRef = useRef<number | null>(null);
  const outlineAppliedRef = useRef<{
    key: string | null;
    extension: string;
    content: string;
  } | null>(null);
  const outlineReloadRef = useRef<{ key: string; version: number } | null>(null);
  const liveContentByKeyRef = useRef<
    Map<string, { content: string; reloadVersion: number }>
  >(new Map());

  const applyOutline = useCallback(
    (
      content: string | undefined,
      extension: string | undefined,
      key: string | null,
    ) => {
      const normalizedExt = extension || "txt";
      const normalizedContent = content ?? "";
      const applied = outlineAppliedRef.current;
      if (
        applied &&
        applied.key === key &&
        applied.extension === normalizedExt &&
        applied.content === normalizedContent
      ) {
        return;
      }
      const next =
        content === undefined ? [] : extractOutline(content, normalizedExt);
      outlineAppliedRef.current = {
        key,
        extension: normalizedExt,
        content: normalizedContent,
      };
      if (sameOutlineItems(outlineItemsRef.current, next)) {
        // Keep the previous array reference so memoized consumers stay idle.
        return;
      }
      outlineItemsRef.current = next;
      setOutlineItems(next);
    },
    [],
  );

  const handleContentLive = useCallback(
    (key: string, content: string) => {
      if (!outlineVisibleRef.current) {
        liveContentByKeyRef.current.delete(key);
        return;
      }
      const tab = tabsRef.current.find((t) => t.key === key);
      if (!tab) return;
      liveContentByKeyRef.current.set(key, {
        content,
        reloadVersion: tab.reloadVersion,
      });
      if (activeKeyRef.current !== key) return;
      if (outlineTimerRef.current !== null) {
        window.clearTimeout(outlineTimerRef.current);
      }
      outlineTimerRef.current = window.setTimeout(() => {
        outlineTimerRef.current = null;
        if (!outlineVisibleRef.current || activeKeyRef.current !== key) return;
        const currentTab = tabsRef.current.find((t) => t.key === key);
        if (!currentTab) return;
        const entry = liveContentByKeyRef.current.get(key);
        if (entry && entry.reloadVersion === currentTab.reloadVersion) {
          applyOutline(entry.content, currentTab.extension, key);
        } else {
          applyOutline(currentTab.content, currentTab.extension, key);
        }
      }, OUTLINE_REFRESH_MS);
    },
    [applyOutline, tabsRef],
  );

  const updateTab = useCallback(
    (key: string, updater: (t: DocumentSession) => DocumentSession) => {
      setTabs((prev) => prev.map((item) => (item.key === key ? updater(item) : item)));
    },
    [],
  );

  const refreshRecents = useCallback(async () => {
    try {
      setRecentFiles(await ipc.listRecentFiles());
    } catch {
      // Recents are a convenience; ignore failures.
    }
  }, []);

  const refreshPinnedFiles = useCallback(async () => {
    try {
      setPinnedPaths(await ipc.listPinnedFiles());
    } catch {
      // Pins are an AppData convenience; ignore transient DB errors.
    }
  }, []);

  const applySidebarSortPrefs = useCallback((next: SidebarSortPrefs) => {
    const normalized = normalizeSortPrefs(next);
    sidebarSortPrefsRef.current = normalized;
    setSidebarSortPrefs(normalized);
    return normalized;
  }, []);

  const refreshSidebarSortPrefs = useCallback(async () => {
    try {
      const prefs = await ipc.getSidebarSortPrefs();
      applySidebarSortPrefs(prefs);
    } catch {
      // Sort prefs are an AppData convenience; keep the last known state.
    }
  }, [applySidebarSortPrefs]);

  /** Optimistic persist with rollback + toast when state.db rejects the write. */
  const persistSidebarSortPrefs = useCallback(
    async (
      next: SidebarSortPrefs,
      persist: () => Promise<void>,
      failurePrefix: string,
    ) => {
      const previous = sidebarSortPrefsRef.current;
      applySidebarSortPrefs(next);
      try {
        await persist();
        try {
          applySidebarSortPrefs(await ipc.getSidebarSortPrefs());
        } catch {
          // The write succeeded; keep the optimistic state if re-reading fails.
        }
      } catch (err) {
        applySidebarSortPrefs(previous);
        showToast(`${failurePrefix}：${(err as Error)?.message ?? err}`);
      }
    },
    [applySidebarSortPrefs, showToast],
  );

  const handleSetGlobalSortMode = useCallback(
    async (mode: SidebarSortMode) => {
      const current = normalizeSortPrefs(sidebarSortPrefsRef.current);
      await persistSidebarSortPrefs(
        { ...current, globalMode: mode },
        () => ipc.setSidebarSortMode(mode),
        "保存侧栏排序失败",
      );
    },
    [persistSidebarSortPrefs],
  );

  const handleSetFolderSortOverride = useCallback(
    async (folderPath: string, mode: FolderSortOverride | null) => {
      const current = normalizeSortPrefs(sidebarSortPrefsRef.current);
      const key = normalizeTreePath(folderPath);
      const folderOverrides = { ...current.folderOverrides };
      if (mode === null) delete folderOverrides[key];
      else folderOverrides[key] = mode;
      await persistSidebarSortPrefs(
        { ...current, folderOverrides },
        () => ipc.setFolderSortOverride(folderPath, mode),
        "保存文件夹排序失败",
      );
    },
    [persistSidebarSortPrefs],
  );

  const handleSetManualSortOrder = useCallback(
    async (parentPath: string, names: string[]) => {
      const current = normalizeSortPrefs(sidebarSortPrefsRef.current);
      const key = normalizeTreePath(parentPath);
      const manualOrders = { ...current.manualOrders };
      if (names.length === 0) delete manualOrders[key];
      else manualOrders[key] = [...names];
      await persistSidebarSortPrefs(
        { ...current, manualOrders },
        () => ipc.setManualSortOrder(parentPath, names),
        "保存手动排序失败",
      );
    },
    [persistSidebarSortPrefs],
  );

  const handleTogglePinned = useCallback(
    async (absolutePath: string, pinned: boolean) => {
      try {
        await ipc.setFilePinned(absolutePath, pinned);
        setPinnedPaths(await ipc.listPinnedFiles());
      } catch (err) {
        showToast(`置顶失败：${(err as Error)?.message ?? err}`);
      }
    },
    [showToast],
  );

  const refreshFolder = useCallback(async (rootPath: string) => {
    try {
      const nodes = await ipc.scanFolder(rootPath);
      setTree(nodes);
    } catch {
      // Folder may have disappeared; keep the last tree.
    }
  }, []);

  const { recordDiskFingerprint } = useExternalSync({
    folderRef,
    refreshFolder,
    tabsRef,
    updateTab,
    showToast,
    diskFingerprintsRef,
    savingPathsRef,
  });

  const persistPanelWidth = useCallback(
    (key: "sidebar" | "right", value: number) => {
      try {
        const raw = localStorage.getItem(PANEL_WIDTH_KEY);
        const current = raw ? JSON.parse(raw) : {};
        const next =
          typeof current === "object" && current !== null ? current : {};
        next[key] = value;
        localStorage.setItem(PANEL_WIDTH_KEY, JSON.stringify(next));
      } catch {
        // Width persistence is a convenience; ignore storage failures.
      }
    },
    [],
  );

  const {
    persistPathSession: persistPathSessionCore,
    clearSaveTimer,
    clearTabTimers,
    flushActiveSave,
    flushPendingContent,
    flushPendingEditors,
    discardPendingContent,
    handleContentChange,
  } = useAutoSave({
    recordDiskFingerprint,
    updateTab,
    setCrashDrafts,
    tabsRef,
    activeSessionRef,
    savingPathsRef,
    walTimersRef,
    saveTimersRef,
    onContentLive: handleContentLive,
  });

  // Tell editors whether the outline drawer is visible so they can skip
  // heading traversals while it is closed.
  useEffect(() => {
    setOutlinePanelVisible(outlineVisible);
    if (!outlineVisible) {
      if (outlineTimerRef.current !== null) {
        window.clearTimeout(outlineTimerRef.current);
        outlineTimerRef.current = null;
      }
      outlineAppliedRef.current = null;
      liveContentByKeyRef.current.clear();
      if (outlineItemsRef.current.length > 0) {
        outlineItemsRef.current = [];
        setOutlineItems([]);
      }
    }
  }, [outlineVisible]);

  useEffect(
    () => () => {
      if (outlineTimerRef.current !== null) {
        window.clearTimeout(outlineTimerRef.current);
        outlineTimerRef.current = null;
      }
      setOutlinePanelVisible(false);
    },
    [],
  );

  // A reloaded buffer (external hot reload, "reload from disk", restored crash
  // draft) replaces the editor content: drop any deferred edits captured before
  // the swap and recompute the outline from the restored state immediately.
  useEffect(() => {
    const key = outlineActiveKey;
    const prev = outlineReloadRef.current;
    if (key && prev && prev.key === key && prev.version !== outlineReloadVersion) {
      discardPendingContent(key);
      liveContentByKeyRef.current.delete(key);
      if (outlineTimerRef.current !== null) {
        window.clearTimeout(outlineTimerRef.current);
        outlineTimerRef.current = null;
      }
      if (outlineVisibleRef.current) {
        applyOutline(outlineContent, outlineExtension, key);
      }
    }
    outlineReloadRef.current = key ? { key, version: outlineReloadVersion } : null;
  }, [
    outlineActiveKey,
    outlineReloadVersion,
    outlineContent,
    outlineExtension,
    applyOutline,
    discardPendingContent,
  ]);

  /**
   * Strong-flush wrapper for every explicit/guard persist: flush deferred
   * editor markdown for the tab and persist the tab's latest content rather
   * than a possibly stale session snapshot captured before the flush.
   */
  const persistPathSession = useCallback(
    (
      target: DocumentSession,
      options?: { forceOverwrite?: boolean },
    ): Promise<SaveOutcome> => {
      flushPendingContent(target.key);
      const latestTab = tabsRef.current.find((t) => t.key === target.key);
      const merged = latestTab
        ? {
            ...latestTab,
            ...target,
            content: latestTab.content,
            isDirty: latestTab.isDirty || target.isDirty,
          }
        : target;
      return persistPathSessionCore(merged, options);
    },
    [flushPendingContent, persistPathSessionCore, tabsRef],
  );

  /**
   * Live session for export/copy paths: flush deferred editor markdown and
   * resolve the active tab from `tabsRef`, so a read right after typing
   * includes the latest characters instead of a stale render snapshot.
   */
  const getActiveSessionLive = useCallback(
    (): DocumentSession | null =>
      resolveActiveSessionLive(flushPendingContent, activeKeyRef.current),
    [flushPendingContent],
  );

  // Immediate refresh whenever the drawer opens, the active tab/extension
  // changes or a reload happens; also keeps state-synced content in step.
  useEffect(() => {
    if (!outlineVisible) return;
    if (outlineTimerRef.current !== null) {
      window.clearTimeout(outlineTimerRef.current);
      outlineTimerRef.current = null;
    }
    // Pull any deferred editor markdown into the pending map synchronously so a
    // just-opened drawer or switched tab never waits for the state-sync timer.
    flushPendingEditors();
    if (outlineTimerRef.current !== null) {
      window.clearTimeout(outlineTimerRef.current);
      outlineTimerRef.current = null;
    }
    const key = outlineActiveKey;
    if (!key) {
      applyOutline(undefined, outlineExtension, null);
      return;
    }
    const entry = liveContentByKeyRef.current.get(key);
    if (entry && entry.reloadVersion !== outlineReloadVersion) {
      liveContentByKeyRef.current.delete(key);
    }
    const validEntry =
      entry && entry.reloadVersion === outlineReloadVersion ? entry : undefined;
    if (validEntry && validEntry.content === outlineContent) {
      liveContentByKeyRef.current.delete(key);
      applyOutline(outlineContent, outlineExtension, key);
      return;
    }
    applyOutline(
      validEntry ? validEntry.content : outlineContent,
      outlineExtension,
      key,
    );
  }, [
    outlineVisible,
    outlineActiveKey,
    outlineExtension,
    outlineReloadVersion,
    outlineContent,
    applyOutline,
    flushPendingEditors,
  ]);

  const saveAsSession = useCallback(
    async (target: DocumentSession): Promise<DocumentSession | null> => {
      const originalKey = target.key;
      // Strong flush boundary: Save As must write the latest editor markdown.
      flushPendingContent(originalKey);
      let latest =
        tabsRef.current.find((t) => t.key === originalKey) ?? target;
      // Read the folder through its ref so memoized children holding an older
      // close-guard callback still resolve the current folder.
      const folderNow = folderRef.current;
      const suggested = latest.path
        ? baseNameOf(latest.path)
        : latest.fileName;
      const defaultPath = folderNow
        ? joinFolderPath(folderNow.path, suggested)
        : suggested;
      let picked: AuthorizedPath | null = null;
      try {
        picked = await ipc.pickSaveLocation(defaultPath);
      } catch (err) {
        showToast(`保存失败：${(err as Error)?.message ?? err}`);
        return null;
      }
      if (!picked) return null;
      flushPendingContent(originalKey);
      latest = tabsRef.current.find((t) => t.key === originalKey) ?? latest;

      // The Rust save dialog already appended `.md` when the name had no
      // extension and granted exactly the chosen target.
      const authorized = picked;
      try {
        const saved = await ipc.saveDocument({
          path: authorized.path,
          content: latest.content,
          eol: latest.eol,
          encoding: latest.encoding,
        });
        recordDiskFingerprint(authorized.path, {
          exists: true,
          modifiedMs: saved.modifiedMs,
          sizeBytes: saved.sizeBytes,
        });
        const extension = extensionOf(authorized.path);
        const updated: DocumentSession = {
          ...latest,
          key: authorized.path,
          path: authorized.path,
          fileName: authorized.name || baseNameOf(authorized.path),
          extension,
          editorKind: editorKindFor(extension),
          diskSha256: saved.sha256,
          sizeBytes: saved.sizeBytes,
          isDirty: false,
          saveState: "saved",
          lastSavedAt: Date.now(),
          errorMessage: undefined,
        };
        setTabs((prev) =>
          prev.map((t) => (t.key === originalKey ? updated : t)),
        );
        applyPaneLayout((layout) =>
          replaceKeyInLayout(layout, (key) =>
            key === originalKey ? updated.key : key,
          ),
        );
        migrateScrollPositions(originalKey, updated.key);
        setCrashDrafts((prev) => prev.filter((d) => d.path !== updated.path));
        void refreshRecents();
        if (folderNow && pathIsUnder(authorized.path, folderNow.path)) {
          void refreshFolder(folderNow.path);
        }
        showToast(`已保存为 ${updated.fileName}`);
        return updated;
      } catch (err) {
        showToast(formatFileActionError("保存失败", err));
        return null;
      }
    },
    [
      applyPaneLayout,
      flushPendingContent,
      folderRef,
      migrateScrollPositions,
      recordDiskFingerprint,
      refreshFolder,
      refreshRecents,
      showToast,
      tabsRef,
    ],
  );

  /**
   * Export a copy of the active Markdown document. This deliberately never
   * changes the current tab's key/path/dirty state, undo history or recents:
   * it snapshots the live editor content, plans attachments, and hands the
   * write to Rust. Choosing the source file itself (including a symlink alias)
   * is rejected by Rust with a Save As hint.
   */
  const exportMarkdownCopy = useCallback(
    async (scope: MarkdownExportScope): Promise<void> => {
      const active = activeSessionRef.current;
      if (!active) return;
      const sourceKey = active.key;
      flushPendingContent(sourceKey);
      const initial =
        tabsRef.current.find((tab) => tab.key === sourceKey) ?? active;
      const suggested = markdownExportFileName(
        initial.path ? baseNameOf(initial.path) : initial.fileName,
      );
      const defaultDir = initial.path
        ? parentDirOf(initial.path)
        : (folderRef.current?.path ?? "");
      const defaultPath = defaultDir
        ? joinFolderPath(defaultDir, suggested)
        : suggested;

      let picked: MarkdownExportLocation | null = null;
      try {
        picked = await ipc.pickExportMarkdownLocation(
          defaultPath,
          scope === "all",
          initial.path,
        );
      } catch (err) {
        showToast(markdownExportErrorText(err), undefined, {
          type: "error",
        });
        return;
      }
      if (!picked) return;

      // The editor may have flushed additional characters before the native
      // dialog closed; take the freshest snapshot without mutating the session.
      flushPendingContent(sourceKey);
      const latest =
        tabsRef.current.find((tab) => tab.key === sourceKey) ?? initial;

      await completeMarkdownExport(
        { content: latest.content, path: latest.path },
        { path: picked.path, existingAssets: picked.existingAssets ?? [] },
        scope,
        {
          exportCopy: (request) => ipc.exportMarkdownCopy(request),
          notify: (message, type) =>
            showToast(message, undefined, { type }),
          errorText: markdownExportErrorText,
        },
      );
    },
    [
      activeSessionRef,
      flushPendingContent,
      folderRef,
      showToast,
      tabsRef,
    ],
  );

  const openFolderPath = useCallback(
    async (authorized: AuthorizedPath) => {
      setFolder(authorized);
      setFolderLoading(true);
      try {
        setTree(await ipc.scanFolder(authorized.path));
      } catch (err) {
        showToast(`无法打开文件夹：${(err as Error)?.message ?? err}`);
        setTree([]);
      } finally {
        setFolderLoading(false);
      }
    },
    [showToast],
  );

  const openPath = useCallback(
    async (
      rawPath: string,
      opts?: {
        jumpLine?: number;
        jumpKeyword?: string;
        jumpHeading?: string;
        pane?: PaneId;
        split?: boolean;
        /** `false` opens a background tab without stealing focus. */
        activate?: boolean;
      },
    ) => {
      const activate = opts?.activate !== false;
      // Switching to another tab/pane is a flush boundary for the active editor.
      flushPendingContent();
      const normalized = normalizePath(rawPath);
      const targetPane: PaneId = opts?.split
        ? "right"
        : (opts?.pane ?? paneLayoutRef.current.activePane);
      const existing = tabsRef.current.find(
        (t) => t.path !== null && normalizePath(t.path) === normalized,
      );
      if (existing) {
        if (!activate) {
          applyPaneLayout((layout) =>
            addTabToPaneBackground(layout, targetPane, existing.key),
          );
          return;
        }
        applyPaneLayout((layout) => addTabToPane(layout, targetPane, existing.key));
        if (opts?.jumpLine) {
          setJumpToLine({
            line: opts.jumpLine,
            seq: Date.now(),
            keyword: opts.jumpKeyword,
          });
        }
        if (opts?.jumpHeading) {
          setJumpToHeadingText({
            text: opts.jumpHeading,
            occurrence: 0,
            seq: Date.now(),
          });
        }
        return;
      }

      await flushActiveSave();
      try {
        const authorized = await ipc.authorizePath(rawPath);
        if (authorized.isDir) {
          await openFolderPath(authorized);
          return;
        }
        const payload = await ipc.readDocument(authorized.path);
        recordDiskFingerprint(authorized.path, {
          exists: true,
          modifiedMs: payload.modifiedMs,
          sizeBytes: payload.sizeBytes,
        });
        const extension = extensionOf(authorized.path);
        const session: DocumentSession = {
          key: authorized.path,
          path: authorized.path,
          fileName: authorized.name || baseNameOf(authorized.path),
          extension,
          editorKind: editorKindFor(extension),
          content: payload.content,
          diskSha256: payload.sha256,
          encoding: payload.encoding,
          eol: payload.eol,
          sizeBytes: payload.sizeBytes,
          isLargeFile: payload.isLargeFile,
          isDirty: false,
          pinned: false,
          reloadVersion: 0,
          saveState: "clean",
          lastSavedAt: null,
        };
        if (activate) setMarkdownSourceMode(false);
        setTabs((prev) => {
          if (prev.some((t) => t.key === session.key)) return prev;
          return [...prev, session];
        });
        applyPaneLayout((layout) =>
          activate
            ? addTabToPane(layout, targetPane, session.key)
            : addTabToPaneBackground(layout, targetPane, session.key),
        );
        if (activate) {
          setJumpToLine(
            opts?.jumpLine
              ? {
                  line: opts.jumpLine,
                  seq: Date.now(),
                  keyword: opts.jumpKeyword,
                }
              : null,
          );
          setJumpToHeadingText(
            opts?.jumpHeading
              ? {
                  text: opts.jumpHeading,
                  occurrence: 0,
                  seq: Date.now(),
                }
              : null,
          );
        }
        void refreshRecents();
      } catch (err) {
        showToast(formatFileActionError("无法打开文件", err));
      }
    },
    [
      applyPaneLayout,
      flushActiveSave,
      flushPendingContent,
      openFolderPath,
      recordDiskFingerprint,
      refreshRecents,
      showToast,
    ],
  );
  const openPathRef = useRef(openPath);
  openPathRef.current = openPath;

  /**
   * Rebuild the last session in place of an empty workspace: reopen the
   * folder, then every file tab (re-reading clean ones from disk so external
   * edits are not overwritten by a stale snapshot), plus unsaved untitled
   * buffers. Files deleted since the last run are skipped silently.
   */
  const restoreSession = useCallback(
    async (
      snapshot: SessionSnapshot,
      isActive: () => boolean,
    ): Promise<{ tabs: DocumentSession[]; activeKey: string | null } | null> => {
      if (snapshot.folder) {
        try {
          const authorized = await ipc.authorizePath(snapshot.folder);
          if (authorized.isDir) await openFolderPath(authorized);
        } catch {
          // Folder vanished since the last session; restore the tabs only.
        }
      }
      if (!isActive()) return null;
      setSidebarOpen(snapshot.sidebarOpen);

      const restored: DocumentSession[] = [];
      // Map snapshot tab identifiers (path or untitled:<n>) to the restored
      // session keys; authorized paths can differ in case/separators.
      const idToKey = new Map<string, string>();
      const normalizedIdToKey = new Map<string, string>();
      const restoredScroll = new Map<string, number>();
      const registerId = (id: string, key: string) => {
        idToKey.set(id, key);
        if (!id.startsWith("untitled:")) {
          normalizedIdToKey.set(normalizePath(id), key);
        }
      };
      const resolveId = (id: string | null | undefined): string | null => {
        if (!id) return null;
        const exact = idToKey.get(id);
        if (exact) return exact;
        if (/^untitled:\d+$/.test(id)) return null;
        return normalizedIdToKey.get(normalizePath(id)) ?? null;
      };

      for (const tab of snapshot.tabs) {
        if (!isActive()) return null;
        const scrollTop =
          typeof tab.scrollTop === "number" &&
          Number.isFinite(tab.scrollTop) &&
          tab.scrollTop > 0
            ? tab.scrollTop
            : 0;
        const pinned = Boolean(tab.pinned);
        if (!tab.path) {
          const seq = tab.untitledSeq ?? untitledSeqRef.current + 1;
          untitledSeqRef.current = Math.max(untitledSeqRef.current, seq);
          const key = `untitled:${seq}`;
          restored.push({
            ...createUntitledSession(seq),
            fileName: tab.fileName || `未命名-${seq}.md`,
            content: tab.content,
            isDirty: tab.content.length > 0,
            saveState: tab.content.length > 0 ? "dirty" : "clean",
            pinned,
          });
          registerId(key, key);
          restoredScroll.set(key, scrollTop);
          continue;
        }
        try {
          const authorized = await ipc.authorizePath(tab.path);
          if (authorized.isDir) continue;
          const payload = await ipc.readDocument(authorized.path);
          recordDiskFingerprint(authorized.path, {
            exists: true,
            modifiedMs: payload.modifiedMs,
            sizeBytes: payload.sizeBytes,
          });
          const extension = extensionOf(authorized.path);
          // A dirty buffer kept by Hot Exit wins over the disk copy; a clean
          // tab always re-reads the file so external edits are picked up.
          const useBuffer = tab.dirty && tab.content !== payload.content;
          // The buffer was based on the disk state captured in the snapshot.
          // If the file changed while Noteva was closed, auto-saving the
          // buffer would silently overwrite those edits: restore it paused in
          // conflict state so the user decides.
          const baseDiskSha256 = tab.baseDiskSha256 ?? "";
          const externalChange =
            useBuffer &&
            baseDiskSha256 !== "" &&
            baseDiskSha256 !== payload.sha256;
          restored.push({
            key: authorized.path,
            path: authorized.path,
            fileName: authorized.name || baseNameOf(authorized.path),
            extension,
            editorKind: editorKindFor(extension),
            content: useBuffer ? tab.content : payload.content,
            diskSha256:
              useBuffer && baseDiskSha256 !== ""
                ? baseDiskSha256
                : payload.sha256,
            encoding: useBuffer && tab.encoding ? tab.encoding : payload.encoding,
            eol: useBuffer && tab.eol ? tab.eol : payload.eol,
            sizeBytes: payload.sizeBytes,
            isLargeFile: payload.isLargeFile,
            isDirty: useBuffer,
            pinned,
            reloadVersion: 0,
            saveState: useBuffer
              ? externalChange
                ? "external_conflict"
                : "dirty"
              : "clean",
            lastSavedAt: null,
          });
          registerId(tab.path, authorized.path);
          idToKey.set(authorized.path, authorized.path);
          restoredScroll.set(authorized.path, scrollTop);
        } catch {
          // File was deleted or is no longer accessible: skip it silently.
        }
      }

      if (!isActive()) return null;
      const layout = layoutFromSnapshot(
        snapshot.split ?? null,
        snapshot.activeTab,
        restored.map((t) => t.key),
        resolveId,
      );
      // Seed the in-memory scroll memory for the panes each restored tab sits
      // in; both panes get the saved value if a document is shown in both.
      for (const paneId of ["left", "right"] as PaneId[]) {
        for (const key of layout[paneId].keys) {
          const top = restoredScroll.get(key);
          if (top !== undefined) {
            scrollPositionsRef.current.set(scrollPositionKey(paneId, key), top);
          }
        }
      }
      setTabs(restored);
      applyPaneLayout(() => layout);
      setMarkdownSourceMode(false);
      return { tabs: restored, activeKey: activePaneKey(layout) };
    },
    [applyPaneLayout, openFolderPath, recordDiskFingerprint],
  );

  const cycleTab = useCallback(
    (delta: number) => {
      flushPendingContent();
      const layout = paneLayoutRef.current;
      const next = cyclePaneTab(layout, layout.activePane, delta);
      if (next !== layout) applyPaneLayout(() => next);
    },
    [applyPaneLayout, flushPendingContent],
  );

  const reopenClosedTab = useCallback(() => {
    const snapshot = closedTabsRef.current.pop();
    if (!snapshot) {
      showToast("没有可重新打开的标签页");
      return;
    }
    if (
      snapshot.path &&
      !(snapshot.isDirty && snapshot.saveState === "external_conflict")
    ) {
      // Clean/named tabs reopen from disk; a conflicted buffer is restored
      // as captured so the unsaved edits are not lost.
      void openPathRef.current(snapshot.path);
      return;
    }
    flushPendingContent();
    setTabs((prev) =>
      prev.some((t) => t.key === snapshot.key) ? prev : [...prev, snapshot],
    );
    applyPaneLayout((layout) =>
      addTabToPane(layout, layout.activePane, snapshot.key),
    );
    setMarkdownSourceMode(false);
  }, [applyPaneLayout, flushPendingContent, showToast]);

  const handleNewUntitled = useCallback(() => {
    flushPendingContent();
    const seq = untitledSeqRef.current + 1;
    untitledSeqRef.current = seq;
    const session = createUntitledSession(seq);
    setTabs((prev) => [...prev, session]);
    applyPaneLayout((layout) =>
      addTabToPane(layout, layout.activePane, session.key),
    );
    setMarkdownSourceMode(false);
  }, [applyPaneLayout, flushPendingContent]);

  const handleOpenFileDialog = useCallback(async () => {
    try {
      const picked = await ipc.pickOpenFile();
      if (picked) await openPath(picked.path);
    } catch (err) {
      showToast(`无法打开文件：${(err as Error)?.message ?? err}`);
    }
  }, [openPath, showToast]);

  const handleOpenFolderDialog = useCallback(async () => {
    try {
      const picked = await ipc.pickOpenFolder();
      if (picked) await openFolderPath(picked);
    } catch (err) {
      showToast(`无法打开文件夹：${(err as Error)?.message ?? err}`);
    }
  }, [openFolderPath, showToast]);

  const handleCloseFolder = useCallback(() => {
    setFolder(null);
    setTree([]);
  }, []);

  // Initial load: rebuild the previous Hot Exit session, then open any files
  // passed on the command line ("Open with"); only a truly empty start gets a
  // blank untitled buffer.
  useEffect(() => {
    let active = true;
    (async () => {
      const [recent, drafts, pending, savedSession, pins, sortPrefs] =
        await Promise.all([
          ipc.listRecentFiles().catch(() => [] as RecentFile[]),
          ipc.listCrashDrafts().catch(() => [] as CrashDraftRecord[]),
          ipc.takePendingOpenPaths().catch(() => [] as string[]),
          ipc.loadSession().catch(() => null as SessionSnapshot | null),
          ipc.listPinnedFiles().catch(() => [] as string[]),
          ipc.getSidebarSortPrefs().catch(() => defaultSidebarSortPrefs()),
        ]);
      if (!active) return;
      setRecentFiles(recent);
      setCrashDrafts(drafts);
      setPinnedPaths(pins);
      applySidebarSortPrefs(sortPrefs);

      const restored = savedSession
        ? await restoreSession(savedSession, () => active)
        : null;
      if (!active) return;

      for (const path of pending) {
        if (!active) return;
        await openPathRef.current(path);
      }
      if (!active) return;

      if ((restored?.tabs.length ?? 0) === 0 && pending.length === 0) {
        const seq = untitledSeqRef.current + 1;
        untitledSeqRef.current = seq;
        const session = createUntitledSession(seq);
        setTabs([session]);
        applyPaneLayout(() =>
          addTabToPane(createDefaultPaneLayout(), "left", session.key),
        );
      }
      sessionReadyRef.current = true;
    })();
    return () => {
      active = false;
    };
  }, [applyPaneLayout, restoreSession]);


  // Drag & drop from Explorer / Finder: open dropped files or folders.
  useEffect(() => {
    if (!ipc.isDesktopRuntime) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void getCurrentWebview()
      .onDragDropEvent((event) => {
        const payload = event.payload;
        if (payload.type === "enter" || payload.type === "over") {
          setDragActive(true);
        } else if (payload.type === "leave") {
          setDragActive(false);
        } else if (payload.type === "drop") {
          setDragActive(false);
          void (async () => {
            const session = activeSessionRef.current;
            const canInsertImages =
              session !== null &&
              session.editorKind === "md" &&
              !session.isLargeFile &&
              !markdownSourceModeRef.current;
            let promptedUntitled = false;
            for (const path of payload.paths) {
              const ext = extensionOf(path);
              if (ext === "html" || ext === "htm") {
                // Only a drop landing on an empty HTML block consumes the
                // file; everywhere else `.html`/`.htm` keeps opening a tab.
                const position = (
                  payload as { position?: { x: number; y: number } }
                ).position;
                if (position) {
                  const dpr = window.devicePixelRatio || 1;
                  const hit = document.elementFromPoint(
                    position.x / dpr,
                    position.y / dpr,
                  );
                  const block = hit?.closest(
                    ".noteva-html-block.is-empty",
                  );
                  if (block instanceof HTMLElement) {
                    try {
                      const source = await ipc.readHtmlSource(path);
                      block.dispatchEvent(
                        new CustomEvent(HTML_BLOCK_LOAD_SOURCE_EVENT, {
                          detail: { source, name: baseNameOf(path) },
                        }),
                      );
                    } catch (err) {
                      showToast(htmlSourceLoadErrorMessage(err));
                    }
                    continue;
                  }
                }
              }
              if (!DROPPABLE_IMAGE_EXTS.has(ext)) {
                await openPathRef.current(path);
                continue;
              }
              if (!canInsertImages || !session) {
                showToast(
                  "请先切换到一篇 Markdown 文档的所见即所得视图，再拖入图片",
                );
                continue;
              }
              if (!session.path) {
                if (!promptedUntitled) {
                  promptedUntitled = true;
                  showToast(
                    `请先保存文档（Ctrl+S）再拖入图片，图片会归档到${IMAGE_PLACEMENT_HINTS[loadImagePlacement()]}`,
                  );
                }
                continue;
              }
              try {
                const saved = await ipc.saveImageAssetFromSource({
                  docPath: session.path,
                  sourcePath: path,
                  placement: loadImagePlacement(),
                });
                const archiveNotice = attachmentArchiveMessage(saved.markdownPath);
                if (archiveNotice) {
                  showToast(archiveNotice);
                }
                const src = ipc.isDesktopRuntime
                  ? resolveLocalImageUrl(saved.absolutePath)
                  : saved.markdownPath;
                imageInsertSeqRef.current += 1;
                setPendingImageInsert({
                  src,
                  mdSrc: saved.markdownPath,
                  alt: baseNameOf(path),
                  seq: imageInsertSeqRef.current,
                  docKey: editorDocKey(
                    session,
                    markdownSourceModeRef.current,
                    activePaneRef.current,
                  ),
                });
              } catch (err) {
                showToast(`图片插入失败：${(err as Error)?.message ?? err}`);
              }
            }
          })();
        }
      })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [showToast]);

  /**
   * Ctrl+click on a relative `.md` link: resolve it against the current
   * document, verify the target is already inside the session's allow-list,
   * then open it like any other file tab. Trust never broadens on request —
   * an unauthorized target is refused with a hint instead of a raw error.
   */
  const handleOpenLocalLink = useCallback(
    async (href: string, sourceSession?: DocumentSession | null) => {
      const current = sourceSession ?? activeSessionRef.current;
      if (!current?.path) {
        showToast("请先保存当前文档，再跳转本地链接");
        return;
      }
      const target = resolveDocumentLink(current.path, href);
      if (!target) {
        showToast("无法解析这个本地链接");
        return;
      }
      try {
        const authorized = await ipc.authorizePath(target);
        if (authorized.isDir) return;
      } catch (err) {
        const code = (err as { code?: string } | null)?.code;
        showToast(
          code === "PATH_OUTSIDE_WORKSPACE"
            ? "请先打开目标文件所在的文件夹，再跳转本地链接"
            : `无法跳转本地链接：${(err as Error)?.message ?? err}`,
        );
        return;
      }
      await openPathRef.current(target);
    },
    [showToast],
  );

  /**
   * Ctrl+click on a `[[wiki-link]]`: resolve against notes in the open folder
   * only, then confirm the target is still inside the session allow-list
   * before opening it. Unknown targets and outside paths are refused.
   */
  const handleOpenWikiLink = useCallback(
    async (target: string, heading?: string | null) => {
      if (!folderRef.current) {
        showToast("请先打开文件夹，再跳转双链");
        return;
      }
      const note = resolveWikiNote(
        workspaceNotesRef.current,
        target,
        activeSessionRef.current?.path,
      );
      if (!note) {
        showToast(`未在当前文件夹找到「${target}」`);
        return;
      }
      try {
        const authorized = await ipc.authorizePath(note.absolutePath);
        if (authorized.isDir) return;
        await openPathRef.current(
          authorized.path,
          heading ? { jumpHeading: heading } : undefined,
        );
      } catch (err) {
        const code = (err as { code?: string } | null)?.code;
        showToast(
          code === "PATH_OUTSIDE_WORKSPACE"
            ? "双链目标不在已授权的文件夹范围内"
            : `无法打开双链：${(err as Error)?.message ?? err}`,
        );
      }
    },
    [showToast],
  );

  // Single instance: when the user double-clicks another `.md` (or runs
  // `noteva.exe <path>`) while Noteva is already open, the second process
  // forwards its paths here — already granted in Rust — instead of spawning a
  // duplicate window. Files open as new tabs (or activate an existing tab);
  // folders switch the sidebar.
  useEffect(() => {
    if (!ipc.isDesktopRuntime) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void import("@tauri-apps/api/event")
      .then(({ listen }) =>
        listen<string[]>("app:open-paths", (event) => {
          void (async () => {
            for (const path of event.payload) {
              await openPathRef.current(path);
            }
          })();
        }),
      )
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  // Flush dirty buffer on window blur.
  useEffect(() => {
    const onBlur = () => {
      void flushActiveSave();
    };
    window.addEventListener("blur", onBlur);
    return () => window.removeEventListener("blur", onBlur);
  }, [flushActiveSave]);


  // Drop any pending debounce timers when the app unmounts (dev reloads, tests).
  useEffect(() => {
    const walTimers = walTimersRef.current;
    const saveTimers = saveTimersRef.current;
    return () => {
      walTimers.forEach((id) => window.clearTimeout(id));
      walTimers.clear();
      saveTimers.forEach((id) => window.clearTimeout(id));
      saveTimers.clear();
      if (scrollPersistTimerRef.current !== null) {
        window.clearTimeout(scrollPersistTimerRef.current);
        scrollPersistTimerRef.current = null;
      }
    };
  }, []);

  // Closing the OS window must not drop pending writes. Tauri awaits this
  // handler and only destroys the window when preventDefault() was not called.
  // Dirty named files are flushed to disk; untitled buffers are confirmed,
  // and failed/conflicting saves ask the user how to proceed instead of
  // silently dropping edits.
  useEffect(() => {
    if (!ipc.isDesktopRuntime) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void import("@tauri-apps/api/window")
      .then(({ getCurrentWindow }) =>
        getCurrentWindow().onCloseRequested(async (event) => {
          // Startup restore is still in flight: the tab list is not the real
          // session yet, so persisting now would overwrite the saved session
          // with an empty one. Nothing has been edited, so closing is safe.
          if (!sessionReadyRef.current) return;
          // Strong flush before the close guard inspects dirty state/content.
          const latestTabs = flushPendingContent();
          const prepared = await prepareWindowClose(latestTabs, {
            persist: (tab) => persistPathSession(tab),
            forceOverwrite: (tab) =>
              persistPathSession(tab, { forceOverwrite: true }),
            saveAs: saveAsSession,
            chooseUnsavedAction: chooseUnsavedCloseAction,
            confirmDiscard: confirmDiscardClose,
            confirmUntitledMany: confirmUntitledWindowClose,
          });
          if (!prepared.canClose) {
            event.preventDefault();
            return;
          }
          for (const tab of tabsRef.current) clearTabTimers(tab.key);
          await persistSessionNow();
        }),
      )
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [
    clearTabTimers,
    flushPendingContent,
    persistPathSession,
    persistSessionNow,
    saveAsSession,
  ]);

  // Switching between rich and source view remounts the editor: flush first so
  // the incoming editor mounts with the latest markdown.
  const setMarkdownSourceModeWithFlush = useCallback<
    Dispatch<SetStateAction<boolean>>
  >(
    (action) => {
      flushPendingContent();
      setMarkdownSourceMode(action);
    },
    [flushPendingContent],
  );

  useGlobalShortcuts({
    setParagraphFocus,
    focusMode,
    setFocusMode,
    paneLayoutRef,
    tabsRef,
    applyPaneLayout,
    adjustEditorZoom,
    resetEditorZoom,
    activeSessionRef,
    saveAsSession,
    flushActiveSave,
    showToast,
    handleOpenFolderDialog,
    handleOpenFileDialog,
    handleNewUntitled,
    folderRef,
    setSearchModal,
    setCommandPaletteOpen,
    handleCloseTabRef,
    activeKeyRef,
    cycleTab,
    reopenClosedTab,
    setMarkdownSourceMode: setMarkdownSourceModeWithFlush,
    readingMode,
    setReadingMode,
  });


  /**
   * Close one or more tabs from one pane. A tab that is still present in the
   * other pane only leaves this pane; the last reference is persisted (dirty
   * named files), confirmed (dirty untitled buffers) and removed from tabs.
   * Pinned tabs are always skipped.
   */
  const performCloseTabs = async (paneId: PaneId, keys: string[]) => {
    if (keys.length === 0) return;
    // Strong flush boundary: closing a tab must guard/save its latest edit.
    flushPendingContent();
    let layout = paneLayoutRef.current;
    const removedKeys = new Set<string>();
    const closedList: DocumentSession[] = [];
    for (const key of keys) {
      if (!layout[paneId].keys.includes(key)) continue;
      flushPendingContent(key);
      const session = tabsRef.current.find((t) => t.key === key);
      if (session?.pinned) continue;
      const nextLayout = removeKeyFromPane(layout, paneId, key);
      const stillReferenced =
        nextLayout.left.keys.includes(key) ||
        nextLayout.right.keys.includes(key);
      if (!stillReferenced && session) {
        clearSaveTimer(key);
        const decision = await prepareSessionForClose(session, {
          persist: (target) => persistPathSession(target),
          forceOverwrite: (target) =>
            persistPathSession(target, { forceOverwrite: true }),
          saveAs: saveAsSession,
          chooseUnsavedAction: chooseUnsavedCloseAction,
          confirmDiscard: confirmDiscardClose,
          confirmUntitled: confirmUntitledClose,
        });
        if (!decision.close) continue;
        const closeKey = decision.session.key;
        if (closeKey !== key) {
          // Save As replaced the tab key; close the newly named tab.
          layout = paneLayoutRef.current;
          const replacedLayout = removeKeyFromPane(layout, paneId, closeKey);
          const replacedStillReferenced =
            replacedLayout.left.keys.includes(closeKey) ||
            replacedLayout.right.keys.includes(closeKey);
          if (!replacedStillReferenced) {
            clearTabTimers(closeKey);
            closedList.push(decision.session);
            removedKeys.add(closeKey);
          }
          layout = replacedLayout;
          continue;
        }
        clearTabTimers(key);
        closedList.push(decision.session);
        removedKeys.add(key);
      }
      layout = nextLayout;
    }
    if (closedList.length > 0) {
      for (const tab of closedList) closedTabsRef.current.push(tab);
      while (closedTabsRef.current.length > CLOSED_TAB_STACK_LIMIT) {
        closedTabsRef.current.shift();
      }
      setTabs((prev) => prev.filter((t) => !removedKeys.has(t.key)));
    }
    applyPaneLayout(() => layout);
  };

  const handleCloseTab = async (
    key: string,
    paneId: PaneId = activePaneRef.current,
  ) => {
    const closing = tabsRef.current.find((t) => t.key === key);
    if (!closing) return;
    if (closing.pinned) {
      showToast("已固定的标签页不会关闭，请先取消固定");
      return;
    }
    await performCloseTabs(paneId, [key]);
  };
  handleCloseTabRef.current = (key) => {
    if (key) void handleCloseTab(key, activePaneRef.current);
  };

  const handleSelectPaneTab = (paneId: PaneId, key: string) => {
    // Tab switch is a strong flush boundary for deferred editor markdown.
    flushPendingContent();
    applyPaneLayout((layout) => selectPaneTab(layout, paneId, key));
  };

  const handleOpenInSplit = (key: string) => {
    flushPendingContent();
    applyPaneLayout((layout) => openInSplit(layout, key));
  };

  const handleCloseOtherTabs = async (key: string, paneId: PaneId) => {
    const keys = paneLayoutRef.current[paneId].keys.filter((k) => k !== key);
    await performCloseTabs(paneId, keys);
  };

  const handleCloseRightTabs = async (key: string, paneId: PaneId) => {
    const keys = paneLayoutRef.current[paneId].keys;
    const idx = keys.indexOf(key);
    if (idx < 0) return;
    await performCloseTabs(paneId, keys.slice(idx + 1));
  };

  const handleTogglePin = (key: string) => {
    const target = tabsRef.current.find((t) => t.key === key);
    if (!target) return;
    const nextPinned = !target.pinned;
    setTabs((prev) =>
      prev.map((t) => (t.key === key ? { ...t, pinned: nextPinned } : t)),
    );
    const predictedPinned = new Set(
      tabsRef.current.filter((t) => t.pinned).map((t) => t.key),
    );
    if (nextPinned) predictedPinned.add(key);
    else predictedPinned.delete(key);
    applyPaneLayout((layout) =>
      reorderPinnedInLayout(layout, (k) => predictedPinned.has(k)),
    );
  };

  const handleReorderTab = (
    paneId: PaneId,
    sourceKey: string,
    targetKey: string,
    placement: DropPlacement,
  ) => {
    const pinnedSet = new Set(
      tabsRef.current.filter((t) => t.pinned).map((t) => t.key),
    );
    applyPaneLayout((layout) =>
      reorderPaneKeys(
        layout,
        paneId,
        sourceKey,
        targetKey,
        placement,
        (k) => pinnedSet.has(k),
      ),
    );
  };

  const handleReloadFromDisk = async (target: DocumentSession) => {
    const current = target;
    if (!current.path) return;
    try {
      const fresh = await ipc.readDocument(current.path);
      recordDiskFingerprint(current.path, {
        exists: true,
        modifiedMs: fresh.modifiedMs,
        sizeBytes: fresh.sizeBytes,
      });
      updateTab(current.key, (t) => ({
        ...t,
        content: fresh.content,
        diskSha256: fresh.sha256,
        encoding: fresh.encoding,
        eol: fresh.eol,
        sizeBytes: fresh.sizeBytes,
        isDirty: false,
        reloadVersion: t.reloadVersion + 1,
        saveState: "clean",
        errorMessage: undefined,
      }));
      showToast("已从磁盘重新加载最新内容");
    } catch (err) {
      showToast(`重载失败：${(err as Error)?.message ?? err}`);
    }
  };

  const handleOutlineClick = useCallback((item: OutlineItem) => {
    const current = activeSessionRef.current;
    if (!current) return;
    if (current.editorKind === "md" && !markdownSourceModeRef.current) {
      // Duplicate labels ("## Notes") are common; the n-th outline item with a
      // label must jump to the n-th heading with that label, not always the first.
      const items = outlineItemsRef.current;
      const occurrence = outlineOccurrence(items, items.indexOf(item));
      setJumpToHeadingText({
        text: item.label,
        occurrence,
        seq: Date.now(),
      });
    } else if (item.line) {
      setJumpToLine({ line: item.line, seq: Date.now() });
    }
  }, []);

  const handleEncodingChange = async (nextEncoding: FileEncoding) => {
    const raw = activeSessionRef.current;
    if (!raw) return;
    // Changing encoding persists the buffer: flush deferred edits first so the
    // saved file includes the latest characters.
    flushPendingContent(raw.key);
    const current = tabsRef.current.find((t) => t.key === raw.key) ?? raw;
    const updated: DocumentSession = {
      ...current,
      encoding: nextEncoding,
      isDirty: true,
    };
    updateTab(current.key, (t) => ({ ...t, ...updated }));
    if (updated.path) {
      const result = await persistPathSession(updated, { forceOverwrite: true });
      if (result.status !== "saved") {
        const message =
          result.status === "skipped" ? "保存未完成" : result.message;
        showToast(`保存失败：${message}`, undefined, { type: "error" });
        return;
      }
    }
    showToast(`已转换保存编码为 ${nextEncoding.toUpperCase()}`);
  };

  const handleEolChange = async (nextEol: FileEol) => {
    const raw = activeSessionRef.current;
    if (!raw) return;
    flushPendingContent(raw.key);
    const current = tabsRef.current.find((t) => t.key === raw.key) ?? raw;
    const updated: DocumentSession = {
      ...current,
      eol: nextEol,
      isDirty: true,
    };
    updateTab(current.key, (t) => ({ ...t, ...updated }));
    if (updated.path) {
      const result = await persistPathSession(updated, { forceOverwrite: true });
      if (result.status !== "saved") {
        const message =
          result.status === "skipped" ? "保存未完成" : result.message;
        showToast(`保存失败：${message}`, undefined, { type: "error" });
        return;
      }
    }
    showToast(`已切换换行符为 ${nextEol.toUpperCase()}`);
  };

  const handleRestoreCrashDraft = async (
    target: DocumentSession,
    draft: CrashDraftRecord,
  ) => {
    const current = target;
    if (!current.path) return;
    updateTab(current.key, (t) => ({
      ...t,
      content: draft.content,
      isDirty: true,
      reloadVersion: t.reloadVersion + 1,
      saveState: "dirty",
    }));
    await ipc.clearCrashDraft(draft.path);
    setCrashDrafts((prev) => prev.filter((d) => d.path !== draft.path));
    showToast("已恢复未落盘草稿");
  };

  const handleDiscardCrashDraft = async (draft: CrashDraftRecord) => {
    await ipc.clearCrashDraft(draft.path);
    setCrashDrafts((prev) => prev.filter((d) => d.path !== draft.path));
  };

  /**
   * Flush the active editor, then persist every dirty tab under `oldAbs` so
   * a rename/move never races with unsaved content in a background tab or a
   * file already marked as externally conflicted.
   */
  const saveTabsUnderPath = useCallback(
    async (oldAbs: string): Promise<boolean> => {
      const activeOutcome = await flushActiveSave();
      if (activeOutcome.status === "conflict" || activeOutcome.status === "error") {
        showToast(`保存失败，已取消操作：${activeOutcome.message || "保存失败"}`, undefined, {
          type: "error",
        });
        return false;
      }
      const activeKey = activeSessionRef.current?.key;
      const remaining = tabsRef.current.filter(
        (t) =>
          t.path !== null &&
          t.key !== activeKey &&
          pathIsUnder(t.path, oldAbs) &&
          (t.isDirty || t.saveState === "external_conflict"),
      );
      for (const tab of remaining) {
        if (tab.saveState === "external_conflict") {
          showToast(`「${tab.fileName}」存在外部修改冲突，已取消操作`, undefined, {
            type: "error",
          });
          return false;
        }
        const outcome = await persistPathSession(tab);
        if (outcome.status === "conflict" || outcome.status === "error") {
          showToast(`保存失败，已取消操作：${outcome.message || "保存失败"}`, undefined, {
            type: "error",
          });
          return false;
        }
      }
      const conflicted = tabsRef.current.find(
        (t) =>
          t.path !== null &&
          pathIsUnder(t.path, oldAbs) &&
          t.saveState === "external_conflict",
      );
      if (conflicted) {
        showToast(`「${conflicted.fileName}」存在外部修改冲突，已取消操作`, undefined, {
          type: "error",
        });
        return false;
      }
      return true;
    },
    [activeSessionRef, flushActiveSave, persistPathSession, showToast, tabsRef],
  );

  /**
   * Apply Markdown reference rewrites returned by rename/move to open tabs
   * (including split panes and background tabs) without marking them dirty or
   * polluting the undo stack. `migrated` lets us find the tab by its pre-move
   * path while the queued key migration has not rendered yet.
   */
  const applyRelocatedFiles = useCallback(
    (
      files: RelocatedFile[],
      migrated?: { oldAbs: string; newAbs: string },
    ) => {
      if (files.length === 0) return;
      const discardKeys: string[] = [];
      for (const file of files) {
        const openTab = findOpenTabForRelocatedFile(tabsRef.current, file, migrated);
        if (!openTab) continue;
        discardKeys.push(openTab.key);
        recordDiskFingerprint(file.path, {
          exists: true,
          modifiedMs: file.modifiedMs,
          sizeBytes: file.sizeBytes,
        });
      }
      if (discardKeys.length === 0) return;
      for (const key of discardKeys) discardPendingContent(key);
      setTabs((prev) => applyRelocatedFilesToTabs(prev, files));
    },
    [discardPendingContent, recordDiskFingerprint, setTabs, tabsRef],
  );

  const handleRenamePath = async (relPath: string, newName: string) => {
    const currentFolder = folderRef.current;
    if (!currentFolder) return;
    const oldAbs = joinFolderPath(currentFolder.path, relPath);
    const parentRel = parentDirOf(relPath);
    const newRel = parentRel ? `${parentRel}/${newName}` : newName;
    const newAbs = joinFolderPath(currentFolder.path, newRel);
    if (!(await saveTabsUnderPath(oldAbs))) return;
    try {
      const result = await ipc.renamePath(oldAbs, newAbs);
      const finalPath = result.finalPath;
      // Fingerprints follow their files across the rename (a folder rename
      // moves every file beneath it).
      const movedFingerprints = new Map<string, DiskFingerprint>();
      for (const [key, value] of diskFingerprintsRef.current) {
        if (pathIsUnder(key, oldAbs)) {
          movedFingerprints.set(
            normalizePath(replacePathPrefix(key, oldAbs, finalPath)),
            value,
          );
        }
      }
      for (const key of Array.from(diskFingerprintsRef.current.keys())) {
        if (pathIsUnder(key, oldAbs)) diskFingerprintsRef.current.delete(key);
      }
      for (const [key, value] of movedFingerprints) {
        diskFingerprintsRef.current.set(key, value);
      }
      const renamedKeys = new Map<string, string>();
      for (const t of tabsRef.current) {
        if (t.path && pathIsUnder(t.path, oldAbs)) {
          renamedKeys.set(t.key, replacePathPrefix(t.path, oldAbs, finalPath));
        }
      }
      setTabs((prev) =>
        prev.map((t) => {
          if (!t.path || !pathIsUnder(t.path, oldAbs)) return t;
          const nextPath = replacePathPrefix(t.path, oldAbs, finalPath);
          const extension = extensionOf(nextPath);
          return {
            ...t,
            key: nextPath,
            path: nextPath,
            fileName: baseNameOf(nextPath),
            extension,
            editorKind: editorKindFor(extension),
          };
        }),
      );
      applyPaneLayout((layout) =>
        replaceKeyInLayout(layout, (key) => renamedKeys.get(key) ?? key),
      );
      for (const [oldKey, nextKey] of renamedKeys) {
        migrateScrollPositions(oldKey, nextKey);
      }
      await refreshFolder(currentFolder.path);
      applyRelocatedFiles(result.updatedFiles, { oldAbs, newAbs: finalPath });
      setUnusedScan(null);
      void refreshRecents();
      void refreshPinnedFiles();
      void refreshSidebarSortPrefs();
      if (result.warnings.length > 0) {
        showToast("已重命名", undefined, {
          type: "warning",
          detail: result.warnings.slice(0, 3).join("；"),
        });
      } else {
        showToast("已重命名");
      }
    } catch (err) {
      showToast(`重命名失败：${(err as Error)?.message ?? err}`);
    }
  };

  const handleTrashPath = async (relPath: string) => {
    const currentFolder = folderRef.current;
    if (!currentFolder) return;
    const abs = joinFolderPath(currentFolder.path, relPath);
    const ok = await confirmAction({
      title: "移入回收站？",
      message: `将「${baseNameOf(abs)}」移入系统回收站，之后可从回收站还原。`,
      confirmLabel: "移入回收站",
      destructive: true,
    });
    if (!ok) return;
    await flushActiveSave();
    try {
      await ipc.trashPath(abs);
      for (const key of Array.from(diskFingerprintsRef.current.keys())) {
        if (pathIsUnder(key, abs)) diskFingerprintsRef.current.delete(key);
      }
      const removedKeys = new Set(
        tabsRef.current
          .filter((t) => t.path && pathIsUnder(t.path, abs))
          .map((t) => t.key),
      );
      for (const key of removedKeys) {
        clearTabTimers(key);
        for (const paneId of ["left", "right"] as PaneId[]) {
          scrollPositionsRef.current.delete(scrollPositionKey(paneId, key));
        }
      }
      setTabs((prev) =>
        prev.filter((t) => !(t.path && pathIsUnder(t.path, abs))),
      );
      applyPaneLayout((layout) =>
        removeKeysFromLayout(layout, (key) => removedKeys.has(key)),
      );
      await refreshFolder(currentFolder.path);
      void refreshRecents();
      void refreshPinnedFiles();
      void refreshSidebarSortPrefs();
      showToast("已移入系统回收站，可从回收站还原");
    } catch (err) {
      showToast(`删除失败：${(err as Error)?.message ?? err}`);
    }
  };

  /** Follow a moved/renamed file across fingerprints, tabs, panes and scroll memory. */
  const applyMovedFilePath = useCallback(
    (oldAbs: string, finalPath: string) => {
      const movedFingerprints = new Map<string, DiskFingerprint>();
      for (const [key, value] of diskFingerprintsRef.current) {
        if (pathIsUnder(key, oldAbs)) {
          movedFingerprints.set(
            normalizePath(replacePathPrefix(key, oldAbs, finalPath)),
            value,
          );
        }
      }
      for (const key of Array.from(diskFingerprintsRef.current.keys())) {
        if (pathIsUnder(key, oldAbs)) diskFingerprintsRef.current.delete(key);
      }
      for (const [key, value] of movedFingerprints) {
        diskFingerprintsRef.current.set(key, value);
      }
      const movedKeys = new Map<string, string>();
      for (const t of tabsRef.current) {
        if (t.path && pathIsUnder(t.path, oldAbs)) {
          movedKeys.set(t.key, replacePathPrefix(t.path, oldAbs, finalPath));
        }
      }
      setTabs((prev) =>
        prev.map((t) => {
          if (!t.path || !pathIsUnder(t.path, oldAbs)) return t;
          const nextPath = replacePathPrefix(t.path, oldAbs, finalPath);
          const extension = extensionOf(nextPath);
          return {
            ...t,
            key: nextPath,
            path: nextPath,
            fileName: baseNameOf(nextPath),
            extension,
            editorKind: editorKindFor(extension),
          };
        }),
      );
      applyPaneLayout((layout) =>
        replaceKeyInLayout(layout, (key) => movedKeys.get(key) ?? key),
      );
      for (const [oldKey, nextKey] of movedKeys) {
        migrateScrollPositions(oldKey, nextKey);
      }
    },
    [applyPaneLayout, migrateScrollPositions],
  );

  const handleMovePath = async (relPath: string, destRelDir: string) => {
    const currentFolder = folderRef.current;
    if (!currentFolder) return;
    const sourceAbs = joinFolderPath(currentFolder.path, relPath);
    const destAbs = joinFolderPath(currentFolder.path, destRelDir);
    if (!(await saveTabsUnderPath(sourceAbs))) return;
    let result;
    try {
      result = await ipc.movePathEntry(sourceAbs, destAbs);
    } catch (err) {
      showToast(`移动失败：${(err as Error)?.message ?? err}`);
      return;
    }
    const finalPath = result.finalPath;
    applyMovedFilePath(sourceAbs, finalPath);
    applyRelocatedFiles(result.updatedFiles, { oldAbs: sourceAbs, newAbs: finalPath });
    setUnusedScan(null);
    await refreshFolder(currentFolder.path);
    void refreshRecents();
    void refreshPinnedFiles();
    void refreshSidebarSortPrefs();
    const fileName = baseNameOf(finalPath);
    const destLabel = destRelDir
      ? destRelDir.split("/").pop() || destRelDir
      : "根目录";
    const originalParent = parentDirOf(sourceAbs);
    const undoHints = reverseAssetMoves(result.movedAssets);
    const warned = result.warnings.length > 0;
    showToast(
      `已移动「${fileName}」到 ${destLabel}`,
      {
        label: "撤销",
        onClick: () => {
          void (async () => {
            if (!(await saveTabsUnderPath(finalPath))) return;
            try {
              const restored = await ipc.movePathEntry(
                finalPath,
                originalParent,
                undoHints,
              );
              applyMovedFilePath(finalPath, restored.finalPath);
              applyRelocatedFiles(restored.updatedFiles, {
                oldAbs: finalPath,
                newAbs: restored.finalPath,
              });
              setUnusedScan(null);
              const activeFolder = folderRef.current;
              if (activeFolder) await refreshFolder(activeFolder.path);
              void refreshRecents();
              void refreshPinnedFiles();
              void refreshSidebarSortPrefs();
              if (restored.warnings.length > 0) {
                showToast(`已撤销移动「${fileName}」`, undefined, {
                  type: "warning",
                  detail: restored.warnings.slice(0, 3).join("；"),
                });
              } else {
                showToast(`已撤销移动「${fileName}」`);
              }
            } catch (err) {
              showToast(`撤销移动失败：${(err as Error)?.message ?? err}`);
            }
          })();
        },
      },
      warned
        ? { type: "warning", detail: result.warnings.slice(0, 3).join("；") }
        : undefined,
    );
  };

  const handleFindUnusedAssets = async () => {
    const currentFolder = folderRef.current;
    if (!currentFolder) return;
    try {
      const assets = await ipc.findUnusedAssets(currentFolder.path);
      if (assets.length === 0) {
        showToast("没有发现未使用的图片");
        return;
      }
      setUnusedScan({
        folderPath: currentFolder.path,
        folderName: currentFolder.name,
        assets,
      });
    } catch (err) {
      showToast(`扫描未使用图片失败：${(err as Error)?.message ?? err}`);
    }
  };

  const handleTrashUnusedAssets = async (relPaths: string[]) => {
    const scan = unusedScan;
    if (!scan || relPaths.length === 0) return;
    setUnusedTrashing(true);
    try {
      const trashed = await ipc.trashUnusedAssets(scan.folderPath, relPaths);
      setUnusedScan(null);
      if (folderRef.current?.path === scan.folderPath) {
        await refreshFolder(scan.folderPath);
      }
      void refreshRecents();
      void refreshPinnedFiles();
      void refreshSidebarSortPrefs();
      showToast(
        trashed.length > 0
          ? `已将 ${trashed.length} 张未使用图片移入系统回收站`
          : "没有移动任何图片",
      );
    } catch (err) {
      showToast(`清理失败：${(err as Error)?.message ?? err}`);
    } finally {
      setUnusedTrashing(false);
    }
  };

  const handleCreateEntry = async (
    parentRelPath: string,
    name: string,
    kind: "file" | "folder",
  ) => {
    const currentFolder = folderRef.current;
    if (!currentFolder) return;
    const parentAbs = joinFolderPath(currentFolder.path, parentRelPath);
    try {
      const created = await ipc.createPathEntry({
        parentDir: parentAbs,
        name,
        kind,
      });
      await refreshFolder(currentFolder.path);
      if (kind === "file") {
        showToast("已新建文档");
        void openPath(created);
      } else {
        showToast("已新建文件夹");
      }
    } catch (err) {
      showToast(`新建失败：${(err as Error)?.message ?? err}`);
    }
  };

  const revealPath = async (path: string | null | undefined) => {
    if (!path) return;
    try {
      await ipc.revealInFileManager(path);
    } catch (err) {
      showToast(`无法在资源管理器中显示：${(err as Error)?.message ?? err}`);
    }
  };

  const copyFilePath = async (path: string | null | undefined) => {
    if (!path) return;
    try {
      await navigator.clipboard.writeText(path);
      showToast("已复制文件路径");
    } catch {
      // Older WebView clipboard fallback, same approach as code-block copy.
      try {
        const area = document.createElement("textarea");
        area.value = path;
        area.style.position = "fixed";
        area.style.opacity = "0";
        document.body.appendChild(area);
        area.select();
        const ok = document.execCommand("copy");
        area.remove();
        showToast(ok ? "已复制文件路径" : "复制失败，请重试");
      } catch {
        showToast("复制失败，请重试");
      }
    }
  };

  const handleRevealInExplorer = async () => {
    await revealPath(activeSessionRef.current?.path);
  };

  const handleCopyFilePath = async () => {
    await copyFilePath(activeSessionRef.current?.path);
  };

  const handleRevealTab = (key: string) => {
    const tab = tabsRef.current.find((t) => t.key === key);
    void revealPath(tab?.path);
  };

  const handleCopyTabPath = (key: string) => {
    const tab = tabsRef.current.find((t) => t.key === key);
    void copyFilePath(tab?.path);
  };

  const handleRemoveRecent = async (path: string) => {
    await ipc.removeRecentFile(path);
    setRecentFiles((prev) => prev.filter((r) => r.path !== path));
  };

  const activeLocationLabel = useMemo(() => {
    if (activeSession?.path) {
      const parts = activeSession.path
        .replace(/\\/g, "/")
        .split("/")
        .filter(Boolean);
      return parts.length >= 2 ? parts[parts.length - 2] : "";
    }
    return folder?.name ?? "";
  }, [activeSession, folder]);

  return {
    persistSessionNow,
    handleScrollTopChange,
    migrateScrollPositions,
    recordDiskFingerprint,
    persistPathSession,
    getActiveSessionLive,
    clearSaveTimer,
    clearTabTimers,
    flushActiveSave,
    handleContentChange,
    autoCheckUpdates,
    checkingUpdates,
    updateInfo,
    updateOpen,
    setUpdateOpen,
    updatePhase,
    updateProgress,
    updateError,
    checkUpdates,
    handleInstallUpdate,
    handleCloseUpdate,
    handleToggleAutoCheckUpdates,
    sidebarOpen,
    setSidebarOpen,
    sidebarWidth,
    setSidebarWidth,
    rightWidth,
    setRightWidth,
    rightPanel,
    setRightPanel,
    focusMode,
    setFocusMode,
    focusExitVisible,
    setFocusExitVisible,
    focusExitTimerRef,
    paragraphFocus,
    setParagraphFocus,
    typewriterMode,
    setTypewriterMode,
    pageWidth,
    setPageWidth,
    editorZoom,
    setEditorZoom,
    theme,
    setTheme,
    folder,
    setFolder,
    tree,
    setTree,
    folderLoading,
    setFolderLoading,
    recentFiles,
    setRecentFiles,
    tabs,
    setTabs,
    paneLayout,
    setPaneLayout,
    markdownSourceMode,
    setMarkdownSourceMode: setMarkdownSourceModeWithFlush,
    crashDrafts,
    setCrashDrafts,
    searchModal,
    setSearchModal,
    shortcutsOpen,
    setShortcutsOpen,
    commandPaletteOpen,
    setCommandPaletteOpen,
    readingMode,
    setReadingMode,
    searchSeed,
    setSearchSeed,
    pinnedPaths,
    setPinnedPaths,
    sidebarSortPrefs,
    setSidebarSortPrefs,
    unusedScan,
    setUnusedScan,
    unusedTrashing,
    setUnusedTrashing,
    dragActive,
    setDragActive,
    jumpToLine,
    setJumpToLine,
    selectedText,
    setSelectedText,
    activeOutlineIndex,
    setActiveOutlineIndex,
    jumpToHeadingText,
    setJumpToHeadingText,
    pendingImageInsert,
    setPendingImageInsert,
    imageInsertSeqRef,
    activeKey,
    splitOpen,
    activeSession,
    leftTabs,
    workspaceNotes,
    tabsRef,
    paneLayoutRef,
    activePaneRef,
    activeSessionRef,
    markdownSourceModeRef,
    activeKeyRef,
    folderRef,
    workspaceNotesRef,
    stageRef,
    scrollPositionsRef,
    scrollPersistTimerRef,
    applyPaneLayout,
    untitledSeqRef,
    walTimersRef,
    saveTimersRef,
    diskFingerprintsRef,
    savingPathsRef,
    sidebarOpenRef,
    sessionReadyRef,
    closedTabsRef,
    handleCloseTabRef,
    showToast,
    adjustEditorZoom,
    resetEditorZoom,
    imagePlacement,
    cycleImagePlacement,
    revealFocusExit,
    scheduleFocusExitHide,
    cyclePageWidth,
    outlineContent,
    outlineExtension,
    outlineItems,
    updateTab,
    refreshRecents,
    refreshPinnedFiles,
    refreshSidebarSortPrefs,
    handleSetGlobalSortMode,
    handleSetFolderSortOverride,
    handleSetManualSortOrder,
    handleTogglePinned,
    refreshFolder,
    persistPanelWidth,
    saveAsSession,
    exportMarkdownCopy,
    openFolderPath,
    openPath,
    openPathRef,
    restoreSession,
    cycleTab,
    reopenClosedTab,
    handleNewUntitled,
    handleOpenFileDialog,
    handleOpenFolderDialog,
    handleCloseFolder,
    handleOpenLocalLink,
    handleOpenWikiLink,
    performCloseTabs,
    handleCloseTab,
    handleSelectPaneTab,
    handleOpenInSplit,
    handleCloseOtherTabs,
    handleCloseRightTabs,
    handleTogglePin,
    handleReorderTab,
    handleReloadFromDisk,
    handleOutlineClick,
    handleEncodingChange,
    handleEolChange,
    handleRestoreCrashDraft,
    handleDiscardCrashDraft,
    handleRenamePath,
    handleTrashPath,
    applyMovedFilePath,
    handleMovePath,
    handleFindUnusedAssets,
    handleTrashUnusedAssets,
    handleCreateEntry,
    revealPath,
    copyFilePath,
    handleRevealInExplorer,
    handleCopyFilePath,
    handleRevealTab,
    handleCopyTabPath,
    handleRemoveRecent,
    activeLocationLabel,
  };
}