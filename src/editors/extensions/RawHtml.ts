import {
  mergeAttributes,
  Node,
  type NodeViewRendererProps,
} from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { NodeView } from "@tiptap/pm/view";
import { isHtmlBlockSource } from "../../core/htmlBlock";
import {
  decodeHtmlSource,
  encodeHtmlSource,
  RAW_HTML_KIND_ATTR,
  RAW_HTML_SOURCE_ATTR,
  sanitizeRawHtmlFragment,
  type RawHtmlKind,
} from "../../core/htmlSafety";
import {
  createHtmlBlockController,
  defaultHtmlBlockDeps,
  type HtmlBlockController,
  type HtmlBlockViewDeps,
} from "./HtmlBlockView";

function normalizeRawHtmlKind(raw: string | null): RawHtmlKind {
  if (raw === "renderable" || raw === "hidden" || raw === "comment") {
    return raw;
  }
  return "fallback";
}

function rawHtmlAttributes() {
  return {
    source: {
      default: "",
      parseHTML: (element: HTMLElement) =>
        decodeHtmlSource(element.getAttribute(RAW_HTML_SOURCE_ATTR) ?? ""),
      renderHTML: (attributes: Record<string, unknown>) => ({
        [RAW_HTML_SOURCE_ATTR]: encodeHtmlSource(String(attributes.source ?? "")),
      }),
    },
    kind: {
      default: "fallback",
      parseHTML: (element: HTMLElement) =>
        normalizeRawHtmlKind(element.getAttribute(RAW_HTML_KIND_ATTR)),
      renderHTML: (attributes: Record<string, unknown>) => ({
        [RAW_HTML_KIND_ATTR]: normalizeRawHtmlKind(
          String(attributes.kind ?? "fallback"),
        ),
      }),
    },
  };
}

function paintRawHtml(
  root: HTMLElement,
  source: string,
  kind: RawHtmlKind,
  inline: boolean,
): void {
  root.replaceChildren();
  if (kind === "renderable") {
    root.innerHTML = sanitizeRawHtmlFragment(source);
    return;
  }
  if (kind === "fallback") {
    const fallback = document.createElement(inline ? "code" : "pre");
    fallback.className = "noteva-raw-html-fallback";
    fallback.textContent = source;
    root.appendChild(fallback);
    return;
  }
  if (kind === "hidden") {
    const hidden = document.createElement("span");
    hidden.className = "noteva-raw-html-hidden";
    hidden.textContent = "已隐藏不安全的 HTML";
    root.appendChild(hidden);
    return;
  }
  const comment = document.createElement("span");
  comment.className = "noteva-raw-html-comment";
  comment.textContent = "HTML 注释";
  comment.title = source;
  root.appendChild(comment);
}

function createRawHtmlNodeView(
  { node, editor, getPos }: NodeViewRendererProps,
  inline: boolean,
  deps: HtmlBlockViewDeps = defaultHtmlBlockDeps,
): NodeView {
  let current: PMNode = node;
  const root = document.createElement(inline ? "span" : "div");
  let htmlController: HtmlBlockController | null = null;

  const preventLinkNavigation = (event: Event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest("a")) event.preventDefault();
  };
  root.addEventListener("click", preventLinkNavigation);
  root.addEventListener("auxclick", preventLinkNavigation);

  const paintRaw = () => {
    root.className = inline
      ? "noteva-raw-html noteva-raw-html-inline"
      : "noteva-raw-html noteva-raw-html-block";
    root.setAttribute(
      "data-type",
      inline ? "raw-html-inline" : "raw-html-block",
    );
    root.setAttribute("contenteditable", "false");
    root.removeAttribute("data-html-block");
    root.removeAttribute("data-html-view");
    root.classList.remove(
      "noteva-html-block",
      "is-empty",
      "is-link",
      "is-card",
      "is-preview",
      "is-interactive",
      "is-source",
    );
    const source = String(current.attrs.source ?? "");
    const kind = normalizeRawHtmlKind(String(current.attrs.kind ?? "fallback"));
    paintRawHtml(root, source, kind, inline);
    root.classList.toggle("is-fallback", kind === "fallback");
  };

  const paint = () => {
    const source = String(current.attrs.source ?? "");
    if (!inline && isHtmlBlockSource(source)) {
      if (!htmlController) {
        root.className =
          "noteva-raw-html noteva-raw-html-block noteva-html-block";
        root.setAttribute("data-type", "raw-html-block");
        root.setAttribute("contenteditable", "false");
        htmlController = createHtmlBlockController(
          root,
          editor,
          getPos,
          current,
          deps,
        );
      } else {
        htmlController.update(current);
      }
      return;
    }
    if (htmlController) {
      htmlController.destroy();
      htmlController = null;
    }
    paintRaw();
  };

  paint();

  return {
    dom: root,
    update(updated: PMNode): boolean {
      if (updated.type.name !== current.type.name) return false;
      const changed =
        updated.attrs.source !== current.attrs.source ||
        updated.attrs.kind !== current.attrs.kind;
      current = updated;
      if (changed) paint();
      return true;
    },
    stopEvent(event: Event): boolean {
      return Boolean(
        event.target instanceof window.Node && root.contains(event.target),
      );
    },
    ignoreMutation(): boolean {
      return true;
    },
    destroy() {
      htmlController?.destroy();
      htmlController = null;
      root.removeEventListener("click", preventLinkNavigation);
      root.removeEventListener("auxclick", preventLinkNavigation);
    },
  };
}

/**
 * A raw HTML block (for example `<details>`, `<div align="center">`, comments
 * or unknown block-level markup). The displayed DOM is sanitized, while the
 * original `source` attribute is written back to Markdown verbatim.
 */
export const RawHtmlBlock = Node.create({
  name: "rawHtmlBlock",
  group: "block",
  atom: true,
  selectable: true,
  addAttributes() {
    return rawHtmlAttributes();
  },
  parseHTML() {
    return [{ tag: 'div[data-type="raw-html-block"]' }];
  },
  renderHTML({ HTMLAttributes }) {
    return [
      "div",
      mergeAttributes(HTMLAttributes, { "data-type": "raw-html-block" }),
    ];
  },
  addNodeView() {
    return (props: NodeViewRendererProps) => createRawHtmlNodeView(props, false);
  },
});

/** Inline raw HTML such as `<kbd>Ctrl</kbd>`, `<sub>`, `<sup>` or `<br>`. */
export const RawHtmlInline = Node.create({
  name: "rawHtmlInline",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return rawHtmlAttributes();
  },
  parseHTML() {
    return [{ tag: 'span[data-type="raw-html-inline"]' }];
  },
  renderHTML({ HTMLAttributes }) {
    return [
      "span",
      mergeAttributes(HTMLAttributes, { "data-type": "raw-html-inline" }),
    ];
  },
  addNodeView() {
    return (props: NodeViewRendererProps) => createRawHtmlNodeView(props, true);
  },
});
