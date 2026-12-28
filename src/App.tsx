import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  FilePlus2,
  MessageSquare,
  PanelLeft,
  PanelRight,
  Search,
  X,
} from "lucide-react";
import { AppearanceModal } from "./components/AppearanceModal";
import { CleanupUnusedModal } from "./components/CleanupUnusedModal";
import {
  CommandPalette,
  type PaletteCommand,
} from "./components/CommandPalette";
import { ConfirmHost } from "./components/ConfirmDialog";
import { CommentsPanel } from "./components/CommentsPanel";
import { ExportMarkdownModal } from "./components/ExportMarkdownModal";
import { ExternalDropLayer } from "./components/ExternalDropLayer";
import { FolderCommentsDialog } from "./components/FolderCommentsDialog";
import { FolderOverview } from "./components/FolderOverview";
import { ImportWizardModal } from "./components/ImportWizardModal";
import { LogoMark } from "./components/LogoMark";
import { OutlinePanel } from "./components/OutlinePanel";
import { PanelResizer } from "./components/PanelResizer";
import { QuickNoteSettingsModal } from "./components/QuickNoteSettingsModal";
import { EditorPrefsModal } from "./components/EditorPrefsModal";
import { SearchModal } from "./components/SearchModal";
import { ShortcutsModal } from "./components/ShortcutsModal";
import {
  applyKeybindingBadges,
  labelWithShortcut,
  shortcutLabelFor,
} from "./app/keybindingHints";
import { Sidebar } from "./components/Sidebar";
import { SplitDivider } from "./components/SplitDivider";
import { StatusBar } from "./components/StatusBar";
import { TabBar } from "./components/TabBar";
import { TemplatePickerModal } from "./components/TemplatePickerModal";
import { ToastHost } from "./components/ToastHost";
import { TrayHintDialogHost } from "./components/TrayHintDialog";
import { TrashPanel } from "./components/TrashPanel";
import { UpdateModal } from "./components/UpdateModal";
import {
  addTabToPaneBackground,
  focusPane,
  scrollPositionKey,
  selectPaneTabs,
  setSplitRatio,
  type PaneId,
} from "./core/paneLayout";
import { toOpenPathIntent } from "./core/linkOpenAction";
import { isJumpRequestForTarget } from "./core/jumpRequest";
import { docPathKey, joinFolderPath } from "./core/paths";
import { findRootForPath, rootKeyOf, sortRootsForDisplay } from "./core/folderRoots";
import { baseNameOf } from "./core/fileKind";
import { FOLDER_ZIP_COPY } from "./core/folderZipExport";
import {
  DRAG_IMPORT_COPY,
  formatDragImportChip,
  prefersReducedMotion,
} from "./core/dragImport";
import {
  buildCommentThreads,
  countUnresolvedThreads,
} from "./core/commentThreads";
import { EditorHost, editorDocKey } from "./editors/EditorHost";
import { ipc } from "./ipc/bridge";
import type {
  CommentRecord,
  ImportSummary,
  RestoreTrashPayload,
} from "./ipc/commands";
import {
  createImportPaletteCommand,
  planImportCompletion,
} from "./core/importWizard";
import {
  IMAGE_PLACEMENT_LABELS,
  PANEL_MAX,
  PANEL_MIN,
  type RightPanelTab,
} from "./app/appSupport";
import { getToastsSnapshot, inferToastType, pushToast } from "./core/toastStore";
import { PRESET_ORDER, presetLabel } from "./core/theme";
import { quickNoteStatusSummary } from "./core/quickNote";
import { createQuickNotePaletteCommand } from "./app/quickNotePalette";
import { useNotevaApp, type CommentsPathChange } from "./hooks/useNotevaApp";
import { useAppearance } from "./hooks/useAppearance";
import { useQuickNoteSettings } from "./hooks/useQuickNoteSettings";
import { useOpenPresentation } from "./hooks/useOpenPresentation";
import { useTraySettings } from "./hooks/useTraySettings";
import { useTrashCleanup } from "./hooks/useTrashCleanup";
import {
  getCommentCreationBlockReason,
  useComments,
} from "./hooks/useComments";
import "./styles/folder-overview.css";

/** Keep up to this many visited editors mounted (undo history + caret). */
const EDITOR_INSTANCE_LIMIT = 8;
const EMPTY_COMMENT_RECORDS: CommentRecord[] = [];

export function App() {
  const commentsPathChangeRef = useRef<
    ((change: CommentsPathChange) => void) | null
  >(null);
  const [trashOpen, setTrashOpen] = useState(false);
  const [trashVersion, setTrashVersion] = useState(0);
  const openTrashPanel = useCallback(() => setTrashOpen(true), []);
  const closeTrashPanel = useCallback(() => setTrashOpen(false), []);
  const [templatePickerOpen, setTemplatePickerOpen] = useState(false);
  const openTemplatePicker = useCallback(() => setTemplatePickerOpen(true), []);
  const closeTemplatePicker = useCallback(
    () => setTemplatePickerOpen(false),
    [],
  );
  const [importWizardOpen, setImportWizardOpen] = useState(false);
  const openImportWizard = useCallback(() => setImportWizardOpen(true), []);
  const closeImportWizard = useCallback(() => setImportWizardOpen(false), []);
  const [appearanceOpen, setAppearanceOpen] = useState(false);
  const openAppearance = useCallback(() => setAppearanceOpen(true), []);
  const closeAppearance = useCallback(() => setAppearanceOpen(false), []);
  const [quickNoteSettingsOpen, setQuickNoteSettingsOpen] = useState(false);
  const openQuickNoteSettings = useCallback(
    () => setQuickNoteSettingsOpen(true),
    [],
  );
  const closeQuickNoteSettings = useCallback(
    () => setQuickNoteSettingsOpen(false),
    [],
  );
  const [editorPrefsOpen, setEditorPrefsOpen] = useState(false);
  const openEditorPrefs = useCallback(() => setEditorPrefsOpen(true), []);
  const closeEditorPrefs = useCallback(() => setEditorPrefsOpen(false), []);
  const statusOverflowButtonRef = useRef<HTMLButtonElement | null>(null);
  const handleTrashChanged = useCallback(
    () => setTrashVersion((value) => value + 1),
    [],
  );
  const trayToast = useCallback((message: string) => {
    pushToast({ message, type: inferToastType(message) });
  }, []);
  const traySettings = useTraySettings(trayToast);
  const {
    handleScrollTopChange,
    persistPathSession,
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
    paragraphFocus,
    setParagraphFocus,
    typewriterMode,
    setTypewriterMode,
    docInfoRow,
    setDocInfoRow,
    pageWidth,
    editorZoom,
    imagePlacement,
    cycleImagePlacement,
    roots,
    rootTrees,
    searchScope,
    setSearchScope,
    activeRootKey,
    activeRoot,
    recentFiles,
    tabs,
    paneLayout,
    markdownSourceMode,
    setMarkdownSourceMode,
    crashDrafts,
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
    folderOverviewPrefs,
    overviewRevision,
    handleSetFolderOverviewViewMode,
    handleToggleFolderOverviewSort,
    editorPrefs,
    editorPrefsStore,
    toggleVimMode,
    openFolderOverview,
    handleNavigateOverview,
    sidebarSortPrefs,
    unusedScan,
    setUnusedScan,
    trashRetentionDays,
    setTrashRetentionDays,
    unusedTrashing,
    externalDrag,
    dropRipple,
    dragImportJob,
    cancelDragImport,
    folderZipJob,
    exportingFolder,
    handleExportFolderZip,
    cancelFolderZipExport,
    expandDirRequest,
    jumpToLine,
    jumpToHeadingText,
    jumpToAnchor,
    restoreScroll,
    handleJumpConsumed,
    handleAnchorOutcome,
    handleTocJump,
    handleNavigateBack,
    handleNavigateForward,
    canGoBack,
    canGoForward,
    selectedText,
    setSelectedText,
    activeOutlineIndex,
    setActiveOutlineIndex,
    pendingImageInsert,
    setPendingImageInsert,
    activeKey,
    splitOpen,
    activeSession,
    getActiveSessionLive,
    leftTabs,
    workspaceNotes,
    activeSessionRef,
    stageRef,
    scrollPositionsRef,
    applyPaneLayout,
    showToast,
    resetEditorZoom,
    revealFocusExit,
    scheduleFocusExitHide,
    cyclePageWidth,
    outlineItems,
    handleTogglePinned,
    handleSetGlobalSortMode,
    handleSetFolderSortOverride,
    handleSetManualSortOrder,
    refreshFolder,
    refreshRoot,
    handleSetActiveRoot,
    handleToggleRootPinned,
    handleToggleRootCollapsed,
    refreshRecents,
    refreshPinnedFiles,
    refreshSidebarSortPrefs,
    persistPanelWidth,
    saveAsSession,
    exportMarkdownCopy,
    openPath,
    openFolderPath,
    handleNewUntitled,
    handleCreateFromTemplate,
    handleOpenFileDialog,
    handleOpenFolderDialog,
    handleRemoveRoot,
    handleOpenLocalLink,
    handleOpenWikiLink,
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
    handleMovePath,
    handleFindUnusedAssets,
    handleTrashUnusedAssets,
    handleCreateEntry,
    handleRevealInExplorer,
    revealPath,
    copyFilePath,
    handleCopyFilePath,
    handleRevealTab,
    handleCopyTabPath,
    handleRemoveRecent,
    activeLocationLabel,
  } = useNotevaApp({
    onCommentsPathChangedRef: commentsPathChangeRef,
    onOpenTrash: openTrashPanel,
    onTrashChanged: handleTrashChanged,
    traySettingsRef: traySettings.traySettingsRef,
    setTraySettings: traySettings.setTraySettings,
  });

  // Sidebar view models in display order (pinned first, stable by open order).
  const sidebarRoots = useMemo(
    () =>
      sortRootsForDisplay(roots).map((root) => {
        const state = rootTrees[rootKeyOf(root.path)];
        return {
          root,
          tree: state?.tree ?? [],
          loading: state?.loading ?? false,
          error: state?.error ?? null,
        };
      }),
    [roots, rootTrees],
  );
  const activeRootAuthorized = useMemo(
    () =>
      activeRoot
        ? { path: activeRoot.path, name: activeRoot.name, isDir: true }
        : null,
    [activeRoot],
  );
  const activeRootTree = activeRoot
    ? (rootTrees[rootKeyOf(activeRoot.path)]?.tree ?? [])
    : [];
  // Stable SearchRoot list in sidebar display order so SearchModal effects do
  // not re-run on unrelated App re-renders.
  const searchRoots = useMemo(
    () =>
      sidebarRoots.map((view) => ({
        key: rootKeyOf(view.root.path),
        path: view.root.path,
        name: view.root.name,
        tree: view.tree,
      })),
    [sidebarRoots],
  );

  useTrashCleanup(handleTrashChanged);
  const appearance = useAppearance(showToast);
  const quickNote = useQuickNoteSettings(showToast, roots, {
    refreshRecents,
    refreshFolder,
  });
  const openPresentation = useOpenPresentation(showToast);
  const quickNoteSummary = quickNoteStatusSummary(
    quickNote.settings,
    quickNote.runtime,
  );

  const comments = useComments({
    activeSession,
    activeSessionRef,
    tabs,
    rightPanel,
    setRightPanel,
    readingMode,
    markdownSourceMode,
    focusMode,
    showToast,
    openPath: (path) => openPath(path),
  });
  commentsPathChangeRef.current = comments.handlePathChangedRef.current;
  const {
    commentsByDoc,
    activeDocKey,
    activeComments,
    activeLoading,
    activeError,
    activeDraft,
    activeCommentId,
    activeResolutions,
    draftFocusSeq,
    relocatingCommentId,
    pendingCommentFocus,
    commentsOpenMode,
    folderComments,
    setActiveComment,
    retryActiveComments,
    reportResolutions,
    createDraft,
    createDocumentDraft,
    updateDraftBody,
    cancelDraft,
    submitDraft,
    replyComment,
    editComment,
    resolveComment,
    deleteComment,
    copyQuote,
    startRelocate,
    cancelRelocate,
    relocateComment,
    consumePendingCommentFocus,
    requestLocateComment,
    toggleCommentsOpenMode,
    openFolderComments,
    closeFolderComments,
    retryFolderComments,
    jumpToFolderComment,
  } = comments;

  const unresolvedCommentCount = useMemo(
    () => countUnresolvedThreads(buildCommentThreads(activeComments)),
    [activeComments],
  );
  const commentCreateDisabledReason =
    getCommentCreationBlockReason(activeSession, readingMode, focusMode) ??
    (markdownSourceMode && activeSession?.editorKind === "md"
      ? "请切回所见即所得视图以添加评论"
      : null);
  const commentDocumentCommandState = !activeSession
    ? undefined
    : activeSession.editorKind !== "md"
      ? "需 Markdown"
      : !activeSession.path
        ? "需先保存文档"
        : commentCreateDisabledReason
          ? "不可用"
          : undefined;

  const handleTrashRestored = async (
    payload: RestoreTrashPayload,
    targetDir: string | null,
  ) => {
    showToast(`已还原「${payload.displayName}」到「${payload.restoredPath}」`, null, {
      type: "success",
      detail: payload.renamedTo
        ? `同名已存在，已重命名为「${payload.renamedTo}」`
        : undefined,
    });
    const restoredOwner =
      findRootForPath(roots, payload.restoredPath) ??
      (targetDir !== null ? findRootForPath(roots, targetDir) : null);
    if (restoredOwner) {
      await refreshRoot(rootKeyOf(restoredOwner.path));
    }
    void refreshRecents();
    void refreshPinnedFiles();
    void refreshSidebarSortPrefs();
  };

  const handleImportCompleted = useCallback(
    async (_summary: ImportSummary, targetDir: string) => {
      const plan = planImportCompletion(activeRoot?.path ?? null, targetDir);
      if (plan.refreshFolder && activeRoot) {
        await refreshRoot(rootKeyOf(activeRoot.path));
      }
      if (plan.refreshRecents) void refreshRecents();
    },
    [activeRoot, refreshRoot, refreshRecents],
  );

  // Source view has no ProseMirror decorations: a pending locate request that
  // targets the active Markdown source editor is explained and consumed here.
  useEffect(() => {
    if (!pendingCommentFocus || !activeDocKey) return;
    if (pendingCommentFocus.docKey !== activeDocKey) return;
    if (!markdownSourceMode) return;
    if (
      !activeSession ||
      activeSession.editorKind !== "md" ||
      !activeSession.path ||
      activeSession.isLargeFile
    ) {
      return;
    }
    const records = commentsByDoc[activeDocKey];
    if (!records) return;
    const root = records.find(
      (record) =>
        record.id === pendingCommentFocus.commentId &&
        record.parentId === null,
    );
    if (!root) return;
    showToast("请切回所见即所得视图以定位批注", null, { type: "info" });
    consumePendingCommentFocus(pendingCommentFocus.seq);
  }, [
    pendingCommentFocus,
    activeDocKey,
    activeSession,
    markdownSourceMode,
    commentsByDoc,
    consumePendingCommentFocus,
    showToast,
  ]);

  const [exportMarkdownOpen, setExportMarkdownOpen] = useState(false);

  // Keep the full-page drop frame mounted briefly after a drop so it can
  // fade/collapse (160 ms, §9.1); reduced motion unmounts immediately.
  const [overlayReleasing, setOverlayReleasing] = useState(false);
  const prevExternalDragActiveRef = useRef(false);
  const prevDropRippleIdRef = useRef<number | null>(null);
  useEffect(() => {
    const wasActive = prevExternalDragActiveRef.current;
    prevExternalDragActiveRef.current = externalDrag.active;
    const rippleIsNew =
      dropRipple !== null && dropRipple.id !== prevDropRippleIdRef.current;
    prevDropRippleIdRef.current = dropRipple?.id ?? null;
    if (
      wasActive &&
      !externalDrag.active &&
      rippleIsNew &&
      !prefersReducedMotion()
    ) {
      setOverlayReleasing(true);
      const timer = window.setTimeout(() => setOverlayReleasing(false), 160);
      return () => window.clearTimeout(timer);
    }
    if (externalDrag.active) setOverlayReleasing(false);
  }, [externalDrag.active, dropRipple]);

  // Editors stay mounted while their tab is inactive so undo history, caret
  // and ProseMirror state survive tab switching. Only visited documents enter
  // the cache, and the least recently active beyond the limit is destroyed.
  const [cachedEditorKeys, setCachedEditorKeys] = useState<string[]>([]);
  const [addFrontmatterSeq, setAddFrontmatterSeq] = useState(0);
  // Per pane + tab, memory only: reopening a tab or restarting the app returns
  // to the source view. Never persisted into the document or AppData.
  const [htmlPreviewKeys, setHtmlPreviewKeys] = useState<Set<string>>(
    () => new Set(),
  );

  const toggleHtmlPreview = (paneId: PaneId, key: string) => {
    const id = `${paneId}::${key}`;
    setHtmlPreviewKeys((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  // Closing a tab forgets its preview choice; reopening starts on the source
  // view again. Nothing here is persisted outside this React session.
  useEffect(() => {
    const live = new Set<string>();
    paneLayout.left.keys.forEach((key) => live.add(`left::${key}`));
    paneLayout.right.keys.forEach((key) => live.add(`right::${key}`));
    setHtmlPreviewKeys((prev) => {
      const next = new Set<string>();
      let changed = false;
      prev.forEach((id) => {
        if (live.has(id)) next.add(id);
        else changed = true;
      });
      return changed ? next : prev;
    });
  }, [paneLayout.left.keys, paneLayout.right.keys]);

  const focusActiveProse = () => {
    window.setTimeout(() => {
      const active = document.querySelector(
        ".editor-stack-item:not([hidden]) .ProseMirror",
      ) as HTMLElement | null;
      active?.focus();
    }, 0);
  };

  const toggleReadingMode = () => {
    setReadingMode((prev) => {
      const next = !prev;
      if (next) setMarkdownSourceMode(false);
      return next;
    });
  };

  const handleOpenTag = (tag: string) => {
    setSearchSeed(`#${tag}`);
    setSearchModal("files");
  };

  const handleReadingEditAttempt = () => {
    if (getToastsSnapshot().some((t) => t.message === "当前为阅读模式")) return;
    pushToast({
      message: "当前为阅读模式",
      detail: "按 Esc 退出或点击「开始编辑」恢复输入",
      type: "info",
      duration: 6000,
      action: {
        label: "开始编辑",
        onClick: () => {
          setReadingMode(false);
          focusActiveProse();
        },
      },
    });
  };

  useEffect(() => {
    const valid = new Set<string>();
    const activeKeys: string[] = [];
    for (const paneId of ["left", "right"] as PaneId[]) {
      const layout = paneLayout[paneId];
      if (paneId === "right" && !splitOpen) continue;
      const paneTabs = selectPaneTabs(tabs, layout.keys);
      for (const session of paneTabs) {
        if (session.kind === "overview") continue;
        valid.add(editorDocKey(session, markdownSourceMode, paneId));
      }
      const active =
        paneTabs.find((session) => session.key === layout.active) ?? paneTabs[0];
      if (active && active.kind !== "overview") {
        activeKeys.push(editorDocKey(active, markdownSourceMode, paneId));
      }
    }
    setCachedEditorKeys((prev) => {
      const next = prev.filter((key) => valid.has(key));
      for (const key of activeKeys) {
        if (next[next.length - 1] === key) continue;
        const existing = next.indexOf(key);
        if (existing >= 0) next.splice(existing, 1);
        next.push(key);
      }
      const limited = next.slice(-EDITOR_INSTANCE_LIMIT);
      return limited.length === prev.length &&
        limited.every((key, index) => key === prev[index])
        ? prev
        : limited;
    });
  }, [tabs, paneLayout, markdownSourceMode, splitOpen]);

  const renderPane = (paneId: PaneId) => {
    const pane = paneLayout[paneId];
    const paneTabs = selectPaneTabs(tabs, pane.keys);
    const paneActiveKey = pane.active ?? paneTabs[0]?.key ?? null;
    const paneSession = tabs.find((t) => t.key === paneActiveKey) ?? null;
    const isActivePane = paneLayout.activePane === paneId;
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
              closeTabHint={shortcutLabelFor(keybindings.keymap, "tabs.close")}
            />
          </div>
        )}
        {paneSession ? (
          <div className="editor-stack">
            {paneTabs
              .filter((session) => {
                if (session.kind === "overview") {
                  return session.key === paneActiveKey;
                }
                if (session.key === paneActiveKey) return true;
                return cachedEditorKeys.includes(
                  editorDocKey(session, markdownSourceMode, paneId),
                );
              })
              .map((session) => {
                const visible = session.key === paneActiveKey;
                if (session.kind === "overview") {
                  return (
                    <div
                      key={session.key}
                      className="editor-stack-item"
                      hidden={!visible}
                      aria-hidden={!visible}
                    >
                      <FolderOverview
                        paneId={paneId}
                        tab={session}
                        roots={roots}
                        visible={visible && !hiddenByFocus}
                        overviewRevision={overviewRevision}
                        prefs={folderOverviewPrefs}
                        pinnedPaths={pinnedPaths}
                        onOpenPath={(absPath, opts) =>
                          void openPath(absPath, opts)
                        }
                        onOpenInSplitPath={(absPath) =>
                          void openPath(absPath, { split: true })
                        }
                        onTogglePinned={(absPath, pinned) =>
                          void handleTogglePinned(absPath, pinned)
                        }
                        onCloseTab={(key) => void handleCloseTab(key, paneId)}
                        onRevealPath={(absPath) => void revealPath(absPath)}
                        onCopyPath={(absPath) => void copyFilePath(absPath)}
                        onSetViewMode={(mode) =>
                          void handleSetFolderOverviewViewMode(mode)
                        }
                        onToggleSort={(absDirKey, key) =>
                          void handleToggleFolderOverviewSort(absDirKey, key)
                        }
                        onNavigate={handleNavigateOverview}
                        showToast={showToast}
                      />
                    </div>
                  );
                }
                const sessionCrashDraft = session.path
                  ? (crashDrafts.find((d) => d.path === session.path) ?? null)
                  : null;
                const sessionDocKey = session.path
                  ? docPathKey(session.path)
                  : null;
                const sessionComments = sessionDocKey
                  ? (commentsByDoc[sessionDocKey] ?? EMPTY_COMMENT_RECORDS)
                  : EMPTY_COMMENT_RECORDS;
                const sessionCommentsEnabled =
                  session.editorKind === "md" &&
                  Boolean(session.path) &&
                  !session.isLargeFile;
                const sessionReadingMode =
                  readingMode &&
                  session.editorKind === "md" &&
                  isActivePane &&
                  visible;
                const sessionCommentDisabledReason =
                  getCommentCreationBlockReason(
                    session,
                    sessionReadingMode,
                    focusMode,
                  ) ??
                  (markdownSourceMode && session.editorKind === "md"
                    ? "请切回所见即所得视图以添加评论"
                    : null);
                const sessionIsActiveDoc =
                  sessionDocKey !== null && sessionDocKey === activeDocKey;
                const sessionPendingFocus =
                  isActivePane &&
                  visible &&
                  sessionDocKey &&
                  pendingCommentFocus &&
                  pendingCommentFocus.docKey === sessionDocKey
                    ? pendingCommentFocus
                    : null;
                return (
                  <div
                    key={session.key}
                    className="editor-stack-item"
                    hidden={!visible}
                    aria-hidden={!visible}
                  >
                    <EditorHost
                      session={session}
                      keybindingsRef={keybindings.keybindingsRef}
                      editorPrefsStore={editorPrefsStore}
                      paneId={paneId}
                      isActivePane={isActivePane && visible}
                      visible={visible}
                      initialScrollTop={
                        scrollPositionsRef.current.get(
                          scrollPositionKey(paneId, session.key),
                        ) ?? 0
                      }
                      onScrollTopChange={(scrollTop) =>
                        handleScrollTopChange(paneId, session.key, scrollTop)
                      }
                      markdownSourceMode={markdownSourceMode}
                      htmlPreviewMode={htmlPreviewKeys.has(
                        `${paneId}::${session.key}`,
                      )}
                      typewriterMode={typewriterMode}
                      paragraphFocus={paragraphFocus}
                      showDocInfoRow={docInfoRow}
                      docInfo={{
                        createdMs: session.createdMs ?? null,
                        modifiedMs: session.modifiedMs ?? null,
                        untitled: !session.path,
                      }}
                      immersiveFocus={focusMode && isActivePane && visible}
                      readingMode={sessionReadingMode}
                      addFrontmatterSeq={
                        isActivePane && visible ? addFrontmatterSeq : 0
                      }
                      onAddFrontmatterConsumed={() => setAddFrontmatterSeq(0)}
                      onOpenTag={handleOpenTag}
                      onReadingEditAttempt={handleReadingEditAttempt}
                      pendingCrashDraft={sessionCrashDraft}
                      jumpToLine={
                        isActivePane &&
                        visible &&
                        isJumpRequestForTarget(jumpToLine, paneId, session.key)
                          ? jumpToLine
                          : null
                      }
                      jumpToHeadingText={
                        isActivePane &&
                        visible &&
                        isJumpRequestForTarget(
                          jumpToHeadingText,
                          paneId,
                          session.key,
                        )
                          ? jumpToHeadingText
                          : null
                      }
                      jumpToAnchor={
                        isActivePane &&
                        visible &&
                        isJumpRequestForTarget(jumpToAnchor, paneId, session.key)
                          ? jumpToAnchor
                          : null
                      }
                      restoreScroll={
                        isActivePane &&
                        visible &&
                        isJumpRequestForTarget(
                          restoreScroll,
                          paneId,
                          session.key,
                        )
                          ? restoreScroll
                          : null
                      }
                      onJumpConsumed={handleJumpConsumed}
                      onAnchorOutcome={
                        isActivePane && visible ? handleAnchorOutcome : undefined
                      }
                      onTocJump={
                        isActivePane && visible ? handleTocJump : undefined
                      }
                      onContentChange={(content) =>
                        handleContentChange(session.key, content)
                      }
                      onSelectionTextChange={
                        isActivePane && visible ? setSelectedText : undefined
                      }
                      onActiveHeadingChange={
                        isActivePane && visible
                          ? setActiveOutlineIndex
                          : undefined
                      }
                      onOpenLocalLink={(href) =>
                        void handleOpenLocalLink(href, session)
                      }
                      workspaceNotes={workspaceNotes}
                      onOpenWikiLink={(target, heading) =>
                        void handleOpenWikiLink(target, heading)
                      }
                      pendingImageInsert={pendingImageInsert}
                      onPendingImageConsumed={() => setPendingImageInsert(null)}
                      onReloadFromDisk={() => void handleReloadFromDisk(session)}
                      onForceSaveOverwrite={() =>
                        session.path
                          ? void persistPathSession(session, {
                              forceOverwrite: true,
                            })
                          : void saveAsSession(session)
                      }
                      onRestoreCrashDraft={(draft) =>
                        void handleRestoreCrashDraft(session, draft)
                      }
                      onDiscardCrashDraft={(draft) =>
                        void handleDiscardCrashDraft(draft)
                      }
                      comments={sessionComments}
                      commentsEnabled={sessionCommentsEnabled}
                      commentCreateDisabledReason={sessionCommentDisabledReason}
                      activeCommentId={
                        sessionIsActiveDoc ? activeCommentId : null
                      }
                      relocatingCommentId={
                        sessionIsActiveDoc ? relocatingCommentId : null
                      }
                      commentsPanelOpen={rightPanel === "comments"}
                      commentsOnDemand={commentsOpenMode === "on-demand"}
                      pendingCommentFocus={sessionPendingFocus}
                      onPendingCommentFocusConsumed={consumePendingCommentFocus}
                      onCreateComment={createDraft}
                      onRelocateComment={(id, anchor) => {
                        void relocateComment(id, anchor);
                      }}
                      onReplyComment={replyComment}
                      onResolveComment={resolveComment}
                      onOpenComment={(id) => {
                        setActiveComment(id);
                        setRightPanel("comments");
                      }}
                      onResolutionsReported={
                        sessionDocKey
                          ? (resolutions) =>
                              reportResolutions(sessionDocKey, resolutions)
                          : undefined
                      }
                    />
                  </div>
                );
              })}
          </div>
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

  const nextPresetCycle = (() => {
    const index = PRESET_ORDER.indexOf(appearance.settings.preset);
    return PRESET_ORDER[(index + 1) % PRESET_ORDER.length];
  })();

  const cycleThemePreset = () => {
    const next = nextPresetCycle;
    void appearance.setPreset(next).then((ok) => {
      if (ok) showToast(`已切换主题：${presetLabel(next)}`);
    });
  };

  const runExportHtml = () => {
    const session = getActiveSessionLive();
    if (!session) return;
    void import("./core/exportUtils")
      .then(async ({ exportStandaloneHtml }) => {
        const result = await exportStandaloneHtml(
          session,
          (docPath, relPath) => ipc.readImageDataUrl(docPath, relPath),
          appearance.getActiveExportThemeStyle(),
        );
        if (result === "saved") showToast("已导出 HTML");
      })
      .catch((err) => showToast(`导出失败：${(err as Error)?.message ?? err}`));
  };

  const runCopyRichText = () => {
    const session = getActiveSessionLive();
    if (!session) return;
    void import("./core/exportUtils")
      .then(({ copyAsRichText }) => copyAsRichText(session))
      .then(() => showToast("已复制为富文本"))
      .catch(() => showToast("复制失败，请重试"));
  };

  const runPrint = () =>
    void import("./core/exportUtils").then(({ printDocumentAsPdf }) =>
      printDocumentAsPdf(),
    );

  const encodingCycle = ["utf-8", "utf-8-bom", "gb18030"] as const;
  const cycleEncoding = () => {
    if (!activeSession) return;
    const index = encodingCycle.indexOf(
      activeSession.encoding as (typeof encodingCycle)[number],
    );
    const next = encodingCycle[(index + 1) % encodingCycle.length];
    void handleEncodingChange(next);
  };

  const toggleEol = () => {
    if (!activeSession) return;
    void handleEolChange(activeSession.eol === "lf" ? "crlf" : "lf");
  };

  const basePaletteCommands: PaletteCommand[] = [
    {
      id: "palette.new",
      title: "新建文档",
      keywords: ["new", "xinjian", "ctrl+n"],
      run: handleNewUntitled,
    },
    {
      id: "palette.new-from-template",
      title: "从模板新建…",
      keywords: ["模板", "从模板新建", "template", "moban", "new from template"],
      run: () => {
        setCommandPaletteOpen(false);
        setTemplatePickerOpen(true);
      },
    },
    createImportPaletteCommand({
      closePalette: () => setCommandPaletteOpen(false),
      openWizard: openImportWizard,
    }),
    {
      id: "palette.open-file",
      title: "打开文件…",
      keywords: ["open file", "dakai", "ctrl+o"],
      run: () => void handleOpenFileDialog(),
    },
    {
      id: "palette.open-folder",
      title: roots.length >= 1 ? "添加文件夹…" : "打开文件夹…",
      keywords: [
        "open folder",
        "dakai wenjianjia",
        "add folder",
        "tianjia wenjianjia",
        "ctrl+shift+o",
      ],
      run: () => void handleOpenFolderDialog(),
    },
    {
      id: "palette.folder-overview",
      title: "打开文件夹概览",
      keywords: ["folder", "overview", "文件夹", "概览", "wjgl"],
      state: roots.length > 0 ? undefined : "需文件夹",
      run: () => {
        const targetRoot = activeRoot ?? roots[0];
        if (!targetRoot) return;
        openFolderOverview(targetRoot.path, "");
      },
    },
    {
      id: "palette.trash.open",
      title: "打开回收站",
      keywords: ["回收站", "trash", "删除", "还原", "清理"],
      run: openTrashPanel,
    },
    {
      id: "palette.quick-open",
      title: "文件速开 / 最近文件…",
      keywords: ["quick open", "ctrl+p", "wenjian", "recent", "zuijin"],
      run: () => setSearchModal("files"),
    },
    {
      id: "palette.nav-back",
      title: "后退",
      hint: "导航",
      keywords: [
        "back",
        "history",
        "houtui",
        "nav",
        "navigation",
        "ctrl+[",
        "alt+left",
      ],
      state: canGoBack ? undefined : "无记录",
      run: handleNavigateBack,
    },
    {
      id: "palette.nav-forward",
      title: "前进",
      hint: "导航",
      keywords: [
        "forward",
        "history",
        "qianjin",
        "nav",
        "navigation",
        "ctrl+]",
        "alt+right",
      ],
      state: canGoForward ? undefined : "无记录",
      run: handleNavigateForward,
    },
    {
      id: "palette.full-text",
      title: "全文检索…",
      keywords: ["search", "quanwen jiansuo", "ctrl+shift+f"],
      state: roots.length > 0 ? undefined : "需文件夹",
      run: () => setSearchModal("content"),
    },
    {
      id: "palette.appearance",
      title: "外观设置…",
      keywords: [
        "外观",
        "主题",
        "配色",
        "浅色",
        "深色",
        "跟随系统",
        "自定义",
        "theme",
        "appearance",
      ],
      state: `${presetLabel(appearance.effectivePreset)} · ${
        appearance.resolved === "dark" ? "深色" : "浅色"
      }`,
      run: openAppearance,
    },
    {
      id: "palette.vim-mode",
      title: "切换 Vim 模式",
      keywords: [
        "vim",
        "vim mode",
        "Vim 模式",
        "qiehuan vim",
        "normal",
        "insert",
        "visual",
      ],
      state: editorPrefs.vimMode ? "当前：已开启" : "当前：已关闭",
      run: toggleVimMode,
    },
    {
      id: "palette.editor-prefs",
      title: "编辑偏好…",
      keywords: [
        "编辑偏好",
        "写作设置",
        "拼写检查",
        "自动配对",
        "平滑光标",
        "行内算式",
        "代码块",
        "行号",
        "缩进",
        "前缀",
        "editor preferences",
        "writing",
        "spellcheck",
        "autopair",
        "pianhao",
        "bianji",
      ],
      run: openEditorPrefs,
    },
    {
      id: "palette.theme",
      title: "切换主题预设",
      keywords: ["主题", "预设", "循环", "theme", "cycle"],
      state: `${presetLabel(appearance.settings.preset)} → ${presetLabel(nextPresetCycle)}`,
      run: cycleThemePreset,
    },
    {
      id: "palette.scheme-light",
      title: "外观：浅色",
      keywords: ["外观", "浅色", "亮色", "light"],
      state: appearance.settings.colorScheme === "light" ? "当前" : undefined,
      run: () => void appearance.setColorScheme("light"),
    },
    {
      id: "palette.scheme-dark",
      title: "外观：深色",
      keywords: ["外观", "深色", "暗色", "night", "dark"],
      state: appearance.settings.colorScheme === "dark" ? "当前" : undefined,
      run: () => void appearance.setColorScheme("dark"),
    },
    {
      id: "palette.scheme-system",
      title: "外观：跟随系统",
      keywords: ["外观", "跟随系统", "自动", "系统", "auto", "system"],
      state: appearance.settings.colorScheme === "system" ? "当前" : undefined,
      run: () => void appearance.setColorScheme("system"),
    },
    {
      id: "palette.image-placement",
      title: "切换图片存放位置",
      keywords: ["image placement", "assets", "tupian", "cunfang", "image"],
      state: IMAGE_PLACEMENT_LABELS[imagePlacement],
      run: cycleImagePlacement,
    },
    {
      id: "palette.page-width",
      title: "切换页宽",
      keywords: ["page width", "yekuan"],
      state:
        pageWidth === "standard" ? "标准" : pageWidth === "wide" ? "宽幅" : "全宽",
      run: cyclePageWidth,
    },
    {
      id: "palette.zoom-reset",
      title: "重置正文字号",
      keywords: ["zoom", "zihao", "reset"],
      state: `${Math.round(editorZoom * 100)}%`,
      run: resetEditorZoom,
    },
    {
      id: "palette.source",
      title: "切换源码视图",
      keywords: ["source", "yuanma", "markdown source", "ctrl+/"],
      state: markdownSourceMode ? "开" : "关",
      run: () => setMarkdownSourceMode((v) => !v),
    },
    {
      id: "palette.focus",
      title: "切换沉浸专注",
      keywords: ["focus", "chenjin", "zhuanzhu", "ctrl+\\"],
      state: focusMode ? "开" : "关",
      run: () => setFocusMode((v) => !v),
    },
    {
      id: "palette.reading",
      title: "切换阅读模式",
      keywords: ["reading", "yuedu", "yuedu moshi", "reading mode", "ctrl+shift+r"],
      state: readingMode ? "开" : "关",
      run: toggleReadingMode,
    },
    {
      id: "palette.add-frontmatter",
      title: "添加文档属性",
      keywords: ["frontmatter", "properties", "shuxing", "tianjia shuxing", "yaml"],
      state: activeSession?.editorKind === "md" ? undefined : "需 Markdown",
      run: () => {
        if (!activeSession || activeSession.editorKind !== "md") {
          showToast("请先打开 Markdown 文档");
          return;
        }
        if (activeSession.isLargeFile) {
          showToast("大文件只读保护模式下无法添加属性", null, {
            type: "warning",
          });
          return;
        }
        if (markdownSourceMode) setMarkdownSourceMode(false);
        setAddFrontmatterSeq((v) => v + 1);
      },
    },
    {
      id: "palette.paragraph-focus",
      title: "切换段落专注",
      keywords: ["paragraph focus", "duanluo", "f8"],
      state: paragraphFocus ? "开" : "关",
      run: () => setParagraphFocus((v) => !v),
    },
    {
      id: "palette.typewriter",
      title: "切换打字机模式",
      keywords: ["typewriter", "daziji"],
      state: typewriterMode ? "开" : "关",
      run: () => setTypewriterMode((v) => !v),
    },
    {
      id: "palette.doc-info-row",
      title: "切换文档信息行",
      keywords: ["doc info", "document info", "文档信息", "信息行"],
      state: docInfoRow ? "开" : "关",
      run: () => setDocInfoRow((v) => !v),
    },
    {
      id: "palette.outline",
      title: "切换大纲面板",
      keywords: ["outline", "dagang"],
      state: rightPanel === "outline" ? "开" : "关",
      run: () =>
        setRightPanel((prev) => (prev === "outline" ? "none" : "outline")),
    },
    {
      id: "palette.comments-panel",
      title: "切换评论面板",
      keywords: ["comments", "comment", "pinglun", "pizhu"],
      state:
        rightPanel === "comments"
          ? "开"
          : unresolvedCommentCount > 0
            ? `${unresolvedCommentCount} 条未解决`
            : "关",
      run: () =>
        setRightPanel((prev) => (prev === "comments" ? "none" : "comments")),
    },
    {
      id: "palette.comment-document",
      title: "评论整篇文档",
      keywords: ["comment document", "comments document", "zhengpian", "pinglun"],
      state: commentDocumentCommandState,
      run: () => {
        if (commentCreateDisabledReason) {
          showToast(commentCreateDisabledReason, null, { type: "warning" });
          return;
        }
        createDocumentDraft();
      },
    },
    {
      id: "palette.comments-on-demand",
      title: "评论栏：需要时打开",
      keywords: ["comment", "pinglun", "need", "xuyaoshi", "on-demand"],
      state: commentsOpenMode === "on-demand" ? "开" : "关",
      run: toggleCommentsOpenMode,
    },
    {
      id: "palette.folder-comments",
      title: "查看文件夹评论…",
      keywords: ["comment", "pinglun", "folder", "wenjianjia", "kanpinglun"],
      state: activeRoot ? undefined : "需文件夹",
      run: () => {
        if (!activeRoot) {
          showToast("请先打开一个文件夹");
          return;
        }
        void openFolderComments(activeRoot.path);
      },
    },
    {
      id: "palette.export-html",
      title: "导出 HTML",
      keywords: ["export", "html", "daochu"],
      state: activeSession ? undefined : "无文档",
      run: runExportHtml,
    },
    {
      id: "palette.export-markdown",
      title: "导出 Markdown…",
      keywords: ["export", "markdown", "md", "daochu", "fuzhi"],
      state:
        activeSession?.editorKind === "md" ? undefined : "无 Markdown 文档",
      run: () => {
        if (activeSessionRef.current?.editorKind === "md") {
          setExportMarkdownOpen(true);
        }
      },
    },
    {
      id: "palette.export-folder-zip",
      title: FOLDER_ZIP_COPY.menuLabel,
      keywords: ["export", "zip", "daochu", "wenjianjia", "yasuo", "folder zip", "压缩包"],
      state: exportingFolder
        ? FOLDER_ZIP_COPY.palette.exporting
        : activeRoot
          ? undefined
          : FOLDER_ZIP_COPY.palette.needFolder,
      run: () => {
        void handleExportFolderZip(activeRootKey);
      },
    },
    {
      id: "palette.print",
      title: "打印 / 另存为 PDF",
      keywords: ["print", "pdf", "dayin"],
      run: runPrint,
    },
    {
      id: "palette.copy-rich",
      title: "复制为富文本",
      keywords: ["copy rich text", "fu wenben", "clipboard"],
      run: runCopyRichText,
    },
    {
      id: "palette.encoding",
      title: "切换保存编码",
      keywords: ["encoding", "bianma", "utf-8", "gb18030"],
      state: activeSession?.encoding.toUpperCase(),
      run: cycleEncoding,
    },
    {
      id: "palette.eol",
      title: "切换换行符",
      keywords: ["eol", "line ending", "huanhangfu", "crlf", "lf"],
      state: activeSession?.eol.toUpperCase(),
      run: toggleEol,
    },
    {
      id: "palette.reveal",
      title: "在资源管理器中显示",
      keywords: ["reveal", "explorer", "ziyuan guanliqi"],
      run: () => void handleRevealInExplorer(),
    },
    {
      id: "palette.copy-path",
      title: "复制文件路径",
      keywords: ["copy path", "lujing"],
      run: () => void handleCopyFilePath(),
    },
    {
      id: "palette.shortcuts",
      title: "快捷键速查",
      keywords: ["shortcuts", "kuaijiejian"],
      run: () => setShortcutsOpen(true),
    },
    createQuickNotePaletteCommand(quickNoteSummary, openQuickNoteSettings),
    {
      id: "palette.check-updates",
      title: "检查更新",
      keywords: ["update", "gengxin", "check updates"],
      state: checkingUpdates ? "检查中…" : undefined,
      run: () => void checkUpdates(true),
    },
  ];

  const paletteCommands: PaletteCommand[] = applyKeybindingBadges(
    basePaletteCommands,
    keybindings.keymap,
  );

  const externalDropTargetName =
    externalDrag.target && activeRoot
      ? externalDrag.target.kind === "root"
        ? activeRoot.name
        : externalDrag.target.kind === "dir"
          ? baseNameOf(externalDrag.target.relPath)
          : externalDrag.target.destRelDir === ""
            ? activeRoot.name
            : baseNameOf(externalDrag.target.destRelDir)
      : "";
  const externalDropChip =
    externalDrag.active && externalDrag.target !== null
      ? formatDragImportChip(externalDropTargetName)
      : null;
  const reducedMotion = prefersReducedMotion();

  return (
    <div
      className={`app-shell ${focusMode ? "focus-mode" : ""}${
        readingMode ? " reading-mode" : ""
      }`}
    >
      {sidebarOpen && !focusMode && (
        <>
          <Sidebar
            width={sidebarWidth}
            roots={sidebarRoots}
            activeRootKey={activeRootKey}
            recentFiles={recentFiles}
            activePath={activeSession?.path ?? null}
            onOpenFile={() => void handleOpenFileDialog()}
            onAddFolder={() => void handleOpenFolderDialog()}
            onToggleRootActive={(rootKey) => handleSetActiveRoot(rootKey)}
            onOpenOverview={(rootKey, relDir) => {
              const root = roots.find(
                (item) => rootKeyOf(item.path) === rootKey,
              );
              if (root) openFolderOverview(root.path, relDir);
            }}
            onRefreshFolder={(rootKey) => void refreshRoot(rootKey)}
            onToggleRootPinned={(rootKey, pinned) =>
              handleToggleRootPinned(rootKey, pinned)
            }
            onToggleRootCollapsed={(rootKey, collapsed) =>
              handleToggleRootCollapsed(rootKey, collapsed)
            }
            onRemoveRoot={(rootKey) => void handleRemoveRoot(rootKey)}
            onSelectFile={(rootKey, relPath, split) => {
              const root = roots.find(
                (item) => rootKeyOf(item.path) === rootKey,
              );
              if (!root) return;
              void openPath(
                joinFolderPath(root.path, relPath),
                split ? { split: true } : undefined,
              );
            }}
            onOpenRecent={(path, split) =>
              void openPath(path, split ? { split: true } : undefined)
            }
            onRemoveRecent={(path) => void handleRemoveRecent(path)}
            onRenamePath={(rootKey, relPath, newName) =>
              void handleRenamePath(rootKey, relPath, newName)
            }
            onTrashPath={(rootKey, relPath, isDir) =>
              void handleTrashPath(rootKey, relPath, isDir)
            }
            onCreateEntry={(rootKey, parentRel, name, kind) =>
              void handleCreateEntry(rootKey, parentRel, name, kind)
            }
            pinnedPaths={pinnedPaths}
            sortPrefs={sidebarSortPrefs}
            onSetGlobalSortMode={(mode) => void handleSetGlobalSortMode(mode)}
            onSetFolderSortOverride={(folderPath, mode) =>
              void handleSetFolderSortOverride(folderPath, mode)
            }
            onSetManualSortOrder={(parentPath, names) =>
              void handleSetManualSortOrder(parentPath, names)
            }
            onTogglePinned={(absPath, pinned) =>
              void handleTogglePinned(absPath, pinned)
            }
            onMovePath={(source, dest) => void handleMovePath(source, dest)}
            onRevealRoot={(rootKey) => {
              const root = roots.find(
                (item) => rootKeyOf(item.path) === rootKey,
              );
              if (root) void revealPath(root.path);
            }}
            onExportRootZip={(rootKey) =>
              void handleExportFolderZip(rootKey)
            }
            onCleanupUnusedAssets={(rootKey) =>
              void handleFindUnusedAssets(rootKey)
            }
            onShowFolderComments={(folderPath) =>
              void openFolderComments(folderPath)
            }
            externalDropTarget={externalDrag.target}
            externalDropActive={externalDrag.active}
            dragImportJob={dragImportJob}
            onCancelDragImport={cancelDragImport}
            expandDirRequest={expandDirRequest}
            openFileShortcut={shortcutLabelFor(keybindings.keymap, "file.open")}
            openFolderShortcut={shortcutLabelFor(
              keybindings.keymap,
              "file.openFolder",
            )}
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
              closeTabHint={shortcutLabelFor(keybindings.keymap, "tabs.close")}
            />
          )}

          <div className="top-bar-actions">
            <button
              type="button"
              className="icon-btn"
              title={labelWithShortcut(
                "新建文档",
                shortcutLabelFor(keybindings.keymap, "file.new"),
              )}
              onClick={handleNewUntitled}
            >
              <FilePlus2 size={15} />
            </button>
            <button
              type="button"
              className="icon-btn"
              title={labelWithShortcut(
                "文件速开与全文检索",
                shortcutLabelFor(keybindings.keymap, "view.quickOpen"),
              )}
              onClick={() => setSearchModal("files")}
            >
              <Search size={15} />
            </button>
            <button
              type="button"
              className={`icon-btn ${rightPanel === "outline" ? "active" : ""}`}
              title="侧栏：大纲"
              onClick={() =>
                setRightPanel((prev) =>
                  prev === "outline" ? "none" : "outline",
                )
              }
            >
              <PanelRight size={15} />
            </button>
            <button
              type="button"
              className={`icon-btn comment-top-btn${
                rightPanel === "comments" ? " active" : ""
              }`}
              title={
                unresolvedCommentCount > 0
                  ? `评论（${unresolvedCommentCount} 条未解决）`
                  : "侧栏：评论"
              }
              aria-label={
                unresolvedCommentCount > 0
                  ? `评论（${unresolvedCommentCount} 条未解决）`
                  : "侧栏：评论"
              }
              onClick={() =>
                setRightPanel((prev) =>
                  prev === "comments" ? "none" : "comments",
                )
              }
            >
              <MessageSquare size={15} />
              {unresolvedCommentCount > 0 && (
                <span className="top-bar-badge" aria-hidden="true">
                  {unresolvedCommentCount > 99 ? "99+" : unresolvedCommentCount}
                </span>
              )}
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
                className={`right-drawer${
                  rightPanel === "comments" ? " comments-drawer" : ""
                }`}
                style={{
                  width: rightWidth,
                  minWidth: rightWidth,
                  flex: "0 0 auto",
                }}
              >
                <div className="drawer-tabs" role="tablist">
                  {(
                    [
                      { id: "outline", label: "大纲" },
                      {
                        id: "comments",
                        label: "评论",
                        badge: unresolvedCommentCount,
                      },
                    ] as Array<{
                      id: RightPanelTab;
                      label: string;
                      badge?: number;
                    }>
                  ).map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={rightPanel === tab.id}
                      className={rightPanel === tab.id ? "active" : ""}
                      onClick={() => setRightPanel(tab.id)}
                    >
                      {tab.label}
                      {tab.badge !== undefined && tab.badge > 0 && (
                        <span className="drawer-tab-badge" aria-hidden="true">
                          {tab.badge > 99 ? "99+" : tab.badge}
                        </span>
                      )}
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
                      activeIndex={activeOutlineIndex}
                      onSelectItem={handleOutlineClick}
                    />
                  ) : (
                    <div className="right-panel-body">
                      <div className="panel-empty">请先打开一篇文档以查看大纲</div>
                    </div>
                  ))}

                <CommentsPanel
                  session={activeSession}
                  docKey={activeDocKey}
                  comments={activeComments}
                  loading={activeLoading}
                  error={activeError}
                  resolutions={activeResolutions}
                  draft={activeDraft}
                  draftFocusSeq={draftFocusSeq}
                  activeCommentId={activeCommentId}
                  relocatingCommentId={relocatingCommentId}
                  commentsOpenMode={commentsOpenMode}
                  pendingFocus={
                    pendingCommentFocus &&
                    activeDocKey === pendingCommentFocus.docKey
                      ? pendingCommentFocus
                      : null
                  }
                  readingMode={readingMode}
                  creationDisabledReason={commentCreateDisabledReason}
                  activeTab={rightPanel === "comments"}
                  onSetActiveComment={setActiveComment}
                  onRetry={retryActiveComments}
                  onLocate={requestLocateComment}
                  onConsumePendingFocus={consumePendingCommentFocus}
                  onCreateDocumentDraft={createDocumentDraft}
                  onDraftBodyChange={updateDraftBody}
                  onSubmitDraft={submitDraft}
                  onCancelDraft={cancelDraft}
                  onReplyComment={replyComment}
                  onEditComment={editComment}
                  onResolveComment={resolveComment}
                  onDeleteComment={deleteComment}
                  onCopyQuote={copyQuote}
                  onStartRelocate={startRelocate}
                  onCancelRelocate={cancelRelocate}
                  onToggleOpenMode={toggleCommentsOpenMode}
                />
              </aside>
            </>
          )}
        </div>

        {!focusMode && (
        <StatusBar
          session={activeSession?.kind === "overview" ? null : activeSession}
          selectedText={selectedText}
          markdownSourceMode={markdownSourceMode}
          htmlPreviewMode={htmlPreviewKeys.has(
            `${paneLayout.activePane}::${activeKey}`,
          )}
          appearancePresetLabel={presetLabel(appearance.effectivePreset)}
          appearanceResolved={appearance.resolved}
          appearanceColorMode={appearance.settings.colorScheme}
          focusMode={focusMode}
          paragraphFocus={paragraphFocus}
          typewriterMode={typewriterMode}
          docInfoRow={docInfoRow}
          pageWidth={pageWidth}
          editorZoom={editorZoom}
          readingMode={readingMode}
          vimMode={editorPrefs.vimMode}
          onDisableVimMode={() => {
            void editorPrefsStore?.update({ vimMode: false });
          }}
          commentsOnDemand={commentsOpenMode === "on-demand"}
          commentCreateDisabledReason={commentCreateDisabledReason}
          onCommentDocument={() => {
            if (commentCreateDisabledReason) {
              showToast(commentCreateDisabledReason, null, { type: "warning" });
              return;
            }
            createDocumentDraft();
          }}
          onToggleCommentsOnDemand={toggleCommentsOpenMode}
          canGoBack={canGoBack}
          canGoForward={canGoForward}
          onNavigateBack={handleNavigateBack}
          onNavigateForward={handleNavigateForward}
          rootLabel={activeLocationLabel}
          checkingUpdates={checkingUpdates}
          autoCheckUpdates={autoCheckUpdates}
          availableUpdateVersion={updateInfo?.version ?? null}
          onToggleMarkdownSourceMode={() => setMarkdownSourceMode((v) => !v)}
          onToggleHtmlPreview={() =>
            toggleHtmlPreview(paneLayout.activePane, activeKey ?? "")
          }
          onToggleReadingMode={toggleReadingMode}
          onSaveAs={() => {
            const current = activeSessionRef.current;
            if (current) void saveAsSession(current);
          }}
          onCycleEncoding={(next) => void handleEncodingChange(next)}
          onToggleEol={(next) => void handleEolChange(next)}
          onOpenAppearance={openAppearance}
          onSetColorScheme={(mode) => void appearance.setColorScheme(mode)}
          onToggleFocusMode={() => setFocusMode((v) => !v)}
          onToggleParagraphFocus={() => setParagraphFocus((v) => !v)}
          onToggleTypewriterMode={() => setTypewriterMode((v) => !v)}
          onToggleDocInfoRow={() => setDocInfoRow((v) => !v)}
          onCyclePageWidth={cyclePageWidth}
          onResetEditorZoom={resetEditorZoom}
          onOpenShortcuts={() => setShortcutsOpen(true)}
          onOpenQuickNote={openQuickNoteSettings}
          quickNoteSummary={quickNoteSummary}
          onOpenEditorPrefs={openEditorPrefs}
          openPresentation={openPresentation.openPresentation}
          onSetOpenPresentation={openPresentation.setOpenPresentation}
          traySettings={traySettings.traySettings}
          onSetTraySettings={traySettings.setTraySettings}
          isDesktopRuntime={ipc.isDesktopRuntime}
          readingShortcut={shortcutLabelFor(keybindings.keymap, "view.toggleReading")}
          paragraphFocusShortcut={shortcutLabelFor(
            keybindings.keymap,
            "view.paragraphFocus",
          )}
          focusShortcut={shortcutLabelFor(keybindings.keymap, "view.toggleFocus")}
          onCopyRichText={runCopyRichText}
          onExportHtml={runExportHtml}
          onExportMarkdown={() => {
            if (activeSessionRef.current?.editorKind === "md") {
              setExportMarkdownOpen(true);
            }
          }}
          folderName={activeRoot ? activeRoot.name : null}
          exportingFolder={exportingFolder}
          onExportFolderZip={() => void handleExportFolderZip(activeRootKey)}
          onOpenFolderOverview={
            activeRoot
              ? () => openFolderOverview(activeRoot.path, "")
              : undefined
          }
          folderZipJob={folderZipJob}
          onCancelFolderZip={cancelFolderZipExport}
          onPrint={runPrint}
          onRevealInExplorer={() => {
            if (activeRoot) void revealPath(activeRoot.path);
          }}
          onCopyFilePath={() => void handleCopyFilePath()}
          onCheckUpdates={() => void checkUpdates(true)}
          onToggleAutoCheckUpdates={handleToggleAutoCheckUpdates}
          onOpenUpdate={() => setUpdateOpen(true)}
          onOpenTrash={openTrashPanel}
          onOpenTemplates={openTemplatePicker}
          onOpenImportWizard={openImportWizard}
          menuButtonRef={statusOverflowButtonRef}
        />
        )}
      </main>

      <ExternalDropLayer
        active={externalDrag.active || overlayReleasing}
        target={externalDrag.active ? externalDrag.target : null}
        chip={externalDropChip}
        pointer={externalDrag.pointer}
        pill={
          externalDrag.active && externalDrag.target === null
            ? DRAG_IMPORT_COPY.pillMainArea
            : null
        }
        releasing={overlayReleasing}
        ripple={dropRipple}
        reducedMotion={reducedMotion}
      />

      {searchModal !== "closed" && (
        <SearchModal
          key={searchSeed || "search"}
          mode={searchModal}
          roots={searchRoots}
          activeRootKey={activeRootKey}
          scope={searchScope}
          onScopeChange={setSearchScope}
          tabs={tabs.map((tab) => ({
            key: tab.key,
            path: tab.path,
            fileName: tab.fileName,
            content: tab.content,
          }))}
          recentFiles={recentFiles}
          quickOpenShortcut={shortcutLabelFor(keybindings.keymap, "view.quickOpen")}
          fullTextShortcut={shortcutLabelFor(
            keybindings.keymap,
            "view.fullTextSearch",
          )}
          initialQuery={searchSeed}
          onClose={() => {
            setSearchSeed("");
            setSearchModal("closed");
          }}
          onSwitchMode={(m) => setSearchModal(m)}
          onSelectResult={(target, options) => {
            void openPath(target.absPath, {
              jumpLine: target.line,
              jumpKeyword: target.keyword,
              ...toOpenPathIntent(options),
            });
          }}
          onSelectTabKey={(key, options) => {
            if (options?.split) {
              handleOpenInSplit(key);
            } else if (options?.background) {
              applyPaneLayout((layout) =>
                addTabToPaneBackground(layout, layout.activePane, key),
              );
            } else {
              const pane: PaneId = paneLayout.left.keys.includes(key)
                ? "left"
                : "right";
              handleSelectPaneTab(pane, key);
            }
          }}
        />
      )}

      {shortcutsOpen && (
        <ShortcutsModal
          keybindings={keybindings}
          onClose={() => setShortcutsOpen(false)}
        />
      )}

      {exportMarkdownOpen && (
        <ExportMarkdownModal
          onClose={() => setExportMarkdownOpen(false)}
          onConfirm={(scope) => {
            setExportMarkdownOpen(false);
            void exportMarkdownCopy(scope);
          }}
        />
      )}

      <ToastHost />
      <ConfirmHost />
      <TrayHintDialogHost />

      <CommandPalette
        open={commandPaletteOpen}
        commands={paletteCommands}
        onClose={() => setCommandPaletteOpen(false)}
      />

      {folderComments.root && (
        <FolderCommentsDialog
          rootPath={folderComments.root}
          loading={folderComments.loading}
          error={folderComments.error}
          data={folderComments.data}
          onClose={closeFolderComments}
          onRetry={retryFolderComments}
          onJump={jumpToFolderComment}
        />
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

      {quickNoteSettingsOpen && (
        <QuickNoteSettingsModal
          controller={quickNote}
          keymap={keybindings.keymap}
          openFolderPath={activeRootAuthorized?.path ?? null}
          openFolderName={activeRootAuthorized?.name ?? null}
          returnFocusRef={statusOverflowButtonRef}
          onClose={closeQuickNoteSettings}
        />
      )}

      {editorPrefsOpen && editorPrefsStore && (
        <EditorPrefsModal
          store={editorPrefsStore}
          returnFocusRef={statusOverflowButtonRef}
          onClose={closeEditorPrefs}
        />
      )}

      {appearanceOpen && (
        <AppearanceModal
          settings={appearance.settings}
          effectivePreset={appearance.effectivePreset}
          resolved={appearance.resolved}
          customThemes={appearance.customThemes}
          ignored={appearance.ignored}
          parsed={appearance.parsed}
          activeIssues={appearance.activeIssues}
          activeIssueTotal={appearance.activeIssueTotal}
          fallbackReason={appearance.fallbackReason}
          isDesktop={appearance.isDesktop}
          themeDisplayName={appearance.themeDisplayName}
          onOpened={appearance.refreshCustomThemes}
          returnFocusRef={statusOverflowButtonRef}
          onClose={closeAppearance}
          onSelectPreset={(preset) => appearance.setPreset(preset)}
          onSelectColorMode={(mode) => appearance.setColorScheme(mode)}
          onResetAppearance={appearance.resetAppearance}
          onReloadThemes={appearance.reloadThemes}
          onImportTheme={appearance.importTheme}
          onOpenThemesDir={appearance.openThemesDir}
          onDeleteTheme={appearance.deleteTheme}
          onReadThemeSource={appearance.readThemeSource}
          onSaveTheme={appearance.saveTheme}
        />
      )}

      {templatePickerOpen && (
        <TemplatePickerModal
          folder={activeRootAuthorized}
          tree={activeRootTree}
          activePath={activeSession?.path ?? null}
          refreshFolder={refreshFolder}
          onClose={closeTemplatePicker}
          onCreate={handleCreateFromTemplate}
        />
      )}

      {importWizardOpen && (
        <ImportWizardModal
          folder={activeRootAuthorized}
          tree={activeRootTree}
          refreshFolder={refreshFolder}
          openFolderPath={openFolderPath}
          onImported={handleImportCompleted}
          onClose={closeImportWizard}
          returnFocusRef={statusOverflowButtonRef}
        />
      )}

      {trashOpen && (
        <TrashPanel
          open={trashOpen}
          onClose={closeTrashPanel}
          retentionDays={trashRetentionDays}
          onRetentionDaysChange={setTrashRetentionDays}
          refreshKey={trashVersion}
          onFolderOpened={(picked) => openFolderPath(picked)}
          onRestored={handleTrashRestored}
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
