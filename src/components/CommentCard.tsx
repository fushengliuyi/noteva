import { useEffect, useState, type MouseEvent } from "react";
import {
  AlertTriangle,
  Check,
  Copy,
  Crosshair,
  MapPin,
  Pencil,
  Reply,
  RotateCcw,
  Trash2,
} from "lucide-react";
import type { CommentThread } from "../core/commentThreads";
import { formatCommentDateTime, formatCommentTime } from "../core/commentTime";
import type { CommentRecord } from "../ipc/commands";
import type { CommentDraft } from "../hooks/useComments";
import { CommentComposer } from "./CommentComposer";

type CardVariant = "active" | "unlocated" | "resolved";

interface CommentCardProps {
  thread: CommentThread<CommentRecord>;
  variant: CardVariant;
  active?: boolean;
  relocating?: boolean;
  onActivate?: (id: string) => void;
  onLocate?: (id: string) => void;
  onCopyQuote?: (quote: string) => void;
  onReply?: (rootId: string, body: string) => Promise<boolean>;
  onEdit?: (id: string, body: string) => Promise<boolean>;
  onResolve?: (id: string, next: boolean) => Promise<boolean>;
  onDelete?: (id: string) => Promise<boolean>;
  onStartRelocate?: (id: string) => void;
}

function stop(event: MouseEvent) {
  event.stopPropagation();
}

export function CommentCard({
  thread,
  variant,
  active = false,
  relocating = false,
  onActivate,
  onLocate,
  onCopyQuote,
  onReply,
  onEdit,
  onResolve,
  onDelete,
  onStartRelocate,
}: CommentCardProps) {
  const { root, replies } = thread;
  const [replyOpen, setReplyOpen] = useState(false);
  const [replyBody, setReplyBody] = useState("");
  const [replying, setReplying] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editBody, setEditBody] = useState("");
  const [savingEdit, setSavingEdit] = useState(false);
  const [resolving, setResolving] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const resolved = variant === "resolved";
  const unlocated = variant === "unlocated";

  useEffect(() => {
    if (resolved) {
      setReplyOpen(false);
      setEditingId(null);
    }
  }, [resolved]);

  useEffect(() => {
    // Leaving edit/reply state when the card stops being actionable (e.g.
    // resolve request succeeded) keeps stale inputs from lingering.
    if (root.resolved) {
      setReplyOpen(false);
      setEditingId(null);
    }
  }, [root.resolved]);

  const startReply = () => {
    setReplyOpen((open) => {
      if (open) setReplyBody("");
      return !open;
    });
  };

  const submitReply = async () => {
    if (!onReply || replying) return;
    setReplying(true);
    const ok = await onReply(root.id, replyBody);
    setReplying(false);
    if (ok) {
      setReplyBody("");
      setReplyOpen(false);
    }
  };

  const startEdit = (id: string, body: string) => {
    setEditingId(id);
    setEditBody(body);
  };

  const cancelEdit = () => {
    setEditingId(null);
    setEditBody("");
  };

  const submitEdit = async () => {
    if (!editingId || !onEdit || savingEdit) return;
    setSavingEdit(true);
    const ok = await onEdit(editingId, editBody);
    setSavingEdit(false);
    if (ok) {
      setEditingId(null);
      setEditBody("");
    }
  };

  const handleResolve = async () => {
    if (!onResolve || resolving) return;
    setResolving(true);
    await onResolve(root.id, !root.resolved);
    setResolving(false);
  };

  const handleDelete = async (id: string) => {
    if (!onDelete || deleting) return;
    setDeleting(true);
    await onDelete(id);
    setDeleting(false);
  };

  const quoteText = root.anchor.quote;
  const isDocument = root.kind === "document";
  const canLocate = !resolved && !unlocated && !isDocument;
  const busy = resolving || deleting;

  return (
    <article
      className={`comment-card${active ? " is-active" : ""}${
        unlocated ? " is-unlocated" : ""
      }${resolved ? " is-resolved" : ""}`}
      data-comment-id={root.id}
      tabIndex={-1}
      onClick={(event) => {
        const target = event.target as HTMLElement | null;
        if (target?.closest("button, textarea, input, a")) return;
        onActivate?.(root.id);
      }}
    >
      <header className="comment-card-header">
        <span className="comment-avatar" aria-hidden="true">
          我
        </span>
        <span className="comment-author">{root.author || "我"}</span>
        <span
          className="comment-time"
          title={formatCommentDateTime(root.createdAt)}
        >
          {formatCommentTime(root.createdAt)}
        </span>
        {root.updatedAt > root.createdAt && (
          <span className="comment-edited" title="编辑后保留原创建时间">
            已编辑
          </span>
        )}
        {unlocated && (
          <span className="comment-badge is-warning">
            <AlertTriangle size={11} /> 未定位
          </span>
        )}
        {resolved && (
          <span className="comment-badge is-resolved">
            已解决
            {root.resolvedAt
              ? ` · ${formatCommentTime(root.resolvedAt)}`
              : ""}
          </span>
        )}
      </header>

      {isDocument ? (
        <div className="comment-quote-row">
          <span className="comment-kind-badge">整篇文档</span>
        </div>
      ) : (
        <div className="comment-quote-row">
          {resolved ? (
            <span className="comment-quote comment-quote-static">
              {quoteText || "（无引文）"}
            </span>
          ) : (
            <button
              type="button"
              className="comment-quote"
              disabled={unlocated}
              title={unlocated ? "未定位批注无正文位置" : "定位到正文"}
              onClick={(event) => {
                stop(event);
                onLocate?.(root.id);
              }}
            >
              {quoteText || "（无引文）"}
            </button>
          )}
          {!resolved && root.kind !== "document" && (
            <button
              type="button"
              className="comment-icon-btn"
              title="复制引用文字"
              aria-label="复制引用文字"
              disabled={!quoteText}
              onClick={(event) => {
                stop(event);
                onCopyQuote?.(quoteText);
              }}
            >
              <Copy size={12} />
            </button>
          )}
        </div>
      )}

      {editingId === root.id ? (
        <CommentComposer
          value={editBody}
          onChange={setEditBody}
          placeholder="编辑评论…（Ctrl+Enter 保存，Esc 恢复原文）"
          submitLabel="保存"
          busyLabel="保存中…"
          busy={savingEdit}
          autoFocus
          ariaLabel="编辑评论"
          onSubmit={() => void submitEdit()}
          onCancel={cancelEdit}
        />
      ) : (
        <p className="comment-body">{root.body}</p>
      )}

      {!resolved && editingId !== root.id && (
        <div className="comment-actions">
          {canLocate && (
            <button
              type="button"
              className="comment-action-btn"
              title="定位到正文"
              onClick={(event) => {
                stop(event);
                onLocate?.(root.id);
              }}
            >
              <MapPin size={12} /> 定位
            </button>
          )}
          {unlocated && (
            <button
              type="button"
              className={`comment-action-btn${relocating ? " is-active" : ""}`}
              title={
                relocating
                  ? "正在重新定位：请选择正文文字或块"
                  : "重新定位此批注"
              }
              disabled={relocating}
              onClick={(event) => {
                stop(event);
                onStartRelocate?.(root.id);
              }}
            >
              <Crosshair size={12} /> 重新定位
            </button>
          )}
          <button
            type="button"
            className="comment-action-btn"
            aria-expanded={replyOpen}
            disabled={busy}
            onClick={(event) => {
              stop(event);
              startReply();
            }}
          >
            <Reply size={12} /> 回复
          </button>
          <button
            type="button"
            className="comment-action-btn"
            disabled={busy}
            onClick={(event) => {
              stop(event);
              startEdit(root.id, root.body);
            }}
          >
            <Pencil size={12} /> 编辑
          </button>
          <button
            type="button"
            className="comment-action-btn"
            disabled={busy}
            onClick={(event) => {
              stop(event);
              void handleResolve();
            }}
          >
            <Check size={12} /> 解决
          </button>
          <button
            type="button"
            className="comment-action-btn danger"
            disabled={busy}
            onClick={(event) => {
              stop(event);
              void handleDelete(root.id);
            }}
          >
            <Trash2 size={12} /> 删除
          </button>
        </div>
      )}

      {resolved && (
        <div className="comment-actions">
          <button
            type="button"
            className="comment-action-btn"
            disabled={busy}
            onClick={(event) => {
              stop(event);
              void handleResolve();
            }}
          >
            <RotateCcw size={12} /> 重新打开
          </button>
          <button
            type="button"
            className="comment-action-btn danger"
            disabled={busy}
            onClick={(event) => {
              stop(event);
              void handleDelete(root.id);
            }}
          >
            <Trash2 size={12} /> 删除
          </button>
        </div>
      )}

      {replies.length > 0 && (
        <div className="comment-replies">
          {replies.map((reply) => (
            <div className="comment-reply" key={reply.id}>
              <span
                className="comment-avatar small"
                aria-hidden="true"
              >
                {reply.author.slice(0, 1) || "我"}
              </span>
              <div className="comment-reply-main">
                <div className="comment-card-header">
                  <span className="comment-author">{reply.author || "我"}</span>
                  <span
                    className="comment-time"
                    title={formatCommentDateTime(reply.createdAt)}
                  >
                    {formatCommentTime(reply.createdAt)}
                  </span>
                  {reply.updatedAt > reply.createdAt && (
                    <span className="comment-edited">已编辑</span>
                  )}
                </div>
                {editingId === reply.id ? (
                  <CommentComposer
                    value={editBody}
                    onChange={setEditBody}
                    placeholder="编辑回复…（Ctrl+Enter 保存，Esc 恢复原文）"
                    submitLabel="保存"
                    busyLabel="保存中…"
                    busy={savingEdit}
                    autoFocus
                    ariaLabel="编辑回复"
                    onSubmit={() => void submitEdit()}
                    onCancel={cancelEdit}
                  />
                ) : (
                  <>
                    <p className="comment-body">{reply.body}</p>
                    {!resolved && (
                      <div className="comment-actions">
                        <button
                          type="button"
                          className="comment-action-btn"
                          disabled={busy}
                          onClick={(event) => {
                            stop(event);
                            startEdit(reply.id, reply.body);
                          }}
                        >
                          <Pencil size={12} /> 编辑
                        </button>
                        <button
                          type="button"
                          className="comment-action-btn danger"
                          disabled={busy}
                          onClick={(event) => {
                            stop(event);
                            void handleDelete(reply.id);
                          }}
                        >
                          <Trash2 size={12} /> 删除
                        </button>
                      </div>
                    )}
                  </>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {!resolved && replyOpen && (
        <div className="comment-reply-composer">
          <CommentComposer
            value={replyBody}
            onChange={setReplyBody}
            placeholder="回复…（Ctrl+Enter 提交，Esc 取消）"
            submitLabel="回复"
            busyLabel="提交中…"
            busy={replying}
            autoFocus
            ariaLabel="回复评论"
            onSubmit={() => void submitReply()}
            onCancel={() => {
              setReplyBody("");
              setReplyOpen(false);
            }}
          />
        </div>
      )}
    </article>
  );
}

interface CommentDraftCardProps {
  draft: CommentDraft;
  focusSeq: number;
  busy: boolean;
  onChangeBody: (body: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
}

export function CommentDraftCard({
  draft,
  focusSeq,
  busy,
  onChangeBody,
  onSubmit,
  onCancel,
}: CommentDraftCardProps) {
  const preview =
    draft.preview ||
    (draft.kind === "block" ? "（空块）" : "（无文字内容）");
  return (
    <article className="comment-card comment-draft-card" data-comment-draft="true">
      <header className="comment-card-header">
        <span className="comment-avatar" aria-hidden="true">
          我
        </span>
        <span className="comment-author">我</span>
        <span className="comment-draft-label">新评论</span>
        {draft.kind === "document" && (
          <span className="comment-kind-badge">整篇文档</span>
        )}
      </header>
      {draft.kind !== "document" && (
        <div className="comment-quote-row">
          <span className="comment-quote comment-quote-static is-draft">
            {preview}
          </span>
        </div>
      )}
      <CommentComposer
        value={draft.body}
        onChange={onChangeBody}
        placeholder="添加评论…（Ctrl+Enter 提交，Esc 取消）"
        submitLabel="评论"
        busyLabel="提交中…"
        busy={busy}
        autoFocus
        focusSeq={focusSeq}
        ariaLabel="新评论"
        onSubmit={onSubmit}
        onCancel={onCancel}
      />
    </article>
  );
}
