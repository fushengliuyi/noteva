import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Crosshair,
  MessageSquarePlus,
  RefreshCw,
} from "lucide-react";
import type { AnchorResolution } from "../core/commentAnchor";
import {
  buildCommentThreads,
  sortThreadsByResolution,
  type CommentThread,
} from "../core/commentThreads";
import { pushToast } from "../core/toastStore";
import type { CommentRecord } from "../ipc/commands";
import type { CommentsOpenMode } from "../app/appSupport";
import type {
  CommentDraft,
  PendingCommentFocus,
} from "../hooks/useComments";
import type { DocumentSession } from "../types/document";
import { CommentCard, CommentDraftCard } from "./CommentCard";

interface CommentsPanelProps {
  session: DocumentSession | null;
  docKey: string | null;
  comments: CommentRecord[];
  loading: boolean;
  error: string | null;
  resolutions?: Map<string, AnchorResolution>;
  draft: CommentDraft | null;
  draftFocusSeq: number;
  activeCommentId: string | null;
  relocatingCommentId: string | null;
  commentsOpenMode: CommentsOpenMode;
  pendingFocus: PendingCommentFocus | null;
  readingMode: boolean;
  /** Authoritative creation block reason from the app (covers source view). */
  creationDisabledReason?: string | null;
  /** False while the drawer shows the outline tab; kept mounted to keep inputs. */
  activeTab?: boolean;
  onSetActiveComment: (id: string | null) => void;
  onRetry: () => void;
  onLocate: (id: string) => void;
  onConsumePendingFocus: (seq: number) => void;
  onCreateDocumentDraft: () => void;
  onDraftBodyChange: (body: string) => void;
  onSubmitDraft: () => Promise<boolean>;
  onCancelDraft: () => void;
  onReplyComment: (rootId: string, body: string) => Promise<boolean>;
  onEditComment: (id: string, body: string) => Promise<boolean>;
  onResolveComment: (id: string, next: boolean) => Promise<boolean>;
  onDeleteComment: (id: string) => Promise<boolean>;
  onCopyQuote: (quote: string) => void;
  onStartRelocate: (id: string) => void;
  onCancelRelocate: () => void;
  onToggleOpenMode: () => void;
}

function syntheticResolution(root: CommentRecord): AnchorResolution {
  if (root.kind === "document") {
    return {
      status: "located",
      match: "document",
      from: 0,
      to: 0,
      confidence: 0,
    };
  }
  const from = Math.max(0, root.anchor.offset || 0);
  return {
    status: "located",
    match: "exact",
    from,
    to: from + Math.max(0, root.anchor.quote.length),
    confidence: 0,
  };
}

function createDisabledReason(
  session: DocumentSession | null,
  readingMode: boolean,
): string | null {
  if (!session) return "请先打开 Markdown 文档";
  if (session.editorKind !== "md") return "仅支持 Markdown 文档";
  if (!session.path) return "请先保存文档后再添加评论";
  if (session.isLargeFile) return "大文件只读保护模式下不启用评论";
  if (readingMode) return "阅读模式下不可添加评论";
  return null;
}

export function CommentsPanel({
  session,
  docKey,
  comments,
  loading,
  error,
  resolutions,
  draft,
  draftFocusSeq,
  activeCommentId,
  relocatingCommentId,
  commentsOpenMode,
  pendingFocus,
  readingMode,
  creationDisabledReason,
  activeTab = true,
  onSetActiveComment,
  onRetry,
  onLocate,
  onConsumePendingFocus,
  onCreateDocumentDraft,
  onDraftBodyChange,
  onSubmitDraft,
  onCancelDraft,
  onReplyComment,
  onEditComment,
  onResolveComment,
  onDeleteComment,
  onCopyQuote,
  onStartRelocate,
  onCancelRelocate,
  onToggleOpenMode,
}: CommentsPanelProps) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [draftBusy, setDraftBusy] = useState(false);
  const handledPendingSeqRef = useRef<number | null>(null);
  const draftDocKeyRef = useRef<string | null>(null);

  const threads = useMemo(() => buildCommentThreads(comments), [comments]);
  const unresolved = useMemo(
    () => threads.filter((thread) => !thread.root.resolved),
    [threads],
  );
  const resolvedThreads = useMemo(
    () =>
      threads
        .filter((thread) => thread.root.resolved)
        .slice()
        .sort((a, b) => {
          const ar = a.root.resolvedAt ?? 0;
          const br = b.root.resolvedAt ?? 0;
          if (ar !== br) return br - ar;
          if (a.root.updatedAt !== b.root.updatedAt) {
            return b.root.updatedAt - a.root.updatedAt;
          }
          return a.root.createdAt - b.root.createdAt;
        }),
    [threads],
  );

  const { unlocatedThreads, locatedThreads } = useMemo(() => {
    const unlocated: CommentThread<CommentRecord>[] = [];
    const locatedInput: CommentThread<CommentRecord>[] = [];
    for (const thread of unresolved) {
      const resolution = resolutions?.get(thread.root.id);
      if (resolution && resolution.status === "unlocated") {
        unlocated.push(thread);
      } else {
        locatedInput.push(thread);
      }
    }
    const map = new Map<string, AnchorResolution>();
    for (const thread of locatedInput) {
      map.set(
        thread.root.id,
        resolutions?.get(thread.root.id) ?? syntheticResolution(thread.root),
      );
    }
    return {
      unlocatedThreads: unlocated,
      locatedThreads: sortThreadsByResolution(locatedInput, map),
    };
  }, [unresolved, resolutions]);

  const createReason =
    creationDisabledReason !== undefined
      ? creationDisabledReason
      : createDisabledReason(session, readingMode);
  const showToolbar = Boolean(
    session &&
      session.editorKind === "md" &&
      session.path &&
      !session.isLargeFile,
  );

  const findCard = (id: string): HTMLElement | null => {
    const nodes = listRef.current?.querySelectorAll<HTMLElement>(
      "[data-comment-id]",
    );
    if (!nodes) return null;
    for (const node of Array.from(nodes)) {
      if (node.getAttribute("data-comment-id") === id) return node;
    }
    return null;
  };

  const focusCard = (id: string) => {
    const card = findCard(id);
    if (card) {
      card.focus({ preventScroll: true });
      card.scrollIntoView({ block: "nearest" });
    }
  };

  useEffect(() => {
    if (draftDocKeyRef.current === (draft?.docKey ?? null)) return;
    draftDocKeyRef.current = draft?.docKey ?? null;
    setDraftBusy(false);
  }, [draft?.docKey]);

  // New draft cards scroll into view whenever they are created / refocused.
  useEffect(() => {
    if (!draft) return;
    const timer = window.setTimeout(() => {
      const el = listRef.current?.querySelector<HTMLElement>(
        '[data-comment-draft="true"]',
      );
      el?.scrollIntoView({ block: "nearest" });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [draft?.docKey, draftFocusSeq]);

  // Active card follows both panel clicks and pending folder/locate requests.
  useEffect(() => {
    if (!activeCommentId) return;
    const timer = window.setTimeout(() => {
      const card = findCard(activeCommentId);
      card?.scrollIntoView({ block: "nearest" });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [activeCommentId, comments, archiveOpen]);

  // Folder jump / panel locate: focus the card, expand the archive when the
  // target is resolved, and report unlocated targets. The editor consumes the
  // pending request after scrolling (or explaining why it cannot).
  useEffect(() => {
    if (!pendingFocus || pendingFocus.docKey !== docKey) return;
    if (loading || error) return;
    if (handledPendingSeqRef.current === pendingFocus.seq) return;
    const root = comments.find(
      (record) =>
        record.id === pendingFocus.commentId && record.parentId === null,
    );
    if (!root) {
      if (!loading) {
        handledPendingSeqRef.current = pendingFocus.seq;
        onConsumePendingFocus(pendingFocus.seq);
      }
      return;
    }
    handledPendingSeqRef.current = pendingFocus.seq;
    onSetActiveComment(root.id);
    if (root.resolved) setArchiveOpen(true);
    const resolution = resolutions?.get(root.id);
    if (!root.resolved && resolution?.status === "unlocated") {
      pushToast({ message: "该评论未能定位到正文", type: "info" });
      onConsumePendingFocus(pendingFocus.seq);
    }
    // Located targets are consumed by the editor after it unfolds and scrolls;
    // source-view consumption is handled at the App level.
    const timer = window.setTimeout(() => focusCard(root.id), 0);
    return () => window.clearTimeout(timer);
  }, [
    pendingFocus,
    docKey,
    comments,
    loading,
    error,
    resolutions,
    onSetActiveComment,
    onConsumePendingFocus,
  ]);

  // A relocation target that gets resolved/deleted no longer needs the prompt.
  useEffect(() => {
    if (!relocatingCommentId) return;
    const stillPending = unresolved.some(
      (thread) => thread.root.id === relocatingCommentId,
    );
    if (!stillPending) onCancelRelocate();
  }, [relocatingCommentId, unresolved, onCancelRelocate]);

  const handleSubmitDraft = async () => {
    if (draftBusy) return;
    setDraftBusy(true);
    await onSubmitDraft();
    setDraftBusy(false);
  };

  const renderCard = (thread: CommentThread<CommentRecord>) => {
    const root = thread.root;
    const unlocated = unlocatedThreads.some(
      (item) => item.root.id === root.id,
    );
    const resolution = resolutions?.get(root.id);
    const resolved = root.resolved;
    return (
      <CommentCard
        key={root.id}
        thread={thread}
        variant={resolved ? "resolved" : unlocated ? "unlocated" : "active"}
        active={activeCommentId === root.id}
        relocating={relocatingCommentId === root.id}
        onActivate={onSetActiveComment}
        onLocate={(id) => {
          if (root.kind === "document") {
            onSetActiveComment(id);
            return;
          }
          if (resolution?.status === "unlocated") return;
          onSetActiveComment(id);
          onLocate(id);
        }}
        onCopyQuote={onCopyQuote}
        onReply={onReplyComment}
        onEdit={onEditComment}
        onResolve={onResolveComment}
        onDelete={onDeleteComment}
        onStartRelocate={onStartRelocate}
      />
    );
  };

  const largeEmpty = session?.isLargeFile ? (
    <div className="panel-empty">大文件只读保护模式下不启用评论</div>
  ) : null;

  const nothingToShow =
    !draft &&
    unresolved.length === 0 &&
    resolvedThreads.length === 0;

  return (
    <div
      className={`comments-panel${activeTab ? "" : " is-hidden"}`}
      aria-hidden={!activeTab}
    >
      {showToolbar && (
        <div className="comments-toolbar">
          <div className="comments-toolbar-meta">
            <span className="comments-toolbar-title">评论</span>
            <span className="comments-toolbar-count">
              未解决 {unresolved.length}
            </span>
          </div>
          <div className="comments-toolbar-actions">
            <button
              type="button"
              className="comments-toolbar-btn"
              disabled={createReason !== null}
              title={createReason ?? "评论整篇文档"}
              onClick={onCreateDocumentDraft}
            >
              <MessageSquarePlus size={12} />
              <span>+ 整篇文档</span>
            </button>
            <button
              type="button"
              className={`comments-toolbar-btn${
                commentsOpenMode === "on-demand" ? " active" : ""
              }`}
              aria-pressed={commentsOpenMode === "on-demand"}
              title={
                commentsOpenMode === "on-demand"
                  ? "需要时打开：打开文档时自动收起评论栏"
                  : "需要时打开：启用后打开文档时自动收起评论栏"
              }
              onClick={onToggleOpenMode}
            >
              需要时打开
            </button>
          </div>
        </div>
      )}

      {relocatingCommentId && (
        <div className="comments-relocate-banner" role="status">
          <Crosshair size={12} />
          <span>重新定位：在正文选择文字或块，再点击「重新定位到此」</span>
          <button type="button" onClick={onCancelRelocate}>
            取消
          </button>
        </div>
      )}

      {!session ? (
        <div className="panel-empty">请先打开一篇 Markdown 文档以查看评论</div>
      ) : session.editorKind !== "md" ? (
        <div className="panel-empty">该文档类型不支持评论（仅 Markdown）</div>
      ) : !session.path ? (
        <div className="panel-empty">未保存文档暂不支持评论，保存后即可添加</div>
      ) : session.isLargeFile ? (
        largeEmpty
      ) : (
        <div className="comments-list" ref={listRef}>
          {error ? (
            <div className="panel-empty comments-error">
              <p>评论加载失败</p>
              <button
                type="button"
                className="comments-toolbar-btn"
                onClick={onRetry}
              >
                <RefreshCw size={12} /> 重试
              </button>
            </div>
          ) : loading && comments.length === 0 ? (
            <div className="panel-empty">正在加载评论…</div>
          ) : (
            <>
              {draft && (
                <CommentDraftCard
                  draft={draft}
                  focusSeq={draftFocusSeq}
                  busy={draftBusy}
                  onChangeBody={onDraftBodyChange}
                  onSubmit={() => void handleSubmitDraft()}
                  onCancel={onCancelDraft}
                />
              )}

              {unlocatedThreads.length > 0 && (
                <section className="comments-section comments-unlocated-section">
                  <div className="comments-section-title">
                    <AlertTriangle size={12} /> 未定位批注（
                    {unlocatedThreads.length}）
                  </div>
                  {unlocatedThreads.map(renderCard)}
                </section>
              )}

              {locatedThreads.length > 0 && (
                <section className="comments-section">
                  {locatedThreads.map(renderCard)}
                </section>
              )}

              {resolvedThreads.length > 0 && (
                <section className="comments-section comments-archive-section">
                  <button
                    type="button"
                    className="comments-archive-toggle"
                    aria-expanded={archiveOpen}
                    onClick={() => setArchiveOpen((open) => !open)}
                  >
                    {archiveOpen ? (
                      <ChevronDown size={13} />
                    ) : (
                      <ChevronRight size={13} />
                    )}
                    <span>历史评论（{resolvedThreads.length}）</span>
                  </button>
                  {archiveOpen && resolvedThreads.map(renderCard)}
                </section>
              )}

              {nothingToShow && (
                <div className="panel-empty">
                  <p>暂无评论</p>
                  <p className="comments-empty-hint">
                    选中文字或打开块菜单即可添加评论
                  </p>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
