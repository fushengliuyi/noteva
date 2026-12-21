import {
  mergeAttributes,
  Node,
  type NodeViewRendererProps,
} from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { NodeView } from "@tiptap/pm/view";
import {
  decodeHtmlSource,
  encodeHtmlSource,
  sanitizeRawHtmlFragment,
} from "../../core/htmlSafety";
import {
  footnoteBodyFromSource,
  footnoteNumberMap,
} from "../../core/footnotes";

function collectFootnoteNumbers(doc: PMNode): Map<string, number> {
  const referenceIds: string[] = [];
  const definitionIds: string[] = [];
  doc.descendants((node) => {
    if (node.type.name === "footnoteRef") {
      referenceIds.push(String(node.attrs.id ?? ""));
    } else if (node.type.name === "footnoteDef") {
      definitionIds.push(String(node.attrs.id ?? ""));
    }
    return true;
  });
  return footnoteNumberMap(referenceIds, definitionIds);
}

function findNodePos(
  doc: PMNode,
  typeName: "footnoteRef" | "footnoteDef",
  id: string,
): number | null {
  let result: number | null = null;
  doc.descendants((node, pos) => {
    if (result !== null) return false;
    if (
      node.type.name === typeName &&
      String(node.attrs.id ?? "") === id
    ) {
      result = pos;
      return false;
    }
    return true;
  });
  return result;
}

const flashTimers = new WeakMap<HTMLElement, number>();

function flashElement(el: HTMLElement): void {
  const previous = flashTimers.get(el);
  if (previous !== undefined) window.clearTimeout(previous);
  el.classList.remove("noteva-footnote-target");
  // Restart the CSS animation when the same footnote is clicked twice.
  void el.offsetWidth;
  el.classList.add("noteva-footnote-target");
  const timer = window.setTimeout(() => {
    el.classList.remove("noteva-footnote-target");
    flashTimers.delete(el);
  }, 1200);
  flashTimers.set(el, timer);
}

function scrollToNode(
  editor: NodeViewRendererProps["editor"],
  doc: PMNode,
  typeName: "footnoteRef" | "footnoteDef",
  id: string,
): boolean {
  const pos = findNodePos(doc, typeName, id);
  if (pos === null) return false;
  const dom = editor.view.nodeDOM(pos);
  if (!(dom instanceof HTMLElement)) return false;
  dom.scrollIntoView({ behavior: "smooth", block: "center" });
  flashElement(dom);
  return true;
}

function createFootnoteRefNodeView({
  node,
  editor,
}: NodeViewRendererProps): NodeView {
  let current: PMNode = node;
  let destroyed = false;

  const root = document.createElement("sup");
  root.className = "noteva-footnote-ref";
  root.setAttribute("contenteditable", "false");
  root.setAttribute("role", "button");

  const id = () => String(current.attrs.id ?? "");

  const render = () => {
    if (destroyed) return;
    const footnoteId = id();
    root.setAttribute("data-footnote-id", footnoteId);
    const number = collectFootnoteNumbers(editor.state.doc).get(footnoteId);
    root.textContent = number ? String(number) : "?";
    if (number) root.setAttribute("data-footnote-number", String(number));
    else root.removeAttribute("data-footnote-number");
    root.title = number ? `查看脚注 ${number}` : "脚注未定义";
  };

  const onClick = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    scrollToNode(editor, editor.state.doc, "footnoteDef", id());
  };
  root.addEventListener("click", onClick);
  editor.on("transaction", render);
  render();

  return {
    dom: root,
    update(updated: PMNode): boolean {
      if (updated.type.name !== "footnoteRef") return false;
      current = updated;
      render();
      return true;
    },
    stopEvent(event: Event): boolean {
      return event.type === "click";
    },
    ignoreMutation(): boolean {
      return true;
    },
    destroy() {
      destroyed = true;
      root.removeEventListener("click", onClick);
      editor.off("transaction", render);
    },
  };
}

function createFootnoteDefNodeView({
  node,
  editor,
}: NodeViewRendererProps): NodeView {
  let current: PMNode = node;
  let destroyed = false;
  let lastDoc: PMNode | null = null;

  const root = document.createElement("div");
  root.className = "noteva-footnote-def";
  root.setAttribute("contenteditable", "false");
  root.setAttribute("data-type", "footnote-def");

  const numberEl = document.createElement("span");
  numberEl.className = "noteva-footnote-number";

  const bodyEl = document.createElement("div");
  bodyEl.className = "noteva-footnote-body";

  const backref = document.createElement("button");
  backref.type = "button";
  backref.className = "noteva-footnote-backref";
  backref.textContent = "↩";
  backref.title = "返回引用";

  root.append(numberEl, bodyEl, backref);

  const id = () => String(current.attrs.id ?? "");

  const paintBody = () => {
    const display = String(current.attrs.display ?? "");
    if (display) {
      bodyEl.innerHTML = sanitizeRawHtmlFragment(display);
      return;
    }
    bodyEl.textContent = footnoteBodyFromSource(
      String(current.attrs.source ?? ""),
    );
  };

  const renderNumber = () => {
    if (destroyed) return;
    const footnoteId = id();
    root.setAttribute("data-footnote-id", footnoteId);
    const doc = editor.state.doc;
    if (doc === lastDoc) return;
    lastDoc = doc;
    const number = collectFootnoteNumbers(doc).get(footnoteId);
    numberEl.textContent = number ? `${number}.` : "";
    const hasReference = findNodePos(doc, "footnoteRef", footnoteId) !== null;
    backref.hidden = !hasReference;
  };

  const onBackrefClick = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    scrollToNode(editor, editor.state.doc, "footnoteRef", id());
  };
  backref.addEventListener("click", onBackrefClick);
  editor.on("transaction", renderNumber);

  paintBody();
  renderNumber();

  return {
    dom: root,
    update(updated: PMNode): boolean {
      if (updated.type.name !== "footnoteDef") return false;
      const changed =
        updated.attrs.display !== current.attrs.display ||
        updated.attrs.source !== current.attrs.source;
      current = updated;
      if (changed) paintBody();
      renderNumber();
      return true;
    },
    stopEvent(event: Event): boolean {
      return (
        event.target instanceof Element &&
        Boolean(event.target.closest(".noteva-footnote-backref"))
      );
    },
    ignoreMutation(): boolean {
      return true;
    },
    destroy() {
      destroyed = true;
      backref.removeEventListener("click", onBackrefClick);
      editor.off("transaction", renderNumber);
    },
  };
}

/** Superscript reference. The number follows first-reference document order. */
export const FootnoteRef = Node.create({
  name: "footnoteRef",
  inline: true,
  group: "inline",
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      id: {
        default: "",
        parseHTML: (element: HTMLElement) =>
          element.getAttribute("data-footnote-id") ?? "",
        renderHTML: (attributes: Record<string, unknown>) => ({
          "data-footnote-id": String(attributes.id ?? ""),
        }),
      },
    };
  },
  parseHTML() {
    return [{ tag: 'sup[data-type="footnote-ref"]' }];
  },
  renderHTML({ HTMLAttributes }) {
    return [
      "sup",
      mergeAttributes(HTMLAttributes, {
        "data-type": "footnote-ref",
        class: "noteva-footnote-ref",
      }),
    ];
  },
  addNodeView() {
    return (props: NodeViewRendererProps) => createFootnoteRefNodeView(props);
  },
});

/**
 * Footnote definition shown as a quiet read-only block at the bottom of the
 * document. `source` keeps the original Markdown text verbatim for saving.
 */
export const FootnoteDef = Node.create({
  name: "footnoteDef",
  group: "block",
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      id: {
        default: "",
        parseHTML: (element: HTMLElement) =>
          element.getAttribute("data-footnote-id") ?? "",
        renderHTML: (attributes: Record<string, unknown>) => ({
          "data-footnote-id": String(attributes.id ?? ""),
        }),
      },
      source: {
        default: "",
        parseHTML: (element: HTMLElement) =>
          decodeHtmlSource(element.getAttribute("data-footnote-source") ?? ""),
        renderHTML: (attributes: Record<string, unknown>) => ({
          "data-footnote-source": encodeHtmlSource(
            String(attributes.source ?? ""),
          ),
        }),
      },
      gapAfter: {
        default: "\n",
        parseHTML: (element: HTMLElement) => {
          const encoded = element.getAttribute("data-footnote-gap") ?? "";
          return decodeHtmlSource(encoded) || "\n";
        },
        renderHTML: (attributes: Record<string, unknown>) => ({
          "data-footnote-gap": encodeHtmlSource(
            String(attributes.gapAfter ?? "\n"),
          ),
        }),
      },
      display: {
        default: "",
        parseHTML: (element: HTMLElement) => element.innerHTML,
        renderHTML: () => ({}),
      },
    };
  },
  parseHTML() {
    return [{ tag: 'div[data-type="footnote-def"]' }];
  },
  renderHTML({ HTMLAttributes }) {
    return [
      "div",
      mergeAttributes(HTMLAttributes, { "data-type": "footnote-def" }),
    ];
  },
  addNodeView() {
    return (props: NodeViewRendererProps) => createFootnoteDefNodeView(props);
  },
});
