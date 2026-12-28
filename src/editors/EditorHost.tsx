import { lazy, Suspense, type MutableRefObject } from "react";
import { AlertTriangle, RotateCcw } from "lucide-react";
import { EditorErrorBoundary } from "../components/EditorErrorBoundary";
import { languageFor } from "../core/fileKind";
import { htmlPreviewState } from "../core/staticHtmlSafety";
import type { PaneId } from "../core/paneLayout";
import type { CrashDraftRecord, DocumentSession } from "../types/document";
import type { WorkspaceNote } from "../types/workspace";
import type {
  AnchorResolution,
  CommentAnchor,
} from "../core/commentAnchor";
import type { CommentRecord } from "../ipc/commands";
import type { ResolvedKeymap } from "../core/keybindings";
import type { EditorCommentCreatePayload } from "./MarkdownEditor";
import type { EditorPrefsSource } from "../core/editorPrefs";
import { HtmlPreview } from "./HtmlPreview";

// The two editors are the heaviest part of the bundle (TipTap/ProseMirror and
// CodeMirror with language packs). Loading them lazily lets the app shell paint
// immediately and keeps CodeMirror out of memory until a code/text file opens.
const MarkdownEditor = lazy(() =>
  import("./MarkdownEditor").then((m) => ({ default: m.MarkdownEditor })),
);
const CodeTextEditor = lazy(() =>
  import("./CodeTextEditor").then((m) => ({ default: m.CodeTextEditor })),
);

function EditorLoading() {
  return <div className="editor-loading">正在加载编辑器…</div>;
}

interface EditorHostProps {
  session: DocumentSession;
  /** Which split pane owns this editor instance (part of the remount key). */
  paneId?: PaneId;
  /** True for the focused pane; only it exposes the dev E2E hook. */
  isActivePane?: boolean;
  /** False while this editor belongs to a hidden tab in its pane. */
  visible?: boolean;
  /** Scroll position to restore when this editor mounts for a document. */
  initialScrollTop?: number;
  onScrollTopChange?: (scrollTop: number) => void;
  markdownSourceMode: boolean;
  /** Per-tab read-only `.html`/`.htm` preview (session memory only). */
  htmlPreviewMode?: boolean;
  typewriterMode: boolean;
  paragraphFocus?: boolean;
  /** Preference: show the small created/modified info row under the title. */
  showDocInfoRow?: boolean;
  /** Document timestamps for the info row (untitled buffers show a hint). */
  docInfo?: {
    createdMs?: number | null;
    modifiedMs?: number | null;
    untitled?: boolean;
  } | null;
  immersiveFocus?: boolean;
  /** Reading mode: read-only rendering with no editing chrome. */
  readingMode?: boolean;
  /** Incrementing token from the "添加文档属性" command. */
  addFrontmatterSeq?: number;
  onAddFrontmatterConsumed?: () => void;
  /** Clicking a tag in the property card or editor body. */
  onOpenTag?: (tag: string) => void;
  onReadingEditAttempt?: () => void;
  pendingCrashDraft: CrashDraftRecord | null;
  jumpToLine: { line: number; seq: number; keyword?: string } | null;
  jumpToHeadingText: {
    text: string;
    occurrence: number;
    seq: number;
  } | null;
  jumpToAnchor?: { href: string; seq: number } | null;
  restoreScroll?: { top: number; seq: number } | null;
  onAnchorOutcome?: (outcome: {
    href: string;
    seq: number;
    target: { text: string; occurrence: number } | null;
  }) => void;
  /** A jump/restore request identified by seq was consumed by the editor. */
  onJumpConsumed?: (seq: number) => void;
  onTocJump?: (heading: { text: string; occurrence: number }) => void;
  onContentChange: (content: string) => void;
  /** Selected text of the active editor (status-bar selection count). */
  onSelectionTextChange?: (text: string) => void;
  /** Outline scroll-spy index for the active editor. */
  onActiveHeadingChange?: (index: number) => void;
  /** Ctrl+click on a relative `.md` link inside the rich editor. */
  onOpenLocalLink?: (href: string) => void;
  /** Markdown notes in the open folder, offered by `[[` completion. */
  workspaceNotes?: WorkspaceNote[];
  /** Ctrl+click on a `[[wiki-link]]` inside the rich editor. */
  onOpenWikiLink?: (target: string, heading?: string | null) => void;
  /** Drag-drop image archived into assets/, to insert at the caret. */
  pendingImageInsert?: {
    src: string;
    mdSrc: string | null;
    alt: string;
    seq: number;
    docKey: string;
  } | null;
  onPendingImageConsumed?: () => void;
  onReloadFromDisk: () => void;
  onForceSaveOverwrite: () => void;
  onRestoreCrashDraft: (draft: CrashDraftRecord) => void;
  onDiscardCrashDraft: (draft: CrashDraftRecord) => void;
  // ----- Document comments (#51) -----
  comments?: CommentRecord[];
  commentsEnabled?: boolean;
  commentCreateDisabledReason?: string | null;
  activeCommentId?: string | null;
  relocatingCommentId?: string | null;
  commentsPanelOpen?: boolean;
  commentsOnDemand?: boolean;
  pendingCommentFocus?: { commentId: string; seq: number } | null;
  onPendingCommentFocusConsumed?: (seq: number) => void;
  onCreateComment?: (payload: EditorCommentCreatePayload) => void;
  onRelocateComment?: (id: string, anchor: CommentAnchor) => void;
  onReplyComment?: (
    rootId: string,
    body: string,
  ) => Promise<boolean> | boolean;
  onResolveComment?: (
    id: string,
    resolved: boolean,
  ) => Promise<boolean> | boolean;
  onOpenComment?: (id: string) => void;
  onResolutionsReported?: (resolutions: Map<string, AnchorResolution>) => void;
  /** Shared resolved keymap for markdown actions. */
  keybindingsRef?: MutableRefObject<ResolvedKeymap>;
  editorPrefsStore?: EditorPrefsSource;
}

/**
 * Stable identity of the editor instance for a session. A reload (version
 * bump) or a source/rich switch remounts the editor, so the key must change
 * with it; drag-drop insert requests are addressed to one exact key.
 */
export function editorDocKey(
  session: DocumentSession,
  markdownSourceMode: boolean,
  paneId: PaneId = "left",
): string {
  return `${paneId}::${session.key}::v${session.reloadVersion}::${markdownSourceMode ? "src" : "rich"}`;
}

export function EditorHost({
  session,
  paneId = "left",
  isActivePane = true,
  visible = true,
  initialScrollTop = 0,
  onScrollTopChange,
  markdownSourceMode,
  htmlPreviewMode = false,
  typewriterMode,
  paragraphFocus = false,
  showDocInfoRow = false,
  docInfo = null,
  immersiveFocus = false,
  readingMode = false,
  addFrontmatterSeq = 0,
  onAddFrontmatterConsumed,
  onOpenTag,
  onReadingEditAttempt,
  pendingCrashDraft,
  jumpToLine,
  jumpToHeadingText,
  jumpToAnchor,
  restoreScroll,
  onAnchorOutcome,
  onJumpConsumed,
  onTocJump,
  onContentChange,
  onSelectionTextChange,
  onActiveHeadingChange,
  onOpenLocalLink,
  workspaceNotes,
  onOpenWikiLink,
  pendingImageInsert,
  onPendingImageConsumed,
  onReloadFromDisk,
  onForceSaveOverwrite,
  onRestoreCrashDraft,
  onDiscardCrashDraft,
  comments,
  commentsEnabled = false,
  commentCreateDisabledReason = null,
  activeCommentId = null,
  relocatingCommentId = null,
  commentsPanelOpen = false,
  commentsOnDemand = false,
  pendingCommentFocus = null,
  onPendingCommentFocusConsumed,
  onCreateComment,
  onRelocateComment,
  onReplyComment,
  onResolveComment,
  onOpenComment,
  onResolutionsReported,
  keybindingsRef,
  editorPrefsStore,
}: EditorHostProps) {
  const docKey = editorDocKey(session, markdownSourceMode, paneId);
  const readOnly = session.isLargeFile;
  const showWysiwyg =
    session.editorKind === "md" && !markdownSourceMode && !readOnly;
  const showHtmlPreview =
    !showWysiwyg &&
    session.editorKind === "code" &&
    !readOnly &&
    htmlPreviewMode &&
    htmlPreviewState(session.extension, session.content) !== "none";

  return (
    <div className="editor-host">
      {pendingCrashDraft && (
        <div className="editor-banner info">
          <RotateCcw size={15} />
          <span>检测到上次异常退出前的未保存更改，是否恢复？</span>
          <div className="editor-banner-actions">
            <button type="button" onClick={() => onDiscardCrashDraft(pendingCrashDraft)}>
              忽略
            </button>
            <button
              type="button"
              className="primary"
              onClick={() => onRestoreCrashDraft(pendingCrashDraft)}
            >
              恢复
            </button>
          </div>
        </div>
      )}

      {session.saveState === "external_conflict" && (
        <div className="editor-banner warning">
          <AlertTriangle size={15} />
          <span>该文件已被外部程序修改，已暂停自动保存以避免覆盖。</span>
          <div className="editor-banner-actions">
            <button type="button" onClick={onReloadFromDisk}>
              放弃修改并重载
            </button>
            <button
              type="button"
              className="primary"
              onClick={onForceSaveOverwrite}
            >
              保留当前并覆盖
            </button>
          </div>
        </div>
      )}

      {session.isLargeFile && (
        <div className="editor-banner info">
          <AlertTriangle size={15} />
          <span>文件超过 5MB，已切换为只读保护模式。</span>
        </div>
      )}

      <div className="editor-canvas">
        <EditorErrorBoundary resetKey={docKey}>
          <Suspense fallback={<EditorLoading />}>
            {showWysiwyg ? (
              <MarkdownEditor
                key={docKey}
                docKey={docKey}
                docPath={session.path}
                initialContent={session.content}
                readOnly={readOnly}
                typewriterMode={typewriterMode}
                paragraphFocus={paragraphFocus}
                showDocInfoRow={showDocInfoRow}
                docInfo={docInfo}
                immersiveFocus={immersiveFocus}
                visible={visible}
                readingMode={readingMode}
                addFrontmatterSeq={addFrontmatterSeq}
                onAddFrontmatterConsumed={onAddFrontmatterConsumed}
                docTitle={session.fileName.replace(/\.(?:md|markdown)$/i, "")}
                onOpenTag={onOpenTag}
                onReadingEditAttempt={onReadingEditAttempt}
                jumpToHeadingText={jumpToHeadingText}
                jumpToLine={jumpToLine}
                jumpToAnchor={jumpToAnchor}
                restoreScroll={restoreScroll}
                onAnchorOutcome={onAnchorOutcome}
                onJumpConsumed={onJumpConsumed}
                onTocJump={onTocJump}
                onOpenLocalLink={onOpenLocalLink}
                workspaceNotes={workspaceNotes}
                onOpenWikiLink={onOpenWikiLink}
                pendingImageInsert={pendingImageInsert}
                onPendingImageConsumed={onPendingImageConsumed}
                initialScrollTop={initialScrollTop}
                onScrollTopChange={onScrollTopChange}
                exposeDevHook={isActivePane}
                onSelectionTextChange={onSelectionTextChange}
                onActiveHeadingChange={onActiveHeadingChange}
                comments={comments}
                commentsEnabled={commentsEnabled}
                commentCreateDisabledReason={commentCreateDisabledReason}
                activeCommentId={activeCommentId}
                relocatingCommentId={relocatingCommentId}
                commentsPanelOpen={commentsPanelOpen}
                commentsOnDemand={commentsOnDemand}
                pendingCommentFocus={pendingCommentFocus}
                onPendingCommentFocusConsumed={onPendingCommentFocusConsumed}
                onCreateComment={onCreateComment}
                onRelocateComment={onRelocateComment}
                onReplyComment={onReplyComment}
                onResolveComment={onResolveComment}
                onOpenComment={onOpenComment}
                onResolutionsReported={onResolutionsReported}
                keybindingsRef={keybindingsRef}
                editorPrefsStore={editorPrefsStore}
                onChange={onContentChange}
              />
            ) : (
              <>
                <div
                  className={`editor-code-layer${
                    showHtmlPreview ? " is-preview-hidden" : ""
                  }`}
                  aria-hidden={showHtmlPreview}
                >
                  <CodeTextEditor
                    key={docKey}
                    docKey={docKey}
                    editorKind={
                      session.editorKind === "md" ? "text" : session.editorKind
                    }
                    language={languageFor(session.extension)}
                    initialContent={session.content}
                    readOnly={readOnly}
                    jumpToLine={jumpToLine}
                    jumpToAnchor={jumpToAnchor}
                    restoreScroll={restoreScroll}
                    onJumpConsumed={onJumpConsumed}
                    initialScrollTop={initialScrollTop}
                    onScrollTopChange={onScrollTopChange}
                    onSelectionTextChange={onSelectionTextChange}
                    onActiveHeadingChange={
                      session.editorKind === "md"
                        ? onActiveHeadingChange
                        : undefined
                    }
                    visible={!showHtmlPreview}
                    onChange={onContentChange}
                  />
                </div>
                {showHtmlPreview && <HtmlPreview content={session.content} />}
              </>
            )}
          </Suspense>
        </EditorErrorBoundary>
      </div>
    </div>
  );
}
