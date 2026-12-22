import { createPortal } from "react-dom";
import {
  HTML_INTERACTIVE_VIEW_SUPPORTED,
  type HtmlBlockView,
} from "../../core/htmlBlock";
import type { HtmlBlockBarState } from "./useHtmlBlockToolbar";

const VIEW_ITEMS: Array<{ view: HtmlBlockView; label: string }> = [
  { view: "link", label: "链接" },
  { view: "card", label: "卡片" },
  { view: "preview", label: "预览" },
  { view: "interactive", label: "交互" },
  { view: "source", label: "源码" },
];

interface HtmlBlockBarProps {
  bar: HtmlBlockBarState | null;
  setView: (view: HtmlBlockView) => void;
}

export function HtmlBlockBar({ bar, setView }: HtmlBlockBarProps) {
  return createPortal(
    bar ? (
      <div
        className="html-block-bar"
        style={{ top: bar.top, left: bar.left }}
        role="toolbar"
        aria-label="HTML 块视图"
        onMouseDown={(event) => event.preventDefault()}
      >
        <span className="html-block-bar-label">HTML 块</span>
        {VIEW_ITEMS.filter(
          (item) =>
            item.view !== "interactive" || HTML_INTERACTIVE_VIEW_SUPPORTED,
        ).map((item) => (
          <button
            key={item.view}
            type="button"
            className={bar.view === item.view ? "active" : ""}
            aria-pressed={bar.view === item.view}
            onClick={() => setView(item.view)}
          >
            {item.label}
          </button>
        ))}
      </div>
    ) : null,
    document.body,
  );
}
