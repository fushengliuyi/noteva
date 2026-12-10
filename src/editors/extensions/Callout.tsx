import {
  Node as TiptapNode,
  mergeAttributes,
  type NodeViewRendererProps,
} from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { TextSelection } from "@tiptap/pm/state";
import type { NodeView, ViewMutationRecord } from "@tiptap/pm/view";

export type CalloutType = "info" | "tip" | "success" | "warning" | "danger";

export const CALLOUT_LABEL: Record<CalloutType, string> = {
  info: "提示",
  tip: "想法",
  success: "成功",
  warning: "注意",
  danger: "危险",
};

// Small inline SVGs keep the node view framework-free (no React flushSync inside
// ProseMirror's render cycle) while still matching the surrounding icon language.
const ICON_SVG: Record<CalloutType, string> = {
  info: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/></svg>',
  tip: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18h6"/><path d="M10 22h4"/><path d="M12 2a7 7 0 0 0-4 12.7V18h8v-3.3A7 7 0 0 0 12 2z"/></svg>',
  success:
    '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/></svg>',
  warning:
    '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.7 18-8-14a2 2 0 0 0-3.4 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.7-3z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>',
  danger:
    '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7.86 2h8.28L22 7.86v8.28L16.14 22H7.86L2 16.14V7.86z"/><path d="M12 8v4"/><path d="M12 16h.01"/></svg>',
};

export function normalizeCalloutType(raw: string | null): CalloutType | null {
  if (!raw) return null;
  const value = raw.toLowerCase();
  if (value === "note" || value === "info") return "info";
  if (value === "tip" || value === "hint") return "tip";
  if (value === "success" || value === "check" || value === "done") return "success";
  if (value === "warning" || value === "caution" || value === "attention") {
    return "warning";
  }
  if (
    value === "danger" ||
    value === "error" ||
    value === "bug" ||
    value === "failure"
  ) {
    return "danger";
  }
  return null;
}

interface CalloutParts {
  wrapper: HTMLElement;
  header: HTMLElement | null;
  icon: HTMLElement | null;
  label: HTMLElement | null;
  toggle: HTMLButtonElement | null;
  addBelow: HTMLButtonElement | null;
  body: HTMLElement;
}

function buildCalloutDom(
  attrs: Record<string, unknown>,
  onToggle: () => void,
  onAddBelow: () => void,
): CalloutParts {
  const callout = normalizeCalloutType(String(attrs.callout ?? ""));
  const wrapper = document.createElement("blockquote");
  const body = document.createElement("div");
  body.className = "callout-body";

  if (!callout) {
    // Plain quote: no header, content lives directly in the blockquote element.
    wrapper.className = "noteva-quote";
    wrapper.appendChild(body);
    return {
      wrapper,
      header: null,
      icon: null,
      label: null,
      toggle: null,
      addBelow: null,
      body,
    };
  }

  wrapper.className = `noteva-callout callout-${callout}${
    attrs.calloutCollapsed ? " is-collapsed" : ""
  }`;
  wrapper.setAttribute("data-callout", callout);

  const header = document.createElement("div");
  header.className = "callout-header";
  header.setAttribute("contenteditable", "false");

  const icon = document.createElement("span");
  icon.className = "callout-icon";
  icon.setAttribute("aria-hidden", "true");
  icon.innerHTML = ICON_SVG[callout];

  const label = document.createElement("span");
  label.className = "callout-label";
  label.textContent = CALLOUT_LABEL[callout];

  const addBelow = document.createElement("button");
  addBelow.type = "button";
  addBelow.className = "callout-add-below";
  addBelow.setAttribute("contenteditable", "false");
  addBelow.title = "在下方新建段落（Ctrl/Cmd + Enter）";
  addBelow.innerHTML =
    '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14"/><path d="M5 12h14"/></svg>';
  addBelow.addEventListener("mousedown", (event) => event.preventDefault());
  addBelow.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    onAddBelow();
  });

  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "callout-toggle";
  toggle.setAttribute("contenteditable", "false");
  toggle.title = attrs.calloutCollapsed ? "展开" : "折叠";
  toggle.innerHTML = attrs.calloutCollapsed
    ? '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>'
    : '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>';
  toggle.addEventListener("mousedown", (event) => event.preventDefault());
  toggle.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    onToggle();
  });

  header.append(icon, label, addBelow, toggle);
  wrapper.append(header, body);
  return { wrapper, header, icon, label, toggle, addBelow, body };
}

function syncCalloutDom(parts: CalloutParts, attrs: Record<string, unknown>): void {
  const callout = normalizeCalloutType(String(attrs.callout ?? ""));
  if (!callout) return;
  const collapsed = Boolean(attrs.calloutCollapsed);
  parts.wrapper.className = `noteva-callout callout-${callout}${
    collapsed ? " is-collapsed" : ""
  }`;
  parts.wrapper.setAttribute("data-callout", callout);
  if (parts.label) parts.label.textContent = CALLOUT_LABEL[callout];
  if (parts.icon) parts.icon.innerHTML = ICON_SVG[callout];
  if (parts.toggle) {
    parts.toggle.title = collapsed ? "展开" : "折叠";
    parts.toggle.innerHTML = collapsed
      ? '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>'
      : '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>';
  }
}

function createCalloutNodeView({ node, editor, getPos }: NodeViewRendererProps) {
  let current: PMNode = node;
  const toggle = () => {
    const pos = getPos();
    if (typeof pos !== "number") return;
    const target = editor.state.doc.nodeAt(pos);
    if (!target) return;
    editor.view.dispatch(
      editor.state.tr.setNodeMarkup(pos, undefined, {
        ...target.attrs,
        calloutCollapsed: !target.attrs.calloutCollapsed,
      }),
    );
  };

  const addParagraphBelow = () => {
    const pos = getPos();
    if (typeof pos !== "number") return;
    const target = editor.state.doc.nodeAt(pos);
    if (!target) return;
    const paragraph = editor.state.schema.nodes.paragraph;
    if (!paragraph) return;
    const insertPos = pos + target.nodeSize;
    const tr = editor.state.tr.insert(insertPos, paragraph.create());
    tr.setSelection(
      TextSelection.near(
        tr.doc.resolve(Math.min(insertPos + 1, tr.doc.content.size)),
      ),
    );
    editor.view.dispatch(tr.scrollIntoView());
    editor.commands.focus();
  };

  const parts = buildCalloutDom(
    node.attrs as Record<string, unknown>,
    toggle,
    addParagraphBelow,
  );

  const view: NodeView = {
    dom: parts.wrapper,
    contentDOM: parts.body,
    update: (updated: PMNode): boolean => {
      if (updated.type.name !== current.type.name) return false;
      const prevCallout = normalizeCalloutType(String(current.attrs.callout ?? ""));
      const nextCallout = normalizeCalloutType(String(updated.attrs.callout ?? ""));
      // Switching between a plain quote and a callout changes the DOM shape.
      if (prevCallout !== nextCallout) return false;
      current = updated;
      syncCalloutDom(parts, updated.attrs as Record<string, unknown>);
      return true;
    },
    ignoreMutation: (mutation: ViewMutationRecord): boolean => {
      // Header chrome is not editable content; ignore mutations there.
      return Boolean(parts.header && parts.header.contains(mutation.target));
    },
  };
  return view;
}

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    callout: {
      toggleBlockquote: () => ReturnType;
      setCallout: (callout: CalloutType, collapsed?: boolean) => ReturnType;
      unsetCallout: () => ReturnType;
    };
  }
}

/**
 * Blockquote replacement that understands Obsidian-compatible callouts
 * (`> [!INFO]`, `> [!WARNING]-`, …) while keeping plain quotes intact.
 *
 * Fold state is stored as `-` / `+` after the marker, which Obsidian also reads,
 * so toggling a callout round-trips through Markdown without loss.
 */
export const CalloutBlockquote = TiptapNode.create({
  name: "blockquote",
  group: "block",
  content: "block+",
  defining: true,
  addAttributes() {
    return {
      callout: {
        default: null as string | null,
        parseHTML: (element: HTMLElement) =>
          normalizeCalloutType(element.getAttribute("data-callout")),
        renderHTML: (attributes: Record<string, unknown>) => {
          const value = String(attributes.callout ?? "");
          return value ? { "data-callout": value } : {};
        },
      },
      calloutCollapsed: {
        default: false,
        parseHTML: (element: HTMLElement) =>
          element.getAttribute("data-callout-collapsed") === "true",
        renderHTML: (attributes: Record<string, unknown>) =>
          attributes.calloutCollapsed
            ? { "data-callout-collapsed": "true" }
            : {},
      },
    };
  },
  parseHTML() {
    return [{ tag: "blockquote" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["blockquote", mergeAttributes(HTMLAttributes), 0];
  },
  addCommands() {
    return {
      toggleBlockquote:
        () =>
        ({ commands }) =>
          commands.toggleWrap(this.name),
      setCallout:
        (callout: CalloutType, collapsed = false) =>
        ({ commands }) =>
          commands.wrapIn(this.name, { callout, calloutCollapsed: collapsed }) ||
          commands.updateAttributes(this.name, {
            callout,
            calloutCollapsed: collapsed,
          }),
      unsetCallout:
        () =>
        ({ commands }) =>
          commands.updateAttributes(this.name, {
            callout: null,
            calloutCollapsed: false,
          }),
    };
  },
  addKeyboardShortcuts() {
    return {
      "Mod-Shift-b": () => this.editor.commands.toggleBlockquote(),
    };
  },
  addNodeView() {
    return (props: NodeViewRendererProps) => createCalloutNodeView(props);
  },
});
