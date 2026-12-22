import { useEffect, useState } from "react";
import { NodeSelection } from "@tiptap/pm/state";
import {
  HTML_BLOCK_SET_VIEW_EVENT,
  HTML_BLOCK_VIEW_EVENT,
  HTML_INTERACTIVE_VIEW_SUPPORTED,
  isHtmlBlockSource,
  normalizeHtmlBlockView,
  type HtmlBlockView,
} from "../../core/htmlBlock";
import type { EditorInstance } from "./helpers";

export interface HtmlBlockBarState {
  pos: number;
  top: number;
  left: number;
  view: HtmlBlockView;
  empty: boolean;
}

/**
 * Selected HTML block floating view switcher. It only dispatches a DOM event
 * to the node view; no ProseMirror transaction is created, so switching views
 * never dirties the document or emits content changes.
 */
export function useHtmlBlockToolbar(
  editor: EditorInstance | null,
  readingMode: boolean,
): {
  bar: HtmlBlockBarState | null;
  setView: (view: HtmlBlockView) => void;
} {
  const [bar, setBar] = useState<HtmlBlockBarState | null>(null);

  useEffect(() => {
    if (!editor || readingMode) {
      setBar(null);
      return;
    }
    const sync = () => {
      const { selection } = editor.state;
      if (
        !(selection instanceof NodeSelection) ||
        selection.node.type.name !== "rawHtmlBlock"
      ) {
        setBar((prev) => (prev ? null : prev));
        return;
      }
      const source = String(selection.node.attrs.source ?? "");
      if (!isHtmlBlockSource(source)) {
        setBar((prev) => (prev ? null : prev));
        return;
      }
      try {
        const dom = editor.view.nodeDOM(selection.from);
        if (!(dom instanceof HTMLElement)) {
          setBar((prev) => (prev ? null : prev));
          return;
        }
        const rect = dom.getBoundingClientRect();
        if (rect.bottom < 0 || rect.top > window.innerHeight) {
          setBar(null);
          return;
        }
        const top =
          rect.top >= 44
            ? rect.top - 40
            : Math.min(rect.bottom + 8, window.innerHeight - 44);
        const left = Math.max(
          12,
          Math.min(rect.left, window.innerWidth - 380),
        );
        setBar({
          pos: selection.from,
          top,
          left,
          view: normalizeHtmlBlockView(dom.getAttribute("data-html-view")),
          empty: source.trim().length === 0,
        });
      } catch {
        setBar(null);
      }
    };
    sync();
    editor.on("selectionUpdate", sync);
    editor.on("update", sync);
    window.addEventListener(HTML_BLOCK_VIEW_EVENT, sync);
    window.addEventListener("resize", sync);
    document.addEventListener("scroll", sync, true);
    return () => {
      editor.off("selectionUpdate", sync);
      editor.off("update", sync);
      window.removeEventListener(HTML_BLOCK_VIEW_EVENT, sync);
      window.removeEventListener("resize", sync);
      document.removeEventListener("scroll", sync, true);
    };
  }, [editor, readingMode]);

  const setView = (view: HtmlBlockView) => {
    if (!editor || !bar) return;
    const dom = editor.view.nodeDOM(bar.pos);
    if (!(dom instanceof HTMLElement)) return;
    const target =
      view === "interactive" && !HTML_INTERACTIVE_VIEW_SUPPORTED
        ? "preview"
        : view;
    dom.dispatchEvent(
      new CustomEvent(HTML_BLOCK_SET_VIEW_EVENT, { detail: { view: target } }),
    );
    setBar((prev) => (prev ? { ...prev, view: target } : prev));
  };

  return { bar, setView };
}
