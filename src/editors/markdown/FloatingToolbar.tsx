import type { MutableRefObject } from "react";
import { createPortal } from "react-dom";
import {
  Bold,
  CheckSquare,
  Code,
  Crosshair,
  Highlighter,
  Italic,
  Link2,
  List,
  MessageSquarePlus,
  Paintbrush,
  Quote,
  RemoveFormatting,
  Strikethrough,
} from "lucide-react";
import type { EditorInstance } from "./helpers";
import type { FormatPainterMode } from "./useSelectionBubble";
import type { BubbleState } from "./types";
import {
  collapseMultiCursor,
  toggleMarkMultiCursor,
  type MultiCursorMarkName,
} from "../extensions/MultiCursor";

interface FloatingToolbarProps {
  editor: EditorInstance;
  readOnly: boolean;
  bubbleState: BubbleState;
  bubbleLeft: number;
  toolbarRef: MutableRefObject<HTMLDivElement | null>;
  linkInputOpen: boolean;
  linkUrl: string;
  setLinkUrl: (value: string) => void;
  applyLink: () => void;
  closeLinkPopover: () => void;
  openLinkPopover: () => void;
  applyBubbleBlock: (
    kind: "paragraph" | "h1" | "h2" | "h3" | "bullet" | "task" | "quote",
  ) => void;
  clearFormatting: () => void;
  painterMode: FormatPainterMode;
  onPainterClick: (detail: number) => void;
  /** Table row/column drag hides the text selection toolbar until a new selection. */
  tableDragActive?: boolean;
  /** Comment entry on the selection toolbar: add a comment or relocate one. */
  commentMode?: "add" | "relocate" | null;
  commentDisabledReason?: string | null;
  onCommentAction?: () => void;
}

export function FloatingToolbar({
  editor,
  readOnly,
  bubbleState,
  bubbleLeft,
  toolbarRef,
  linkInputOpen,
  linkUrl,
  setLinkUrl,
  applyLink,
  closeLinkPopover,
  openLinkPopover,
  applyBubbleBlock,
  clearFormatting,
  painterMode,
  onPainterClick,
  tableDragActive = false,
  commentMode = null,
  commentDisabledReason = null,
  onCommentAction,
}: FloatingToolbarProps) {
  const toggleMark = (name: MultiCursorMarkName, fallback: () => void) => {
    if (!toggleMarkMultiCursor(editor.view, name)) fallback();
  };
  return createPortal(
    bubbleState.visible && !readOnly && !tableDragActive ? (
      <div
        className="floating-toolbar"
        ref={toolbarRef}
        style={{ top: bubbleState.top, left: bubbleLeft }}
        onMouseDown={(e) => e.preventDefault()}
      >
        {linkInputOpen ? (
          <div className="link-popover">
            <input
              type="text"
              placeholder="输入链接地址 https://..."
              value={linkUrl}
              autoFocus
              onChange={(e) => setLinkUrl(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") applyLink();
                if (e.key === "Escape") closeLinkPopover();
              }}
              onBlur={() => {
                // Clicking outside the popover closes it. The toolbar's own
                // mousedown is prevented, so its buttons never trigger this.
                closeLinkPopover();
              }}
            />
            <button type="button" onClick={applyLink}>
              确定
            </button>
          </div>
        ) : (
          <>
            <button
              type="button"
              className={`tb-text ${
                editor.isActive("paragraph") &&
                !editor.isActive("bulletList") &&
                !editor.isActive("orderedList") &&
                !editor.isActive("taskList") &&
                !editor.isActive("blockquote")
                  ? "active"
                  : ""
              }`}
              onClick={() => applyBubbleBlock("paragraph")}
              title="正文"
            >
              正文
            </button>
            <button
              type="button"
              className={`tb-text ${
                editor.isActive("heading", { level: 1 }) ? "active" : ""
              }`}
              onClick={() => applyBubbleBlock("h1")}
              title="一级标题"
            >
              H1
            </button>
            <button
              type="button"
              className={`tb-text ${
                editor.isActive("heading", { level: 2 }) ? "active" : ""
              }`}
              onClick={() => applyBubbleBlock("h2")}
              title="二级标题"
            >
              H2
            </button>
            <button
              type="button"
              className={`tb-text ${
                editor.isActive("heading", { level: 3 }) ? "active" : ""
              }`}
              onClick={() => applyBubbleBlock("h3")}
              title="三级标题"
            >
              H3
            </button>
            <button
              type="button"
              className={editor.isActive("bulletList") ? "active" : ""}
              onClick={() => applyBubbleBlock("bullet")}
              title="无序列表"
            >
              <List size={15} />
            </button>
            <button
              type="button"
              className={editor.isActive("taskList") ? "active" : ""}
              onClick={() => applyBubbleBlock("task")}
              title="待办列表"
            >
              <CheckSquare size={15} />
            </button>
            <button
              type="button"
              className={editor.isActive("blockquote") ? "active" : ""}
              onClick={() => applyBubbleBlock("quote")}
              title="引用"
            >
              <Quote size={15} />
            </button>
            <span className="floating-toolbar-divider" />
            <button
              type="button"
              className={editor.isActive("bold") ? "active" : ""}
              onClick={() =>
                toggleMark("bold", () =>
                  editor.chain().focus().toggleBold().run(),
                )
              }
              title="加粗"
            >
              <Bold size={15} />
            </button>
            <button
              type="button"
              className={editor.isActive("italic") ? "active" : ""}
              onClick={() =>
                toggleMark("italic", () =>
                  editor.chain().focus().toggleItalic().run(),
                )
              }
              title="斜体"
            >
              <Italic size={15} />
            </button>
            <button
              type="button"
              className={editor.isActive("strike") ? "active" : ""}
              onClick={() =>
                toggleMark("strike", () =>
                  editor.chain().focus().toggleStrike().run(),
                )
              }
              title="删除线"
            >
              <Strikethrough size={15} />
            </button>
            <button
              type="button"
              className={editor.isActive("highlight") ? "active" : ""}
              onClick={() =>
                toggleMark("highlight", () =>
                  editor.chain().focus().toggleHighlight().run(),
                )
              }
              title="文本高亮"
            >
              <Highlighter size={15} />
            </button>
            <button
              type="button"
              className={editor.isActive("code") ? "active" : ""}
              onClick={() =>
                toggleMark("code", () =>
                  editor.chain().focus().toggleCode().run(),
                )
              }
              title="行内代码"
            >
              <Code size={15} />
            </button>
            <button
              type="button"
              className={editor.isActive("link") ? "active" : ""}
              onClick={() => {
                collapseMultiCursor(editor.view);
                openLinkPopover();
              }}
              title="插入或编辑超链接"
            >
              <Link2 size={15} />
            </button>
            {commentMode && (
              <button
                type="button"
                className={`comment-toolbar-btn${
                  commentMode === "relocate" ? " relocating" : ""
                }`}
                aria-label={
                  commentMode === "relocate"
                    ? "重新定位到此"
                    : "添加评论（Ctrl+Alt+M）"
                }
                title={
                  commentDisabledReason ??
                  (commentMode === "relocate"
                    ? "重新定位到此"
                    : "添加评论（Ctrl+Alt+M）")
                }
                disabled={Boolean(commentDisabledReason) || !onCommentAction}
                onClick={() => {
                  collapseMultiCursor(editor.view);
                  onCommentAction?.();
                }}
              >
                {commentMode === "relocate" ? (
                  <Crosshair size={15} />
                ) : (
                  <MessageSquarePlus size={15} />
                )}
              </button>
            )}
            <button
              type="button"
              className={`painter-btn${
                painterMode !== "off" ? " active painter-active" : ""
              }${painterMode === "locked" ? " painter-locked" : ""}`}
              aria-pressed={painterMode !== "off"}
              aria-label="格式刷"
              title={
                painterMode === "locked"
                  ? "格式刷已常驻：点击或按 Esc 退出"
                  : painterMode === "once"
                    ? "格式刷已就绪：选择目标文字套用一次"
                    : "格式刷（单击用一次，双击常驻）"
              }
              onClick={(e) => onPainterClick(e.detail)}
            >
              <Paintbrush size={15} />
            </button>
            <span className="floating-toolbar-divider" />
            <button
              type="button"
              onClick={clearFormatting}
              title="清除格式"
            >
              <RemoveFormatting size={15} />
            </button>
          </>
        )}
      </div>
    ) : null,
    document.body,
  );
}
