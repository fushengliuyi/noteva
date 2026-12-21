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

export interface FootnoteDocInfo {
  numbers: Map<string, number>;
  /** First reference position per id (for back-jump from a definition). */
  firstRefPos: Map<string, number>;
  /** First definition position per id (for jump from a reference). */
  defPos: Map<string, number>;
}

const footnoteDocCache = new WeakMap<PMNode, FootnoteDocInfo>();

function collectFootnoteInfo(doc: PMNode): FootnoteDocInfo {
  const referenceIds: string[] = [];
  const definitionIds: string[] = [];
  const firstRefPos = new Map<string, number>();
  const defPos = new Map<string, number>();
  doc.descendants((node, pos) => {
    if (node.type.name === "footnoteRef") {
      const id = String(node.attrs.id ?? "");
      referenceIds.push(id);
      if (!firstRefPos.has(id)) firstRefPos.set(id, pos);
    } else if (node.type.name === "footnoteDef") {
      const id = String(node.attrs.id ?? "");
      definitionIds.push(id);
      if (!defPos.has(id)) defPos.set(id, pos);
    }
    return true;
  });
  return {
    numbers: footnoteNumberMap(referenceIds, definitionIds),
    firstRefPos,
    defPos,
  };
}

export function footnoteInfoFor(doc: PMNode): FootnoteDocInfo {
  let info = footnoteDocCache.get(doc);
  if (!info) {
    info = collectFootnoteInfo(doc);
    footnoteDocCache.set(doc, info);
  }
  return info;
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

function scrollToFootnote(
  editor: NodeViewRendererProps["editor"],
  doc: PMNode,
  target: "ref" | "def",
  id: string,
): boolean {
  const info = footnoteInfoFor(doc);
  const pos = target === "ref" ? info.firstRefPos.get(id) : info.defPos.get(id);
  if (pos === undefined) return false;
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
  let lastDoc: PMNode | null = null;
  let lastId = "";
  let lastNumber: number | undefined;

  const root = document.createElement("sup");
  root.className = "noteva-footnote-ref";
  root.setAttribute("contenteditable", "false");
  root.setAttribute("role", "button");

  const id = () => String(current.attrs.id ?? "");

  const render = () => {
    if (destroyed) return;
    const doc = editor.state.doc;
    const footnoteId = id();
    if (doc === lastDoc && footnoteId === lastId) return;
    lastDoc = doc;
    lastId = footnoteId;
    const number = footnoteInfoFor(doc).numbers.get(footnoteId);
    if (
      footnoteId === root.getAttribute("data-footnote-id") &&
      number === lastNumber
    ) {
      return;
    }
    lastNumber = number;
    if (root.getAttribute("data-footnote-id") !== footnoteId) {
      root.setAttribute("data-footnote-id", footnoteId);
    }
    const text = number ? String(number) : "?";
    if (root.textContent !== text) root.textContent = text;
    if (number) {
      const value = String(number);
      if (root.getAttribute("data-footnote-number") !== value) {
        root.setAttribute("data-footnote-number", value);
      }
    } else if (root.hasAttribute("data-footnote-number")) {
      root.removeAttribute("data-footnote-number");
    }
    const title = number ? `查看脚注 ${number}` : "脚注未定义";
    if (root.title !== title) root.title = title;
  };

  const onClick = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    scrollToFootnote(editor, editor.state.doc, "def", id());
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
  let lastId = "";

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
    const doc = editor.state.doc;
    if (doc === lastDoc && footnoteId === lastId) return;
    lastDoc = doc;
    lastId = footnoteId;
    const info = footnoteInfoFor(doc);
    const number = info.numbers.get(footnoteId);
    if (root.getAttribute("data-footnote-id") !== footnoteId) {
      root.setAttribute("data-footnote-id", footnoteId);
    }
    const numberText = number ? `${number}.` : "";
    if (numberEl.textContent !== numberText) numberEl.textContent = numberText;
    const hideBackref = !info.firstRefPos.has(footnoteId);
    if (backref.hidden !== hideBackref) backref.hidden = hideBackref;
  };

  const onBackrefClick = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    scrollToFootnote(editor, editor.state.doc, "ref", id());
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
