import { Node } from "@tiptap/core";
import type { NodeViewRendererProps } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import type { NodeView } from "@tiptap/pm/view";
import { headingFoldKey, unfoldPositionsForRange } from "./HeadingFold";

// The highlight after a TOC jump is a ProseMirror node decoration rather than
// a class toggled on the heading DOM: ProseMirror's MutationObserver treats
// external class changes on its nodes as damage and redraws them, which would
// wipe a directly added class.
const tocJumpKey = new PluginKey<{ pos: number | null }>("tocJump");

const tocJumpPlugin = new Plugin<{ pos: number | null }>({
  key: tocJumpKey,
  state: {
    init: () => ({ pos: null }),
    apply(tr, value) {
      const meta = tr.getMeta(tocJumpKey);
      if (meta !== undefined) {
        return { pos: typeof meta === "number" ? meta : null };
      }
      if (value.pos != null && tr.docChanged) return { pos: null };
      return value;
    },
  },
  props: {
    decorations(state) {
      const pos = tocJumpKey.getState(state)?.pos;
      if (pos == null) return DecorationSet.empty;
      const node = state.doc.nodeAt(pos);
      if (!node || node.type.name !== "heading") return DecorationSet.empty;
      return DecorationSet.create(state.doc, [
        Decoration.node(pos, pos + node.nodeSize, {
          class: "noteva-toc-target",
        }),
      ]);
    },
  },
});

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

function createTocNodeView({ editor }: NodeViewRendererProps): NodeView {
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

  let flashTimer: number | null = null;
  const jumpTo = (text: string, occurrence: number) => {
    const headings = collectHeadings(editor.state.doc);
    const target = headings.find(
      (heading) => heading.text === text && heading.occurrence === occurrence,
    );
    if (!target) return;
    // Unfold first, then scroll: hidden target blocks have no layout box until
    // the fold transaction has been applied and the DOM updated.
    const targetNode = editor.state.doc.nodeAt(target.pos);
    const targetEnd = target.pos + (targetNode?.nodeSize ?? 1);
    const unfoldPositions = unfoldPositionsForRange(
      editor.state,
      target.pos,
      targetEnd,
    );
    const tr = editor.state.tr
      .setMeta(tocJumpKey, target.pos)
      .setMeta("addToHistory", false);
    if (unfoldPositions.length > 0) {
      tr.setMeta(headingFoldKey, { unfoldPositions });
    }
    editor.view.dispatch(tr);
    const dom = editor.view.nodeDOM(target.pos);
    if (dom instanceof HTMLElement) {
      dom.scrollIntoView({ behavior: "smooth", block: "start" });
    }
    if (flashTimer !== null) window.clearTimeout(flashTimer);
    flashTimer = window.setTimeout(() => {
      flashTimer = null;
      if (destroyed) return;
      if (tocJumpKey.getState(editor.state)?.pos != null) {
        editor.view.dispatch(
          editor.state.tr
            .setMeta(tocJumpKey, null)
            .setMeta("addToHistory", false),
        );
      }
    }, 1200);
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
      if (flashTimer !== null) window.clearTimeout(flashTimer);
      editor.off("transaction", render);
    },
  };
}

/** Read-only table of contents generated from a standalone `[TOC]` line. */
export const TocBlock = Node.create({
  name: "toc",
  group: "block",
  atom: true,
  selectable: true,
  parseHTML() {
    return [{ tag: 'div[data-type="toc"]' }];
  },
  renderHTML() {
    return ["div", { "data-type": "toc" }];
  },
  addNodeView() {
    return (props: NodeViewRendererProps) => createTocNodeView(props);
  },
  addProseMirrorPlugins() {
    return [tocJumpPlugin];
  },
});
