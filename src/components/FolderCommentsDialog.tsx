import { useEffect, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import { isKeyRecording } from "../core/keyRecording";
import {
  CheckCircle2,
  MessageSquare,
  RefreshCw,
  X,
} from "lucide-react";
import { buildCommentThreads, type CommentThread } from "../core/commentThreads";
import { formatCommentTime } from "../core/commentTime";
import type {
  CommentRecord,
  FolderCommentGroup,
  FolderCommentsResult,
} from "../ipc/commands";

interface FolderCommentsDialogProps {
  rootPath: string;
  loading: boolean;
  error: string | null;
  data: FolderCommentsResult | null;
  onClose: () => void;
  onRetry: () => void;
  onJump: (comment: CommentRecord) => void | Promise<void>;
}

function normalizeSlashes(path: string): string {
  return path.replace(/\\/g, "/");
}

function docNameOf(docPath: string): string {
  const normalized = normalizeSlashes(docPath);
  const segments = normalized.split("/").filter(Boolean);
  return segments[segments.length - 1] ?? normalized;
}

function relativeUnderRoot(docPath: string, rootPath: string): string {
  const doc = normalizeSlashes(docPath);
  const root = normalizeSlashes(rootPath).replace(/\/+$/, "");
  if (doc.toLowerCase().startsWith(`${root.toLowerCase()}/`)) {
    return doc.slice(root.length + 1);
  }
  if (doc.toLowerCase() === root.toLowerCase()) return docNameOf(doc);
  return doc;
}

function rootFolderLabel(rootPath: string): string {
  const normalized = normalizeSlashes(rootPath).replace(/\/+$/, "");
  const segments = normalized.split("/").filter(Boolean);
  return segments[segments.length - 1] ?? normalized;
}

function quotePreview(root: CommentRecord): string {
  const quote = root.anchor.quote.trim().replace(/\s+/g, " ");
  if (quote) {
    return quote.length > 120 ? `${quote.slice(0, 120)}…` : quote;
  }
  if (root.kind === "document") return "整篇文档";
  return "块评论";
}

function sortGroupComments(
  threads: CommentThread<CommentRecord>[],
): CommentThread<CommentRecord>[] {
  return threads.slice().sort((a, b) => {
    if (a.root.resolved !== b.root.resolved) {
      return a.root.resolved ? 1 : -1;
    }
    return a.root.createdAt - b.root.createdAt;
  });
}

function sortGroups(groups: FolderCommentGroup[]): FolderCommentGroup[] {
  return groups
    .slice()
    .sort((a, b) => {
      if (a.unresolvedCount !== b.unresolvedCount) {
        return b.unresolvedCount - a.unresolvedCount;
      }
      const left = a.docPath.toLowerCase();
      const right = b.docPath.toLowerCase();
      if (left !== right) return left < right ? -1 : 1;
      return a.docPath < b.docPath ? -1 : a.docPath > b.docPath ? 1 : 0;
    });
}

export function FolderCommentsDialog({
  rootPath,
  loading,
  error,
  data,
  onClose,
  onRetry,
  onJump,
}: FolderCommentsDialogProps) {
  const closeRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (isKeyRecording()) return;
      if (event.key === "Escape" && !event.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  useEffect(() => {
    closeRef.current?.focus();
  }, [rootPath]);

  const groups = useMemo(() => {
    if (!data) return [];
    return sortGroups(data.groups);
  }, [data]);

  const now = Date.now();

  return createPortal(
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card folder-comments-modal"
        role="dialog"
        aria-modal="true"
        aria-label="查看评论"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="modal-header folder-comments-head">
          <div className="folder-comments-title-block">
            <div className="modal-title-row">
              <MessageSquare size={15} />
              <h3>文件夹评论</h3>
            </div>
            <div className="folder-comments-root" title={rootPath}>
              {rootFolderLabel(rootPath)}
            </div>
          </div>
          <button
            ref={closeRef}
            type="button"
            className="icon-btn"
            onClick={onClose}
            aria-label="关闭"
          >
            <X size={15} />
          </button>
        </div>

        {data && !loading && !error && (
          <div className="folder-comments-summary">
            <span>未解决 {data.totalUnresolved}</span>
            <span className="folder-comments-summary-sep">·</span>
            <span>已解决 {data.totalResolved}</span>
          </div>
        )}

        <div className="folder-comments-body">
          {loading && (
            <div className="folder-comments-state" role="status">
              <RefreshCw size={15} className="spin" />
              <span>正在加载文件夹评论…</span>
            </div>
          )}

          {!loading && error && (
            <div className="folder-comments-state folder-comments-error">
              <span>{error}</span>
              <button type="button" className="folder-comments-retry" onClick={onRetry}>
                重试
              </button>
            </div>
          )}

          {!loading && !error && groups.length === 0 && (
            <div className="folder-comments-state folder-comments-empty">
              此文件夹内暂无评论
            </div>
          )}

          {!loading &&
            !error &&
            groups.map((group) => {
              const threads = sortGroupComments(
                buildCommentThreads(group.comments),
              );
              return (
                <section
                  key={group.docPath}
                  className="folder-comment-group"
                  aria-label={docNameOf(group.docPath)}
                >
                  <header className="folder-comment-group-head">
                    <div className="folder-comment-group-title">
                      <span className="folder-comment-doc-name">
                        {docNameOf(group.docPath)}
                      </span>
                      <span
                        className="folder-comment-doc-rel"
                        title={group.docPath}
                      >
                        {relativeUnderRoot(group.docPath, rootPath)}
                      </span>
                    </div>
                    <span className="folder-comment-group-counts">
                      {group.unresolvedCount > 0 && (
                        <span className="folder-comment-unresolved-badge">
                          未解决 {group.unresolvedCount}
                        </span>
                      )}
                      {group.resolvedCount > 0 && (
                        <span className="folder-comment-resolved-badge">
                          已解决 {group.resolvedCount}
                        </span>
                      )}
                    </span>
                  </header>
                  <div className="folder-comment-list">
                    {threads.map((thread) => {
                      const { root, replies } = thread;
                      return (
                        <button
                          key={root.id}
                          type="button"
                          className={`folder-comment-item${
                            root.resolved ? " is-resolved" : ""
                          }`}
                          onClick={() => void onJump(root)}
                        >
                          <div className="folder-comment-item-head">
                            <span className="folder-comment-author">
                              {root.author || "我"}
                            </span>
                            <span className="folder-comment-time">
                              {formatCommentTime(root.createdAt, now)}
                            </span>
                            <span
                              className={`folder-comment-status${
                                root.resolved ? " is-resolved" : ""
                              }`}
                            >
                              {root.resolved ? (
                                <>
                                  <CheckCircle2 size={11} />
                                  已解决
                                </>
                              ) : (
                                "未解决"
                              )}
                            </span>
                          </div>
                          <div className="folder-comment-quote">
                            {quotePreview(root)}
                          </div>
                          <div className="folder-comment-body-text">
                            {root.body}
                          </div>
                          {replies.length > 0 && (
                            <div className="folder-comment-reply-count">
                              {replies.length} 条回复
                            </div>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </section>
              );
            })}
        </div>
      </div>
    </div>,
    document.body,
  );
}
