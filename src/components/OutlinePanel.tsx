import { memo, useEffect, useRef } from "react";
import { ListTree, X } from "lucide-react";
import type { OutlineItem } from "../types/document";

interface OutlinePanelProps {
  /** Lowercase file extension ("md", "py", "sql"…). */
  fileType: string;
  items: OutlineItem[];
  /** Index of the heading containing the caret / at the top of the viewport. */
  activeIndex?: number;
  onSelectItem: (item: OutlineItem) => void;
  onClose?: () => void;
}

function OutlinePanelComponent({
  fileType,
  items,
  activeIndex = -1,
  onSelectItem,
  onClose,
}: OutlinePanelProps) {
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const active = listRef.current?.querySelector(
      ".outline-item.active",
    ) as HTMLElement | null;
    if (active && typeof active.scrollIntoView === "function") {
      active.scrollIntoView({ block: "nearest" });
    }
  }, [activeIndex]);

  const title =
    fileType === "py"
      ? "Python 符号大纲"
      : fileType === "sql"
        ? "SQL 结构与分节"
        : "文档大纲";

  return (
    <div className="right-panel-body">
      <div className="right-panel-header">
        <div className="right-panel-title">
          <ListTree size={14} />
          <span>{title}</span>
          {items.length > 0 && (
            <span className="panel-count-badge">{items.length}</span>
          )}
        </div>
        {onClose && (
          <button
            type="button"
            className="icon-btn tiny"
            onClick={onClose}
            title="收起面板"
          >
            <X size={14} />
          </button>
        )}
      </div>

      <div className="right-panel-scroll">
        {items.length === 0 ? (
          <div className="panel-empty">
            {fileType === "md"
              ? "当前文档暂无标题层级，添加 H1–H6 后将自动生成目录。"
              : fileType === "py"
                ? "未检测到顶层 class 或 def 定义。"
                : fileType === "sql"
                  ? "可使用 -- Step 1: 标题、WITH CTE 或 CREATE 语句生成导航锚点。"
                  : "当前纯文本文档暂无分节条目。"}
          </div>
        ) : (
          <div className="outline-list" ref={listRef}>
            {items.map((item, index) => (
              <button
                key={item.id}
                type="button"
                aria-current={index === activeIndex ? "location" : undefined}
                className={`outline-item level-${Math.min(item.level, 4)}${
                  index === activeIndex ? " active" : ""
                }`}
                style={{ paddingLeft: `${10 + (item.level - 1) * 13}px` }}
                onClick={() => onSelectItem(item)}
                title={item.label}
              >
                <span className="outline-label">{item.label}</span>
                {item.line && <span className="outline-line">L{item.line}</span>}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

/** Memoized so caret/selection churn does not re-render a long outline list. */
export const OutlinePanel = memo(OutlinePanelComponent);
