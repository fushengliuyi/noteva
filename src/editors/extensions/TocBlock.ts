import { Node } from "@tiptap/core";
import type { NodeViewRendererProps } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { NodeView } from "@tiptap/pm/view";
import { headingFoldKey, unfoldPositionsForRange } from "./HeadingFold";
import { flashHeading, headingHighlightPlugin } from "./HeadingHighlight";

export interface TocBlockOptions {
  /** Called once the jump target is resolved, before scrolling, so the app
   * can record the pre-jump reading position and history entry. */
  onJump: (heading: { text: string; occurrence: number }) => void;
}

interface HeadingEntry {
  pos: number;
  level: number;
  text: string;
  occurrence: number;
}

/** Top-level headings of the document, in order, with per-text occurrence. */
function collectHeadings(doc: PMNode): HeadingEntry[] {
  const headings: HeadingEntry[] = [];
  const seen = new Map<string, number>();
  doc.forEach((node, offset) => {
    if (node.type.name !== "heading") return;
    const text = node.textContent.trim();
    if (!text) return;
    const occurrence = seen.get(text) ?? 0;
    seen.set(text, occurrence + 1);
    headings.push({
      pos: offset,
      level: Math.min(Math.max(Number(node.attrs.level ?? 1), 1), 6),
      text,
      occurrence,
    });
  });
  return headings;
}

function createTocNodeView(
  { editor }: NodeViewRendererProps,
  options: TocBlockOptions,
): NodeView {
  let destroyed = false;

  const root = document.createElement("div");
  root.className = "noteva-toc";
  root.setAttribute("contenteditable", "false");
  root.setAttribute("data-type", "toc");

  const title = document.createElement("div");
  title.className = "noteva-toc-title";
  title.textContent = "目录";

  const list = document.createElement("div");
  list.className = "noteva-toc-list";

  root.append(title, list);

  const jumpTo = (text: string, occurrence: number) => {
    const headings = collectHeadings(editor.state.doc);
    const target = headings.find(
      (heading) => heading.text === text && heading.occurrence === occurrence,
    );
    if (!target) return;
    options.onJump?.({ text: target.text, occurrence: target.occurrence });
    // Unfold first, then scroll: hidden target blocks have no layout box until
    // the fold transaction has been applied and the DOM updated.
    const targetNode = editor.state.doc.nodeAt(target.pos);
    const targetEnd = target.pos + (targetNode?.nodeSize ?? 1);
    const unfoldPositions = unfoldPositionsForRange(
      editor.state,
      target.pos,
      targetEnd,
    );
    if (unfoldPositions.length > 0) {
      editor.view.dispatch(
        editor.state.tr
          .setMeta(headingFoldKey, { unfoldPositions })
          .setMeta("addToHistory", false),
      );
    }
    flashHeading(editor, target.pos);
    const dom = editor.view.nodeDOM(target.pos);
    if (dom instanceof HTMLElement) {
      dom.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  };

  let lastDoc: PMNode | null = null;
  const render = () => {
    if (destroyed) return;
    const doc = editor.state.doc;
    if (doc === lastDoc) return;
    lastDoc = doc;
    const headings = collectHeadings(doc);
    list.textContent = "";
    if (headings.length === 0) {
      const empty = document.createElement("div");
      empty.className = "noteva-toc-empty";
      empty.textContent = "暂无标题";
      list.appendChild(empty);
      return;
    }
    const baseLevel = Math.min(...headings.map((heading) => heading.level));
    headings.forEach((heading) => {
      const item = document.createElement("button");
      item.type = "button";
      item.className = `noteva-toc-item noteva-toc-level-${heading.level}`;
      item.style.paddingLeft = `${10 + (heading.level - baseLevel) * 14}px`;
      item.textContent = heading.text;
      item.title = `跳转到：${heading.text}`;
      item.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        jumpTo(heading.text, heading.occurrence);
      });
      list.appendChild(item);
    });
  };

  render();
  // Listen to every transaction rather than `update`: programmatic content
  // loads (`setContent(html, false)`) don't emit `update`, and a reused TOC
  // node view would otherwise keep showing the previous document's headings.
  editor.on("transaction", render);

  return {
    dom: root,
    update(updated: PMNode): boolean {
      if (updated.type.name === "toc") render();
      return updated.type.name === "toc";
    },
    stopEvent(event: Event): boolean {
      return (
        event.target instanceof window.Node && root.contains(event.target)
      );
    },
    ignoreMutation(): boolean {
      return true;
    },
    destroy() {
      destroyed = true;
      editor.off("transaction", render);
    },
  };
}

/** Read-only table of contents generated from a standalone `[TOC]` line. */
export const TocBlock = Node.create<TocBlockOptions>({
  name: "toc",
  group: "block",
  atom: true,
  selectable: true,
  addOptions() {
    return {
      onJump: () => {},
    };
  },
  parseHTML() {
    return [{ tag: 'div[data-type="toc"]' }];
  },
  renderHTML() {
    return ["div", { "data-type": "toc" }];
  },
  addNodeView() {
    const options = this.options as TocBlockOptions;
    return (props: NodeViewRendererProps) => createTocNodeView(props, options);
  },
  addProseMirrorPlugins() {
    return [headingHighlightPlugin];
  },
});
