import { mergeAttributes, Node } from "@tiptap/core";
import type { NodeViewRendererProps } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { NodeView } from "@tiptap/pm/view";

type KatexModule = typeof import("katex");

let katexPromise: Promise<KatexModule> | null = null;

/**
 * Load KaTeX (and its stylesheet) on demand — documents without math nodes
 * never pay for the parser or the fonts.
 */
export function loadKatex(): Promise<KatexModule> {
  if (!katexPromise) {
    katexPromise = Promise.all([
      import("katex"),
      import("katex/dist/katex.min.css"),
    ]).then(([mod]) => (mod.default ?? mod) as KatexModule);
  }
  return katexPromise;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function paintMath(
  katex: KatexModule | null,
  latex: string,
  displayMode: boolean,
  host: HTMLElement,
): void {
  const trimmed = latex.trim();
  host.textContent = "";
  if (!trimmed) {
    const placeholder = document.createElement("span");
    placeholder.className = "noteva-math-placeholder";
    placeholder.textContent = displayMode ? "点击输入 LaTeX 公式" : "公式";
    host.appendChild(placeholder);
    return;
  }
  if (!katex) {
    host.textContent = latex;
    return;
  }
  try {
    katex.render(latex, host, {
      displayMode,
      throwOnError: true,
      strict: "ignore",
      trust: false,
    });
  } catch (error) {
    host.textContent = "";
    const warn = document.createElement("span");
    warn.className = "noteva-math-error";
    warn.textContent = "公式语法有误";
    warn.title = errorMessage(error);
    const raw = document.createElement("code");
    raw.className = "noteva-math-raw";
    raw.textContent = latex;
    host.append(warn, raw);
  }
}

/**
 * Framework-free NodeView shared by inline and block math: renders KaTeX into
 * a non-editable host, and opens a small source editor popup in place on click
 * (live preview, Enter/blur commits, Esc cancels).
 */
function createMathNodeView(
  { node, editor, getPos }: NodeViewRendererProps,
  displayMode: boolean,
): NodeView {
  let current: PMNode = node;
  let katex: KatexModule | null = null;
  let destroyed = false;
  let editing = false;
  let lastSignature = "";
  let refreshPreview: (() => void) | null = null;

  const wrapper = document.createElement(displayMode ? "div" : "span");
  wrapper.className = `noteva-math ${displayMode ? "noteva-math-block" : "noteva-math-inline"}`;
  wrapper.setAttribute("data-type", displayMode ? "block-math" : "inline-math");

  const renderHost = document.createElement(displayMode ? "div" : "span");
  renderHost.className = "noteva-math-render";
  renderHost.setAttribute("contenteditable", "false");
  wrapper.appendChild(renderHost);

  const paint = () => {
    const latex = String(current.attrs.latex ?? "");
    const signature = `${latex}\u0000${katex ? "katex" : "raw"}`;
    if (signature === lastSignature) return;
    lastSignature = signature;
    renderHost.title = editor.isEditable ? "点击编辑公式" : "";
    paintMath(katex, latex, displayMode, renderHost);
  };

  let popup: HTMLDivElement | null = null;
  let input: HTMLTextAreaElement | null = null;

  const closeEditor = () => {
    editing = false;
    refreshPreview = null;
    wrapper.classList.remove("is-editing");
    popup?.remove();
    popup = null;
    input = null;
  };

  const applyLatex = (latex: string) => {
    if (latex === String(current.attrs.latex ?? "")) return;
    const pos = getPos();
    if (typeof pos !== "number") return;
    const target = editor.state.doc.nodeAt(pos);
    if (!target || target.type.name !== current.type.name) return;
    editor.view.dispatch(
      editor.state.tr.setNodeMarkup(pos, undefined, {
        ...target.attrs,
        latex,
      }),
    );
  };

  const commit = () => {
    if (!editing) return;
    const value = input?.value ?? String(current.attrs.latex ?? "");
    closeEditor();
    applyLatex(value);
  };

  const openEditor = () => {
    if (!editor.isEditable || editing || destroyed) return;
    editing = true;
    wrapper.classList.add("is-editing");

    popup = document.createElement("div");
    popup.className = "noteva-math-popover";
    popup.setAttribute("contenteditable", "false");

    input = document.createElement("textarea");
    input.className = "noteva-math-input";
    input.value = String(current.attrs.latex ?? "");
    input.rows = displayMode ? 3 : 1;
    input.spellcheck = false;
    input.placeholder = "输入 LaTeX，例如 E = mc^2";
    input.setAttribute("aria-label", "LaTeX 公式源码");

    const preview = document.createElement("div");
    preview.className = "noteva-math-live";

    const hint = document.createElement("div");
    hint.className = "noteva-math-hint";
    hint.textContent = "Enter 确认 · Shift+Enter 换行 · Esc 取消";

    popup.append(input, preview, hint);
    wrapper.appendChild(popup);

    const paintPreview = () => {
      const text = input?.value ?? "";
      const trimmed = text.trim();
      preview.textContent = "";
      if (!trimmed) {
        preview.classList.add("is-empty");
        preview.textContent = "实时预览";
        return;
      }
      preview.classList.remove("is-empty");
      if (!katex) {
        preview.textContent = text;
        return;
      }
      try {
        katex.render(text, preview, {
          displayMode,
          throwOnError: true,
          strict: "ignore",
          trust: false,
        });
      } catch (error) {
        preview.textContent = "";
        const warn = document.createElement("span");
        warn.className = "noteva-math-error";
        warn.textContent = "公式语法有误";
        warn.title = errorMessage(error);
        preview.appendChild(warn);
      }
    };
    refreshPreview = paintPreview;
    paintPreview();

    input.addEventListener("input", paintPreview);
    const stop = (event: Event) => event.stopPropagation();
    popup.addEventListener("mousedown", stop);
    popup.addEventListener("click", stop);
    popup.addEventListener("keydown", (event) => {
      event.stopPropagation();
      const key = event as KeyboardEvent;
      if (key.key === "Enter" && !key.shiftKey && !key.isComposing) {
        event.preventDefault();
        commit();
      } else if (key.key === "Escape") {
        event.preventDefault();
        closeEditor();
      }
    });
    popup.addEventListener("focusout", (event) => {
      const next = (event as FocusEvent).relatedTarget;
      if (next instanceof window.Node && popup?.contains(next)) return;
      // Let a click that moved focus elsewhere settle before committing.
      window.setTimeout(() => {
        if (editing) commit();
      }, 0);
    });

    window.requestAnimationFrame(() => {
      input?.focus();
      input?.select();
    });
  };

  wrapper.addEventListener("click", (event) => {
    if (editing || !editor.isEditable) return;
    event.preventDefault();
    event.stopPropagation();
    openEditor();
  });

  paint();
  void loadKatex().then((mod) => {
    if (destroyed) return;
    katex = mod;
    paint();
    refreshPreview?.();
  });

  return {
    dom: wrapper,
    update(updated: PMNode): boolean {
      if (updated.type.name !== current.type.name) return false;
      current = updated;
      paint();
      return true;
    },
    stopEvent(event: Event): boolean {
      return Boolean(
        popup &&
          event.target instanceof window.Node &&
          popup.contains(event.target),
      );
    },
    ignoreMutation(): boolean {
      return true;
    },
    destroy() {
      destroyed = true;
      closeEditor();
    },
  };
}

function latexAttribute() {
  return {
    latex: {
      default: "",
      parseHTML: (element: HTMLElement) =>
        element.getAttribute("data-latex") ?? element.textContent ?? "",
      renderHTML: (attributes: Record<string, unknown>) => ({
        "data-latex": String(attributes.latex ?? ""),
      }),
    },
  };
}

/** Inline LaTeX math: `$E = mc^2$`. */
export const MathInline = Node.create({
  name: "mathInline",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return latexAttribute();
  },
  parseHTML() {
    return [{ tag: 'span[data-type="inline-math"]' }];
  },
  renderHTML({ node, HTMLAttributes }) {
    return [
      "span",
      mergeAttributes(HTMLAttributes, { "data-type": "inline-math" }),
      String(node.attrs.latex ?? ""),
    ];
  },
  addNodeView() {
    return (props: NodeViewRendererProps) => createMathNodeView(props, false);
  },
});

/** Display LaTeX math: a standalone `$$ … $$` block. */
export const MathBlock = Node.create({
  name: "mathBlock",
  group: "block",
  atom: true,
  selectable: true,
  addAttributes() {
    return latexAttribute();
  },
  parseHTML() {
    return [{ tag: 'div[data-type="block-math"]' }];
  },
  renderHTML({ node, HTMLAttributes }) {
    return [
      "div",
      mergeAttributes(HTMLAttributes, { "data-type": "block-math" }),
      String(node.attrs.latex ?? ""),
    ];
  },
  addNodeView() {
    return (props: NodeViewRendererProps) => createMathNodeView(props, true);
  },
});
