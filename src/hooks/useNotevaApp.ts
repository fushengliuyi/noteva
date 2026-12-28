import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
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
  cancelFirstHideHintDialog,
  showFirstHideHintDialog,
} from "../components/TrayHintDialog";
import type {
  TemplateCreateOutcome,
  TemplateCreateRequest,
} from "../components/TemplatePickerModal";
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
  DRAG_IMPORT_COPY,
  buildDragImportConfirm,
  buildDragImportToast,
  dedupeDropPaths,
  dragImportErrorMessage,
  prefersReducedMotion,
  resolveExternalDropTarget,
  type DragImportJobState,
  type ExternalDragState,
  type ExternalDropTarget,
} from "../core/dragImport";
import {
  FOLDER_ZIP_COPY,
  buildFolderZipToast,
  defaultZipFileName,
  folderZipErrorMessage,
  resolveFolderZipProgress,
  type FolderZipJobState,
} from "../core/folderZipExport";
import { isPathInsideFolder } from "../core/importWizard";
import {
  isSameDocumentAnchorLink,
  normalizeAnchorTarget,
} from "../core/headingAnchor";
import { clearJumpRequestBySeq } from "../core/jumpRequest";
import {
  canGoBack as historyCanGoBack,
  canGoForward as historyCanGoForward,
  createNavigationHistory,
  currentNavigationEntry,
  pushNavigationEntry,
  remapNavigationHistory,
  stepBack,
  stepForward,
  updateCurrentScroll,
  type NavigationEntry,
  type NavigationEntryRemap,
  type NavigationHistory,
  type NavigationTarget,
} from "../core/navigationHistory";
import {
  defaultSidebarSortPrefs,
  type FolderSortOverride,
  type SidebarSortMode,
  type SidebarSortPrefs,
} from "../core/fileTreeSort";
import {
  SidebarSortPrefsStore,
  type SidebarSortPrefsIo,
} from "../core/sidebarSortPrefsStore";
import {
  absDirOf,
  createOverviewSession,
  defaultFolderOverviewPrefs,
  isSafeRelDir,
  normalizeRelDir,
  overviewTabKey,
  overviewTabTitle,
  overviewTabsAffectedByPath,
  resolveOverviewRestoreTarget,
  resolveOverviewTargetAfterMove,
} from "../core/folderOverview";
import { FolderOverviewPrefsStore } from "../core/folderOverviewPrefsStore";
import {
  DEFAULT_EDITOR_PREFS,
  type EditorPrefs,
} from "../core/editorPrefs";
import { EditorPrefsStore } from "../core/editorPrefsStore";
import {
  completeMarkdownExport,
  markdownExportErrorText,
  markdownExportFileName,
  type MarkdownExportScope,
} from "../core/markdownExport";
import {
  addRootToList,
  baseNameOfPath,
  findRootForPath,
  migrateSessionSnapshot,
  removeRootFromList,
  resolveActiveRootKey,
  rootKeyOf,
  setRootCollapsed as setRootCollapsedInList,
  setRootPinned as setRootPinnedInList,
} from "../core/folderRoots";
import { resolveWikiNote } from "../core/wikiLinks";
import {
  applyRelocatedFilesToTabs,
  findOpenTabForRelocatedFile,
  reverseAssetMoves,
} from "../core/relocation";
import { formatFileActionError } from "../core/symlinkPresentation";
import {
  formatTraySettingsError,
  newTrayDocumentDecision,
  shouldShowFirstHint,
} from "../core/tray";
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
  FolderOverviewPrefs,
  OverviewSort,
  OverviewSortKey,
  PageWidthMode,
  RelocatedFile,
  SearchScope,
  SessionSnapshot,
} from "../types/document";
import type {
  AuthorizedPath,
  FileNode,
  FolderRoot,
  RecentFile,
  RootTreeState,
  UnusedAsset,
  WorkspaceNote,
} from "../types/workspace";
import type {
  CloseAction,
  MarkdownExportLocation,
  TrashRetentionDays,
  TraySettingsPatch,
  TraySettingsView,
} from "../ipc/commands";
import { trashErrorMessage } from "../core/trashUtils";
import { templateCreateErrorText } from "../core/template";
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
  createUntitledSession,
  loadDocInfoRow,
  loadEditorZoom,
  loadImagePlacement,
  loadPageWidth,
  loadPanelWidth,
  nextImagePlacement,
  normalizePath,
  saveDocInfoRow,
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
import { useKeybindings } from "./useKeybindings";

/** Trailing debounce for refreshing the open outline while typing. */
const OUTLINE_REFRESH_MS = 50;

/** Canonical stored form of an anchor target: `#`-prefixed decoded fragment. */
function anchorHrefFor(href: string): string | null {
  const normalized = normalizeAnchorTarget(href);
  return normalized === null ? null : `#${normalized}`;
}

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

export interface CommentsPathChange {
  oldAbs: string;
  newAbs: string | null;
}

export interface UseNotevaAppOptions {
  /** Let the comments cache follow successful rename / move / trash IPC. */
  onCommentsPathChangedRef?: MutableRefObject<
    ((change: CommentsPathChange) => void) | null
  >;
  /** Open the recycle-bin modal from the delete toast action. */
  onOpenTrash?: () => void;
  /** Let an open recycle-bin modal refresh after a sidebar deletion. */
  onTrashChanged?: () => void;
  /** Live tray preferences (synced ref) for first-hide hint decisions. */
  traySettingsRef?: MutableRefObject<TraySettingsView>;
  /** Persists tray preferences; best-effort for the first-hide hint flag. */
  setTraySettings?: (patch: TraySettingsPatch) => Promise<boolean>;
}

function findTreeNodeByRelPath(
  nodes: FileNode[],
  relPath: string,
): FileNode | null {
  for (const node of nodes) {
    if (node.relPath.replace(/\\/g, "/") === relPath) return node;
    if (node.children) {
      const found = findTreeNodeByRelPath(node.children, relPath);
      if (found) return found;
    }
  }
  return null;
}

function relativePathUnderFolder(
  rootPath: string,
  targetPath: string,
): string | null {
  const root = rootPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const target = targetPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const rootLower = root.toLowerCase();
  const targetLower = target.toLowerCase();
  if (targetLower === rootLower) return "";
  if (!targetLower.startsWith(`${rootLower}/`)) return null;
  return target.slice(root.length + 1);
}

const IDLE_EXTERNAL_DRAG: ExternalDragState = {
  active: false,
  target: null,
  pointer: null,
};

function sameExternalDropTarget(
  a: ExternalDropTarget | null,
  b: ExternalDropTarget | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.kind !== b.kind) return false;
  if (a.kind === "root" || b.kind === "root") return true;
  if (a.kind === "dir" && b.kind === "dir") return a.relPath === b.relPath;
  if (a.kind === "gap" && b.kind === "gap") {
    return (
      a.relPath === b.relPath &&
      a.position === b.position &&
      a.destRelDir === b.destRelDir
    );
  }
  return false;
}

function countTreeFiles(node: FileNode): number {
  if (!node.isDir) return 1;
  let total = 0;
  for (const child of node.children ?? []) total += countTreeFiles(child);
  return total;
}

export function useNotevaApp(options?: UseNotevaAppOptions) {
  const onCommentsPathChangedRef = options?.onCommentsPathChangedRef;
  const onOpenTrash = options?.onOpenTrash;
  const onTrashChanged = options?.onTrashChanged;
  const traySettingsRef = options?.traySettingsRef;
  const setTraySettings = options?.setTraySettings;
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
  const [docInfoRow, setDocInfoRowState] = useState(loadDocInfoRow);
  const setDocInfoRow = useCallback((updater: boolean | ((value: boolean) => boolean)) => {
    setDocInfoRowState((prev) => {
      const next = typeof updater === "function" ? updater(prev) : updater;
      saveDocInfoRow(next);
      return next;
    });
  }, []);
  const [pageWidth, setPageWidth] = useState<PageWidthMode>(loadPageWidth);
  const [editorZoom, setEditorZoom] = useState<number>(loadEditorZoom);
  const [imagePlacement, setImagePlacementState] =
    useState<ImagePlacement>(loadImagePlacement);

  // Multi-root workspace (#59): `roots` is the persisted root list (array
  // order = open order); `rootTrees` holds runtime trees keyed by rootKeyOf.
  const [roots, setRoots] = useState<FolderRoot[]>([]);
  const [rootTrees, setRootTrees] = useState<Record<string, RootTreeState>>({});
  const [searchScope, setSearchScopeState] = useState<SearchScope>("active");
  // Most recently interacted root; memory-only (not persisted).
  const [lastInteractedRootKey, setLastInteractedRootKey] = useState<string | null>(
    null,
  );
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
  const [folderOverviewPrefs, setFolderOverviewPrefs] =
    useState<FolderOverviewPrefs>(defaultFolderOverviewPrefs);
  const folderOverviewPrefsRef = useRef<FolderOverviewPrefs>(
    folderOverviewPrefs,
  );
  const [editorPrefs, setEditorPrefs] =
    useState<EditorPrefs>(DEFAULT_EDITOR_PREFS);
  const editorPrefsRef = useRef<EditorPrefs>(editorPrefs);
  const [overviewRevision, setOverviewRevision] = useState(0);
  const bumpOverviewRevision = useCallback(() => {
    setOverviewRevision((n) => n + 1);
  }, []);
  const expandSeqRef = useRef(0);
  const [trashRetentionDays, setTrashRetentionDays] =
    useState<TrashRetentionDays>(30);
  const [unusedScan, setUnusedScan] = useState<{
    folderPath: string;
    folderName: string;
    assets: UnusedAsset[];
  } | null>(null);
  const [unusedTrashing, setUnusedTrashing] = useState(false);
  const [externalDrag, setExternalDrag] = useState<ExternalDragState>({
    active: false,
    target: null,
    pointer: null,
  });
  const dragActive = externalDrag.active;
  const [dropRipple, setDropRipple] = useState<{
    id: number;
    x: number;
    y: number;
  } | null>(null);
  const [dragImportJob, setDragImportJob] =
    useState<DragImportJobState | null>(null);
  const [folderZipJob, setFolderZipJob] = useState<FolderZipJobState | null>(
    null,
  );
  const [folderZipBusy, setFolderZipBusy] = useState(false);
  const [expandDirRequest, setExpandDirRequest] = useState<{
    folderPath: string;
    relPath: string;
    seq: number;
  } | null>(null);


  const [jumpToLine, setJumpToLine] = useState<{
    line: number;
    seq: number;
    keyword?: string;
    paneId: PaneId;
    tabKey: string;
  } | null>(null);
  const [selectedText, setSelectedText] = useState("");
  const [activeOutlineIndex, setActiveOutlineIndex] = useState(-1);
  const [jumpToHeadingText, setJumpToHeadingText] = useState<{
    text: string;
    occurrence: number;
    seq: number;
    paneId: PaneId;
    tabKey: string;
  } | null>(null);
  /** Same-document `[text](#标题)` anchor jump request for the active editor. */
  const [jumpToAnchor, setJumpToAnchor] = useState<{
    href: string;
    seq: number;
    paneId: PaneId;
    tabKey: string;
  } | null>(null);
  /** Navigation replay: restore reading scrollTop in an already open tab. */
  const [restoreScroll, setRestoreScroll] = useState<{
    top: number;
    seq: number;
    paneId: PaneId;
    tabKey: string;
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

  // Keep the sidebar tree expanded to the active overview directory.
  useEffect(() => {
    if (activeSession?.kind !== "overview" || !activeSession.overview) return;
    expandSeqRef.current += 1;
    setExpandDirRequest({
      folderPath: activeSession.overview.rootPath,
      relPath: activeSession.overview.relDir,
      seq: expandSeqRef.current,
    });
  }, [
    activeSession?.key,
    activeSession?.kind,
    activeSession?.overview?.rootPath,
    activeSession?.overview?.relDir,
  ]);
  const leftTabs = useMemo(
    () => selectPaneTabs(tabs, paneLayout.left.keys),
    [tabs, paneLayout.left.keys],
  );

  /** Active root: active tab's owning root -> last interacted -> first shown. */
  const activeRootKey = useMemo(() => {
    const overviewTarget =
      activeSession?.kind === "overview" ? activeSession.overview : undefined;
    const activePath = overviewTarget
      ? absDirOf(overviewTarget.rootPath, overviewTarget.relDir)
      : (activeSession?.path ?? null);
    return resolveActiveRootKey(roots, activePath, lastInteractedRootKey);
  }, [
    roots,
    activeSession?.path,
    activeSession?.kind,
    activeSession?.overview,
    lastInteractedRootKey,
  ]);
  const activeRoot = useMemo(
    () => roots.find((root) => rootKeyOf(root.path) === activeRootKey) ?? null,
    [roots, activeRootKey],
  );

  /** Markdown notes in every open root for [[wiki-link]] completion. */
  const workspaceNotes = useMemo<WorkspaceNote[]>(() => {
    if (roots.length === 0) return [];
    const notes: WorkspaceNote[] = [];
    const seen = new Set<string>();
    for (const root of roots) {
      const state = rootTrees[rootKeyOf(root.path)];
      if (!state) continue;
      const base = root.path.replace(/[\\/]+$/, "");
      const walk = (nodes: FileNode[]) => {
        for (const node of nodes) {
          if (node.isDir) {
            if (node.children) walk(node.children);
          } else if (isMarkdownPath(node.name)) {
            const absolutePath = `${base}/${node.relPath}`;
            if (seen.has(absolutePath.toLowerCase())) continue;
            seen.add(absolutePath.toLowerCase());
            notes.push({
              relPath: node.relPath,
              fileName: node.name,
              title: node.name.replace(/\.(md|markdown)$/i, ""),
              absolutePath,
            });
          }
        }
      };
      walk(state.tree);
    }
    notes.sort((a, b) =>
      a.relPath.localeCompare(b.relPath, "zh-Hans-CN", {
        numeric: true,
        sensitivity: "base",
      }),
    );
    return notes;
  }, [roots, rootTrees]);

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
  const rootsRef = useRef<FolderRoot[]>(roots);
  rootsRef.current = roots;
  const rootTreesRef = useRef<Record<string, RootTreeState>>(rootTrees);
  rootTreesRef.current = rootTrees;
  const searchScopeRef = useRef<SearchScope>(searchScope);
  searchScopeRef.current = searchScope;
  const lastInteractedRootKeyRef = useRef<string | null>(lastInteractedRootKey);
  lastInteractedRootKeyRef.current = lastInteractedRootKey;
  const workspaceNotesRef = useRef<WorkspaceNote[]>(workspaceNotes);
  workspaceNotesRef.current = workspaceNotes;
  const stageRef = useRef<HTMLDivElement | null>(null);
  // Per-document scroll memory keyed by pane + tab key, so the same document
  // open in both panes keeps two independent reading positions. Persisted in
  // the Hot Exit snapshot (AppData only).
  const scrollPositionsRef = useRef<Map<string, number>>(new Map());
  const scrollPersistTimerRef = useRef<number | null>(null);
  // Per-pane back/forward navigation history. Memory-only: never persisted in
  // the Hot Exit snapshot or touched by Rust.
  const navHistoriesRef = useRef<Record<PaneId, NavigationHistory>>({
    left: createNavigationHistory(),
    right: createNavigationHistory(),
  });
  const [navHistories, setNavHistories] = useState<
    Record<PaneId, NavigationHistory>
  >(() => navHistoriesRef.current);
  /** Sequence of an anchor jump replayed from history (suppresses re-push). */
  const replayAnchorSeqRef = useRef<number | null>(null);
  const jumpSeqRef = useRef(0);

  /** Drop every pending editor jump/restore request. */
  const clearJumpStates = useCallback(() => {
    setJumpToLine(null);
    setJumpToHeadingText(null);
    setJumpToAnchor(null);
    setRestoreScroll(null);
  }, []);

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
      // Focus/split/tab layout changes invalidate pending editor requests;
      // callers that replay a jump set their new request right after this.
      clearJumpStates();
      setPaneLayout(next);
      // Closing the split pane collapses it: the right pane's history is
      // discarded with the pane, never inherited by the left pane.
      if (next.right.keys.length === 0 && current.right.keys.length > 0) {
        const cleared = {
          ...navHistoriesRef.current,
          right: createNavigationHistory(),
        };
        navHistoriesRef.current = cleared;
        setNavHistories(cleared);
      }
    },
    [clearJumpStates],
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
  const focusModeRef = useRef(focusMode);
  focusModeRef.current = focusMode;
  const dragImportJobRef = useRef<DragImportJobState | null>(null);
  const dragImportBusyRef = useRef(false);
  const folderZipJobRef = useRef<FolderZipJobState | null>(null);
  const folderZipBusyRef = useRef(false);
  const dropRippleIdRef = useRef(0);
  const dropRippleTimerRef = useRef<number | null>(null);
  // Hot Exit: the session snapshot must not be written before the previous
  // one has been read and restored, or startup would erase it.
  const sessionReadyRef = useRef(false);
  // Most recently closed buffers, for Ctrl+Shift+T (Sublime-style).
  const closedTabsRef = useRef<DocumentSession[]>([]);
  // handleCloseTab is defined below the keyboard effect; the effect calls it
  // through this ref so a stale closure can never bind to an old tab list.
  const handleCloseTabRef = useRef<(key: string | null) => void>(() => {});
  // Tray close/quit coordination: one close flow per window at a time, and
  // quit requests wait for an in-flight close before re-running preparation.
  const closeInFlightRef = useRef(false);
  const closeFlowPromiseRef = useRef<Promise<void> | null>(null);
  const quitInFlightRef = useRef(false);
  const quitFlowGenRef = useRef(0);
  const lastTrayNewRef = useRef(0);
  const handleNewUntitledRef = useRef<() => void>(() => {});
  const closeListenerRegisteredRef = useRef(false);
  const closeFlowReadySentRef = useRef(false);
  const setTraySettingsRef = useRef(setTraySettings);
  setTraySettingsRef.current = setTraySettings;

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

  // Tell the backend the close listener is live and the restored session is
  // ready, so Rust stops using its startup fallback for window close.
  const maybeSendCloseFlowReady = useCallback(() => {
    if (
      closeListenerRegisteredRef.current &&
      sessionReadyRef.current &&
      !closeFlowReadySentRef.current
    ) {
      closeFlowReadySentRef.current = true;
      void ipc.closeFlowReady().catch(() => {});
    }
  }, []);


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
    roots,
    searchScope,
    sidebarOpen,
    sessionReadyRef,
    tabsRef,
    paneLayoutRef,
    activeKeyRef,
    rootsRef,
    searchScopeRef,
    sidebarOpenRef,
    scrollPositionsRef,
    scrollPersistTimerRef,
  });

  /** Commit the root list synchronously to rootsRef, then re-render. */
  const commitRoots = useCallback((next: FolderRoot[]) => {
    rootsRef.current = next;
    setRoots(next);
    setOverviewRevision((n) => n + 1);
  }, []);

  const updateLastInteractedRoot = useCallback((rootKey: string) => {
    lastInteractedRootKeyRef.current = rootKey;
    setLastInteractedRootKey(rootKey);
  }, []);

  const handleSetActiveRoot = useCallback(
    (rootKey: string) => {
      if (!rootsRef.current.some((root) => rootKeyOf(root.path) === rootKey)) {
        return;
      }
      updateLastInteractedRoot(rootKey);
    },
    [updateLastInteractedRoot],
  );

  const handleSearchScopeChange = useCallback(
    (scope: SearchScope) => {
      searchScopeRef.current = scope;
      setSearchScopeState(scope);
      void persistSessionNow();
    },
    [persistSessionNow],
  );

  /** Root that currently drives active-root consumers (A-3). */
  const getActiveRoot = useCallback((): FolderRoot | null => {
    const current = activeSessionRef.current;
    const overviewTarget =
      current?.kind === "overview" ? current.overview : undefined;
    const activePath = overviewTarget
      ? absDirOf(overviewTarget.rootPath, overviewTarget.relDir)
      : (current?.path ?? null);
    const key = resolveActiveRootKey(
      rootsRef.current,
      activePath,
      lastInteractedRootKeyRef.current,
    );
    return rootsRef.current.find((root) => rootKeyOf(root.path) === key) ?? null;
  }, []);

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

  // Saving a document changes its mtime/size, so open overview pages must
  // refresh their summaries and word counts without a manual reload.
  const lastSeenSavedAtRef = useRef<Map<string, number | null>>(new Map());
  useEffect(() => {
    const next = new Map<string, number | null>();
    let savedChanged = false;
    for (const tab of tabs) {
      if (tab.kind === "overview" || !tab.path) continue;
      const at = tab.lastSavedAt ?? null;
      next.set(tab.key, at);
      const prev = lastSeenSavedAtRef.current.get(tab.key);
      if (at !== null && (prev === undefined || prev !== at)) {
        savedChanged = true;
      }
    }
    lastSeenSavedAtRef.current = next;
    if (savedChanged) setOverviewRevision((n) => n + 1);
  }, [tabs]);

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
    sidebarSortPrefsRef.current = next;
    setSidebarSortPrefs(next);
  }, []);

  // One serialized store owns optimistic writes, readback ordering, rollback
  // and the confirmed persisted baseline for all sort preference mutations.
  const sortPrefsStoreRef = useRef<SidebarSortPrefsStore | null>(null);
  if (!sortPrefsStoreRef.current) {
    const sortPrefsIo: SidebarSortPrefsIo = {
      getPrefs: () => ipc.getSidebarSortPrefs(),
      setGlobalMode: (mode) => ipc.setSidebarSortMode(mode),
      setFolderOverride: (folderPath, mode) =>
        ipc.setFolderSortOverride(folderPath, mode),
      setManualOrder: (parentPath, names) =>
        ipc.setManualSortOrder(parentPath, names),
    };
    sortPrefsStoreRef.current = new SidebarSortPrefsStore({
      initialPrefs: sidebarSortPrefsRef.current,
      io: sortPrefsIo,
      onChange: applySidebarSortPrefs,
      onError: showToast,
    });
  }

  const refreshSidebarSortPrefs = useCallback(async () => {
    await sortPrefsStoreRef.current?.refresh();
  }, []);

  const applyFolderOverviewPrefs = useCallback((next: FolderOverviewPrefs) => {
    folderOverviewPrefsRef.current = next;
    setFolderOverviewPrefs(next);
  }, []);

  const folderOverviewStoreRef = useRef<FolderOverviewPrefsStore | null>(null);
  if (!folderOverviewStoreRef.current) {
    folderOverviewStoreRef.current = new FolderOverviewPrefsStore({
      initialPrefs: folderOverviewPrefsRef.current,
      io: {
        getPrefs: () => ipc.getFolderOverviewPrefs(),
        setPrefs: (prefs) => ipc.setFolderOverviewPrefs(prefs),
      },
      onChange: applyFolderOverviewPrefs,
    });
  }

  const applyEditorPrefs = useCallback((next: EditorPrefs) => {
    editorPrefsRef.current = next;
    setEditorPrefs(next);
  }, []);

  const editorPrefsStoreRef = useRef<EditorPrefsStore | null>(null);
  if (!editorPrefsStoreRef.current) {
    editorPrefsStoreRef.current = new EditorPrefsStore({
      initialPrefs: editorPrefsRef.current,
      io: {
        getPrefs: () => ipc.getEditorPrefs(),
        setPrefs: (prefs) => ipc.setEditorPrefs(prefs),
      },
      onChange: applyEditorPrefs,
    });
  }
  const editorPrefsStore = editorPrefsStoreRef.current;

  const handleUpdateEditorPrefs = useCallback(
    (patch: Partial<Omit<EditorPrefs, "version">>) => {
      void editorPrefsStoreRef.current?.update(patch);
    },
    [],
  );

  const handleResetEditorPrefs = useCallback(() => {
    void editorPrefsStoreRef.current?.resetDefaults();
  }, []);

  const refreshEditorPrefs = useCallback(async () => {
    await editorPrefsStoreRef.current?.refresh();
  }, []);

  const toggleVimMode = useCallback(() => {
    const next = !editorPrefsRef.current.vimMode;
    void editorPrefsStoreRef.current?.update({ vimMode: next });
    showToast(next ? "Vim 模式已开启" : "Vim 模式已关闭", null, {
      type: "info",
      duration: 1500,
    });
  }, [showToast]);

  const handleSetFolderOverviewViewMode = useCallback(
    async (mode: FolderOverviewPrefs["viewMode"]) => {
      await folderOverviewStoreRef.current?.setViewMode(mode);
    },
    [],
  );
  const handleSetFolderOverviewSort = useCallback(
    async (absDirKey: string, sort: OverviewSort) => {
      await folderOverviewStoreRef.current?.setSort(absDirKey, sort);
    },
    [],
  );
  const handleToggleFolderOverviewSort = useCallback(
    async (absDirKey: string, clickedKey: OverviewSortKey) => {
      await folderOverviewStoreRef.current?.toggleSort(absDirKey, clickedKey);
    },
    [],
  );

  const handleSetGlobalSortMode = useCallback(
    async (mode: SidebarSortMode) => {
      await sortPrefsStoreRef.current?.setGlobalSortMode(mode);
    },
    [],
  );

  const handleSetFolderSortOverride = useCallback(
    async (folderPath: string, mode: FolderSortOverride | null) => {
      await sortPrefsStoreRef.current?.setFolderSortOverride(folderPath, mode);
    },
    [],
  );

  const handleSetManualSortOrder = useCallback(
    async (parentPath: string, names: string[]) => {
      await sortPrefsStoreRef.current?.setManualSortOrder(parentPath, names);
    },
    [],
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

  // Last successfully scanned tree per root key (for expand-after-import).
  const lastRootScansRef = useRef<Record<string, FileNode[]>>({});

  /**
   * Re-scan one root and commit its tree state. Failure keeps the previous
   * tree and records the error for display inside the root group (B-05).
   */
  const scanRoot = useCallback(async (rootKey: string, rootPath: string) => {
    try {
      const nodes = await ipc.scanFolder(rootPath);
      lastRootScansRef.current[rootKey] = nodes;
      setRootTrees((prev) => ({
        ...prev,
        [rootKey]: { tree: nodes, loading: false, error: null },
      }));
      bumpOverviewRevision();
      return nodes;
    } catch (err) {
      const message = (err as Error)?.message ?? String(err);
      setRootTrees((prev) => ({
        ...prev,
        [rootKey]: {
          tree: prev[rootKey]?.tree ?? [],
          loading: false,
          error: message,
        },
      }));
      bumpOverviewRevision();
      return null;
    }
  }, [bumpOverviewRevision]);

  const refreshRoot = useCallback(
    async (rootKey: string): Promise<FileNode[] | null> => {
      const root = rootsRef.current.find(
        (item) => rootKeyOf(item.path) === rootKey,
      );
      if (!root) return null;
      return scanRoot(rootKey, root.path);
    },
    [scanRoot],
  );

  /** Path-based refresh adapter (external sync, quick note, modals). */
  const refreshFolder = useCallback(
    async (rootPath: string) => {
      const root = rootsRef.current.find(
        (item) => rootKeyOf(item.path) === rootKeyOf(rootPath),
      );
      if (!root) return;
      await refreshRoot(rootKeyOf(root.path));
    },
    [refreshRoot],
  );

  const setDragJobState = useCallback((next: DragImportJobState | null) => {
    dragImportJobRef.current = next;
    setDragImportJob(next);
  }, []);

  const cancelDragImport = useCallback(() => {
    const job = dragImportJobRef.current;
    if (!job || job.cancelRequested) return;
    setDragJobState({ ...job, cancelRequested: true });
    try {
      void ipc.cancelImport(job.jobId).catch(() => {});
    } catch {
      // Cancellation is best-effort; the job result still drives the UI.
    }
  }, [setDragJobState]);

  const setFolderZipJobState = useCallback((next: FolderZipJobState | null) => {
    folderZipJobRef.current = next;
    setFolderZipJob(next);
  }, []);

  const cancelFolderZipExport = useCallback(() => {
    const job = folderZipJobRef.current;
    if (!job || job.cancelRequested) return;
    setFolderZipJobState({ ...job, cancelRequested: true });
    try {
      void ipc.cancelExportZip(job.jobId).catch(() => {});
    } catch {
      // Cancellation is best-effort; the summary result still drives the UI.
    }
  }, [setFolderZipJobState]);

  const handleExportFolderZip = useCallback(async (rootKey: string | null) => {
    if (!ipc.isDesktopRuntime) {
      showToast(FOLDER_ZIP_COPY.desktopOnly, null, { type: "warning" });
      return;
    }
    const folderNow =
      rootsRef.current.find((root) => rootKeyOf(root.path) === rootKey) ?? null;
    if (!folderNow) {
      showToast(FOLDER_ZIP_COPY.needFolder, null, { type: "warning" });
      return;
    }
    if (folderZipBusyRef.current) {
      showToast(FOLDER_ZIP_COPY.busy, null, { type: "warning" });
      return;
    }
    folderZipBusyRef.current = true;
    setFolderZipBusy(true);
    let unlisten: (() => void) | null = null;
    try {
      const picked = await ipc.pickFolderZipLocation(
        defaultZipFileName(folderNow.name),
        folderNow.path,
      );
      if (!picked) return;
      const jobId = `zip-${crypto.randomUUID()}`;
      const zipName = baseNameOf(picked.path);
      unlisten = await ipc.onExportProgress((incoming) => {
        if (incoming.jobId !== jobId) return;
        const prev = folderZipJobRef.current;
        if (!prev || prev.jobId !== jobId) return;
        setFolderZipJobState(resolveFolderZipProgress(prev, incoming));
      });
      setFolderZipJobState({
        jobId,
        folderName: folderNow.name,
        phase: "scanning",
        processed: 0,
        total: 0,
        currentRelPath: null,
        cancelRequested: false,
      });
      const summary = await ipc.exportFolderZip({
        jobId,
        sourceDir: folderNow.path,
        targetPath: picked.path,
      });
      const toast = buildFolderZipToast(summary, folderNow.name, zipName);
      const canReveal = !summary.cancelled && summary.abortedReason === null;
      showToast(
        toast.message,
        canReveal
          ? {
              label: FOLDER_ZIP_COPY.revealAction,
              onClick: () => {
                void ipc.revealInFileManager(summary.targetPath).catch(() => {
                  showToast(FOLDER_ZIP_COPY.revealFailed, null, {
                    type: "warning",
                  });
                });
              },
            }
          : null,
        { type: toast.type, detail: toast.detail },
      );
    } catch (err) {
      showToast(folderZipErrorMessage(err), null, { type: "error" });
    } finally {
      try {
        unlisten?.();
      } catch {
        // Listener teardown must not mask the command result.
      }
      setFolderZipJobState(null);
      folderZipBusyRef.current = false;
      setFolderZipBusy(false);
    }
  }, [showToast, setFolderZipJobState]);

  const exportingFolder = folderZipJob !== null || folderZipBusy;

  const handleExternalImportDrop = useCallback(
    (
      target: ExternalDropTarget,
      paths: readonly string[],
      rootKeyHint?: string | null,
    ): void => {
      void (async () => {
        if (rootsRef.current.length === 0) return;
        if (dragImportBusyRef.current) {
          showToast(DRAG_IMPORT_COPY.busy, null, { type: "warning" });
          return;
        }
        if (document.querySelector(".confirm-backdrop, .modal-backdrop")) {
          showToast(DRAG_IMPORT_COPY.dialogOpen, null, { type: "warning" });
          return;
        }
        const entries = dedupeDropPaths(paths);
        if (entries.length === 0) return;

        let destRelDir = "";
        if (target.kind === "dir") destRelDir = target.relPath;
        else if (target.kind === "gap") destRelDir = target.destRelDir;
        // Resolve the drop's owning root: DOM hint -> unique root -> active root.
        const hinted = rootKeyHint
          ? rootsRef.current.find(
              (root) => rootKeyOf(root.path) === rootKeyHint,
            )
          : undefined;
        const folderNow =
          hinted ??
          (rootsRef.current.length === 1
            ? rootsRef.current[0]
            : getActiveRoot() ?? rootsRef.current[0]);
        const destAbs = joinFolderPath(folderNow.path, destRelDir);
        const destName =
          destRelDir === "" ? folderNow.name : baseNameOf(destRelDir);

        const prevFocus = document.activeElement as HTMLElement | null;
        let ok = false;
        try {
          ok = await confirmAction(buildDragImportConfirm(entries, destName));
        } finally {
          window.setTimeout(() => {
            const active = document.activeElement as HTMLElement | null;
            if (
              (active === document.body || active === null) &&
              prevFocus?.isConnected &&
              typeof prevFocus.focus === "function"
            ) {
              prevFocus.focus({ preventScroll: true });
            }
          }, 0);
        }
        if (!ok) return;

        dragImportBusyRef.current = true;
        let unlisten: (() => void) | null = null;
        try {
          const jobId = `drag-${crypto.randomUUID()}`;
          const sourcePaths = [...paths];
          unlisten = await ipc.onImportProgress((incoming) => {
            if (incoming.jobId !== jobId) return;
            const prev = dragImportJobRef.current;
            if (!prev || prev.jobId !== jobId) return;
            setDragJobState({
              ...prev,
              phase: incoming.phase,
              processed: incoming.processed,
              total: incoming.total,
              currentRelPath: incoming.currentRelPath,
            });
          });
          setDragJobState({
            jobId,
            destRelDir,
            destName,
            phase: "scanning",
            processed: 0,
            total: 0,
            currentRelPath: null,
            cancelRequested: false,
          });
          const summary = await ipc.importPathsIntoFolder({
            jobId,
            destDir: destAbs,
            sourcePaths,
          });
          const toast = buildDragImportToast(summary, destName);
          showToast(toast.message, null, {
            type: toast.type,
            detail: toast.detail,
          });
        } catch (err) {
          showToast(dragImportErrorMessage(err), null, { type: "error" });
        } finally {
          try {
            unlisten?.();
          } catch {
            // Listener teardown must not mask the command result.
          }
          setDragJobState(null);
          dragImportBusyRef.current = false;

          const owner = findRootForPath(rootsRef.current, destAbs) ?? folderNow;
          if (owner && isPathInsideFolder(owner.path, destAbs)) {
            const ownerKey = rootKeyOf(owner.path);
            const nodes = await refreshRoot(ownerKey);
            setUnusedScan(null);
            if (nodes && lastRootScansRef.current[ownerKey]) {
              const expandRel = relativePathUnderFolder(owner.path, destAbs);
              if (expandRel) {
                const node = findTreeNodeByRelPath(nodes, expandRel);
                if (node?.isDir) {
                  setExpandDirRequest((prev) => ({
                    folderPath: owner.path,
                    relPath: expandRel,
                    seq: (prev?.seq ?? 0) + 1,
                  }));
                }
              }
            }
          }
        }
      })();
    },
    [getActiveRoot, refreshRoot, setDragJobState, showToast],
  );

  const { recordDiskFingerprint } = useExternalSync({
    rootsRef,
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

  // ---- Navigation history (per pane, memory-only) -------------------------

  const setPaneHistory = useCallback(
    (paneId: PaneId, next: NavigationHistory) => {
      const prev = navHistoriesRef.current;
      if (prev[paneId] === next) return;
      const updated = { ...prev, [paneId]: next };
      navHistoriesRef.current = updated;
      setNavHistories(updated);
    },
    [],
  );

  /**
   * Rewrite both panes' histories when a tab's key/path changes (Save As,
   * rename, move) so replayed entries point at the new identity.
   */
  const remapNavHistories = useCallback(
    (
      remap: (
        tabKey: string,
        path: string | null,
      ) => NavigationEntryRemap | null,
    ) => {
      const prev = navHistoriesRef.current;
      const left = remapNavigationHistory(prev.left, remap);
      const right = remapNavigationHistory(prev.right, remap);
      if (left === prev.left && right === prev.right) return;
      const updated = { ...prev, left, right };
      navHistoriesRef.current = updated;
      setNavHistories(updated);
    },
    [],
  );

  const rememberedScrollTop = useCallback((paneId: PaneId, tabKey: string) => {
    return scrollPositionsRef.current.get(scrollPositionKey(paneId, tabKey)) ?? 0;
  }, []);

  /** Refresh the current entry's scrollTop from the live scroll memory. */
  const refreshHistoryScroll = useCallback(
    (paneId: PaneId, history: NavigationHistory) => {
      const current = currentNavigationEntry(history);
      if (!current) return history;
      const top = scrollPositionsRef.current.get(
        scrollPositionKey(paneId, current.tabKey),
      );
      if (top === undefined || top === current.scrollTop) return history;
      return updateCurrentScroll(history, top);
    },
    [],
  );

  const pushPaneHistory = useCallback(
    (paneId: PaneId, entry: NavigationEntry) => {
      // Before the session snapshot has been restored, openPath replay must
      // not pollute the history with startup tabs.
      if (!sessionReadyRef.current) return;
      const base = refreshHistoryScroll(
        paneId,
        navHistoriesRef.current[paneId],
      );
      setPaneHistory(paneId, pushNavigationEntry(base, entry));
    },
    [refreshHistoryScroll, setPaneHistory],
  );

  const nextJumpSeq = useCallback(() => {
    jumpSeqRef.current += 1;
    return jumpSeqRef.current;
  }, []);

  /** Clear whichever pending request matches a consumed sequence. */
  const handleJumpConsumed = useCallback((seq: number) => {
    setJumpToLine((prev) => clearJumpRequestBySeq(prev, seq));
    setJumpToHeadingText((prev) => clearJumpRequestBySeq(prev, seq));
    setJumpToAnchor((prev) => clearJumpRequestBySeq(prev, seq));
    setRestoreScroll((prev) => clearJumpRequestBySeq(prev, seq));
  }, []);

  /**
   * Select a tab inside one pane as an explicit user navigation: flushes
   * pending edits, clears stale jump states and records the target in that
   * pane's history when it differs from the pane's current tab.
   */
  const activatePaneTab = useCallback(
    (paneId: PaneId, key: string) => {
      flushPendingContent();
      clearJumpStates();
      const pane = paneLayoutRef.current[paneId];
      const activeTabKey = pane.active ?? pane.keys[0] ?? null;
      if (activeTabKey !== key) {
        const target = tabsRef.current.find((t) => t.key === key);
        if (target) {
          pushPaneHistory(paneId, {
            tabKey: target.key,
            path: target.path,
            scrollTop: rememberedScrollTop(paneId, target.key),
            target: null,
          });
        }
      }
      applyPaneLayout((prev) => selectPaneTab(prev, paneId, key));
    },
    [
      applyPaneLayout,
      clearJumpStates,
      flushPendingContent,
      pushPaneHistory,
      rememberedScrollTop,
    ],
  );

  /** Click on a TOC item: record the pre-jump position and the heading target. */
  const handleTocJump = useCallback(
    (heading: { text: string; occurrence: number }) => {
      const session = activeSessionRef.current;
      if (!session) return;
      const paneId = activePaneRef.current;
      pushPaneHistory(paneId, {
        tabKey: session.key,
        path: session.path,
        scrollTop: rememberedScrollTop(paneId, session.key),
        target: { heading: { text: heading.text, occurrence: heading.occurrence } },
      });
    },
    [pushPaneHistory, rememberedScrollTop],
  );

  /** Editor lifecycle reports whether an anchor jump resolved to a heading. */
  const handleAnchorOutcome = useCallback(
    (outcome: {
      href: string;
      seq: number;
      target: { text: string; occurrence: number } | null;
    }) => {
      setJumpToAnchor((prev) => clearJumpRequestBySeq(prev, outcome.seq));
      if (outcome.seq === replayAnchorSeqRef.current) {
        replayAnchorSeqRef.current = null;
        // History replay never pushes again and never toasts a missing target.
        return;
      }
      if (outcome.target) {
        const session = activeSessionRef.current;
        if (!session) return;
        const paneId = activePaneRef.current;
        pushPaneHistory(paneId, {
          tabKey: session.key,
          path: session.path,
          scrollTop: rememberedScrollTop(paneId, session.key),
          target: {
            anchorHref: anchorHrefFor(outcome.href),
          },
        });
        return;
      }
      showToast(
        `找不到标题：${normalizeAnchorTarget(outcome.href) ?? outcome.href}`,
      );
    },
    [pushPaneHistory, rememberedScrollTop, showToast],
  );

  /**
   * Same-document anchor link: no filesystem access, no path allow-list entry.
   * Missing targets are toasted by the editor outcome callback.
   */
  const handleAnchorLink = useCallback(
    (href: string, session: DocumentSession | null) => {
      const anchorHref = anchorHrefFor(href);
      if (!session || anchorHref === null) return;
      replayAnchorSeqRef.current = null;
      const paneId = activePaneRef.current;
      setJumpToLine(null);
      setJumpToHeadingText(null);
      setRestoreScroll(null);
      setJumpToAnchor({
        href: anchorHref,
        seq: nextJumpSeq(),
        paneId,
        tabKey: session.key,
      });
    },
    [nextJumpSeq],
  );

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
      // Resolve the current root through refs so memoized children holding an
      // older close-guard callback still see the freshest root list.
      const folderNow = getActiveRoot();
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
          modifiedMs: saved.modifiedMs,
          createdMs: saved.createdMs,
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
        remapNavHistories((tabKey, path) =>
          tabKey === originalKey
            ? { tabKey: updated.key, path: updated.path }
            : { tabKey, path },
        );
        setCrashDrafts((prev) => prev.filter((d) => d.path !== updated.path));
        void refreshRecents();
        const owner = findRootForPath(rootsRef.current, authorized.path);
        if (owner) {
          void refreshRoot(rootKeyOf(owner.path));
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
      getActiveRoot,
      migrateScrollPositions,
      recordDiskFingerprint,
      refreshRoot,
      refreshRecents,
      remapNavHistories,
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
        : (getActiveRoot()?.path ?? "");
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
      getActiveRoot,
      showToast,
      tabsRef,
    ],
  );

  /**
   * Add a folder as a root (existing roots stay open). Re-adding an already
   * open root expands it, marks it active and toasts (B-06). A new root only
   * joins the list after its first scan succeeds.
   */
  const openFolderPath = useCallback(
    async (authorized: AuthorizedPath) => {
      const key = rootKeyOf(authorized.path);
      const existing = rootsRef.current.find(
        (root) => rootKeyOf(root.path) === key,
      );
      if (existing) {
        if (existing.collapsed) {
          commitRoots(setRootCollapsedInList(rootsRef.current, key, false));
        }
        updateLastInteractedRoot(key);
        showToast("该文件夹已在侧栏中打开");
        void persistSessionNow();
        return;
      }
      setRootTrees((prev) => ({
        ...prev,
        [key]: { tree: [], loading: true, error: null },
      }));
      try {
        const nodes = await ipc.scanFolder(authorized.path);
        lastRootScansRef.current[key] = nodes;
        const name = authorized.name?.trim() || baseNameOfPath(authorized.path);
        const next = addRootToList(
          rootsRef.current,
          authorized.path,
          name,
        ).roots;
        commitRoots(next);
        setRootTrees((prev) => ({
          ...prev,
          [key]: { tree: nodes, loading: false, error: null },
        }));
        updateLastInteractedRoot(key);
        void persistSessionNow();
      } catch (err) {
        setRootTrees((prev) => {
          if (!(key in prev)) return prev;
          const cleaned = { ...prev };
          delete cleaned[key];
          return cleaned;
        });
        showToast(`无法打开文件夹：${(err as Error)?.message ?? err}`);
      }
    },
    [commitRoots, persistSessionNow, showToast, updateLastInteractedRoot],
  );

  const openPath = useCallback(
    async (
      rawPath: string,
      opts?: {
        jumpLine?: number;
        jumpKeyword?: string;
        jumpHeading?: string;
        jumpHeadingOccurrence?: number;
        jumpAnchor?: string;
        jumpAnchorSeq?: number;
        pane?: PaneId;
        split?: boolean;
        /** `false` opens a background tab without stealing focus. */
        activate?: boolean;
        /** Navigation replay: do not add another history entry. */
        suppressHistory?: boolean;
      },
    ): Promise<boolean> => {
      const activate = opts?.activate !== false;
      // Switching to another tab/pane is a flush boundary for the active editor.
      flushPendingContent();
      const normalized = normalizePath(rawPath);
      const targetPane: PaneId = opts?.split
        ? "right"
        : (opts?.pane ?? paneLayoutRef.current.activePane);
      const pushTarget: NavigationTarget | null = opts?.jumpAnchor
        ? { anchorHref: anchorHrefFor(opts.jumpAnchor) }
        : opts?.jumpHeading
          ? {
              heading: {
                text: opts.jumpHeading,
                occurrence: opts.jumpHeadingOccurrence ?? 0,
              },
            }
          : opts?.jumpLine
            ? { line: opts.jumpLine, keyword: opts.jumpKeyword ?? null }
            : null;
      const existing = tabsRef.current.find(
        (t) => t.path !== null && normalizePath(t.path) === normalized,
      );
      if (existing) {
        if (existing.path) {
          const owner = findRootForPath(rootsRef.current, existing.path);
          if (owner) updateLastInteractedRoot(rootKeyOf(owner.path));
        }
        if (!activate) {
          applyPaneLayout((layout) =>
            addTabToPaneBackground(layout, targetPane, existing.key),
          );
          return true;
        }
        applyPaneLayout((layout) => addTabToPane(layout, targetPane, existing.key));
        clearJumpStates();
        if (opts?.jumpAnchor) {
          setJumpToAnchor({
            href: anchorHrefFor(opts.jumpAnchor) ?? opts.jumpAnchor,
            seq: opts?.jumpAnchorSeq ?? nextJumpSeq(),
            paneId: targetPane,
            tabKey: existing.key,
          });
        } else if (opts?.jumpHeading) {
          setJumpToHeadingText({
            text: opts.jumpHeading,
            occurrence: opts.jumpHeadingOccurrence ?? 0,
            seq: nextJumpSeq(),
            paneId: targetPane,
            tabKey: existing.key,
          });
        } else if (opts?.jumpLine) {
          setJumpToLine({
            line: opts.jumpLine,
            seq: nextJumpSeq(),
            keyword: opts.jumpKeyword,
            paneId: targetPane,
            tabKey: existing.key,
          });
        }
        if (!opts?.suppressHistory) {
          pushPaneHistory(targetPane, {
            tabKey: existing.key,
            path: existing.path,
            scrollTop: rememberedScrollTop(targetPane, existing.key),
            target: pushTarget,
          });
        }
        return true;
      }

      await flushActiveSave();
      try {
        const authorized = await ipc.authorizePath(rawPath);
        if (authorized.isDir) {
          await openFolderPath(authorized);
          return false;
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
          modifiedMs: payload.modifiedMs,
          createdMs: payload.createdMs,
        };
        if (activate) setMarkdownSourceMode(false);
        const owner = findRootForPath(rootsRef.current, authorized.path);
        if (owner) updateLastInteractedRoot(rootKeyOf(owner.path));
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
          clearJumpStates();
          if (opts?.jumpAnchor) {
            setJumpToAnchor({
              href: anchorHrefFor(opts.jumpAnchor) ?? opts.jumpAnchor,
              seq: opts?.jumpAnchorSeq ?? nextJumpSeq(),
              paneId: targetPane,
              tabKey: session.key,
            });
          } else if (opts?.jumpHeading) {
            setJumpToHeadingText({
              text: opts.jumpHeading,
              occurrence: opts.jumpHeadingOccurrence ?? 0,
              seq: nextJumpSeq(),
              paneId: targetPane,
              tabKey: session.key,
            });
          } else if (opts?.jumpLine) {
            setJumpToLine({
              line: opts.jumpLine,
              seq: nextJumpSeq(),
              keyword: opts.jumpKeyword,
              paneId: targetPane,
              tabKey: session.key,
            });
          }
          if (!opts?.suppressHistory) {
            pushPaneHistory(targetPane, {
              tabKey: session.key,
              path: session.path,
              scrollTop: rememberedScrollTop(targetPane, session.key),
              target: pushTarget,
            });
          }
        }
        void refreshRecents();
        return true;
      } catch (err) {
        showToast(formatFileActionError("无法打开文件", err));
        return false;
      }
    },
    [
      applyPaneLayout,
      clearJumpStates,
      flushActiveSave,
      flushPendingContent,
      nextJumpSeq,
      openFolderPath,
      pushPaneHistory,
      recordDiskFingerprint,
      refreshRecents,
      rememberedScrollTop,
      showToast,
      updateLastInteractedRoot,
    ],
  );
  const openPathRef = useRef(openPath);
  openPathRef.current = openPath;

  /**
   * Open (or activate/dedupe) a folder overview tab for a directory inside an
   * already-open root. Overviews never touch disk, recents or the editor cache.
   */
  const openFolderOverview = useCallback(
    (
      rootPath: string,
      relDir: string,
      opts?: { split?: boolean },
    ): void => {
      const normalizedRel = normalizeRelDir(relDir);
      if (!isSafeRelDir(normalizedRel)) {
        showToast("无法打开文件夹概览：路径无效", null, { type: "warning" });
        return;
      }
      const absDir = absDirOf(rootPath, normalizedRel);
      const target = resolveOverviewTargetAfterMove(
        rootsRef.current,
        rootPath,
        absDir,
      );
      const owner = target
        ? findRootForPath(rootsRef.current, absDir)
        : null;
      if (!target || !owner) {
        showToast("无法打开文件夹概览：文件夹未打开", null, { type: "warning" });
        return;
      }
      flushPendingContent();
      clearJumpStates();
      const key = overviewTabKey(target.rootPath, target.relDir);
      updateLastInteractedRoot(rootKeyOf(target.rootPath));
      const existing = tabsRef.current.find((tab) => tab.key === key);
      if (existing) {
        const split = Boolean(opts?.split);
        if (split) {
          const right = paneLayoutRef.current.right;
          if (right.active !== key) {
            pushPaneHistory("right", {
              tabKey: key,
              path: null,
              scrollTop: 0,
              target: null,
            });
          }
          applyPaneLayout((layout) => openInSplit(layout, key));
        } else {
          const paneId = paneLayoutRef.current.activePane;
          pushPaneHistory(paneId, {
            tabKey: key,
            path: null,
            scrollTop: 0,
            target: null,
          });
          applyPaneLayout((layout) => addTabToPane(layout, paneId, key));
        }
        setMarkdownSourceMode(false);
        return;
      }
      const session = createOverviewSession(
        target.rootPath,
        owner.name,
        target.relDir,
      );
      setTabs((prev) =>
        prev.some((tab) => tab.key === session.key) ? prev : [...prev, session],
      );
      const paneId = paneLayoutRef.current.activePane;
      applyPaneLayout((layout) => {
        const added = addTabToPane(layout, paneId, session.key);
        return opts?.split ? openInSplit(layout, session.key) : added;
      });
      pushPaneHistory(opts?.split ? "right" : paneId, {
        tabKey: session.key,
        path: null,
        scrollTop: 0,
        target: null,
      });
      setMarkdownSourceMode(false);
      expandSeqRef.current += 1;
      setExpandDirRequest({
        folderPath: target.rootPath,
        relPath: target.relDir,
        seq: expandSeqRef.current,
      });
    },
    [
      applyPaneLayout,
      clearJumpStates,
      flushPendingContent,
      pushPaneHistory,
      showToast,
      updateLastInteractedRoot,
    ],
  );

  /**
   * Navigate one existing overview tab in place (drill-down / breadcrumb).
   * The tab key follows the new directory; the filter state is cleared by the
   * component keyed on the tab key.
   */
  const handleNavigateOverview = useCallback(
    (tabKey: string, nextRelDir: string) => {
      const normalized = normalizeRelDir(nextRelDir);
      if (!isSafeRelDir(normalized)) return;
      const tab = tabsRef.current.find((item) => item.key === tabKey);
      if (!tab || tab.kind !== "overview" || !tab.overview) return;
      const oldAbs = absDirOf(tab.overview.rootPath, tab.overview.relDir);
      const newAbs = absDirOf(tab.overview.rootPath, normalized);
      const target = resolveOverviewTargetAfterMove(
        rootsRef.current,
        oldAbs,
        newAbs,
      );
      if (!target) return;
      const owner = findRootForPath(
        rootsRef.current,
        absDirOf(target.rootPath, target.relDir),
      );
      const rootName = owner?.name ?? baseNameOfPath(target.rootPath);
      const nextKey = overviewTabKey(target.rootPath, target.relDir);
      const nextTab: DocumentSession = {
        ...tab,
        key: nextKey,
        fileName: overviewTabTitle(rootName, target.relDir),
        overview: target,
      };
      const oldKey = tab.key;
      setTabs((prev) =>
        prev.map((item) => (item.key === oldKey ? nextTab : item)),
      );
      if (nextKey !== oldKey) {
        applyPaneLayout((layout) =>
          replaceKeyInLayout(layout, (key) =>
            key === oldKey ? nextKey : key,
          ),
        );
        migrateScrollPositions(oldKey, nextKey);
        remapNavHistories((historyTabKey, path) =>
          historyTabKey === oldKey
            ? { tabKey: nextKey, path }
            : null,
        );
      }
      updateLastInteractedRoot(rootKeyOf(target.rootPath));
      expandSeqRef.current += 1;
      setExpandDirRequest({
        folderPath: target.rootPath,
        relPath: target.relDir,
        seq: expandSeqRef.current,
      });
    },
    [
      applyPaneLayout,
      migrateScrollPositions,
      remapNavHistories,
      updateLastInteractedRoot,
    ],
  );

  /**
   * Apply one history entry to its pane: an existing tab is selected and its
   * target/scroll restored in place; a closed named tab is reopened from disk
   * through the normal allow-list path; a closed unsaved buffer is
   * unreachable. Returns false only when the entry cannot be applied (open
   * failed), in which case the history pointer must stay put.
   */
  const restoreNavigationEntry = useCallback(
    async (
      paneId: PaneId,
      entry: NavigationEntry,
      steppedHistory: NavigationHistory,
    ): Promise<"ok" | "failed" | "unreachable"> => {
      const target = entry.target ?? null;
      const existingTab = tabsRef.current.find((t) => t.key === entry.tabKey);
      if (!existingTab) {
        if (entry.path === null) return "unreachable";
        const reopenOpts: {
          pane?: PaneId;
          suppressHistory?: boolean;
          jumpAnchor?: string;
          jumpAnchorSeq?: number;
          jumpHeading?: string;
          jumpHeadingOccurrence?: number;
          jumpLine?: number;
          jumpKeyword?: string;
        } = { pane: paneId, suppressHistory: true };
        if (target?.anchorHref) {
          const seq = nextJumpSeq();
          replayAnchorSeqRef.current = seq;
          reopenOpts.jumpAnchor = target.anchorHref;
          reopenOpts.jumpAnchorSeq = seq;
        } else if (target?.heading) {
          reopenOpts.jumpHeading = target.heading.text;
          reopenOpts.jumpHeadingOccurrence = target.heading.occurrence;
        } else if (target?.line != null) {
          reopenOpts.jumpLine = target.line;
          reopenOpts.jumpKeyword = target.keyword ?? undefined;
        }
        scrollPositionsRef.current.set(
          scrollPositionKey(paneId, entry.path),
          entry.scrollTop,
        );
        scrollPositionsRef.current.set(
          scrollPositionKey(paneId, entry.tabKey),
          entry.scrollTop,
        );
        const opened = await openPathRef.current(entry.path, reopenOpts);
        if (!opened) return "failed";
        setPaneHistory(paneId, steppedHistory);
        return "ok";
      }

      const layout = paneLayoutRef.current;
      const targetPane: PaneId = layout[paneId].keys.includes(entry.tabKey)
        ? paneId
        : layout.left.keys.includes(entry.tabKey)
          ? "left"
          : layout.right.keys.includes(entry.tabKey)
            ? "right"
            : paneId;
      flushPendingContent();
      clearJumpStates();
      applyPaneLayout((prev) => selectPaneTab(prev, targetPane, entry.tabKey));
      if (target?.anchorHref) {
        const seq = nextJumpSeq();
        replayAnchorSeqRef.current = seq;
        setJumpToAnchor({
          href: target.anchorHref,
          seq,
          paneId: targetPane,
          tabKey: entry.tabKey,
        });
      } else if (target?.heading) {
        setJumpToHeadingText({
          text: target.heading.text,
          occurrence: target.heading.occurrence,
          seq: nextJumpSeq(),
          paneId: targetPane,
          tabKey: entry.tabKey,
        });
      } else if (target?.line != null) {
        setJumpToLine({
          line: target.line,
          seq: nextJumpSeq(),
          keyword: target.keyword ?? undefined,
          paneId: targetPane,
          tabKey: entry.tabKey,
        });
      } else {
        scrollPositionsRef.current.set(
          scrollPositionKey(targetPane, entry.tabKey),
          entry.scrollTop,
        );
        setRestoreScroll({
          top: entry.scrollTop,
          seq: nextJumpSeq(),
          paneId: targetPane,
          tabKey: entry.tabKey,
        });
      }
      setPaneHistory(paneId, steppedHistory);
      return "ok";
    },
    [
      applyPaneLayout,
      clearJumpStates,
      flushPendingContent,
      nextJumpSeq,
      setPaneHistory,
    ],
  );

  /**
   * Step the active pane's history by `direction` (-1 back / +1 forward),
   * skipping closed unsaved buffers. If nothing reachable remains, the cleaned
   * history is committed with the pointer still on the original entry and a
   * toast explains why no navigation happened.
   */
  const navigateHistory = useCallback(
    async (direction: -1 | 1) => {
      const paneId = activePaneRef.current;
      const initial = navHistoriesRef.current[paneId];
      let history = refreshHistoryScroll(paneId, initial);
      const maxAttempts = history.entries.length + 1;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        const stepped =
          direction < 0 ? stepBack(history) : stepForward(history);
        if (!stepped) break;
        const { entry } = stepped;
        const tabExists = tabsRef.current.some((t) => t.key === entry.tabKey);
        const outcome =
          !tabExists && entry.path === null
            ? "unreachable"
            : await restoreNavigationEntry(
                paneId,
                entry,
                stepped.history,
              );
        if (outcome === "ok") return;
        if (outcome === "failed") return;
        // Drop the unreachable entry and keep looking in the same direction.
        const candidateIndex = stepped.history.index;
        const entries = stepped.history.entries.filter(
          (_entry, index) => index !== candidateIndex,
        );
        const nextIndex = direction < 0 ? history.index - 1 : history.index;
        history = { entries, index: nextIndex };
      }
      setPaneHistory(paneId, history);
      showToast(
        direction < 0 ? "没有可后退的浏览记录" : "没有可前进的浏览记录",
      );
    },
    [
      refreshHistoryScroll,
      restoreNavigationEntry,
      setPaneHistory,
      showToast,
    ],
  );

  const handleNavigateBack = useCallback(() => {
    void navigateHistory(-1);
  }, [navigateHistory]);

  const handleNavigateForward = useCallback(() => {
    void navigateHistory(1);
  }, [navigateHistory]);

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
      const migrated = migrateSessionSnapshot(snapshot);
      searchScopeRef.current = migrated.searchScope;
      setSearchScopeState(migrated.searchScope);

      // 1) Re-authorize each recorded root sequentially; failures are skipped
      //    (and reported once below) without broadening access to parents.
      const restoredRoots: FolderRoot[] = [];
      const failedRoots: string[] = [];
      for (const item of migrated.roots) {
        if (!isActive()) return null;
        try {
          const authorized = await ipc.authorizePath(item.path);
          if (!authorized.isDir) {
            failedRoots.push(item.name || baseNameOfPath(item.path));
            continue;
          }
          restoredRoots.push({
            path: authorized.path,
            name:
              item.name?.trim() ||
              authorized.name?.trim() ||
              baseNameOfPath(authorized.path),
            collapsed: item.collapsed,
            pinned: item.pinned,
          });
        } catch {
          failedRoots.push(item.name || baseNameOfPath(item.path));
        }
      }
      if (!isActive()) return null;
      commitRoots(restoredRoots);

      // 2) Scan all roots in parallel (concurrency capped at 4), isolating
      //    per-root failures into `rootTrees[key].error`.
      const results: { key: string; state: RootTreeState }[] = [];
      const queue = [...restoredRoots];
      const runWorker = async () => {
        for (;;) {
          const root = queue.shift();
          if (!root) return;
          const key = rootKeyOf(root.path);
          try {
            const tree = await ipc.scanFolder(root.path);
            lastRootScansRef.current[key] = tree;
            results.push({ key, state: { tree, loading: false, error: null } });
          } catch (err) {
            results.push({
              key,
              state: {
                tree: [],
                loading: false,
                error: (err as Error)?.message ?? String(err),
              },
            });
          }
        }
      };
      await Promise.all(
        Array.from(
          { length: Math.min(4, restoredRoots.length) },
          () => runWorker(),
        ),
      );
      if (!isActive()) return null;
      const nextTrees: Record<string, RootTreeState> = {};
      for (const result of results) nextTrees[result.key] = result.state;
      setRootTrees(nextTrees);
      if (failedRoots.length > 0) {
        showToast(
          `未能恢复以下文件夹（已跳过）：${failedRoots.join("、")}`,
          undefined,
          { type: "warning", detail: failedRoots.slice(0, 3).join("、") },
        );
      }
      if (!isActive()) return null;
      setSidebarOpen(migrated.sidebarOpen);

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

      for (const tab of migrated.tabs) {
        if (!isActive()) return null;
        const scrollTop =
          typeof tab.scrollTop === "number" &&
          Number.isFinite(tab.scrollTop) &&
          tab.scrollTop > 0
            ? tab.scrollTop
            : 0;
        const pinned = Boolean(tab.pinned);
        if (tab.kind === "overview") {
          const target = resolveOverviewRestoreTarget(
            {
              rootPath: tab.overviewRootPath ?? "",
              relDir: tab.overviewRelDir ?? "",
            },
            restoredRoots,
          );
          if (!target) continue;
          const owner = findRootForPath(
            restoredRoots,
            absDirOf(target.rootPath, target.relDir),
          );
          const rootName = owner?.name ?? baseNameOfPath(target.rootPath);
          const session = createOverviewSession(
            target.rootPath,
            rootName,
            target.relDir,
            { pinned },
          );
          restored.push(session);
          registerId(session.key, session.key);
          restoredScroll.set(session.key, scrollTop);
          continue;
        }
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
            modifiedMs: payload.modifiedMs || tab.modifiedMs || null,
            createdMs: payload.createdMs || tab.createdMs || null,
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
        migrated.split ?? null,
        migrated.activeTab,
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
      tabsRef.current = restored;
      applyPaneLayout(() => layout);
      setMarkdownSourceMode(false);
      if (failedRoots.length > 0) {
        // Persist only the remaining roots right away (B-04).
        void persistSessionNow();
      }
      return { tabs: restored, activeKey: activePaneKey(layout) };
    },
    [
      applyPaneLayout,
      commitRoots,
      persistSessionNow,
      recordDiskFingerprint,
      showToast,
    ],
  );

  const cycleTab = useCallback(
    (delta: number) => {
      flushPendingContent();
      const layout = paneLayoutRef.current;
      const next = cyclePaneTab(layout, layout.activePane, delta);
      if (next === layout) return;
      clearJumpStates();
      const paneId = layout.activePane;
      const nextKey = next[paneId].active;
      const tab = nextKey
        ? tabsRef.current.find((t) => t.key === nextKey)
        : null;
      if (tab) {
        pushPaneHistory(paneId, {
          tabKey: tab.key,
          path: tab.path,
          scrollTop: rememberedScrollTop(paneId, tab.key),
          target: null,
        });
      }
      applyPaneLayout(() => next);
    },
    [
      applyPaneLayout,
      clearJumpStates,
      flushPendingContent,
      pushPaneHistory,
      rememberedScrollTop,
    ],
  );

  const reopenClosedTab = useCallback(() => {
    const snapshot = closedTabsRef.current.pop();
    if (!snapshot) {
      showToast("没有可重新打开的标签页");
      return;
    }
    if (snapshot.kind === "overview") {
      const target = resolveOverviewRestoreTarget(
        {
          rootPath: snapshot.overview?.rootPath ?? "",
          relDir: snapshot.overview?.relDir ?? "",
        },
        rootsRef.current,
      );
      if (!target) {
        showToast("无法重新打开概览：文件夹未打开", null, { type: "warning" });
        return;
      }
      const owner = findRootForPath(
        rootsRef.current,
        absDirOf(target.rootPath, target.relDir),
      );
      const rootName = owner?.name ?? baseNameOfPath(target.rootPath);
      const restored = createOverviewSession(
        target.rootPath,
        rootName,
        target.relDir,
        { pinned: snapshot.pinned },
      );
      flushPendingContent();
      clearJumpStates();
      const paneId = paneLayoutRef.current.activePane;
      setTabs((prev) =>
        prev.some((t) => t.key === restored.key) ? prev : [...prev, restored],
      );
      pushPaneHistory(paneId, {
        tabKey: restored.key,
        path: null,
        scrollTop: 0,
        target: null,
      });
      applyPaneLayout((layout) =>
        addTabToPane(layout, paneId, restored.key),
      );
      setMarkdownSourceMode(false);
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
    clearJumpStates();
    const paneId = paneLayoutRef.current.activePane;
    setTabs((prev) =>
      prev.some((t) => t.key === snapshot.key) ? prev : [...prev, snapshot],
    );
    pushPaneHistory(paneId, {
      tabKey: snapshot.key,
      path: snapshot.path,
      scrollTop: rememberedScrollTop(paneId, snapshot.key),
      target: null,
    });
    applyPaneLayout((layout) =>
      addTabToPane(layout, layout.activePane, snapshot.key),
    );
    setMarkdownSourceMode(false);
  }, [
    applyPaneLayout,
    clearJumpStates,
    flushPendingContent,
    pushPaneHistory,
    rememberedScrollTop,
    showToast,
  ]);

  const handleNewUntitled = useCallback(() => {
    flushPendingContent();
    clearJumpStates();
    const seq = untitledSeqRef.current + 1;
    untitledSeqRef.current = seq;
    const session = createUntitledSession(seq);
    const paneId = paneLayoutRef.current.activePane;
    setTabs((prev) => [...prev, session]);
    pushPaneHistory(paneId, {
      tabKey: session.key,
      path: null,
      scrollTop: 0,
      target: null,
    });
    applyPaneLayout((layout) =>
      addTabToPane(layout, layout.activePane, session.key),
    );
    setMarkdownSourceMode(false);
  }, [
    applyPaneLayout,
    clearJumpStates,
    flushPendingContent,
    pushPaneHistory,
  ]);
  handleNewUntitledRef.current = handleNewUntitled;

  /**
   * Create a document from a template (#63). With a folder open the Rust
   * command writes a collision-free `<title>.md` atomically; without one the
   * rendered content becomes a dirty untitled buffer (nothing touches disk).
   * Errors are toasted once here and returned for the modal's inline alert.
   */
  const handleCreateFromTemplate = useCallback(
    async (request: TemplateCreateRequest): Promise<TemplateCreateOutcome> => {
      const currentFolder = getActiveRoot();
      try {
        if (currentFolder) {
          const parentDir = joinFolderPath(currentFolder.path, request.targetRelDir);
          const created = await ipc.createTemplateDocument({
            parentDir,
            title: request.title,
            content: request.content,
          });
          await refreshRoot(rootKeyOf(currentFolder.path));
          const opened = await openPath(created);
          const finalName =
            created.replace(/\\/g, "/").split("/").pop() || request.fileName;
          if (!opened) {
            showToast(
              `已从模板新建「${finalName}」，但无法打开该文档`,
              undefined,
              { type: "error" },
            );
            return { ok: true };
          }
          if (readingMode) setReadingMode(false);
          showToast(`已从模板新建「${finalName}」`);
          return { ok: true };
        }

        flushPendingContent();
        clearJumpStates();
        const seq = untitledSeqRef.current + 1;
        untitledSeqRef.current = seq;
        const session = createUntitledSession(seq, {
          fileName: request.fileName,
          content: request.content,
          sizeBytes: new TextEncoder().encode(request.content).length,
        });
        const paneId = paneLayoutRef.current.activePane;
        setTabs((prev) => [...prev, session]);
        pushPaneHistory(paneId, {
          tabKey: session.key,
          path: null,
          scrollTop: 0,
          target: null,
        });
        applyPaneLayout((layout) =>
          addTabToPane(layout, layout.activePane, session.key),
        );
        setMarkdownSourceMode(false);
        if (readingMode) setReadingMode(false);
        showToast("已创建未命名文档，按 Ctrl+S 保存");
        return { ok: true };
      } catch (err) {
        const message = templateCreateErrorText(err);
        showToast(`新建失败：${message}`, undefined, { type: "error" });
        return { ok: false, message };
      }
    },
    [
      applyPaneLayout,
      clearJumpStates,
      flushPendingContent,
      getActiveRoot,
      openPath,
      pushPaneHistory,
      readingMode,
      refreshRoot,
      showToast,
    ],
  );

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

  /** Remove one sidebar root: confirm, guard dirty tabs, revoke, close tabs. */
  const removeRoot = useCallback(
    async (rootKey: string) => {
      const root = rootsRef.current.find(
        (item) => rootKeyOf(item.path) === rootKey,
      );
      if (!root) return;
      const keepRoots = rootsRef.current.filter(
        (item) => rootKeyOf(item.path) !== rootKey,
      );
      flushPendingContent();
      // Tabs owned by this root via longest prefix and not kept by another.
      const ownedTabs = tabsRef.current.filter((tab) => {
        if (tab.kind === "overview" && tab.overview) {
          const absDir = absDirOf(tab.overview.rootPath, tab.overview.relDir);
          const owner = findRootForPath(rootsRef.current, absDir);
          if (!owner || rootKeyOf(owner.path) !== rootKey) return false;
          return findRootForPath(keepRoots, absDir) === null;
        }
        if (!tab.path) return false;
        const owner = findRootForPath(rootsRef.current, tab.path);
        if (!owner || rootKeyOf(owner.path) !== rootKey) return false;
        return findRootForPath(keepRoots, tab.path) === null;
      });
      if (ownedTabs.length > 0) {
        const ok = await confirmAction({
          title: "移除文件夹？",
          message: `移除文件夹「${root.name}」？将关闭其下 ${ownedTabs.length} 个已打开的标签（不删除本地文件）。`,
          confirmLabel: "移除",
          cancelLabel: "取消",
          destructive: true,
        });
        if (!ok) return;
      }
      const closeKeys = new Set<string>();
      for (const tab of ownedTabs) {
        closeKeys.add(tab.key);
        if (tab.isDirty || tab.saveState === "external_conflict" || tab.saveState === "error") {
          const decision = await prepareSessionForClose(tab, {
            persist: (target) => persistPathSession(target),
            forceOverwrite: (target) =>
              persistPathSession(target, { forceOverwrite: true }),
            saveAs: saveAsSession,
            chooseUnsavedAction: chooseUnsavedCloseAction,
            confirmDiscard: confirmDiscardClose,
            confirmUntitled: confirmUntitledClose,
          });
          if (!decision.close) return;
          closeKeys.add(decision.session.key);
        }
      }
      try {
        await ipc.revokeFolderRoot(
          root.path,
          keepRoots.map((item) => item.path),
        );
      } catch (err) {
        showToast(`移除文件夹失败：${(err as Error)?.message ?? err}`);
        return;
      }
      for (const key of closeKeys) {
        clearTabTimers(key);
        for (const paneId of ["left", "right"] as PaneId[]) {
          scrollPositionsRef.current.delete(scrollPositionKey(paneId, key));
        }
      }
      // Overview tabs whose stored root was removed but whose directory is
      // still covered by a surviving nested root are rewritten and kept.
      const overviewRewrites = new Map<string, DocumentSession>();
      const overviewKeyMap = new Map<string, string>();
      for (const tab of tabsRef.current) {
        if (closeKeys.has(tab.key)) continue;
        if (tab.kind !== "overview" || !tab.overview) continue;
        if (rootKeyOf(tab.overview.rootPath) !== rootKey) continue;
        const absDir = absDirOf(tab.overview.rootPath, tab.overview.relDir);
        const target = resolveOverviewTargetAfterMove(keepRoots, absDir, absDir);
        if (!target) continue;
        const owner = findRootForPath(keepRoots, absDir);
        const rootName = owner?.name ?? baseNameOfPath(target.rootPath);
        const nextKey = overviewTabKey(target.rootPath, target.relDir);
        overviewRewrites.set(tab.key, {
          ...tab,
          key: nextKey,
          fileName: overviewTabTitle(rootName, target.relDir),
          overview: target,
        });
        if (nextKey !== tab.key) overviewKeyMap.set(tab.key, nextKey);
      }
      if (closeKeys.size > 0 || overviewRewrites.size > 0) {
        const filterAndRewrite = (tabs: DocumentSession[]) =>
          tabs
            .filter((tab) => !closeKeys.has(tab.key))
            .map((tab) => overviewRewrites.get(tab.key) ?? tab);
        tabsRef.current = filterAndRewrite(tabsRef.current);
        setTabs(filterAndRewrite);
        applyPaneLayout((layout) => {
          const kept = removeKeysFromLayout(layout, (key) => closeKeys.has(key));
          if (overviewKeyMap.size === 0) return kept;
          return replaceKeyInLayout(
            kept,
            (key) => overviewKeyMap.get(key) ?? key,
          );
        });
        for (const [oldKey, nextKey] of overviewKeyMap) {
          migrateScrollPositions(oldKey, nextKey);
        }
        if (overviewKeyMap.size > 0) {
          remapNavHistories((tabKey, path) =>
            overviewKeyMap.has(tabKey)
              ? { tabKey: overviewKeyMap.get(tabKey)!, path }
              : null,
          );
        }
      }
      commitRoots(removeRootFromList(rootsRef.current, rootKey));
      setRootTrees((prev) => {
        if (!(rootKey in prev)) return prev;
        const next = { ...prev };
        delete next[rootKey];
        return next;
      });
      lastRootScansRef.current[rootKey] = [];
      if (lastInteractedRootKeyRef.current === rootKey) {
        lastInteractedRootKeyRef.current = null;
        setLastInteractedRootKey(null);
      }
      showToast(`已移除文件夹「${root.name}」`);
      void persistSessionNow();
    },
    [
      applyPaneLayout,
      clearTabTimers,
      commitRoots,
      flushPendingContent,
      migrateScrollPositions,
      persistPathSession,
      persistSessionNow,
      remapNavHistories,
      saveAsSession,
      showToast,
    ],
  );

  const handleToggleRootPinned = useCallback(
    (rootKey: string, pinned: boolean) => {
      commitRoots(setRootPinnedInList(rootsRef.current, rootKey, pinned));
      void persistSessionNow();
    },
    [commitRoots, persistSessionNow],
  );

  const handleToggleRootCollapsed = useCallback(
    (rootKey: string, collapsed: boolean) => {
      commitRoots(setRootCollapsedInList(rootsRef.current, rootKey, collapsed));
      void persistSessionNow();
    },
    [commitRoots, persistSessionNow],
  );

  // Initial load: rebuild the previous Hot Exit session, then open any files
  // passed on the command line ("Open with"); only a truly empty start gets a
  // blank untitled buffer.
  useEffect(() => {
    let active = true;
    (async () => {
      const [
        recent,
        drafts,
        pending,
        savedSession,
        pins,
        sortPrefs,
        overviewPrefs,
        trashSettings,
        loadedEditorPrefs,
      ] = await Promise.all([
        ipc.listRecentFiles().catch(() => [] as RecentFile[]),
        ipc.listCrashDrafts().catch(() => [] as CrashDraftRecord[]),
        ipc.takePendingOpenPaths().catch(() => [] as string[]),
        ipc.loadSession().catch(() => null as SessionSnapshot | null),
        ipc.listPinnedFiles().catch(() => [] as string[]),
        ipc.getSidebarSortPrefs().catch(() => defaultSidebarSortPrefs()),
        ipc
          .getFolderOverviewPrefs()
          .catch(() => defaultFolderOverviewPrefs()),
        ipc
          .getTrashSettings()
          .catch(() => ({ retentionDays: 30 as TrashRetentionDays })),
        ipc.getEditorPrefs().catch(() => DEFAULT_EDITOR_PREFS),
      ]);
      if (!active) return;
      setRecentFiles(recent);
      setCrashDrafts(drafts);
      setPinnedPaths(pins);
      setTrashRetentionDays(trashSettings.retentionDays);
      sortPrefsStoreRef.current?.initialize(sortPrefs);
      folderOverviewStoreRef.current?.initialize(overviewPrefs);
      editorPrefsStoreRef.current?.initialize(loadedEditorPrefs);

      const restored = savedSession
        ? await restoreSession(savedSession, () => active)
        : null;
      if (!active) return;
      // Session restore above is replay of a previous snapshot and must not
      // itself record history; command-line paths that follow are real opens.
      sessionReadyRef.current = true;
      maybeSendCloseFlowReady();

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
    })();
    return () => {
      active = false;
    };
  }, [applyPaneLayout, maybeSendCloseFlowReady, restoreSession]);


  // Drag & drop from Explorer / Finder: sidebar targets import copies (#48);
  // anywhere else keeps the existing open-file / image / HTML-block flow.
  useEffect(() => {
    if (!ipc.isDesktopRuntime) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    let rafId: number | null = null;
    let pendingPointer: { x: number; y: number } | null = null;

    const cancelScheduledOver = () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      pendingPointer = null;
    };

    const resolveTargetAt = (pointer: { x: number; y: number }) => {
      const hit =
        typeof document.elementFromPoint === "function"
          ? document.elementFromPoint(pointer.x, pointer.y)
          : null;
      const target = resolveExternalDropTarget(hit, pointer, {
        hasFolder: rootsRef.current.length > 0,
        sidebarVisible: sidebarOpenRef.current && !focusModeRef.current,
      });
      const rootKeyHint =
        hit && typeof hit.closest === "function"
          ? (hit.closest("[data-root-key]")?.getAttribute("data-root-key") ?? null)
          : null;
      return { target, rootKeyHint };
    };

    const handleWindowBlur = () => {
      cancelScheduledOver();
      setExternalDrag(IDLE_EXTERNAL_DRAG);
    };
    window.addEventListener("blur", handleWindowBlur);

    void getCurrentWebview()
      .onDragDropEvent((event) => {
        const payload = event.payload;
        if (
          (payload.type === "enter" ||
            payload.type === "over" ||
            payload.type === "drop") &&
          document.querySelector('.sidebar[data-internal-drag="true"]')
        ) {
          // Internal HTML5 row dragging takes precedence (I-5).
          return;
        }
        if (payload.type === "enter") {
          const dpr = window.devicePixelRatio || 1;
          const pointer = {
            x: payload.position.x / dpr,
            y: payload.position.y / dpr,
          };
          cancelScheduledOver();
          const { target } = resolveTargetAt(pointer);
          setExternalDrag((prev) => ({
            active: true,
            target: sameExternalDropTarget(prev.target, target)
              ? prev.target
              : target,
            pointer,
          }));
        } else if (payload.type === "over") {
          const dpr = window.devicePixelRatio || 1;
          pendingPointer = {
            x: payload.position.x / dpr,
            y: payload.position.y / dpr,
          };
          if (rafId === null) {
            rafId = window.requestAnimationFrame(() => {
              rafId = null;
              const pointer = pendingPointer;
              pendingPointer = null;
              if (disposed || !pointer) return;
              const { target } = resolveTargetAt(pointer);
              setExternalDrag((prev) => ({
                active: true,
                target: sameExternalDropTarget(prev.target, target)
                  ? prev.target
                  : target,
                pointer,
              }));
            });
          }
        } else if (payload.type === "leave") {
          cancelScheduledOver();
          setExternalDrag(IDLE_EXTERNAL_DRAG);
        } else if (payload.type === "drop") {
          cancelScheduledOver();
          const dpr = window.devicePixelRatio || 1;
          const pointer = {
            x: payload.position.x / dpr,
            y: payload.position.y / dpr,
          };
          setExternalDrag(IDLE_EXTERNAL_DRAG);
          if (!prefersReducedMotion()) {
            const id = dropRippleIdRef.current + 1;
            dropRippleIdRef.current = id;
            setDropRipple({ id, x: pointer.x, y: pointer.y });
            if (dropRippleTimerRef.current !== null) {
              window.clearTimeout(dropRippleTimerRef.current);
            }
            dropRippleTimerRef.current = window.setTimeout(() => {
              dropRippleTimerRef.current = null;
              setDropRipple((current) => (current?.id === id ? null : current));
            }, 450);
          }
          const { target: dropTarget, rootKeyHint } = resolveTargetAt(pointer);
          const dialogOpen =
            document.querySelector(".confirm-backdrop, .modal-backdrop") !==
            null;
          if (dropTarget !== null && !dialogOpen) {
            handleExternalImportDrop(dropTarget, payload.paths, rootKeyHint);
            return;
          }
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
      cancelScheduledOver();
      if (dropRippleTimerRef.current !== null) {
        window.clearTimeout(dropRippleTimerRef.current);
        dropRippleTimerRef.current = null;
      }
      window.removeEventListener("blur", handleWindowBlur);
      unlisten?.();
    };
  }, [handleExternalImportDrop, showToast]);

  /**
   * Ctrl+click on a relative `.md` link: resolve it against the current
   * document, verify the target is already inside the session's allow-list,
   * then open it like any other file tab. Trust never broadens on request —
   * an unauthorized target is refused with a hint instead of a raw error.
   */
  const handleOpenLocalLink = useCallback(
    async (href: string, sourceSession?: DocumentSession | null) => {
      const current = sourceSession ?? activeSessionRef.current;
      // Same-document anchors never touch the filesystem or the allow-list;
      // they work in unsaved buffers too.
      if (isSameDocumentAnchorLink(href)) {
        handleAnchorLink(href, current);
        return;
      }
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
    [handleAnchorLink, showToast],
  );

  /**
   * Ctrl+click on a `[[wiki-link]]`: resolve against notes in the open folder
   * only, then confirm the target is still inside the session allow-list
   * before opening it. Unknown targets and outside paths are refused.
   */
  const handleOpenWikiLink = useCallback(
    async (target: string, heading?: string | null) => {
      if (rootsRef.current.length === 0) {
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

  // Shared close preparation: flush editors, save/confirm through the close
  // guard, stop per-tab timers and persist the hot-exit snapshot. Returns false
  // when startup restore is still running or the user cancelled a prompt.
  const runClosePreparation = useCallback(async (): Promise<boolean> => {
    if (!sessionReadyRef.current) return false;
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
    if (!prepared.canClose) return false;
    for (const tab of tabsRef.current) clearTabTimers(tab.key);
    await persistSessionNow();
    return true;
  }, [
    clearTabTimers,
    flushPendingContent,
    persistPathSession,
    persistSessionNow,
    saveAsSession,
  ]);

  // Closing the OS window must not drop pending writes. Tauri asks the
  // backend for the pending close action, then awaits this handler and only
  // destroys the window when preventDefault() was not called.
  useEffect(() => {
    if (!ipc.isDesktopRuntime) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void import("@tauri-apps/api/window")
      .then(({ getCurrentWindow }) =>
        getCurrentWindow().onCloseRequested(async (event) => {
          // A close flow is already saving or waiting on a prompt: never
          // re-enter it; keep the window alive until the first flow settles.
          if (closeInFlightRef.current) {
            event.preventDefault();
            return;
          }
          let action: CloseAction | null;
          try {
            action = await ipc.takePendingCloseAction();
          } catch {
            event.preventDefault();
            showToast("关闭请求处理失败，请重试");
            return;
          }
          if (action === null) {
            // Legacy fallback (browser preview, old backend): startup restore
            // still in flight — nothing edited yet, so closing is safe.
            if (!sessionReadyRef.current) return;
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
            return;
          }
          if (action === "ignore") {
            event.preventDefault();
            return;
          }
          closeInFlightRef.current = true;
          const pendingAction: CloseAction = action;
          const promise = (async () => {
            const ok = await runClosePreparation();
            if (!ok) {
              event.preventDefault();
              return;
            }
            if (pendingAction === "closeWindow") {
              // Tauri's JS wrapper destroys this window itself.
              return;
            }
            if (pendingAction === "quit") {
              event.preventDefault();
              try {
                await ipc.finishCloseQuit();
              } catch (err) {
                showToast(`退出失败：${formatTraySettingsError(err)}`);
              }
              return;
            }
            // hideToTray: never let the OS close the window before hiding.
            event.preventDefault();
            const firstHintShown =
              traySettingsRef?.current.firstHintShown ?? true;
            if (shouldShowFirstHint(firstHintShown)) {
              const decision = await showFirstHideHintDialog();
              if (decision === "cancel") return;
              try {
                await setTraySettingsRef.current?.({ firstHintShown: true });
              } catch {
                // Best effort: a failed flag write must not block hide/exit.
              }
              if (decision === "exit") {
                try {
                  await ipc.finishCloseQuit();
                } catch (err) {
                  showToast(`退出失败：${formatTraySettingsError(err)}`);
                }
                return;
              }
            }
            try {
              await ipc.hideWindowToTray();
            } catch (err) {
              showToast(
                `无法隐藏到托盘：${formatTraySettingsError(err)}`,
              );
            }
          })();
          closeFlowPromiseRef.current = promise;
          try {
            await promise;
          } finally {
            closeFlowPromiseRef.current = null;
            closeInFlightRef.current = false;
          }
        }),
      )
      .then((fn) => {
        if (disposed) fn();
        else {
          unlisten = fn;
          closeListenerRegisteredRef.current = true;
          maybeSendCloseFlowReady();
        }
      })
      .catch(() => {});
    return () => {
      disposed = true;
      closeListenerRegisteredRef.current = false;
      unlisten?.();
    };
  }, [
    clearTabTimers,
    flushPendingContent,
    persistPathSession,
    persistSessionNow,
    maybeSendCloseFlowReady,
    runClosePreparation,
    saveAsSession,
    showToast,
    traySettingsRef,
  ]);

  // Tray "quit" broadcasts: cancel any open first-hide hint so the close flow
  // can finish, then save and acknowledge quit. Hidden windows have no user to
  // answer prompts, so they flush directly (window close already prepared them).
  useEffect(() => {
    if (!ipc.isDesktopRuntime) return;
    let disposed = false;
    let unlistenRequested: (() => void) | undefined;
    let unlistenCancelled: (() => void) | undefined;
    const onQuitRequested = () => {
      cancelFirstHideHintDialog();
      if (quitInFlightRef.current) return;
      quitInFlightRef.current = true;
      const generation = ++quitFlowGenRef.current;
      void (async () => {
        if (
          typeof document !== "undefined" &&
          document.visibilityState === "hidden"
        ) {
          try {
            await ipc.beginQuit();
            flushPendingContent();
            for (const tab of tabsRef.current) clearTabTimers(tab.key);
            await persistSessionNow();
            if (quitFlowGenRef.current !== generation) return;
            await ipc.confirmQuit();
          } catch {
            await ipc.cancelQuit().catch(() => {});
          }
          return;
        }
        try {
          await ipc.beginQuit();
          if (closeFlowPromiseRef.current) {
            try {
              await closeFlowPromiseRef.current;
            } catch {
              // A failed close flow still lets quit preparation re-check.
            }
          }
          if (quitFlowGenRef.current !== generation) return;
          const ok = await runClosePreparation();
          if (quitFlowGenRef.current !== generation) return;
          if (!ok) {
            await ipc.cancelQuit();
            return;
          }
          await ipc.confirmQuit();
        } catch {
          await ipc.cancelQuit().catch(() => {});
        }
      })();
    };
    const onQuitCancelled = () => {
      quitInFlightRef.current = false;
      quitFlowGenRef.current += 1;
    };
    ipc
      .listenQuitRequested(onQuitRequested)
      .then((fn) => {
        if (disposed) fn();
        else unlistenRequested = fn;
      })
      .catch(() => {});
    ipc
      .listenQuitCancelled(onQuitCancelled)
      .then((fn) => {
        if (disposed) fn();
        else unlistenCancelled = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlistenRequested?.();
      unlistenCancelled?.();
    };
  }, [
    clearTabTimers,
    flushPendingContent,
    persistSessionNow,
    runClosePreparation,
  ]);

  // Tray "new document": throttle bursts, reuse a blank untitled tab, and
  // otherwise create one exactly like Ctrl+N.
  useEffect(() => {
    if (!ipc.isDesktopRuntime) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    ipc
      .listenTrayNewDocument(() => {
        if (!sessionReadyRef.current) return;
        const active =
          tabsRef.current.find((t) => t.key === activeKeyRef.current) ?? null;
        const now = Date.now();
        const decision = newTrayDocumentDecision({
          lastTrayNewAt: lastTrayNewRef.current,
          now,
          hasActiveTab: active !== null,
          activeIsBlankUntitled:
            active !== null &&
            active.path === null &&
            active.content === "" &&
            !active.isDirty,
        });
        if (decision === "throttle") return;
        lastTrayNewRef.current = now;
        if (decision === "reuse") return;
        handleNewUntitledRef.current();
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
  }, []);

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

  const keybindings = useKeybindings(showToast);

  useGlobalShortcuts({
    setParagraphFocus,
    focusMode,
    setFocusMode,
    keymap: keybindings.keymap,
    paneLayoutRef,
    tabsRef,
    handleSelectPaneTab: activatePaneTab,
    handleNavigateBack,
    handleNavigateForward,
    adjustEditorZoom,
    resetEditorZoom,
    activeSessionRef,
    saveAsSession,
    flushActiveSave,
    showToast,
    handleOpenFolderDialog,
    handleOpenFileDialog,
    handleNewUntitled,
    rootsRef,
    setSearchModal,
    setCommandPaletteOpen,
    handleCloseTabRef,
    activeKeyRef,
    cycleTab,
    reopenClosedTab,
    setMarkdownSourceMode: setMarkdownSourceModeWithFlush,
    readingMode,
    setReadingMode,
    toggleVimMode,
  });


  /**
   * Close one or more tabs from one pane. A tab that is still present in the
   * other pane only leaves this pane; the last reference is persisted (dirty
   * named files), confirmed (dirty untitled buffers) and removed from tabs.
   * Pinned tabs are always skipped.
   */
  const performCloseTabs = async (paneId: PaneId, keys: string[]) => {
    if (keys.length === 0) return;
    // Pending replay requests may target a tab that is about to disappear.
    clearJumpStates();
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
    activatePaneTab(paneId, key);
  };

  const handleOpenInSplit = (key: string) => {
    flushPendingContent();
    clearJumpStates();
    const layoutBefore = paneLayoutRef.current;
    const right = layoutBefore.right;
    const alreadyActiveInRight = right.active === key;
    const target = tabsRef.current.find((t) => t.key === key);
    if (target && !alreadyActiveInRight) {
      pushPaneHistory("right", {
        tabKey: target.key,
        path: target.path,
        scrollTop: rememberedScrollTop("right", target.key),
        target: null,
      });
    }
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
        modifiedMs: fresh.modifiedMs,
        createdMs: fresh.createdMs,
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

  const handleOutlineClick = useCallback(
    (item: OutlineItem) => {
      const current = activeSessionRef.current;
      if (!current) return;
      const paneId = activePaneRef.current;
      clearJumpStates();
      if (current.editorKind === "md" && !markdownSourceModeRef.current) {
        // Duplicate labels ("## Notes") are common; the n-th outline item with a
        // label must jump to the n-th heading with that label, not always the first.
        const items = outlineItemsRef.current;
        const occurrence = outlineOccurrence(items, items.indexOf(item));
        setJumpToHeadingText({
          text: item.label,
          occurrence,
          seq: nextJumpSeq(),
          paneId,
          tabKey: current.key,
        });
        pushPaneHistory(paneId, {
          tabKey: current.key,
          path: current.path,
          scrollTop: rememberedScrollTop(paneId, current.key),
          target: { heading: { text: item.label, occurrence } },
        });
      } else if (item.line) {
        setJumpToLine({
          line: item.line,
          seq: nextJumpSeq(),
          paneId,
          tabKey: current.key,
        });
        pushPaneHistory(paneId, {
          tabKey: current.key,
          path: current.path,
          scrollTop: rememberedScrollTop(paneId, current.key),
          target: { line: item.line, keyword: null },
        });
      }
    },
    [
      clearJumpStates,
      nextJumpSeq,
      pushPaneHistory,
      rememberedScrollTop,
    ],
  );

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
      bumpOverviewRevision();
    },
    [
      bumpOverviewRevision,
      discardPendingContent,
      recordDiskFingerprint,
      setTabs,
      tabsRef,
    ],
  );

  const handleRenamePath = async (
    rootKey: string,
    relPath: string,
    newName: string,
  ) => {
    const currentRoot = rootsRef.current.find(
      (root) => rootKeyOf(root.path) === rootKey,
    );
    if (!currentRoot) return;
    const oldAbs = joinFolderPath(currentRoot.path, relPath);
    const parentRel = parentDirOf(relPath);
    const newRel = parentRel ? `${parentRel}/${newName}` : newName;
    const newAbs = joinFolderPath(currentRoot.path, newRel);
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
      const overviewRewrites = new Map<string, DocumentSession>();
      const overviewKeyMap = new Map<string, string>();
      const overviewCloses = new Set<string>();
      for (const entry of overviewTabsAffectedByPath(tabsRef.current, oldAbs)
        .rewrites) {
        const nextAbsDir = replacePathPrefix(entry.absDir, oldAbs, finalPath);
        const target = resolveOverviewTargetAfterMove(
          rootsRef.current,
          oldAbs,
          nextAbsDir,
        );
        if (!target) {
          overviewCloses.add(entry.tab.key);
          continue;
        }
        const owner = findRootForPath(rootsRef.current, nextAbsDir);
        const rootName = owner?.name ?? baseNameOfPath(target.rootPath);
        const nextKey = overviewTabKey(target.rootPath, target.relDir);
        overviewRewrites.set(entry.tab.key, {
          ...entry.tab,
          key: nextKey,
          fileName: overviewTabTitle(rootName, target.relDir),
          overview: target,
        });
        if (nextKey !== entry.tab.key) {
          overviewKeyMap.set(entry.tab.key, nextKey);
        }
      }
      for (const closedKey of overviewCloses) {
        clearTabTimers(closedKey);
        for (const paneId of ["left", "right"] as PaneId[]) {
          scrollPositionsRef.current.delete(
            scrollPositionKey(paneId, closedKey),
          );
        }
      }
      setTabs((prev) =>
        prev
          .filter((t) => !overviewCloses.has(t.key))
          .map((t) => {
            if (overviewRewrites.has(t.key)) {
              return overviewRewrites.get(t.key)!;
            }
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
      applyPaneLayout((layout) => {
        const kept = overviewCloses.size
          ? removeKeysFromLayout(layout, (key) => overviewCloses.has(key))
          : layout;
        return replaceKeyInLayout(
          kept,
          (key) =>
            renamedKeys.get(key) ?? overviewKeyMap.get(key) ?? key,
        );
      });
      for (const [oldKey, nextKey] of renamedKeys) {
        migrateScrollPositions(oldKey, nextKey);
      }
      for (const [oldKey, nextKey] of overviewKeyMap) {
        migrateScrollPositions(oldKey, nextKey);
      }
      remapNavHistories((tabKey, path) => {
        const mappedKey = renamedKeys.get(tabKey) ?? overviewKeyMap.get(tabKey);
        const mappedPath =
          path && pathIsUnder(path, oldAbs)
            ? replacePathPrefix(path, oldAbs, finalPath)
            : path;
        if (mappedKey === undefined && mappedPath === path) return null;
        return {
          tabKey:
            mappedKey ??
            (pathIsUnder(tabKey, oldAbs)
              ? replacePathPrefix(tabKey, oldAbs, finalPath)
              : tabKey),
          path: mappedPath,
        };
      });
      if (overviewCloses.size > 0) {
        showToast("概览标签已关闭：目录不再属于已打开的文件夹", null, {
          type: "warning",
        });
      }
      await refreshRoot(rootKey);
      applyRelocatedFiles(result.updatedFiles, { oldAbs, newAbs: finalPath });
      onCommentsPathChangedRef?.current?.({ oldAbs, newAbs: finalPath });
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

  const handleTrashPath = async (
    rootKey: string,
    relPath: string,
    isDirHint?: boolean,
  ) => {
    const currentRoot = rootsRef.current.find(
      (root) => rootKeyOf(root.path) === rootKey,
    );
    if (!currentRoot) return;
    const abs = joinFolderPath(currentRoot.path, relPath);
    const normalizedRel = relPath.replace(/\\/g, "/");
    const node = findTreeNodeByRelPath(
      rootTreesRef.current[rootKey]?.tree ?? [],
      normalizedRel,
    );
    const isFolder = isDirHint ?? node?.isDir ?? false;
    const childFileCount = isFolder && node ? countTreeFiles(node) : 0;
    const openTabCount = tabsRef.current.filter(
      (t) => t.path && pathIsUnder(t.path, abs),
    ).length;
    const name = baseNameOf(abs);
    const baseMessage =
      trashRetentionDays === null
        ? `将「${name}」移入回收站（不自动清理），可随时还原；其评论会一并移除，且还原后不会恢复。`
        : `将「${name}」移入回收站，保留 ${trashRetentionDays} 天，可随时还原；其评论会一并移除，且还原后不会恢复。`;
    const message = isFolder
      ? `${baseMessage}该文件夹及其中 ${childFileCount} 个文件将整体移入；其中 ${openTabCount} 个已打开的文档会一并关闭。`
      : baseMessage;
    const ok = await confirmAction({
      title: "移入回收站？",
      message,
      confirmLabel: "移入回收站",
      destructive: true,
    });
    if (!ok) return;
    const outcome = await flushActiveSave();
    if (outcome.status === "conflict" || outcome.status === "error") {
      showToast(`保存当前文档失败，未删除：${outcome.message || "保存失败"}`, null, {
        type: "error",
      });
      return;
    }
    try {
      const entry = await ipc.trashEntry(abs);
      for (const key of Array.from(diskFingerprintsRef.current.keys())) {
        if (pathIsUnder(key, abs)) diskFingerprintsRef.current.delete(key);
      }
      const removedKeys = new Set(
        tabsRef.current
          .filter((t) => t.path && pathIsUnder(t.path, abs))
          .map((t) => t.key),
      );
      const trashedOverviewKeys = new Set(
        overviewTabsAffectedByPath(tabsRef.current, abs).closes.map(
          (entry) => entry.key,
        ),
      );
      for (const key of trashedOverviewKeys) removedKeys.add(key);
      for (const key of removedKeys) {
        clearTabTimers(key);
        for (const paneId of ["left", "right"] as PaneId[]) {
          scrollPositionsRef.current.delete(scrollPositionKey(paneId, key));
        }
      }
      setTabs((prev) =>
        prev.filter(
          (t) =>
            !removedKeys.has(t.key) &&
            !(t.path && pathIsUnder(t.path, abs)),
        ),
      );
      applyPaneLayout((layout) =>
        removeKeysFromLayout(layout, (key) => removedKeys.has(key)),
      );
      bumpOverviewRevision();
      await refreshRoot(rootKey);
      onCommentsPathChangedRef?.current?.({ oldAbs: abs, newAbs: null });
      void refreshRecents();
      void refreshPinnedFiles();
      void refreshSidebarSortPrefs();
      showToast(
        trashedOverviewKeys.size > 0
          ? "当前目录已移入回收站，概览标签已关闭"
          : "已移入回收站",
        onOpenTrash ? { label: "打开回收站…", onClick: onOpenTrash } : null,
        entry.kind === "dir"
          ? { type: "success", detail: `${entry.childCount} 个文件` }
          : { type: "success" },
      );
      onTrashChanged?.();
    } catch (err) {
      showToast(trashErrorMessage(err, "删除失败"), null, { type: "error" });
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
      const overviewRewrites = new Map<string, DocumentSession>();
      const overviewKeyMap = new Map<string, string>();
      const overviewCloses = new Set<string>();
      for (const entry of overviewTabsAffectedByPath(tabsRef.current, oldAbs)
        .rewrites) {
        const nextAbsDir = replacePathPrefix(entry.absDir, oldAbs, finalPath);
        const target = resolveOverviewTargetAfterMove(
          rootsRef.current,
          oldAbs,
          nextAbsDir,
        );
        if (!target) {
          overviewCloses.add(entry.tab.key);
          continue;
        }
        const owner = findRootForPath(rootsRef.current, nextAbsDir);
        const rootName = owner?.name ?? baseNameOfPath(target.rootPath);
        const nextKey = overviewTabKey(target.rootPath, target.relDir);
        overviewRewrites.set(entry.tab.key, {
          ...entry.tab,
          key: nextKey,
          fileName: overviewTabTitle(rootName, target.relDir),
          overview: target,
        });
        if (nextKey !== entry.tab.key) {
          overviewKeyMap.set(entry.tab.key, nextKey);
        }
      }
      setTabs((prev) =>
        prev
          .filter((t) => !overviewCloses.has(t.key))
          .map((t) => {
            if (overviewRewrites.has(t.key)) {
              return overviewRewrites.get(t.key)!;
            }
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
      applyPaneLayout((layout) => {
        const kept = overviewCloses.size
          ? removeKeysFromLayout(layout, (key) => overviewCloses.has(key))
          : layout;
        return replaceKeyInLayout(
          kept,
          (key) => movedKeys.get(key) ?? overviewKeyMap.get(key) ?? key,
        );
      });
      for (const [oldKey, nextKey] of movedKeys) {
        migrateScrollPositions(oldKey, nextKey);
      }
      for (const [oldKey, nextKey] of overviewKeyMap) {
        migrateScrollPositions(oldKey, nextKey);
      }
      remapNavHistories((tabKey, path) => {
        const mappedKey = movedKeys.get(tabKey) ?? overviewKeyMap.get(tabKey);
        const mappedPath =
          path && pathIsUnder(path, oldAbs)
            ? replacePathPrefix(path, oldAbs, finalPath)
            : path;
        if (mappedKey === undefined && mappedPath === path) return null;
        return {
          tabKey:
            mappedKey ??
            (pathIsUnder(tabKey, oldAbs)
              ? replacePathPrefix(tabKey, oldAbs, finalPath)
              : tabKey),
          path: mappedPath,
        };
      });
      if (overviewCloses.size > 0) {
        showToast("概览标签已关闭：目录不再属于已打开的文件夹", null, {
          type: "warning",
        });
      }
      bumpOverviewRevision();
    },
    [
      applyPaneLayout,
      bumpOverviewRevision,
      migrateScrollPositions,
      remapNavHistories,
      showToast,
    ],
  );

  const handleMovePath = async (
    source: { rootKey: string; relPath: string },
    dest: { rootKey: string; destRelDir: string },
  ) => {
    const sourceRoot = rootsRef.current.find(
      (root) => rootKeyOf(root.path) === source.rootKey,
    );
    const destRoot = rootsRef.current.find(
      (root) => rootKeyOf(root.path) === dest.rootKey,
    );
    if (!sourceRoot || !destRoot) {
      showToast("文件夹已移除");
      return;
    }
    const crossRoot = source.rootKey !== dest.rootKey;
    const sourceAbs = joinFolderPath(sourceRoot.path, source.relPath);
    const destAbs = joinFolderPath(destRoot.path, dest.destRelDir);
    const originalParent = parentDirOf(sourceAbs);
    // Same root and same parent folder: nothing to move.
    if (
      !crossRoot &&
      normalizePath(originalParent) === normalizePath(destAbs)
    ) {
      return;
    }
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
    applyRelocatedFiles(result.updatedFiles, {
      oldAbs: sourceAbs,
      newAbs: finalPath,
    });
    onCommentsPathChangedRef?.current?.({ oldAbs: sourceAbs, newAbs: finalPath });
    setUnusedScan(null);

    /** Refresh every currently open root touched by the given paths. */
    const refreshOwnersOf = async (paths: readonly string[]) => {
      const keys = new Set<string>();
      for (const abs of paths) {
        const owner = findRootForPath(rootsRef.current, abs);
        if (owner) keys.add(rootKeyOf(owner.path));
      }
      await Promise.all(Array.from(keys).map((key) => refreshRoot(key)));
    };
    await refreshOwnersOf([sourceAbs, destAbs, finalPath]);
    void refreshRecents();
    void refreshPinnedFiles();
    void refreshSidebarSortPrefs();

    const fileName = baseNameOf(finalPath);
    const destLeaf = dest.destRelDir
      ? dest.destRelDir.split("/").pop() || dest.destRelDir
      : "";
    const destLabel = crossRoot
      ? `${destRoot.name}${dest.destRelDir ? ` / ${destLeaf}` : "（根目录）"}`
      : dest.destRelDir
        ? destLeaf
        : "根目录";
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
              onCommentsPathChangedRef?.current?.({
                oldAbs: finalPath,
                newAbs: restored.finalPath,
              });
              setUnusedScan(null);
              await refreshOwnersOf([
                finalPath,
                restored.finalPath,
                originalParent,
              ]);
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

  const handleFindUnusedAssets = async (rootKey: string | null) => {
    const currentRoot =
      rootsRef.current.find((root) => rootKeyOf(root.path) === rootKey) ?? null;
    if (!currentRoot) return;
    try {
      const assets = await ipc.findUnusedAssets(currentRoot.path);
      if (assets.length === 0) {
        showToast("没有发现未使用的图片");
        return;
      }
      setUnusedScan({
        folderPath: currentRoot.path,
        folderName: currentRoot.name,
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
      const owner = findRootForPath(rootsRef.current, scan.folderPath);
      if (owner) {
        await refreshRoot(rootKeyOf(owner.path));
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
    rootKey: string,
    parentRelPath: string,
    name: string,
    kind: "file" | "folder",
  ) => {
    const currentRoot = rootsRef.current.find(
      (root) => rootKeyOf(root.path) === rootKey,
    );
    if (!currentRoot) return;
    const parentAbs = joinFolderPath(currentRoot.path, parentRelPath);
    try {
      const created = await ipc.createPathEntry({
        parentDir: parentAbs,
        name,
        kind,
      });
      await refreshRoot(rootKey);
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
    return activeRoot?.name ?? "";
  }, [activeSession, activeRoot]);

  const activePaneHistory = navHistories[paneLayout.activePane];
  const canGoBack = historyCanGoBack(activePaneHistory);
  const canGoForward = historyCanGoForward(activePaneHistory);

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
    docInfoRow,
    setDocInfoRow,
    pageWidth,
    setPageWidth,
    editorZoom,
    setEditorZoom,
    roots,
    rootTrees,
    searchScope,
    setSearchScope: handleSearchScopeChange,
    activeRootKey,
    activeRoot,
    lastInteractedRootKey,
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
    keybindings,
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
    folderOverviewPrefs,
    overviewRevision,
    handleSetFolderOverviewViewMode,
    handleSetFolderOverviewSort,
    handleToggleFolderOverviewSort,
    editorPrefs,
    editorPrefsStore,
    handleUpdateEditorPrefs,
    handleResetEditorPrefs,
    refreshEditorPrefs,
    toggleVimMode,
    unusedScan,
    setUnusedScan,
    trashRetentionDays,
    setTrashRetentionDays,
    unusedTrashing,
    setUnusedTrashing,
    dragActive,
    externalDrag,
    dropRipple,
    dragImportJob,
    cancelDragImport,
    handleExternalImportDrop,
    folderZipJob,
    exportingFolder,
    handleExportFolderZip,
    cancelFolderZipExport,
    expandDirRequest,
    jumpToLine,
    setJumpToLine,
    selectedText,
    setSelectedText,
    activeOutlineIndex,
    setActiveOutlineIndex,
    jumpToHeadingText,
    setJumpToHeadingText,
    jumpToAnchor,
    restoreScroll,
    handleJumpConsumed,
    handleAnchorOutcome,
    handleTocJump,
    handleNavigateBack,
    handleNavigateForward,
    canGoBack,
    canGoForward,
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
    rootsRef,
    rootTreesRef,
    searchScopeRef,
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
    refreshRoot,
    handleSetActiveRoot,
    handleToggleRootPinned,
    handleToggleRootCollapsed,
    persistPanelWidth,
    saveAsSession,
    exportMarkdownCopy,
    openFolderPath,
    openPath,
    openPathRef,
    openFolderOverview,
    handleNavigateOverview,
    restoreSession,
    cycleTab,
    reopenClosedTab,
    handleNewUntitled,
    handleCreateFromTemplate,
    handleOpenFileDialog,
    handleOpenFolderDialog,
    handleRemoveRoot: removeRoot,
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
