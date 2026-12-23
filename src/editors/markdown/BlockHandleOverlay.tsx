import { useRef, type DragEvent, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Crosshair,
  GripVertical,
  Heading1,
  Heading2,
  Heading3,
  Info,
  Lightbulb,
  List,
  ListOrdered,
  MessageSquarePlus,
  Minus,
  OctagonAlert,
  Plus,
  Quote,
  Scissors,
  Table as TableIcon,
  Trash2,
  X,
} from "lucide-react";
import type { BlockAnchor, BlockDropLine } from "./types";

interface FoldAnchor {
  pos: number;
  top: number;
  left: number;
}

interface BlockHandleOverlayProps {
  blockHandle: BlockAnchor | null;
  blockMenu: BlockAnchor | null;
  blockDropLine: BlockDropLine | null;
  readOnly: boolean;
  immersiveFocus: boolean;
  /** Hidden tabs render no portals at all (nothing can linger on screen). */
  visible?: boolean;
  menuBlockIndex: number;
  menuBlockCount: number;
  menuBlockIsTextblock: boolean;
  handleBlockIndex?: number;
  menuIsBatch?: boolean;
  handleRangeSelected?: boolean;
  selectionCount?: number;
  onRangeHandleClick?: (
    clickedIndex: number,
    modifiers: { modifier: boolean; shift: boolean },
  ) => void;
  onBatchCopy?: () => void;
  onBatchCut?: () => void;
  onBatchDelete?: () => void;
  onBatchClearSelection?: () => void;
  /** Persistent arrows for folded headings (shown even without hover). */
  foldAnchors: FoldAnchor[];
  onToggleFold: (pos: number) => void;
  onBlockHandleLeave: (e: MouseEvent<HTMLDivElement>) => void;
  onPlusClick: () => void;
  onOpenBlockMenu: () => void;
  onStartBlockDrag: (e: DragEvent<HTMLButtonElement>) => void;
  onEndBlockDrag: () => void;
  convertBlock: (kind: string) => void;
  insertBlockFromMenu: (kind: "table" | "divider") => void;
  duplicateBlock: () => void;
  moveBlockByMenu: (delta: -1 | 1) => void;
  insertParagraphBelow: () => void;
  copyBlockMarkdown: () => Promise<void>;
  deleteBlock: () => void;
  /** Single-block menu entry for comments; absent while comments are unavailable. */
  commentMode?: "add" | "relocate" | null;
  commentDisabledReason?: string | null;
  onCommentBlock?: () => void;
}

export function BlockHandleOverlay({
  blockHandle,
  blockMenu,
  blockDropLine,
  readOnly,
  immersiveFocus,
  visible = true,
  menuBlockIndex,
  menuBlockCount,
  menuBlockIsTextblock,
  handleBlockIndex = -1,
  menuIsBatch = false,
  handleRangeSelected = false,
  selectionCount = 0,
  onRangeHandleClick,
  onBatchCopy,
  onBatchCut,
  onBatchDelete,
  onBatchClearSelection,
  foldAnchors,
  onToggleFold,
  onBlockHandleLeave,
  onPlusClick,
  onOpenBlockMenu,
  onStartBlockDrag,
  onEndBlockDrag,
  convertBlock,
  insertBlockFromMenu,
  duplicateBlock,
  moveBlockByMenu,
  insertParagraphBelow,
  copyBlockMarkdown,
  deleteBlock,
  commentMode = null,
  commentDisabledReason = null,
  onCommentBlock,
}: BlockHandleOverlayProps) {
  const handleModifierClickRef = useRef(false);

  const foldButton = (
    fold: { pos: number; folded: boolean },
    extraClass = "",
  ) => (
    <button
      type="button"
      className={`block-handle-btn fold-toggle-btn${extraClass ? ` ${extraClass}` : ""}`}
      aria-expanded={!fold.folded}
      aria-label={fold.folded ? "展开此标题" : "折叠此标题"}
      title={fold.folded ? "展开此标题" : "折叠此标题"}
      onMouseDown={(event) => event.preventDefault()}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onToggleFold(fold.pos);
      }}
      draggable={false}
    >
      {fold.folded ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
    </button>
  );

  if (!visible) return null;

  return (
    <>
      {createPortal(
        blockHandle && !immersiveFocus ? (
          readOnly ? (
            blockHandle.fold ? (
              <div
                className="block-handle fold-only"
                style={{ top: blockHandle.top, left: blockHandle.left }}
                onMouseLeave={onBlockHandleLeave}
              >
                {foldButton(blockHandle.fold)}
              </div>
            ) : null
          ) : (
            <div
              className={`block-handle${handleRangeSelected ? " is-range-selected" : ""}`}
              style={{ top: blockHandle.top, left: blockHandle.left }}
              onMouseLeave={onBlockHandleLeave}
              onMouseDown={(event) => {
                // Modifier click on the handle rail gap (excluding +/fold/grip
                // buttons, which own their handlers) still extends the range.
                const target = event.target as Element | null;
                if (target?.closest("button")) return;
                if (event.button !== 0) return;
                if (!(event.ctrlKey || event.metaKey || event.shiftKey)) return;
                event.preventDefault();
                event.stopPropagation();
                handleModifierClickRef.current = true;
                onRangeHandleClick?.(handleBlockIndex, {
                  modifier: event.ctrlKey || event.metaKey,
                  shift: event.shiftKey,
                });
              }}
              onClick={(event) => {
                if (!handleModifierClickRef.current) return;
                handleModifierClickRef.current = false;
                event.preventDefault();
                event.stopPropagation();
              }}
            >
              {blockHandle.fold ? foldButton(blockHandle.fold) : null}
              <button
                type="button"
                className="block-handle-btn"
                title="插入内容块"
                onClick={onPlusClick}
              >
                <Plus size={13} />
              </button>
              <button
                type="button"
                className="block-handle-btn grip"
                title="拖动排序，或打开块菜单"
                onMouseDown={(event) => {
                  if (event.button !== 0) return;
                  if (!(event.ctrlKey || event.metaKey || event.shiftKey)) {
                    handleModifierClickRef.current = false;
                    return;
                  }
                  event.preventDefault();
                  event.stopPropagation();
                  handleModifierClickRef.current = true;
                  onRangeHandleClick?.(handleBlockIndex, {
                    modifier: event.ctrlKey || event.metaKey,
                    shift: event.shiftKey,
                  });
                }}
                onClick={(event) => {
                  if (handleModifierClickRef.current) {
                    handleModifierClickRef.current = false;
                    event.preventDefault();
                    event.stopPropagation();
                    return;
                  }
                  onOpenBlockMenu();
                }}
                draggable
                onDragStart={(event) => {
                  if (
                    handleModifierClickRef.current ||
                    event.ctrlKey ||
                    event.metaKey ||
                    event.shiftKey
                  ) {
                    event.preventDefault();
                    handleModifierClickRef.current = false;
                    return;
                  }
                  onStartBlockDrag(event);
                }}
                onDragEnd={() => {
                  handleModifierClickRef.current = false;
                  onEndBlockDrag();
                }}
              >
                <GripVertical size={13} />
              </button>
            </div>
          )
        ) : null,
        document.body,
      )}

      {createPortal(
        !immersiveFocus
          ? foldAnchors.map((anchor) =>
              blockHandle?.fold?.pos === anchor.pos ? null : (
                <div
                  key={`fold-anchor-${anchor.pos}`}
                  className="fold-anchor"
                  style={{ top: anchor.top, left: anchor.left }}
                >
                  <button
                    type="button"
                    className="block-handle-btn fold-toggle-btn persistent"
                    aria-expanded={false}
                    aria-label="展开此标题"
                    title="展开此标题"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      onToggleFold(anchor.pos);
                    }}
                    draggable={false}
                  >
                    <ChevronRight size={13} />
                  </button>
                </div>
              ),
            )
          : null,
        document.body,
      )}

      {createPortal(
        blockMenu && !immersiveFocus && (menuIsBatch || !readOnly) ? (
          menuIsBatch ? (
            <div
              className="block-menu"
              style={{ top: blockMenu.top, left: blockMenu.left }}
              role="menu"
            >
              <div className="block-menu-header">
                已选择 {selectionCount} 个块
              </div>
              <button type="button" onClick={onBatchCopy}>
                <Copy size={13} /> 复制
              </button>
              <button
                type="button"
                onClick={onBatchCut}
                disabled={readOnly}
                title={readOnly ? "只读模式不可用" : undefined}
              >
                <Scissors size={13} /> 剪切
              </button>
              <button
                type="button"
                className="danger"
                onClick={onBatchDelete}
                disabled={readOnly}
                title={readOnly ? "只读模式不可用" : undefined}
              >
                <Trash2 size={13} /> 删除
              </button>
              <div className="block-menu-divider" />
              <button type="button" onClick={onBatchClearSelection}>
                <X size={13} /> 取消选择
              </button>
            </div>
          ) : (
          <div
            className="block-menu"
            style={{ top: blockMenu.top, left: blockMenu.left }}
            role="menu"
          >
            {commentMode && (
              <>
                <button
                  type="button"
                  disabled={Boolean(commentDisabledReason) || !onCommentBlock}
                  title={commentDisabledReason ?? undefined}
                  onClick={() => onCommentBlock?.()}
                >
                  {commentMode === "relocate" ? (
                    <Crosshair size={13} />
                  ) : (
                    <MessageSquarePlus size={13} />
                  )}{" "}
                  {commentMode === "relocate" ? "重新定位到此" : "添加评论"}
                </button>
                <div className="block-menu-divider" />
              </>
            )}
            <div className="block-menu-title">转换为</div>
            <button
              type="button"
              onClick={() => convertBlock("paragraph")}
            >
              正文
            </button>
            <button type="button" onClick={() => convertBlock("h1")}>
              <Heading1 size={13} /> 标题 1
            </button>
            <button type="button" onClick={() => convertBlock("h2")}>
              <Heading2 size={13} /> 标题 2
            </button>
            <button type="button" onClick={() => convertBlock("h3")}>
              <Heading3 size={13} /> 标题 3
            </button>
            <button
              type="button"
              disabled={!menuBlockIsTextblock}
              onClick={() => convertBlock("bullet")}
            >
              <List size={13} /> 无序列表
            </button>
            <button
              type="button"
              disabled={!menuBlockIsTextblock}
              onClick={() => convertBlock("ordered")}
            >
              <ListOrdered size={13} /> 有序列表
            </button>
            <button
              type="button"
              disabled={!menuBlockIsTextblock}
              onClick={() => convertBlock("task")}
            >
              <CheckSquare size={13} /> 任务列表
            </button>
            <button type="button" onClick={() => convertBlock("quote")}>
              <Quote size={13} /> 引用
            </button>
            <button type="button" onClick={() => convertBlock("code")}>
              <Code2 size={13} /> 代码块
            </button>
            <div className="block-menu-divider" />
            <div className="block-menu-title">高亮块</div>
            <button type="button" onClick={() => convertBlock("callout-info")}>
              <Info size={13} /> 提示块
            </button>
            <button type="button" onClick={() => convertBlock("callout-tip")}>
              <Lightbulb size={13} /> 想法块
            </button>
            <button
              type="button"
              onClick={() => convertBlock("callout-success")}
            >
              <CheckCircle2 size={13} /> 成功块
            </button>
            <button
              type="button"
              onClick={() => convertBlock("callout-warning")}
            >
              <AlertTriangle size={13} /> 注意块
            </button>
            <button
              type="button"
              onClick={() => convertBlock("callout-danger")}
            >
              <OctagonAlert size={13} /> 危险块
            </button>
            <div className="block-menu-divider" />
            <button type="button" onClick={() => insertBlockFromMenu("table")}>
              <TableIcon size={13} /> 表格
            </button>
            <button
              type="button"
              onClick={() => insertBlockFromMenu("divider")}
            >
              <Minus size={13} /> 分割线
            </button>
            <div className="block-menu-divider" />
            <button type="button" onClick={duplicateBlock}>
              <Copy size={13} /> 复制一份
            </button>
            <button
              type="button"
              onClick={() => moveBlockByMenu(-1)}
              disabled={menuBlockIndex <= 0}
            >
              <ArrowUp size={13} /> 上移
            </button>
            <button
              type="button"
              onClick={() => moveBlockByMenu(1)}
              disabled={menuBlockIndex < 0 || menuBlockIndex >= menuBlockCount - 1}
            >
              <ArrowDown size={13} /> 下移
            </button>
            <div className="block-menu-divider" />
            <button type="button" onClick={insertParagraphBelow}>
              <Plus size={13} /> 在下方插入段落
            </button>
            <button type="button" onClick={() => void copyBlockMarkdown()}>
              复制 Markdown
            </button>
            <button
              type="button"
              className="danger"
              onClick={deleteBlock}
            >
              <Trash2 size={13} /> 删除块
            </button>
          </div>
          )
        ) : null,
        document.body,
      )}

      {createPortal(
        blockDropLine ? (
          <div
            className="block-drop-indicator"
            style={{
              top: blockDropLine.top - 1,
              left: blockDropLine.left,
              width: blockDropLine.width,
            }}
          />
        ) : null,
        document.body,
      )}
    </>
  );
}
