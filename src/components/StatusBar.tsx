import { isKeyRecording } from "../core/keyRecording";
import {
  getVimStatusSnapshot,
  subscribeVimModeStatus,
} from "../core/vimStatusStore";
import {
  getMultiCursorStatusSnapshot,
  subscribeMultiCursorStatus,
} from "../core/multiCursorStatusStore";
import type { VimMode } from "../core/vim/types";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import {
  AlignCenter,
  ArrowLeft,
  ArrowLeftRight,
  ArrowRight,
  ArrowUpCircle,
  BookOpen,
  Code2,
  Copy,
  FileArchive,
  FileDown,
  FilePlus2,
  FileText,
  FolderInput,
  FolderOpen,
  Info,
  Keyboard,
  LayoutGrid,
  Maximize2,
  MessageSquare,
  Minimize2,
  Monitor,
  Moon,
  MoreHorizontal,
  Palette,
  Pilcrow,
  Printer,
  RefreshCw,
  Save,
  SlidersHorizontal,
  StickyNote,
  Sun,
  Trash2,
  Type,
} from "lucide-react";
import { countWords, type WordCountStats } from "../core/wordCount";
import { htmlPreviewState } from "../core/staticHtmlSafety";
import {
  FOLDER_ZIP_COPY,
  type FolderZipJobState,
} from "../core/folderZipExport";
import type {
  DocumentSession,
  FileEncoding,
  FileEol,
  PageWidthMode,
} from "../types/document";
import type { ColorMode, ResolvedColorScheme } from "../core/theme";
import type {
  OpenPresentation,
  TraySettingsPatch,
  TraySettingsView,
} from "../ipc/commands";

interface StatusBarProps {
  session: DocumentSession | null;
  /** Selected text in the active editor, empty when the caret is collapsed. */
  selectedText?: string;
  markdownSourceMode: boolean;
  htmlPreviewMode: boolean;
  /** Display name of the active preset (e.g. 宣纸白). */
  appearancePresetLabel: string;
  /** Resolved light/dark scheme (never "system"). */
  appearanceResolved: ResolvedColorScheme;
  /** Persisted color mode (light / dark / system). */
  appearanceColorMode: ColorMode;
  focusMode: boolean;
  paragraphFocus: boolean;
  typewriterMode: boolean;
  docInfoRow: boolean;
  pageWidth: PageWidthMode;
  editorZoom: number;
  readingMode: boolean;
  vimMode?: boolean;
  onDisableVimMode?: () => void;
  /** Comments panel uses the "open on demand" preference. */
  commentsOnDemand: boolean;
  /** Reason document comments cannot be created right now, if any. */
  commentCreateDisabledReason: string | null;
  onCommentDocument: () => void;
  onToggleCommentsOnDemand: () => void;
  /** Active pane has an older / newer entry in its navigation history. */
  canGoBack?: boolean;
  canGoForward?: boolean;
  onNavigateBack?: () => void;
  onNavigateForward?: () => void;
  rootLabel: string;
  checkingUpdates: boolean;
  autoCheckUpdates: boolean;
  availableUpdateVersion: string | null;
  onToggleMarkdownSourceMode: () => void;
  onToggleHtmlPreview: () => void;
  onToggleReadingMode: () => void;
  onSaveAs: () => void;
  onCycleEncoding: (next: FileEncoding) => void;
  onToggleEol: (next: FileEol) => void;
  onOpenAppearance: () => void;
  onSetColorScheme: (mode: ColorMode) => void;
  onToggleFocusMode: () => void;
  onToggleParagraphFocus: () => void;
  onToggleTypewriterMode: () => void;
  onToggleDocInfoRow: () => void;
  onCyclePageWidth: () => void;
  onResetEditorZoom: () => void;
  onOpenShortcuts: () => void;
  onOpenQuickNote?: () => void;
  quickNoteSummary?: string;
  /** Open the Quiet writing preferences dialog (optional entry). */
  onOpenEditorPrefs?: () => void;
  openPresentation?: OpenPresentation;
  onSetOpenPresentation?: (value: OpenPresentation) => void;
  traySettings?: TraySettingsView;
  onSetTraySettings?: (patch: TraySettingsPatch) => void;
  /** Whether the app runs inside the Tauri desktop shell (not browser preview). */
  isDesktopRuntime?: boolean;
  readingShortcut?: string | null;
  paragraphFocusShortcut?: string | null;
  focusShortcut?: string | null;
  onCopyRichText: () => void;
  onExportHtml: () => void;
  onExportMarkdown: () => void;
  /** Open folder name, or null when no folder is open. */
  folderName: string | null;
  /** Save dialog or ZIP export is in progress in this window. */
  exportingFolder: boolean;
  onExportFolderZip: () => void;
  /** Open the active root's folder overview tab (optional entry). */
  onOpenFolderOverview?: () => void;
  /** Active folder ZIP job; null/undefined when idle. */
  folderZipJob?: FolderZipJobState | null;
  onCancelFolderZip?: () => void;
  onPrint: () => void;
  onRevealInExplorer: () => void;
  onCopyFilePath: () => void;
  onCheckUpdates: () => void;
  onToggleAutoCheckUpdates: () => void;
  onOpenUpdate: () => void;
  onOpenTrash: () => void;
  onOpenTemplates: () => void;
  onOpenImportWizard: () => void;
  /** Optional handle to the overflow-menu trigger (focus-return fallback). */
  menuButtonRef?: RefObject<HTMLButtonElement>;
}

const VIM_MODE_LABELS: Record<VimMode, string> = {
  normal: "Normal",
  insert: "Insert",
  visual: "Visual",
  "visual-line": "Visual-Line",
};

const VIM_MODE_TEXTS: Record<VimMode, string> = {
  normal: "NORMAL",
  insert: "INSERT",
  visual: "VISUAL",
  "visual-line": "V-LINE",
};

function vimBadgeText(mode: VimMode): string {
  return VIM_MODE_TEXTS[mode];
}

function vimBadgeLabel(mode: VimMode): string {
  return `Vim 模式：${VIM_MODE_LABELS[mode]}（点击关闭 Vim 模式）`;
}

const PAGE_WIDTH_LABELS: Record<PageWidthMode, string> = {
  standard: "标准",
  wide: "宽幅",
  full: "全宽",
};

const ENCODING_LABELS: Record<FileEncoding, string> = {
  "utf-8": "UTF-8",
  "utf-8-bom": "UTF-8 BOM",
  gb18030: "GB18030",
  "utf-16le": "UTF-16 LE",
  "utf-16be": "UTF-16 BE",
};

const ENCODING_ORDER: FileEncoding[] = ["utf-8", "utf-8-bom", "gb18030"];

/** Trailing debounce for word/selection counts while typing or selecting. */
const WORD_COUNT_DEBOUNCE_MS = 160;

function formatSaveStatus(session: DocumentSession): string {
  if (!session.path && session.saveState === "clean") return "未保存";
  switch (session.saveState) {
    case "saving":
      return "正在保存…";
    case "dirty":
      return "待保存";
    case "external_conflict":
      return "外部变更冲突";
    case "error":
      return session.errorMessage ?? "保存失败";
    case "saved":
      return session.lastSavedAt
        ? `已保存 ${new Date(session.lastSavedAt).toLocaleTimeString([], {
            hour: "2-digit",
            minute: "2-digit",
          })}`
        : "已保存";
    default:
      return "已保存";
  }
}

export function StatusBar({
  session,
  selectedText = "",
  markdownSourceMode,
  htmlPreviewMode,
  appearancePresetLabel,
  appearanceResolved,
  appearanceColorMode,
  focusMode,
  paragraphFocus,
  typewriterMode,
  docInfoRow,
  pageWidth,
  editorZoom,
  readingMode,
  vimMode = false,
  onDisableVimMode,
  commentsOnDemand,
  commentCreateDisabledReason,
  onCommentDocument,
  onToggleCommentsOnDemand,
  canGoBack = false,
  canGoForward = false,
  onNavigateBack,
  onNavigateForward,
  rootLabel,
  checkingUpdates,
  autoCheckUpdates,
  availableUpdateVersion,
  onToggleMarkdownSourceMode,
  onToggleHtmlPreview,
  onToggleReadingMode,
  onSaveAs,
  onCycleEncoding,
  onToggleEol,
  onOpenAppearance,
  onSetColorScheme,
  onToggleFocusMode,
  onToggleParagraphFocus,
  onToggleTypewriterMode,
  onToggleDocInfoRow,
  onCyclePageWidth,
  onResetEditorZoom,
  onOpenShortcuts,
  onOpenQuickNote,
  quickNoteSummary = "未启用",
  onOpenEditorPrefs,
  openPresentation = "otherScreen",
  onSetOpenPresentation,
  traySettings,
  onSetTraySettings,
  isDesktopRuntime = false,
  readingShortcut = null,
  paragraphFocusShortcut = null,
  focusShortcut = null,
  onCopyRichText,
  onExportHtml,
  onExportMarkdown,
  folderName,
  exportingFolder,
  onExportFolderZip,
  onOpenFolderOverview,
  folderZipJob = null,
  onCancelFolderZip,
  onPrint,
  onRevealInExplorer,
  onCopyFilePath,
  onCheckUpdates,
  onToggleAutoCheckUpdates,
  onOpenUpdate,
  onOpenTrash,
  onOpenTemplates,
  onOpenImportWizard,
  menuButtonRef,
}: StatusBarProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);

  // Counts are derived asynchronously: a tab switch refreshes them before
  // paint, while typing/selection changes coalesce behind a short debounce so
  // long documents never recount on every keystroke.
  const sessionKey = session?.key ?? null;
  const sessionContent = session?.content;
  const contentText = sessionContent ?? "";
  const [stats, setStats] = useState<WordCountStats>(() =>
    countWords(contentText),
  );
  const wordStatsAppliedRef = useRef<{ key: string | null; content: string }>({
    key: sessionKey,
    content: contentText,
  });
  const [selectedCount, setSelectedCount] = useState(() =>
    selectedText ? countWords(selectedText).words : 0,
  );
  const selectedCountAppliedRef = useRef<{ key: string | null; text: string }>({
    key: sessionKey,
    text: selectedText ?? "",
  });

  useLayoutEffect(() => {
    const applied = wordStatsAppliedRef.current;
    if (applied.key === sessionKey && applied.content === contentText) return;
    if (applied.key !== sessionKey) {
      // Tab switch: refresh immediately (before paint).
      wordStatsAppliedRef.current = { key: sessionKey, content: contentText };
      setStats(countWords(contentText));
      return;
    }
    const timer = window.setTimeout(() => {
      wordStatsAppliedRef.current = { key: sessionKey, content: contentText };
      setStats(countWords(contentText));
    }, WORD_COUNT_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [sessionKey, contentText]);

  useLayoutEffect(() => {
    const text = selectedText ?? "";
    const applied = selectedCountAppliedRef.current;
    if (applied.key !== sessionKey) {
      // App clears the selection on tab switch; never show the previous
      // document's selection count for the newly active tab.
      selectedCountAppliedRef.current = { key: sessionKey, text: "" };
      setSelectedCount(0);
      return;
    }
    if (applied.text === text) return;
    const timer = window.setTimeout(() => {
      selectedCountAppliedRef.current = { key: sessionKey, text };
      setSelectedCount(text ? countWords(text).words : 0);
    }, WORD_COUNT_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [sessionKey, selectedText]);

  const countLabel =
    selectedCount > 0
      ? `已选 ${selectedCount} 字 · 共 ${stats.words} 字`
      : `${stats.words} 字 · 约 ${stats.readingMinutes} 分钟`;

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (isKeyRecording()) return;
      if (e.key === "Escape") setMenuOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

  const nextEncoding = (): FileEncoding => {
    if (!session) return "utf-8";
    const idx = ENCODING_ORDER.indexOf(session.encoding);
    return ENCODING_ORDER[(idx + 1) % ENCODING_ORDER.length];
  };

  const runAndClose = (action: () => void) => () => {
    setMenuOpen(false);
    action();
  };

  const isHtmlFile = useMemo(
    () =>
      session?.editorKind === "code" &&
      !session.isLargeFile &&
      htmlPreviewState(session.extension, session.content) !== "none",
    [
      session?.editorKind,
      session?.isLargeFile,
      session?.extension,
      session?.content,
    ],
  );

  const folderZipText = folderZipJob
    ? folderZipJob.phase === "scanning"
      ? FOLDER_ZIP_COPY.progress.scanning
      : `${FOLDER_ZIP_COPY.progress.writing(folderZipJob.folderName)} ${FOLDER_ZIP_COPY.progress.counter(folderZipJob.processed, folderZipJob.total)}`
    : "";
  const folderZipPercent =
    folderZipJob &&
    folderZipJob.phase === "writing" &&
    folderZipJob.total > 0
      ? Math.min(
          100,
          Math.max(0, (folderZipJob.processed / folderZipJob.total) * 100),
        )
      : 0;

  const vimStatus = useSyncExternalStore(
    subscribeVimModeStatus,
    getVimStatusSnapshot,
    getVimStatusSnapshot,
  );
  const effectiveVimMode =
    vimMode && vimStatus.mode !== null && vimStatus.editorId !== null
      ? vimStatus.mode
      : null;
  const multiCursorStatus = useSyncExternalStore(
    subscribeMultiCursorStatus,
    getMultiCursorStatusSnapshot,
    getMultiCursorStatusSnapshot,
  );
  const multiCursorCount =
    multiCursorStatus.editorId !== null && multiCursorStatus.count >= 2
      ? multiCursorStatus.count
      : 0;

  return (
    <footer className="status-bar">
      <div className="status-group">
        <span className="status-item">
          <span className={`status-dot ${session?.saveState ?? "clean"}`} />
          <span>{session ? formatSaveStatus(session) : "未打开文档"}</span>
        </span>
        {rootLabel && (
          <>
            <span className="status-divider" aria-hidden="true" />
            <span className="status-item status-root" title={rootLabel}>
              {rootLabel}
            </span>
          </>
        )}
      </div>

      <div className="status-group">
        {session && (
          <span className="status-item tabular">{countLabel}</span>
        )}
        {folderZipJob && (
          <div className="status-job" role="status" aria-live="polite">
            <span className="status-job-spinner" aria-hidden="true" />
            <span
              className="status-job-track"
              role="progressbar"
              aria-label={FOLDER_ZIP_COPY.progress.ariaLabel}
              aria-valuemin={folderZipJob.phase === "writing" ? 0 : undefined}
              aria-valuemax={
                folderZipJob.phase === "writing"
                  ? folderZipJob.total
                  : undefined
              }
              aria-valuenow={
                folderZipJob.phase === "writing"
                  ? folderZipJob.processed
                  : undefined
              }
              aria-valuetext={
                folderZipJob.phase === "scanning"
                  ? FOLDER_ZIP_COPY.progress.scanning
                  : undefined
              }
            >
              <span className="status-job-text" title={folderZipText}>
                {folderZipText}
              </span>
              <span className="status-job-bar" aria-hidden="true">
                <span style={{ width: `${folderZipPercent}%` }} />
              </span>
            </span>
            <button
              type="button"
              className="status-job-cancel"
              disabled={folderZipJob.cancelRequested}
              onClick={onCancelFolderZip}
            >
              {folderZipJob.cancelRequested
                ? FOLDER_ZIP_COPY.progress.cancelling
                : FOLDER_ZIP_COPY.progress.cancel}
            </button>
          </div>
        )}
        {effectiveVimMode && (
          <button
            type="button"
            className="status-vim-badge"
            data-vim-mode={effectiveVimMode}
            aria-label={vimBadgeLabel(effectiveVimMode)}
            title={vimBadgeLabel(effectiveVimMode)}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              if (onDisableVimMode) onDisableVimMode();
            }}
          >
            {vimBadgeText(effectiveVimMode)}
          </button>
        )}
        {multiCursorCount >= 2 && (
          <span
            className="status-item status-multicursor"
            aria-label={`多光标：${multiCursorCount} 个选区`}
          >
            {`多光标 ${multiCursorCount}`}
          </span>
        )}
        <button
          type="button"
          className="status-toggle-btn"
          onClick={onOpenAppearance}
          title="外观"
          aria-label="外观设置"
        >
          <Palette size={13} />
          <span>
            {appearancePresetLabel}
            {appearanceResolved === "dark" ? " · 深色" : ""}
          </span>
        </button>

        <div className="status-menu-wrap" ref={menuRef}>
          <button
            ref={menuButtonRef}
            type="button"
            className={`status-toggle-btn ${menuOpen ? "active" : ""}`}
            onClick={() => setMenuOpen((v) => !v)}
            title="更多文档选项"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
          >
            <MoreHorizontal size={15} />
            {availableUpdateVersion && !checkingUpdates && (
              <span
                className="status-update-dot"
                title={`发现新版本 v${availableUpdateVersion}`}
              />
            )}
          </button>

          {menuOpen && (
            <div className="status-menu" role="menu">
              <div className="status-menu-section">新建</div>
              <button type="button" onClick={runAndClose(onOpenTemplates)}>
                <FilePlus2 size={13} />
                <span>从模板新建…</span>
              </button>
              <button type="button" onClick={runAndClose(onOpenImportWizard)}>
                <FolderInput size={13} />
                <span>从其他应用导入…</span>
              </button>
              <div className="status-menu-divider" />
              {session && (
                <>
                  <div className="status-menu-section">文档</div>
                  <button type="button" onClick={runAndClose(onSaveAs)}>
                    <Save size={13} />
                    <span>另存为…</span>
                  </button>
                  <button
                    type="button"
                    onClick={runAndClose(() => onCycleEncoding(nextEncoding()))}
                  >
                    <span>保存编码</span>
                    <span className="status-menu-value">
                      {ENCODING_LABELS[session.encoding]}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={runAndClose(() =>
                      onToggleEol(session.eol === "lf" ? "crlf" : "lf"),
                    )}
                  >
                    <span>换行符</span>
                    <span className="status-menu-value">
                      {session.eol.toUpperCase()}
                    </span>
                  </button>
                  {session.editorKind === "md" && !session.isLargeFile && (
                    <button
                      type="button"
                      onClick={runAndClose(onToggleMarkdownSourceMode)}
                    >
                      <Code2 size={13} />
                      <span>
                        {markdownSourceMode ? "返回所见即所得" : "源码视图"}
                      </span>
                    </button>
                  )}
                  {isHtmlFile && (
                    <button
                      type="button"
                      onClick={runAndClose(onToggleHtmlPreview)}
                    >
                      <Code2 size={13} />
                      <span>
                        {htmlPreviewMode ? "返回源码" : "HTML 预览"}
                      </span>
                    </button>
                  )}
                  <div className="status-menu-divider" />
                  <button type="button" onClick={runAndClose(onCopyRichText)}>
                    <Copy size={13} />
                    <span>复制为富文本</span>
                  </button>
                  <button type="button" onClick={runAndClose(onExportHtml)}>
                    <FileDown size={13} />
                    <span>导出 HTML</span>
                  </button>
                  {session.editorKind === "md" && (
                    <button
                      type="button"
                      onClick={runAndClose(onExportMarkdown)}
                    >
                      <FileText size={13} />
                      <span>导出 Markdown…</span>
                    </button>
                  )}
                  <button type="button" onClick={runAndClose(onPrint)}>
                    <Printer size={13} />
                    <span>打印 / 导出 PDF</span>
                  </button>
                  {session.path && (
                    <>
                      <button
                        type="button"
                        onClick={runAndClose(onRevealInExplorer)}
                      >
                        <FolderOpen size={13} />
                        <span>在资源管理器中显示</span>
                      </button>
                      <button
                        type="button"
                        onClick={runAndClose(onCopyFilePath)}
                      >
                        <Copy size={13} />
                        <span>复制文件路径</span>
                      </button>
                    </>
                  )}
                  <div className="status-menu-divider" />
                </>
              )}
              {folderName !== null && (
                <>
                  <div className="status-menu-section">
                    {FOLDER_ZIP_COPY.menuSection}
                  </div>
                  {onOpenFolderOverview && (
                    <button
                      type="button"
                      onClick={runAndClose(onOpenFolderOverview)}
                    >
                      <LayoutGrid size={13} />
                      <span>打开文件夹概览</span>
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={exportingFolder}
                    onClick={runAndClose(onExportFolderZip)}
                  >
                    <FileArchive size={13} />
                    <span>{FOLDER_ZIP_COPY.menuLabel}</span>
                    {exportingFolder && (
                      <span className="status-menu-value">
                        {FOLDER_ZIP_COPY.menuBusyValue}
                      </span>
                    )}
                  </button>
                  <div className="status-menu-divider" />
                </>
              )}
              <div className="status-menu-section">显示</div>
              <button type="button" onClick={runAndClose(onCyclePageWidth)}>
                <ArrowLeftRight size={13} />
                <span>页宽</span>
                <span className="status-menu-value">
                  {PAGE_WIDTH_LABELS[pageWidth]}
                </span>
              </button>
              <button type="button" onClick={runAndClose(onResetEditorZoom)}>
                <Type size={13} />
                <span>正文字号（点击重置）</span>
                <span className="status-menu-value">
                  {Math.round(editorZoom * 100)}%
                </span>
              </button>
              <button type="button" onClick={runAndClose(onToggleDocInfoRow)}>
                <Info size={13} />
                <span>文档信息行</span>
                {docInfoRow && <span className="status-menu-value">开</span>}
              </button>
              <div className="status-menu-divider" />
              <div className="status-menu-section">写作模式</div>
              <button type="button" onClick={runAndClose(onToggleReadingMode)}>
                <BookOpen size={13} />
                <span>阅读模式</span>
                {readingMode ? (
                  <span className="status-menu-value">开</span>
                ) : (
                  readingShortcut && (
                    <span className="status-menu-value">{readingShortcut}</span>
                  )
                )}
              </button>
              <button
                type="button"
                onClick={runAndClose(onToggleParagraphFocus)}
              >
                <Pilcrow size={13} />
                <span>段落专注</span>
                {paragraphFocus ? (
                  <span className="status-menu-value">开</span>
                ) : (
                  paragraphFocusShortcut && (
                    <span className="status-menu-value">
                      {paragraphFocusShortcut}
                    </span>
                  )
                )}
              </button>
              <button type="button" onClick={runAndClose(onToggleFocusMode)}>
                <Maximize2 size={13} />
                <span>专注模式</span>
                {focusMode ? (
                  <span className="status-menu-value">开</span>
                ) : (
                  focusShortcut && (
                    <span className="status-menu-value">{focusShortcut}</span>
                  )
                )}
              </button>
              <div className="status-menu-divider" />
              <div className="status-menu-section">批注</div>
              <button
                type="button"
                disabled={commentCreateDisabledReason !== null}
                title={commentCreateDisabledReason ?? "评论整篇文档"}
                onClick={runAndClose(onCommentDocument)}
              >
                <MessageSquare size={13} />
                <span>评论整篇文档</span>
              </button>
              <button
                type="button"
                onClick={runAndClose(onToggleCommentsOnDemand)}
              >
                <span>评论栏：需要时打开</span>
                <span className="status-menu-value">
                  {commentsOnDemand ? "开" : "关"}
                </span>
              </button>
              <div className="status-menu-divider" />
              <div className="status-menu-section">界面</div>
              <button
                type="button"
                onClick={runAndClose(onToggleTypewriterMode)}
              >
                <AlignCenter size={13} />
                <span>打字机模式</span>
                {typewriterMode && <span className="status-menu-value">开</span>}
              </button>
              <button type="button" onClick={runAndClose(onOpenShortcuts)}>
                <Keyboard size={13} />
                <span>快捷键速查</span>
              </button>
              <button
                type="button"
                onClick={runAndClose(() => onOpenQuickNote?.())}
              >
                <StickyNote size={13} />
                <span>速记设置…</span>
                <span className="status-menu-value">{quickNoteSummary}</span>
              </button>
              {onOpenEditorPrefs && (
                <button
                  type="button"
                  onClick={runAndClose(() => onOpenEditorPrefs?.())}
                >
                  <SlidersHorizontal size={13} />
                  <span>编辑偏好…</span>
                </button>
              )}
              <div className="status-menu-divider" />
              <div className="status-menu-section">打开文件时窗口显示在</div>
              <button
                type="button"
                onClick={runAndClose(() =>
                  onSetOpenPresentation?.("otherScreen"),
                )}
              >
                <Monitor size={13} />
                <span>另一块屏幕</span>
                {openPresentation === "otherScreen" && (
                  <span className="status-menu-value">当前</span>
                )}
              </button>
              <button
                type="button"
                onClick={runAndClose(() =>
                  onSetOpenPresentation?.("currentScreen"),
                )}
              >
                <Monitor size={13} />
                <span>当前屏幕</span>
                {openPresentation === "currentScreen" && (
                  <span className="status-menu-value">当前</span>
                )}
              </button>
              <button
                type="button"
                onClick={runAndClose(() =>
                  onSetOpenPresentation?.("backgroundOnly"),
                )}
              >
                <Monitor size={13} />
                <span>只在后台切换</span>
                {openPresentation === "backgroundOnly" && (
                  <span className="status-menu-value">当前</span>
                )}
              </button>
              {traySettings && onSetTraySettings && (
                <>
                  <div className="status-menu-divider" />
                  <button
                    type="button"
                    disabled={
                      traySettings.trayAvailable === false && isDesktopRuntime
                    }
                    title={
                      traySettings.trayAvailable === false && isDesktopRuntime
                        ? "当前系统无法创建托盘图标"
                        : undefined
                    }
                    onClick={runAndClose(() =>
                      void onSetTraySettings({
                        enabled: !traySettings.enabled,
                      }),
                    )}
                  >
                    <Minimize2 size={13} />
                    <span>关闭窗口时最小化到托盘</span>
                    <span className="status-menu-value">
                      {traySettings.trayAvailable === false && isDesktopRuntime
                        ? "不可用"
                        : traySettings.enabled
                          ? "开"
                          : "关"}
                    </span>
                  </button>
                </>
              )}
              <div className="status-menu-divider" />
              <div className="status-menu-section">外观</div>
              <button type="button" onClick={runAndClose(onOpenAppearance)}>
                <Palette size={13} />
                <span>外观设置…</span>
                <span className="status-menu-value">
                  {appearancePresetLabel} ·{" "}
                  {appearanceResolved === "dark" ? "深色" : "浅色"}
                </span>
              </button>
              <button
                type="button"
                onClick={runAndClose(() => onSetColorScheme("light"))}
              >
                <Sun size={13} />
                <span>浅色</span>
                {appearanceColorMode === "light" && (
                  <span className="status-menu-value">当前</span>
                )}
              </button>
              <button
                type="button"
                onClick={runAndClose(() => onSetColorScheme("dark"))}
              >
                <Moon size={13} />
                <span>深色</span>
                {appearanceColorMode === "dark" && (
                  <span className="status-menu-value">当前</span>
                )}
              </button>
              <button
                type="button"
                onClick={runAndClose(() => onSetColorScheme("system"))}
              >
                <Monitor size={13} />
                <span>跟随系统</span>
                {appearanceColorMode === "system" && (
                  <span className="status-menu-value">当前</span>
                )}
              </button>
              <div className="status-menu-divider" />
              <div className="status-menu-section">导航</div>
              <button
                type="button"
                disabled={!canGoBack}
                onClick={runAndClose(() => onNavigateBack?.())}
              >
                <ArrowLeft size={13} />
                <span>后退</span>
                <span className="status-menu-value">Alt+←</span>
              </button>
              <button
                type="button"
                disabled={!canGoForward}
                onClick={runAndClose(() => onNavigateForward?.())}
              >
                <ArrowRight size={13} />
                <span>前进</span>
                <span className="status-menu-value">Alt+→</span>
              </button>
              <div className="status-menu-divider" />
              <div className="status-menu-section">回收站</div>
              <button type="button" onClick={runAndClose(onOpenTrash)}>
                <Trash2 size={13} />
                <span>打开回收站…</span>
              </button>
              <div className="status-menu-divider" />
              <div className="status-menu-section">应用</div>
              {availableUpdateVersion && (
                <button type="button" onClick={runAndClose(onOpenUpdate)}>
                  <ArrowUpCircle size={13} />
                  <span>发现新版本</span>
                  <span className="status-menu-value">
                    v{availableUpdateVersion}
                  </span>
                </button>
              )}
              <button type="button" onClick={runAndClose(onCheckUpdates)}>
                <RefreshCw
                  size={13}
                  className={checkingUpdates ? "spin" : undefined}
                />
                <span>{checkingUpdates ? "正在检查更新…" : "检查更新"}</span>
              </button>
              <button
                type="button"
                onClick={runAndClose(onToggleAutoCheckUpdates)}
              >
                <span>启动时自动检查更新</span>
                <span className="status-menu-value">
                  {autoCheckUpdates ? "开" : "关"}
                </span>
              </button>
              <div className="status-menu-version">
                <span>Noteva</span>
                <span className="status-menu-value">v{__APP_VERSION__}</span>
              </div>
            </div>
          )}
        </div>
      </div>
    </footer>
  );
}
