import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import {
  FilePlus2,
  PanelLeft,
  PanelRight,
  Search,
  X,
} from "lucide-react";
import { CleanupUnusedModal } from "./components/CleanupUnusedModal";
import { LogoMark } from "./components/LogoMark";
import { OutlinePanel } from "./components/OutlinePanel";
import { PanelResizer } from "./components/PanelResizer";
import { SearchModal } from "./components/SearchModal";
import { ShortcutsModal } from "./components/ShortcutsModal";
import { Sidebar } from "./components/Sidebar";
import { SplitDivider } from "./components/SplitDivider";
import { StatusBar } from "./components/StatusBar";
import { TabBar } from "./components/TabBar";
import { UpdateModal, type UpdatePhase } from "./components/UpdateModal";
import {
  baseNameOf,
  editorKindFor,
  extensionOf,
  isMarkdownPath,
} from "./core/fileKind";
import { extractOutline, outlineOccurrence } from "./core/outline";
import {
  activePaneKey,
  addTabToPane,
  createDefaultPaneLayout,
  cyclePaneTab,
  focusPane,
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
  setSplitRatio,
  type DropPlacement,
  type PaneId,
  type PaneLayout,
} from "./core/paneLayout";
import { joinFolderPath, parentDirOf, resolveDocumentLink } from "./core/paths";
import { resolveWikiNote } from "./core/wikiLinks";
import {
  checkForUpdate,
  discardPendingUpdate,
  downloadAndInstallUpdate,
  updateChecksSupported,
  type AvailableUpdate,
} from "./core/updater";
import { EditorHost, editorDocKey } from "./editors/EditorHost";
import { ipc, resolveLocalImageUrl } from "./ipc/bridge";
import type {
  CrashDraftRecord,
  DiskFingerprint,
  DocumentSession,
  FileEncoding,
  FileEol,
  OutlineItem,
  PageWidthMode,
  SessionSnapshot,
  ThemeMode,
} from "./types/document";
import type {
  AuthorizedPath,
  FileNode,
  RecentFile,
  UnusedAsset,
  WorkspaceNote,
} from "./types/workspace";

const CRASH_WAL_DEBOUNCE_MS = 400;
const AUTO_SAVE_DEBOUNCE_MS = 1500;
const SESSION_SAVE_DEBOUNCE_MS = 800;
const CLOSED_TAB_STACK_LIMIT = 20;
const THEME_CYCLE: ThemeMode[] = ["paper", "mist", "night"];

const PANEL_WIDTH_KEY = "noteva-panel-widths";
const AUTO_CHECK_UPDATES_KEY = "noteva-auto-check-updates";
const PAGE_WIDTH_KEY = "noteva-page-width";
const EDITOR_ZOOM_KEY = "noteva-editor-zoom";
const UPDATE_CHECK_DELAY_MS = 4000;
const PANEL_DEFAULTS = { sidebar: 258, right: 276 };
const PANEL_MIN = { sidebar: 200, right: 220 };
const PANEL_MAX = { sidebar: 460, right: 520 };
const PAGE_WIDTH_ORDER: PageWidthMode[] = ["standard", "wide", "full"];
const PAGE_WIDTH_LABELS: Record<PageWidthMode, string> = {
  standard: "标准",
  wide: "宽幅",
  full: "全宽",
};
const PAGE_WIDTH_CSS: Record<PageWidthMode, string> = {
  standard: "780px",
  wide: "980px",
  full: "100%",
};
const EDITOR_ZOOM_MIN = 0.8;
const EDITOR_ZOOM_MAX = 1.6;
const EDITOR_ZOOM_STEP = 0.05;

function loadPageWidth(): PageWidthMode {
  try {
    const raw = localStorage.getItem(PAGE_WIDTH_KEY);
    return raw === "wide" || raw === "full" ? raw : "standard";
  } catch {
    return "standard";
  }
}

function loadEditorZoom(): number {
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

function clampWidth(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function loadPanelWidth(key: "sidebar" | "right"): number {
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

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").toLowerCase();
}

function pathIsUnder(target: string, base: string): boolean {
  const t = normalizePath(target);
  const b = normalizePath(base);
  return t === b || t.startsWith(`${b}/`);
}

/** Image formats that can be archived into `assets/` when dropped. */
const DROPPABLE_IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif", "svg"]);

function replacePathPrefix(target: string, oldBase: string, newBase: string): string {
  if (!pathIsUnder(target, oldBase)) return target;
  return `${newBase}${target.replace(/\\/g, "/").slice(oldBase.replace(/\\/g, "/").length)}`;
}

function untitledSeqOf(key: string): number | null {
  const match = /^untitled:(\d+)$/.exec(key);
  return match ? Number(match[1]) : null;
}

function createUntitledSession(seq: number): DocumentSession {
  return {
    key: `untitled:${seq}`,
    path: null,
    fileName: `未命名-${seq}.md`,
    extension: "md",
    editorKind: "md",
    content: "",
    diskSha256: "",
    encoding: "utf-8",
    eol: "lf",
    sizeBytes: 0,
    isLargeFile: false,
    isDirty: false,
    pinned: false,
    reloadVersion: 0,
    saveState: "clean",
    lastSavedAt: null,
  };
}

type RightPanelTab = "none" | "outline";

export function App() {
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
  const [toast, setToast] = useState<string | null>(null);
  const [toastAction, setToastAction] = useState<{
    label: string;
    onClick: () => void;
  } | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const [pinnedPaths, setPinnedPaths] = useState<string[]>([]);
  const [unusedScan, setUnusedScan] = useState<{
    folderPath: string;
    folderName: string;
    assets: UnusedAsset[];
  } | null>(null);
  const [unusedTrashing, setUnusedTrashing] = useState(false);
  const [dragActive, setDragActive] = useState(false);

  const [autoCheckUpdates, setAutoCheckUpdates] = useState(
    () => localStorage.getItem(AUTO_CHECK_UPDATES_KEY) !== "0",
  );
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<AvailableUpdate | null>(null);
  const [updateOpen, setUpdateOpen] = useState(false);
  const [updatePhase, setUpdatePhase] = useState<UpdatePhase>("available");
  const [updateProgress, setUpdateProgress] = useState<number | null>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const updateCheckRef = useRef(false);

  const [jumpToLine, setJumpToLine] = useState<{
    line: number;
    seq: number;
  } | null>(null);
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
    ) => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
      setToast(msg);
      setToastAction(action ?? null);
      toastTimerRef.current = window.setTimeout(
        () => {
          setToast((prev) => (prev === msg ? null : prev));
          setToastAction((prev) => (prev === (action ?? null) ? null : prev));
          toastTimerRef.current = null;
        },
        action ? 7000 : 2400,
      );
    },
    [],
  );

  // Clear any pending toast timer if the app unmounts.
  useEffect(
    () => () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    },
    [],
  );

  const recordDiskFingerprint = useCallback(
    (path: string | null | undefined, fingerprint: DiskFingerprint) => {
      if (!path) return;
      diskFingerprintsRef.current.set(normalizePath(path), { ...fingerprint });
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
  const buildSessionSnapshot = useCallback((): SessionSnapshot => {
    const layout = paneLayoutRef.current;
    const tabId = (key: string): string => {
      const tab = tabsRef.current.find((item) => item.key === key);
      return tab ? (tab.path ?? tab.key) : key;
    };
    const scrollTopFor = (key: string): number => {
      const scroll = scrollPositionsRef.current;
      const activePane = layout.activePane;
      const order: PaneId[] =
        activePane === "right" && layout.right.keys.includes(key)
          ? ["right", "left"]
          : ["left", "right"];
      for (const pane of order) {
        const value = scroll.get(scrollPositionKey(pane, key));
        if (typeof value === "number" && Number.isFinite(value) && value > 0) {
          return value;
        }
      }
      return 0;
    };
    return {
      folder: folderRef.current?.path ?? null,
      activeTab: activeKeyRef.current,
      sidebarOpen: sidebarOpenRef.current,
      tabs: tabsRef.current.map((tab) => ({
        path: tab.path,
        fileName: tab.fileName,
        content: tab.path ? (tab.isDirty ? tab.content : "") : tab.content,
        encoding: tab.encoding,
        eol: tab.eol,
        dirty: tab.isDirty,
        baseDiskSha256: tab.diskSha256,
        untitledSeq: tab.path ? null : untitledSeqOf(tab.key),
        pinned: tab.pinned,
        scrollTop: scrollTopFor(tab.key),
      })),
      split: isSplitOpen(layout)
        ? {
            ratio: layout.ratio,
            activePane: layout.activePane,
            leftOrder: layout.left.keys.map(tabId),
            rightOrder: layout.right.keys.map(tabId),
            leftActive: layout.left.active ? tabId(layout.left.active) : null,
            rightActive: layout.right.active ? tabId(layout.right.active) : null,
          }
        : null,
    };
  }, []);

  const persistSessionNow = useCallback(async () => {
    try {
      await ipc.saveSession(buildSessionSnapshot());
    } catch {
      // Session persistence is a convenience; never surface failures.
    }
  }, [buildSessionSnapshot]);

  const scheduleScrollPersist = useCallback(() => {
    if (!sessionReadyRef.current) return;
    if (scrollPersistTimerRef.current !== null) {
      window.clearTimeout(scrollPersistTimerRef.current);
    }
    scrollPersistTimerRef.current = window.setTimeout(() => {
      scrollPersistTimerRef.current = null;
      void persistSessionNow();
    }, SESSION_SAVE_DEBOUNCE_MS);
  }, [persistSessionNow]);

  const handleScrollTopChange = useCallback(
    (paneId: PaneId, key: string, scrollTop: number) => {
      scrollPositionsRef.current.set(scrollPositionKey(paneId, key), scrollTop);
      scheduleScrollPersist();
    },
    [scheduleScrollPersist],
  );

  const migrateScrollPositions = useCallback((oldKey: string, newKey: string) => {
    if (oldKey === newKey) return;
    for (const paneId of ["left", "right"] as PaneId[]) {
      const from = scrollPositionKey(paneId, oldKey);
      const value = scrollPositionsRef.current.get(from);
      if (value === undefined) continue;
      scrollPositionsRef.current.delete(from);
      scrollPositionsRef.current.set(scrollPositionKey(paneId, newKey), value);
    }
  }, []);

  const checkUpdates = useCallback(
    async (manual: boolean) => {
      if (!updateChecksSupported()) {
        if (manual) showToast("更新检查仅在桌面版可用");
        return;
      }
      if (updateCheckRef.current) {
        if (manual) showToast("正在检查更新…");
        return;
      }
      updateCheckRef.current = true;
      setCheckingUpdates(manual);
      try {
        const info = await checkForUpdate();
        if (info) {
          setUpdateInfo(info);
          setUpdatePhase("available");
          setUpdateProgress(null);
          setUpdateError(null);
          // Auto checks stay in the background: the status menu shows a quiet
          // "发现新版本" entry instead of interrupting with the modal.
          setUpdateOpen(manual);
        } else if (manual) {
          showToast("当前已是最新版本");
        }
      } catch (err) {
        if (manual) {
          showToast(`检查更新失败：${(err as Error)?.message ?? err}`);
        }
      } finally {
        updateCheckRef.current = false;
        setCheckingUpdates(false);
      }
    },
    [showToast],
  );

  // Opt-out auto check: one signed manifest fetch against GitHub Releases.
  useEffect(() => {
    if (!import.meta.env.PROD || !autoCheckUpdates) return;
    const timer = window.setTimeout(
      () => void checkUpdates(false),
      UPDATE_CHECK_DELAY_MS,
    );
    return () => window.clearTimeout(timer);
  }, [autoCheckUpdates, checkUpdates]);

  const handleInstallUpdate = useCallback(async () => {
    setUpdatePhase("downloading");
    setUpdateProgress(null);
    setUpdateError(null);
    try {
      await downloadAndInstallUpdate(({ phase, percent }) => {
        setUpdatePhase(phase);
        setUpdateProgress(percent);
      });
      // On Windows the updater exits during install and NSIS restarts Noteva.
    } catch (err) {
      setUpdatePhase("error");
      setUpdateError((err as Error)?.message ?? String(err));
    }
  }, []);

  const handleCloseUpdate = useCallback(() => {
    if (updatePhase === "downloading" || updatePhase === "installing") return;
    setUpdateOpen(false);
    setUpdateInfo(null);
    void discardPendingUpdate();
  }, [updatePhase]);

  const handleToggleAutoCheckUpdates = useCallback(() => {
    const next = !autoCheckUpdates;
    setAutoCheckUpdates(next);
    localStorage.setItem(AUTO_CHECK_UPDATES_KEY, next ? "1" : "0");
    showToast(next ? "已开启启动时自动检查更新" : "已关闭启动时自动检查更新");
  }, [autoCheckUpdates, showToast]);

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

  // Depend on the document text, not the whole session: auto-save updates
  // saveState/lastSavedAt constantly and must not rebuild the outline.
  const outlineContent = activeSession?.content;
  const outlineExtension = activeSession?.extension;
  const outlineItems = useMemo(() => {
    if (outlineContent === undefined) return [];
    return extractOutline(outlineContent, outlineExtension || "txt");
  }, [outlineContent, outlineExtension]);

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

  /**
   * External-change awareness without a filesystem watcher: when the window
   * regains focus, refresh the open folder tree and compare every tab's
   * mtime/size fingerprint with the disk. Clean tabs hot-reload silently,
   * dirty tabs are protected by switching to `external_conflict`, and a file
   * deleted outside Noteva keeps its buffer with a gentle toast. Our own
   * writes record the new fingerprint immediately, so they never echo back as
   * external changes.
   */
  const syncExternalChanges = useCallback(async () => {
    const currentFolder = folderRef.current;
    if (currentFolder) void refreshFolder(currentFolder.path);

    // A pending auto-save timer is fine to check: nothing has been written
    // yet, and the write itself is excluded through `savingPathsRef` below.
    const candidates = tabsRef.current.filter(
      (t) =>
        t.path !== null &&
        t.saveState !== "saving" &&
        t.saveState !== "external_conflict" &&
        !savingPathsRef.current.has(normalizePath(t.path)),
    );
    for (const tab of candidates) {
      if (!tab.path) continue;
      let fingerprint: DiskFingerprint;
      try {
        fingerprint = await ipc.diskFingerprint(tab.path);
      } catch {
        continue;
      }
      const key = normalizePath(tab.path);
      const known = diskFingerprintsRef.current.get(key);

      if (!known) {
        // First observation (e.g. a tab opened before its first save).
        diskFingerprintsRef.current.set(key, fingerprint);
        continue;
      }
      if (known.exists && !fingerprint.exists) {
        diskFingerprintsRef.current.set(key, fingerprint);
        showToast(`「${tab.fileName}」已从磁盘删除，当前内容仍保留在标签页`);
        continue;
      }
      if (
        fingerprint.exists &&
        known.exists &&
        known.modifiedMs === fingerprint.modifiedMs &&
        known.sizeBytes === fingerprint.sizeBytes
      ) {
        continue;
      }

      const latest = tabsRef.current.find((t) => t.key === tab.key);
      if (!latest?.path) continue;

      if (latest.isDirty) {
        diskFingerprintsRef.current.set(key, fingerprint);
        updateTab(latest.key, (t) =>
          t.saveState === "external_conflict"
            ? t
            : { ...t, saveState: "external_conflict" },
        );
        showToast(`「${latest.fileName}」已在外部修改，已暂停自动保存`);
        continue;
      }

      try {
        const fresh = await ipc.readDocument(latest.path);
        const after = tabsRef.current.find((t) => t.key === latest.key);
        if (!after?.path) continue;
        // The user typed while we were reading: keep their buffer and let the
        // next focus pass (or the save conflict check) handle the disk state.
        if (after.isDirty) continue;
        updateTab(latest.key, (t) => {
          if (t.isDirty || t.diskSha256 !== after.diskSha256) return t;
          return {
            ...t,
            content: fresh.content,
            diskSha256: fresh.sha256,
            encoding: fresh.encoding,
            eol: fresh.eol,
            sizeBytes: fresh.sizeBytes,
            isLargeFile: fresh.isLargeFile,
            isDirty: false,
            reloadVersion: t.reloadVersion + 1,
            saveState: "clean",
            errorMessage: undefined,
          };
        });
        diskFingerprintsRef.current.set(key, {
          exists: true,
          modifiedMs: fresh.modifiedMs,
          sizeBytes: fresh.sizeBytes,
        });
        if (fresh.sha256 !== after.diskSha256) {
          showToast(`「${after.fileName}」已从磁盘同步更新`);
        }
      } catch {
        // The file may have vanished or turned binary mid-check; the next
        // focus pass retries with the same fingerprint comparison.
      }
    }
  }, [refreshFolder, showToast, updateTab]);
  const syncExternalChangesRef = useRef(syncExternalChanges);
  syncExternalChangesRef.current = syncExternalChanges;
  const lastFocusSyncRef = useRef(0);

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

  const persistPathSession = useCallback(
    async (
      target: DocumentSession,
      options?: { forceOverwrite?: boolean },
    ) => {
      if (!target.path) return;
      if (!target.isDirty && !options?.forceOverwrite) {
        return;
      }
      const key = target.key;
      const pathKey = normalizePath(target.path);
      savingPathsRef.current.add(pathKey);
      updateTab(key, (t) => ({ ...t, saveState: "saving" }));
      try {
        const saved = await ipc.saveDocument({
          path: target.path,
          content: target.content,
          eol: target.eol,
          encoding: target.encoding,
          expectedDiskSha256: options?.forceOverwrite
            ? undefined
            : target.diskSha256 || undefined,
        });

        const now = Date.now();
        recordDiskFingerprint(target.path, {
          exists: true,
          modifiedMs: saved.modifiedMs,
          sizeBytes: saved.sizeBytes,
        });
        setCrashDrafts((prev) => prev.filter((d) => d.path !== target.path));
        updateTab(key, (t) => {
          const stillMatching = t.content === target.content;
          return {
            ...t,
            diskSha256: saved.sha256,
            sizeBytes: saved.sizeBytes,
            isDirty: !stillMatching,
            saveState: stillMatching ? "saved" : "dirty",
            lastSavedAt: now,
            errorMessage: undefined,
          };
        });
      } catch (err) {
        const raw = err as { code?: string; message?: string };
        const isConflict = raw?.code === "EXTERNAL_CONFLICT";
        updateTab(key, (t) => ({
          ...t,
          saveState: isConflict ? "external_conflict" : "error",
          errorMessage: raw?.message ?? "保存失败",
        }));
      } finally {
        savingPathsRef.current.delete(pathKey);
      }
    },
    [recordDiskFingerprint, updateTab],
  );

  const clearSaveTimer = useCallback((key: string) => {
    const save = saveTimersRef.current.get(key);
    if (save !== undefined) {
      window.clearTimeout(save);
      saveTimersRef.current.delete(key);
    }
  }, []);

  const clearTabTimers = useCallback(
    (key: string) => {
      const wal = walTimersRef.current.get(key);
      if (wal !== undefined) {
        window.clearTimeout(wal);
        walTimersRef.current.delete(key);
      }
      clearSaveTimer(key);
    },
    [clearSaveTimer],
  );

  const flushActiveSave = useCallback(async () => {
    const current = activeSessionRef.current;
    // Clear only the save timer: if this explicit save fails, the pending WAL
    // draft is still written and protects the unsaved edits.
    if (current) clearSaveTimer(current.key);
    if (
      current &&
      current.path &&
      current.isDirty &&
      current.saveState !== "external_conflict"
    ) {
      await persistPathSession(current);
    }
  }, [clearSaveTimer, persistPathSession]);

  const saveAsSession = useCallback(
    async (target: DocumentSession): Promise<DocumentSession | null> => {
      const suggested = target.path
        ? baseNameOf(target.path)
        : target.fileName;
      const defaultPath = folder
        ? joinFolderPath(folder.path, suggested)
        : suggested;
      let picked: AuthorizedPath | null = null;
      try {
        picked = await ipc.pickSaveLocation(defaultPath);
      } catch (err) {
        showToast(`保存失败：${(err as Error)?.message ?? err}`);
        return null;
      }
      if (!picked) return null;

      // The Rust save dialog already appended `.md` when the name had no
      // extension and granted exactly the chosen target.
      const authorized = picked;
      try {
        const saved = await ipc.saveDocument({
          path: authorized.path,
          content: target.content,
          eol: target.eol,
          encoding: target.encoding,
        });
        recordDiskFingerprint(authorized.path, {
          exists: true,
          modifiedMs: saved.modifiedMs,
          sizeBytes: saved.sizeBytes,
        });
        const extension = extensionOf(authorized.path);
        const updated: DocumentSession = {
          ...target,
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
        setTabs((prev) => prev.map((t) => (t.key === target.key ? updated : t)));
        applyPaneLayout((layout) =>
          replaceKeyInLayout(layout, (key) =>
            key === target.key ? updated.key : key,
          ),
        );
        migrateScrollPositions(target.key, updated.key);
        setCrashDrafts((prev) => prev.filter((d) => d.path !== updated.path));
        void refreshRecents();
        if (folder && pathIsUnder(authorized.path, folder.path)) {
          void refreshFolder(folder.path);
        }
        showToast(`已保存为 ${updated.fileName}`);
        return updated;
      } catch (err) {
        showToast(`保存失败：${(err as Error)?.message ?? err}`);
        return null;
      }
    },
    [
      applyPaneLayout,
      folder,
      migrateScrollPositions,
      recordDiskFingerprint,
      refreshFolder,
      refreshRecents,
      showToast,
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
      opts?: { jumpLine?: number; pane?: PaneId; split?: boolean },
    ) => {
      const normalized = normalizePath(rawPath);
      const targetPane: PaneId = opts?.split
        ? "right"
        : (opts?.pane ?? paneLayoutRef.current.activePane);
      const existing = tabsRef.current.find(
        (t) => t.path !== null && normalizePath(t.path) === normalized,
      );
      if (existing) {
        applyPaneLayout((layout) => addTabToPane(layout, targetPane, existing.key));
        if (opts?.jumpLine) {
          setJumpToLine({ line: opts.jumpLine, seq: Date.now() });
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
        setMarkdownSourceMode(false);
        setTabs((prev) => {
          if (prev.some((t) => t.key === session.key)) return prev;
          return [...prev, session];
        });
        applyPaneLayout((layout) =>
          addTabToPane(layout, targetPane, session.key),
        );
        setJumpToLine(
          opts?.jumpLine ? { line: opts.jumpLine, seq: Date.now() } : null,
        );
        void refreshRecents();
      } catch (err) {
        showToast(`无法打开文件：${(err as Error)?.message ?? err}`);
      }
    },
    [
      applyPaneLayout,
      flushActiveSave,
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
      const layout = paneLayoutRef.current;
      const next = cyclePaneTab(layout, layout.activePane, delta);
      if (next !== layout) applyPaneLayout(() => next);
    },
    [applyPaneLayout],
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
    setTabs((prev) =>
      prev.some((t) => t.key === snapshot.key) ? prev : [...prev, snapshot],
    );
    applyPaneLayout((layout) =>
      addTabToPane(layout, layout.activePane, snapshot.key),
    );
    setMarkdownSourceMode(false);
  }, [applyPaneLayout, showToast]);

  const handleNewUntitled = useCallback(() => {
    const seq = untitledSeqRef.current + 1;
    untitledSeqRef.current = seq;
    const session = createUntitledSession(seq);
    setTabs((prev) => [...prev, session]);
    applyPaneLayout((layout) =>
      addTabToPane(layout, layout.activePane, session.key),
    );
    setMarkdownSourceMode(false);
  }, [applyPaneLayout]);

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
      const [recent, drafts, pending, savedSession, pins] =
        await Promise.all([
          ipc.listRecentFiles().catch(() => [] as RecentFile[]),
          ipc.listCrashDrafts().catch(() => [] as CrashDraftRecord[]),
          ipc.takePendingOpenPaths().catch(() => [] as string[]),
          ipc.loadSession().catch(() => null as SessionSnapshot | null),
          ipc.listPinnedFiles().catch(() => [] as string[]),
        ]);
      if (!active) return;
      setRecentFiles(recent);
      setCrashDrafts(drafts);
      setPinnedPaths(pins);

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

  // Hot Exit: debounce a session snapshot after any tab/selection change so a
  // crash or a force-close loses at most the last few keystrokes.
  useEffect(() => {
    if (!sessionReadyRef.current) return;
    const timer = window.setTimeout(() => {
      void persistSessionNow();
    }, SESSION_SAVE_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [tabs, paneLayout, folder, sidebarOpen, persistSessionNow]);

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
              if (!DROPPABLE_IMAGE_EXTS.has(extensionOf(path))) {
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
                    "请先保存文档（Ctrl+S）再拖入图片，图片会归档到文档旁的 assets 文件夹",
                  );
                }
                continue;
              }
              try {
                const saved = await ipc.saveImageAssetFromSource({
                  docPath: session.path,
                  sourcePath: path,
                });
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
    async (target: string) => {
      if (!folderRef.current) {
        showToast("请先打开文件夹，再跳转双链");
        return;
      }
      const note = resolveWikiNote(workspaceNotesRef.current, target);
      if (!note) {
        showToast(`未在当前文件夹找到「${target}」`);
        return;
      }
      try {
        const authorized = await ipc.authorizePath(note.absolutePath);
        if (authorized.isDir) return;
        await openPathRef.current(authorized.path);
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

  // External edits are picked up when the user comes back to the window:
  // event-driven, throttled, and silent unless the disk actually changed.
  useEffect(() => {
    if (!ipc.isDesktopRuntime) return;
    const onFocus = () => {
      const now = Date.now();
      if (now - lastFocusSyncRef.current < 500) return;
      lastFocusSyncRef.current = now;
      void syncExternalChangesRef.current();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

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
  // Dirty named files are flushed to disk; everything else (untitled buffers,
  // tabs, folder, active tab) is covered by the Hot Exit session, so no
  // confirmation dialog is needed.
  useEffect(() => {
    if (!ipc.isDesktopRuntime) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void import("@tauri-apps/api/window")
      .then(({ getCurrentWindow }) =>
        getCurrentWindow().onCloseRequested(async () => {
          // Startup restore is still in flight: the tab list is not the real
          // session yet, so persisting now would overwrite the saved session
          // with an empty one. Nothing has been edited, so closing is safe.
          if (!sessionReadyRef.current) return;
          const dirtyNamed = tabsRef.current.filter(
            (t) => t.path && t.isDirty && t.saveState !== "external_conflict",
          );
          await Promise.all(
            dirtyNamed.map((tab) => {
              clearTabTimers(tab.key);
              return persistPathSession(tab);
            }),
          );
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
  }, [clearTabTimers, persistPathSession, persistSessionNow]);

  // Global keyboard shortcuts.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // F8 toggles paragraph focus (写作模式), except while a form field such
      // as the find/replace input owns the keystroke.
      if (e.key === "F8") {
        const target = e.target instanceof HTMLElement ? e.target : null;
        const tag = target?.tagName.toLowerCase() ?? "";
        if (tag === "input" || tag === "textarea" || tag === "select") return;
        e.preventDefault();
        setParagraphFocus((v) => !v);
        return;
      }
      // Esc leaves immersive focus only when no overlay is consuming it; an
      // open menu finds its own Escape handler first.
      if (e.key === "Escape" && focusMode) {
        const overlayOpen = document.querySelector(
          ".modal-backdrop, .slash-menu, .floating-toolbar, .status-menu, .editor-find-bar, .block-menu, .tab-menu",
        );
        if (!overlayOpen) {
          e.preventDefault();
          setFocusMode(false);
        }
        return;
      }
      // Alt+1…Alt+9 jumps straight to the n-th tab of the active pane.
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        const digit = Number(e.key);
        if (Number.isInteger(digit) && digit >= 1 && digit <= 9) {
          const layout = paneLayoutRef.current;
          const list = selectPaneTabs(tabsRef.current, layout[layout.activePane].keys);
          const target = list[digit - 1];
          if (target) {
            e.preventDefault();
            applyPaneLayout((prev) =>
              selectPaneTab(prev, prev.activePane, target.key),
            );
          }
        }
        return;
      }
      const mod = e.ctrlKey || e.metaKey;
      if (!mod) return;
      const key = e.key.toLowerCase();
      // Ctrl+=/- scale the reading text only; Ctrl+0 stays "plain paragraph",
      // so the zoom reset lives on Ctrl+Alt+0 (also in the status menu).
      if (key === "=" || key === "+") {
        e.preventDefault();
        adjustEditorZoom(EDITOR_ZOOM_STEP);
        return;
      }
      if (key === "-" || key === "_") {
        e.preventDefault();
        adjustEditorZoom(-EDITOR_ZOOM_STEP);
        return;
      }
      if (e.altKey && key === "0") {
        e.preventDefault();
        resetEditorZoom();
        return;
      }
      if (key === "s" && e.shiftKey) {
        e.preventDefault();
        const current = activeSessionRef.current;
        if (current) void saveAsSession(current);
      } else if (key === "s") {
        e.preventDefault();
        const current = activeSessionRef.current;
        if (!current) return;
        if (!current.path) {
          void saveAsSession(current);
        } else {
          void flushActiveSave().then(() => showToast("已保存"));
        }
      } else if (key === "o" && e.shiftKey) {
        e.preventDefault();
        void handleOpenFolderDialog();
      } else if (key === "o") {
        e.preventDefault();
        void handleOpenFileDialog();
      } else if (key === "n") {
        e.preventDefault();
        handleNewUntitled();
      } else if (key === "p") {
        e.preventDefault();
        if (folderRef.current) setSearchModal("files");
      } else if (key === "f" && e.shiftKey) {
        e.preventDefault();
        if (folderRef.current) setSearchModal("content");
      } else if (key === "w" && !e.shiftKey) {
        e.preventDefault();
        handleCloseTabRef.current(activeKeyRef.current);
      } else if (key === "tab") {
        e.preventDefault();
        cycleTab(e.shiftKey ? -1 : 1);
      } else if (key === "t" && e.shiftKey) {
        e.preventDefault();
        reopenClosedTab();
      } else if (key === "/") {
        if (activeSessionRef.current?.editorKind === "md") {
          e.preventDefault();
          setMarkdownSourceMode((v) => !v);
        }
      } else if (key === "\\") {
        e.preventDefault();
        setFocusMode((v) => !v);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    adjustEditorZoom,
    applyPaneLayout,
    cycleTab,
    flushActiveSave,
    focusMode,
    handleNewUntitled,
    handleOpenFileDialog,
    handleOpenFolderDialog,
    reopenClosedTab,
    resetEditorZoom,
    saveAsSession,
    showToast,
  ]);

  const handleContentChange = (key: string, nextContent: string) => {
    const current = tabsRef.current.find((t) => t.key === key);
    if (!current || current.content === nextContent) return;

    updateTab(key, (t) => ({
      ...t,
      content: nextContent,
      isDirty: true,
      saveState:
        t.saveState === "external_conflict" ? "external_conflict" : "dirty",
    }));

    if (!current.path) return;

    const pendingWal = walTimersRef.current.get(key);
    if (pendingWal !== undefined) window.clearTimeout(pendingWal);
    walTimersRef.current.set(
      key,
      window.setTimeout(() => {
        walTimersRef.current.delete(key);
        const latest = tabsRef.current.find((t) => t.key === key);
        if (latest && latest.path && latest.isDirty) {
          void ipc.writeCrashDraft({
            path: latest.path,
            content: latest.content,
            baseDiskSha256: latest.diskSha256,
          });
        }
      }, CRASH_WAL_DEBOUNCE_MS),
    );

    if (current.saveState !== "external_conflict") {
      const pendingSave = saveTimersRef.current.get(key);
      if (pendingSave !== undefined) window.clearTimeout(pendingSave);
      saveTimersRef.current.set(
        key,
        window.setTimeout(() => {
          saveTimersRef.current.delete(key);
          const latest = tabsRef.current.find((t) => t.key === key);
          if (latest && latest.isDirty && latest.saveState !== "external_conflict") {
            void persistPathSession(latest);
          }
        }, AUTO_SAVE_DEBOUNCE_MS),
      );
    }
  };

  /**
   * Close one or more tabs from one pane. A tab that is still present in the
   * other pane only leaves this pane; the last reference is persisted (dirty
   * named files), confirmed (dirty untitled buffers) and removed from tabs.
   * Pinned tabs are always skipped.
   */
  const performCloseTabs = async (paneId: PaneId, keys: string[]) => {
    if (keys.length === 0) return;
    let layout = paneLayoutRef.current;
    const removedKeys = new Set<string>();
    const closedList: DocumentSession[] = [];
    for (const key of keys) {
      if (!layout[paneId].keys.includes(key)) continue;
      const session = tabsRef.current.find((t) => t.key === key);
      if (session?.pinned) continue;
      const nextLayout = removeKeyFromPane(layout, paneId, key);
      const stillReferenced =
        nextLayout.left.keys.includes(key) ||
        nextLayout.right.keys.includes(key);
      if (!stillReferenced && session) {
        if (session.isDirty) {
          if (session.path && session.saveState !== "external_conflict") {
            await persistPathSession(session);
          } else if (!session.path) {
            const ok = window.confirm(
              `「${session.fileName}」尚未保存，关闭后将丢失内容。确定关闭吗？`,
            );
            if (!ok) continue;
          }
        }
        clearTabTimers(key);
        closedList.push(session);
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
    applyPaneLayout((layout) => selectPaneTab(layout, paneId, key));
  };

  const handleOpenInSplit = (key: string) => {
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

  const handleOutlineClick = (item: OutlineItem) => {
    if (!activeSession) return;
    if (activeSession.editorKind === "md" && !markdownSourceMode) {
      // Duplicate labels ("## Notes") are common; the n-th outline item with a
      // label must jump to the n-th heading with that label, not always the first.
      const occurrence = outlineOccurrence(
        outlineItems,
        outlineItems.indexOf(item),
      );
      setJumpToHeadingText({
        text: item.label,
        occurrence,
        seq: Date.now(),
      });
    } else if (item.line) {
      setJumpToLine({ line: item.line, seq: Date.now() });
    }
  };

  const handleEncodingChange = async (nextEncoding: FileEncoding) => {
    const current = activeSessionRef.current;
    if (!current) return;
    const updated: DocumentSession = {
      ...current,
      encoding: nextEncoding,
      isDirty: true,
    };
    updateTab(current.key, () => updated);
    if (updated.path) {
      await persistPathSession(updated, { forceOverwrite: true });
    }
    showToast(`已转换保存编码为 ${nextEncoding.toUpperCase()}`);
  };

  const handleEolChange = async (nextEol: FileEol) => {
    const current = activeSessionRef.current;
    if (!current) return;
    const updated: DocumentSession = {
      ...current,
      eol: nextEol,
      isDirty: true,
    };
    updateTab(current.key, () => updated);
    if (updated.path) {
      await persistPathSession(updated, { forceOverwrite: true });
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

  const handleRenamePath = async (relPath: string, newName: string) => {
    const currentFolder = folderRef.current;
    if (!currentFolder) return;
    const oldAbs = joinFolderPath(currentFolder.path, relPath);
    const parentRel = parentDirOf(relPath);
    const newRel = parentRel ? `${parentRel}/${newName}` : newName;
    const newAbs = joinFolderPath(currentFolder.path, newRel);
    await flushActiveSave();
    try {
      const finalPath = await ipc.renamePath(oldAbs, newAbs);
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
      void refreshRecents();
      void refreshPinnedFiles();
      showToast("已重命名");
    } catch (err) {
      showToast(`重命名失败：${(err as Error)?.message ?? err}`);
    }
  };

  const handleTrashPath = async (relPath: string) => {
    const currentFolder = folderRef.current;
    if (!currentFolder) return;
    const abs = joinFolderPath(currentFolder.path, relPath);
    const ok = window.confirm(
      `将「${baseNameOf(abs)}」移入系统回收站？Noteva 会先留存一份删除前快照。`,
    );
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
      showToast("已移入系统回收站（并留存删除前快照）");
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
    await flushActiveSave();
    let finalPath: string;
    try {
      finalPath = await ipc.movePathEntry(sourceAbs, destAbs);
    } catch (err) {
      showToast(`移动失败：${(err as Error)?.message ?? err}`);
      return;
    }
    applyMovedFilePath(sourceAbs, finalPath);
    await refreshFolder(currentFolder.path);
    void refreshRecents();
    void refreshPinnedFiles();
    const fileName = baseNameOf(finalPath);
    const destLabel = destRelDir
      ? destRelDir.split("/").pop() || destRelDir
      : "根目录";
    const originalParent = parentDirOf(sourceAbs);
    showToast(`已移动「${fileName}」到 ${destLabel}`, {
      label: "撤销",
      onClick: () => {
        void (async () => {
          await flushActiveSave();
          try {
            const restored = await ipc.movePathEntry(finalPath, originalParent);
            applyMovedFilePath(finalPath, restored);
            const activeFolder = folderRef.current;
            if (activeFolder) await refreshFolder(activeFolder.path);
            void refreshRecents();
            void refreshPinnedFiles();
            showToast(`已撤销移动「${fileName}」`);
          } catch (err) {
            showToast(`撤销移动失败：${(err as Error)?.message ?? err}`);
          }
        })();
      },
    });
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

  const renderPane = (paneId: PaneId) => {
    const pane = paneLayout[paneId];
    const paneTabs = selectPaneTabs(tabs, pane.keys);
    const paneActiveKey = pane.active ?? paneTabs[0]?.key ?? null;
    const paneSession = tabs.find((t) => t.key === paneActiveKey) ?? null;
    const isActivePane = paneLayout.activePane === paneId;
    const paneCrashDraft = paneSession?.path
      ? (crashDrafts.find((d) => d.path === paneSession.path) ?? null)
      : null;
    const hiddenByFocus = focusMode && !isActivePane;
    const focusPaneIfNeeded = () => {
      if (!isActivePane) {
        applyPaneLayout((layout) => focusPane(layout, paneId));
      }
    };

    return (
      <div
        key={paneId}
        className={`workspace-pane${splitOpen ? " split-pane" : ""}${
          isActivePane ? " is-active-pane" : ""
        }${hiddenByFocus ? " focus-hidden" : ""}`}
        data-pane={paneId}
        onMouseDownCapture={focusPaneIfNeeded}
        onFocusCapture={focusPaneIfNeeded}
      >
        {splitOpen && (
          <div className="pane-tab-bar">
            <TabBar
              tabs={paneTabs}
              activeKey={paneActiveKey}
              pane={paneId}
              forceStrip
              onSelectTab={(key) => handleSelectPaneTab(paneId, key)}
              onCloseTab={(key) => void handleCloseTab(key, paneId)}
              onTogglePin={handleTogglePin}
              onOpenInSplit={handleOpenInSplit}
              onCloseOthers={(key) => void handleCloseOtherTabs(key, paneId)}
              onCloseRight={(key) => void handleCloseRightTabs(key, paneId)}
              onRevealTab={handleRevealTab}
              onCopyTabPath={handleCopyTabPath}
              onReorder={(source, target, placement) =>
                handleReorderTab(paneId, source, target, placement)
              }
            />
          </div>
        )}
        {paneSession ? (
          <EditorHost
            session={paneSession}
            paneId={paneId}
            isActivePane={isActivePane}
            initialScrollTop={
              scrollPositionsRef.current.get(
                scrollPositionKey(paneId, paneSession.key),
              ) ?? 0
            }
            onScrollTopChange={(scrollTop) =>
              handleScrollTopChange(paneId, paneSession.key, scrollTop)
            }
            markdownSourceMode={markdownSourceMode}
            typewriterMode={typewriterMode}
            paragraphFocus={paragraphFocus}
            immersiveFocus={focusMode && isActivePane}
            pendingCrashDraft={paneCrashDraft}
            jumpToLine={isActivePane ? jumpToLine : null}
            jumpToHeadingText={isActivePane ? jumpToHeadingText : null}
            onContentChange={(content) =>
              handleContentChange(paneSession.key, content)
            }
            onOpenLocalLink={(href) =>
              void handleOpenLocalLink(href, paneSession)
            }
            workspaceNotes={workspaceNotes}
            onOpenWikiLink={(target) => void handleOpenWikiLink(target)}
            pendingImageInsert={pendingImageInsert}
            onPendingImageConsumed={() => setPendingImageInsert(null)}
            onReloadFromDisk={() => void handleReloadFromDisk(paneSession)}
            onForceSaveOverwrite={() =>
              paneSession.path
                ? void persistPathSession(paneSession, {
                    forceOverwrite: true,
                  })
                : void saveAsSession(paneSession)
            }
            onRestoreCrashDraft={(draft) =>
              void handleRestoreCrashDraft(paneSession, draft)
            }
            onDiscardCrashDraft={(draft) => void handleDiscardCrashDraft(draft)}
          />
        ) : paneId === "left" ? (
          <div className="welcome-empty">
            <div className="welcome-mark">
              <LogoMark size={60} />
            </div>
            <h1>Noteva</h1>
            <p>
              像编辑器一样直接打开、编辑与保存任意文本文件。Markdown
              文档自动进入所见即所得预览，其余格式保持源码编辑。
            </p>
            <div className="welcome-actions">
              <button
                type="button"
                className="welcome-cta"
                onClick={handleNewUntitled}
              >
                <span>新建文档</span>
              </button>
              <button
                type="button"
                className="welcome-secondary"
                onClick={() => void handleOpenFileDialog()}
              >
                <span>打开文件…</span>
              </button>
              <button
                type="button"
                className="welcome-secondary"
                onClick={() => void handleOpenFolderDialog()}
              >
                <span>打开文件夹…</span>
              </button>
            </div>
            <span className="welcome-footnote">
              不选目录也能直接用 · 保存时才选择位置 · 默认零联网
            </span>
          </div>
        ) : (
          <div className="pane-empty">右侧窗格暂无文档</div>
        )}
      </div>
    );
  };

  return (
    <div className={`app-shell ${focusMode ? "focus-mode" : ""}`}>
      {sidebarOpen && !focusMode && (
        <>
          <Sidebar
            width={sidebarWidth}
            folder={folder}
            tree={tree}
            recentFiles={recentFiles}
            activePath={activeSession?.path ?? null}
            loading={folderLoading}
            onOpenFile={() => void handleOpenFileDialog()}
            onOpenFolder={() => void handleOpenFolderDialog()}
            onCloseFolder={handleCloseFolder}
            onRefreshFolder={() => {
              if (folder) void refreshFolder(folder.path);
            }}
            onSelectFile={(relPath, split) => {
              if (!folder) return;
              void openPath(
                joinFolderPath(folder.path, relPath),
                split ? { split: true } : undefined,
              );
            }}
            onOpenRecent={(path, split) =>
              void openPath(path, split ? { split: true } : undefined)
            }
            onRemoveRecent={(path) => void handleRemoveRecent(path)}
            onRenamePath={(relPath, newName) =>
              void handleRenamePath(relPath, newName)
            }
            onTrashPath={(relPath) => void handleTrashPath(relPath)}
            onCreateEntry={(parentRel, name, kind) =>
              void handleCreateEntry(parentRel, name, kind)
            }
            pinnedPaths={pinnedPaths}
            onTogglePinned={(absPath, pinned) =>
              void handleTogglePinned(absPath, pinned)
            }
            onMovePath={(relPath, destRelDir) =>
              void handleMovePath(relPath, destRelDir)
            }
            onCleanupUnusedAssets={() => void handleFindUnusedAssets()}
          />
          <PanelResizer
            edge="right"
            width={sidebarWidth}
            minWidth={PANEL_MIN.sidebar}
            maxWidth={PANEL_MAX.sidebar}
            onResize={setSidebarWidth}
            onResizeEnd={(value) => persistPanelWidth("sidebar", value)}
          />
        </>
      )}

      <main className="main-pane">
        {focusMode && (
          <button
            type="button"
            className={`focus-exit-btn ${focusExitVisible ? "visible" : ""}`}
            onMouseEnter={revealFocusExit}
            onMouseLeave={scheduleFocusExitHide}
            onClick={() => setFocusMode(false)}
            title="退出专注模式 (Esc)"
          >
            退出专注 · Esc
          </button>
        )}
        {!focusMode && (
        <header className="top-bar">
          <button
            type="button"
            className="icon-btn"
            onClick={() => {
              setFocusMode(false);
              setSidebarOpen((v) => !v);
            }}
            title={sidebarOpen ? "收起侧边栏" : "展开侧边栏"}
          >
            <PanelLeft size={16} />
          </button>

          {splitOpen ? (
            <div className="tab-bar-placeholder" />
          ) : (
            <TabBar
              tabs={leftTabs}
              activeKey={activeKey}
              pane="left"
              onSelectTab={(key) => handleSelectPaneTab("left", key)}
              onCloseTab={(key) => void handleCloseTab(key, "left")}
              onTogglePin={handleTogglePin}
              onOpenInSplit={handleOpenInSplit}
              onCloseOthers={(key) => void handleCloseOtherTabs(key, "left")}
              onCloseRight={(key) => void handleCloseRightTabs(key, "left")}
              onRevealTab={handleRevealTab}
              onCopyTabPath={handleCopyTabPath}
              onReorder={(source, target, placement) =>
                handleReorderTab("left", source, target, placement)
              }
            />
          )}

          <div className="top-bar-actions">
            <button
              type="button"
              className="icon-btn"
              title="新建文档 (Ctrl+N)"
              onClick={handleNewUntitled}
            >
              <FilePlus2 size={15} />
            </button>
            {folder && (
              <button
                type="button"
                className="icon-btn"
                title="文件速开与全文检索 (Ctrl+P)"
                onClick={() => setSearchModal("files")}
              >
                <Search size={15} />
              </button>
            )}
            <button
              type="button"
              className={`icon-btn ${rightPanel !== "none" ? "active" : ""}`}
              title="侧栏：大纲"
              onClick={() =>
                setRightPanel((prev) => (prev === "none" ? "outline" : "none"))
              }
            >
              <PanelRight size={15} />
            </button>
          </div>
        </header>
        )}

        <div className="stage-with-right">
          <section
            className={`workspace-stage${splitOpen ? " is-split" : ""}`}
            ref={stageRef}
          >
            {splitOpen ? (
              <div
                className="split-panes"
                style={{
                  gridTemplateColumns: `${paneLayout.ratio}fr 7px ${1 - paneLayout.ratio}fr`,
                }}
              >
                {renderPane("left")}
                <SplitDivider
                  ratio={paneLayout.ratio}
                  containerRef={stageRef}
                  onRatioChange={(ratio) =>
                    applyPaneLayout((layout) => setSplitRatio(layout, ratio))
                  }
                  onRatioCommit={(ratio) =>
                    applyPaneLayout((layout) => setSplitRatio(layout, ratio))
                  }
                />
                {renderPane("right")}
              </div>
            ) : (
              renderPane("left")
            )}
          </section>

          {rightPanel !== "none" && !focusMode && (
            <>
              <PanelResizer
                edge="left"
                width={rightWidth}
                minWidth={PANEL_MIN.right}
                maxWidth={PANEL_MAX.right}
                onResize={setRightWidth}
                onResizeEnd={(value) => persistPanelWidth("right", value)}
              />
              <aside
                className="right-drawer"
                style={{
                  width: rightWidth,
                  minWidth: rightWidth,
                  flex: "0 0 auto",
                }}
              >
                <div className="drawer-tabs" role="tablist">
                  {([{ id: "outline", label: "大纲" }] as Array<{
                    id: RightPanelTab;
                    label: string;
                  }>).map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={rightPanel === tab.id}
                      className={rightPanel === tab.id ? "active" : ""}
                      onClick={() => setRightPanel(tab.id)}
                    >
                      {tab.label}
                    </button>
                  ))}
                  <button
                    type="button"
                    className="icon-btn tiny drawer-close"
                    title="收起侧栏"
                    onClick={() => setRightPanel("none")}
                  >
                    <X size={14} />
                  </button>
                </div>

                {rightPanel === "outline" &&
                  (activeSession ? (
                    <OutlinePanel
                      fileType={activeSession.extension || "txt"}
                      items={outlineItems}
                      onSelectItem={handleOutlineClick}
                    />
                  ) : (
                    <div className="right-panel-body">
                      <div className="panel-empty">请先打开一篇文档以查看大纲</div>
                    </div>
                  ))}
              </aside>
            </>
          )}
        </div>

        {!focusMode && (
        <StatusBar
          session={activeSession}
          markdownSourceMode={markdownSourceMode}
          theme={theme}
          focusMode={focusMode}
          paragraphFocus={paragraphFocus}
          typewriterMode={typewriterMode}
          pageWidth={pageWidth}
          editorZoom={editorZoom}
          toast={toast}
          toastAction={toastAction}
          rootLabel={activeLocationLabel}
          checkingUpdates={checkingUpdates}
          autoCheckUpdates={autoCheckUpdates}
          availableUpdateVersion={updateInfo?.version ?? null}
          onToggleMarkdownSourceMode={() => setMarkdownSourceMode((v) => !v)}
          onSaveAs={() => {
            const current = activeSessionRef.current;
            if (current) void saveAsSession(current);
          }}
          onCycleEncoding={(next) => void handleEncodingChange(next)}
          onToggleEol={(next) => void handleEolChange(next)}
          onCycleTheme={() =>
            setTheme(
              (prev) =>
                THEME_CYCLE[(THEME_CYCLE.indexOf(prev) + 1) % THEME_CYCLE.length],
            )
          }
          onToggleFocusMode={() => setFocusMode((v) => !v)}
          onToggleParagraphFocus={() => setParagraphFocus((v) => !v)}
          onToggleTypewriterMode={() => setTypewriterMode((v) => !v)}
          onCyclePageWidth={cyclePageWidth}
          onResetEditorZoom={resetEditorZoom}
          onOpenShortcuts={() => setShortcutsOpen(true)}
          onCopyRichText={() => {
            const current = activeSession;
            if (!current) return;
            void import("./core/exportUtils")
              .then(({ copyAsRichText }) => copyAsRichText(current))
              .then(() => showToast("已复制为富文本"))
              .catch(() => showToast("复制失败，请重试"));
          }}
          onExportHtml={() => {
            const current = activeSession;
            if (!current) return;
            void import("./core/exportUtils")
              .then(async ({ exportStandaloneHtml }) => {
                await exportStandaloneHtml(current, (docPath, relPath) =>
                  ipc.readImageDataUrl(docPath, relPath),
                );
                showToast("已导出 HTML");
              })
              .catch((err) =>
                showToast(`导出失败：${(err as Error)?.message ?? err}`),
              );
          }}
          onPrint={() =>
            void import("./core/exportUtils").then(({ printDocumentAsPdf }) =>
              printDocumentAsPdf(),
            )
          }
          onRevealInExplorer={() => void handleRevealInExplorer()}
          onCopyFilePath={() => void handleCopyFilePath()}
          onCheckUpdates={() => void checkUpdates(true)}
          onToggleAutoCheckUpdates={handleToggleAutoCheckUpdates}
          onOpenUpdate={() => setUpdateOpen(true)}
        />
        )}
      </main>

      {dragActive && (
        <div className="drop-overlay">
          <div className="drop-overlay-box">松开以打开文件或文件夹</div>
        </div>
      )}

      {searchModal !== "closed" && (
        <SearchModal
          mode={searchModal}
          folder={folder}
          tree={tree}
          onClose={() => setSearchModal("closed")}
          onSwitchMode={(m) => setSearchModal(m)}
          onSelectFile={(relPath, line) => {
            if (!folder) return;
            void openPath(joinFolderPath(folder.path, relPath), {
              jumpLine: line,
            });
          }}
        />
      )}

      {shortcutsOpen && (
        <ShortcutsModal onClose={() => setShortcutsOpen(false)} />
      )}

      {unusedScan && (
        <CleanupUnusedModal
          folderName={unusedScan.folderName}
          assets={unusedScan.assets}
          busy={unusedTrashing}
          onClose={() => {
            if (!unusedTrashing) setUnusedScan(null);
          }}
          onConfirm={(relPaths) => void handleTrashUnusedAssets(relPaths)}
        />
      )}

      {updateOpen && updateInfo && (
        <UpdateModal
          info={updateInfo}
          phase={updatePhase}
          progress={updateProgress}
          error={updateError}
          onClose={handleCloseUpdate}
          onInstall={() => void handleInstallUpdate()}
        />
      )}
    </div>
  );
}