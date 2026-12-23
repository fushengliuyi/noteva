import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, MessageSquare, Reply } from "lucide-react";
import type { CommentThread } from "../core/commentThreads";
import { formatCommentTime } from "../core/commentTime";
import type { CommentRecord } from "../ipc/commands";
import { CommentComposer } from "./CommentComposer";

export interface HoverAnchorRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

interface CommentHoverCardProps {
  thread: CommentThread<CommentRecord>;
  anchorRect: HoverAnchorRect;
  onHoverEnter: () => void;
  onHoverLeave: () => void;
  onReply: (rootId: string, body: string) => Promise<boolean> | boolean;
  onResolve: (rootId: string) => Promise<boolean> | boolean;
  onOpen: (rootId: string) => void;
  onClose: () => void;
}

const CARD_WIDTH_EST = 304;
const CARD_HEIGHT_EST = 220;
const VIEWPORT_MARGIN = 12;
const CARD_GAP = 10;

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

export function CommentHoverCard({
  thread,
  anchorRect,
  onHoverEnter,
  onHoverLeave,
  onReply,
  onResolve,
  onOpen,
  onClose,
}: CommentHoverCardProps) {
  const { root, replies } = thread;
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [position, setPosition] = useState<{ left: number; top: number }>(() => ({
    left: clamp(
      anchorRect.right + CARD_GAP,
      VIEWPORT_MARGIN,
      window.innerWidth - CARD_WIDTH_EST - VIEWPORT_MARGIN,
    ),
    top: clamp(
      anchorRect.top,
      VIEWPORT_MARGIN,
      window.innerHeight - CARD_HEIGHT_EST - VIEWPORT_MARGIN,
    ),
  }));
  const [replyOpen, setReplyOpen] = useState(false);
  const [replyBody, setReplyBody] = useState("");
  const [replying, setReplying] = useState(false);
  const [resolving, setResolving] = useState(false);

  useEffect(() => {
    setReplyOpen(false);
    setReplyBody("");
    setReplying(false);
    setResolving(false);
  }, [root.id]);

  useLayoutEffect(() => {
    const el = cardRef.current;
    const width = el?.offsetWidth || CARD_WIDTH_EST;
    const height = el?.offsetHeight || CARD_HEIGHT_EST;
    const maxLeft = window.innerWidth - width - VIEWPORT_MARGIN;
    const maxTop = window.innerHeight - height - VIEWPORT_MARGIN;
    const rightLeft = anchorRect.right + CARD_GAP;
    const leftLeft = anchorRect.left - width - CARD_GAP;
    const preferredLeft =
      rightLeft <= maxLeft ? rightLeft : leftLeft >= VIEWPORT_MARGIN ? leftLeft : rightLeft;
    const preferredTop = anchorRect.top;
    setPosition({
      left: clamp(
        preferredLeft,
        VIEWPORT_MARGIN,
        Math.max(VIEWPORT_MARGIN, maxLeft),
      ),
      top: clamp(
        preferredTop,
        VIEWPORT_MARGIN,
        Math.max(VIEWPORT_MARGIN, maxTop),
      ),
    });
  }, [anchorRect, replies.length, replyOpen, root.id]);

  const handleReplySubmit = async () => {
    const body = replyBody.trim();
    if (!body || replying) return;
    setReplying(true);
    try {
      const ok = await onReply(root.id, body);
      if (ok) {
        setReplyBody("");
        setReplyOpen(false);
      }
    } finally {
      setReplying(false);
    }
  };

  const handleResolve = async () => {
    if (resolving) return;
    setResolving(true);
    try {
      await onResolve(root.id);
    } finally {
      setResolving(false);
    }
  };

  const quote = root.anchor.quote ?? "";
  const isDocument = root.kind === "document" || quote.trim().length === 0;

  return createPortal(
    <div
      ref={cardRef}
      className="comment-hover-card"
      role="dialog"
      aria-label="评论预览"
      style={{ left: position.left, top: position.top }}
      onMouseEnter={onHoverEnter}
      onMouseLeave={onHoverLeave}
      onMouseDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="comment-hover-head">
        <span className="comment-avatar" aria-hidden="true">
          我
        </span>
        <span className="comment-author">我</span>
        <span
          className="comment-time"
          title={formatCommentTime(root.createdAt, Date.now())}
        >
          {formatCommentTime(root.createdAt, Date.now())}
        </span>
        {root.updatedAt > root.createdAt && (
          <span className="comment-edited">已编辑</span>
        )}
      </div>

      {isDocument ? (
        <span className="comment-quote-badge">整篇文档</span>
      ) : (
        <div className="comment-hover-quote">{quote}</div>
      )}

      <div className="comment-hover-body">{root.body}</div>

      {replies.length > 0 && (
        <div className="comment-hover-replies">
          {replies.length} 条回复
        </div>
      )}

      <div className="comment-hover-actions">
        <button
          type="button"
          className="comment-hover-action"
          onClick={() => setReplyOpen((open) => !open)}
        >
          <Reply size={12} /> 回复
        </button>
        <button
          type="button"
          className="comment-hover-action"
          onClick={() => void handleResolve()}
          disabled={resolving}
        >
          <Check size={12} /> 解决
        </button>
        <button
          type="button"
          className="comment-hover-action primary"
          onClick={() => onOpen(root.id)}
        >
          <MessageSquare size={12} /> 打开
        </button>
      </div>

      {replyOpen && (
        <div className="comment-hover-reply-box">
          <CommentComposer
            value={replyBody}
            onChange={setReplyBody}
            placeholder="回复评论…（Ctrl+Enter 提交，Esc 取消）"
            submitLabel="回复"
            busyLabel="提交中…"
            busy={replying}
            autoFocus
            showCancel
            ariaLabel="回复评论"
            onSubmit={() => void handleReplySubmit()}
            onCancel={() => {
              setReplyBody("");
              setReplyOpen(false);
            }}
          />
        </div>
      )}
    </div>,
    document.body,
  );
}
