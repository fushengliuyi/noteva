import type { NodeViewRendererProps } from "@tiptap/core";
import CodeBlockLowlight from "@tiptap/extension-code-block-lowlight";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { NodeView, ViewMutationRecord } from "@tiptap/pm/view";
import { CODE_LANGUAGES } from "./lowlight";

const COPY_LABEL = "复制";
const COPIED_LABEL = "已复制";

interface CodeBlockParts {
  wrapper: HTMLDivElement;
  header: HTMLDivElement;
  select: HTMLSelectElement;
  copy: HTMLButtonElement;
  code: HTMLElement;
}

async function writeClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Older WebView versions can reject the async clipboard API; fall back to
    // the selection-based copy command.
    try {
      const area = document.createElement("textarea");
      area.value = text;
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand("copy");
      area.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

function ensureLanguageOption(select: HTMLSelectElement, language: string) {
  if (!language) return;
  const exists = Array.from(select.options).some(
    (option) => option.value === language,
  );
  if (exists) return;
  // Markdown may name a grammar Noteva doesn't bundle; keep the fence honest
  // by showing the raw language instead of pretending it is plain text.
  const option = document.createElement("option");
  option.value = language;
  option.textContent = language;
  select.appendChild(option);
}

function syncLanguage(parts: CodeBlockParts, language: string) {
  ensureLanguageOption(parts.select, language);
  parts.select.value = language;
  parts.wrapper.setAttribute("data-language", language || "text");
  parts.code.className = language ? `hljs language-${language}` : "hljs";
}

/** Read-only documents keep copying but lose the language switch. */
function syncEditable(parts: CodeBlockParts, editable: boolean) {
  parts.select.disabled = !editable;
  parts.select.title = editable
    ? "切换代码块语言（影响语法高亮）"
    : "只读文档不能切换语言";
}

function buildCodeBlockDom(
  language: string,
  editable: boolean,
): CodeBlockParts {
  const wrapper = document.createElement("div");
  wrapper.className = "noteva-codeblock";

  const header = document.createElement("div");
  header.className = "noteva-codeblock-header";
  header.setAttribute("contenteditable", "false");

  const select = document.createElement("select");
  select.className = "noteva-codeblock-lang";
  select.title = "切换代码块语言（影响语法高亮）";
  select.setAttribute("contenteditable", "false");
  for (const lang of CODE_LANGUAGES) {
    const option = document.createElement("option");
    option.value = lang.value;
    option.textContent = lang.label;
    select.appendChild(option);
  }

  const spacer = document.createElement("span");
  spacer.className = "noteva-codeblock-spacer";

  const copy = document.createElement("button");
  copy.type = "button";
  copy.className = "noteva-codeblock-copy";
  copy.setAttribute("contenteditable", "false");
  copy.title = "复制代码";
  copy.textContent = COPY_LABEL;

  header.append(select, spacer, copy);

  const pre = document.createElement("pre");
  const code = document.createElement("code");
  pre.appendChild(code);
  wrapper.append(header, pre);

  const parts: CodeBlockParts = { wrapper, header, select, copy, code };
  syncLanguage(parts, language);
  syncEditable(parts, editable);
  return parts;
}

function createCodeBlockNodeView({
  node,
  editor,
  getPos,
}: NodeViewRendererProps): NodeView {
  let current: PMNode = node;
  let lastLanguage = String(node.attrs.language ?? "");
  let copyTimer: number | null = null;
  const parts = buildCodeBlockDom(lastLanguage, editor.isEditable);

  const setLanguage = (next: string) => {
    const pos = getPos();
    if (typeof pos !== "number") return;
    const target = editor.state.doc.nodeAt(pos);
    if (!target || target.type.name !== "codeBlock") return;
    editor.view.dispatch(
      editor.state.tr.setNodeMarkup(pos, undefined, {
        ...target.attrs,
        language: next || null,
      }),
    );
  };

  parts.select.addEventListener("change", () => {
    setLanguage(parts.select.value);
    // Return focus to the code so typing continues inside the block.
    editor.commands.focus();
  });

  parts.copy.addEventListener("click", () => {
    void (async () => {
      const ok = await writeClipboard(current.textContent);
      if (!ok) return;
      parts.copy.textContent = COPIED_LABEL;
      parts.copy.classList.add("copied");
      if (copyTimer !== null) window.clearTimeout(copyTimer);
      copyTimer = window.setTimeout(() => {
        parts.copy.textContent = COPY_LABEL;
        parts.copy.classList.remove("copied");
      }, 1500);
    })();
  });

  return {
    dom: parts.wrapper,
    contentDOM: parts.code,
    update(updated: PMNode): boolean {
      if (updated.type.name !== current.type.name) return false;
      current = updated;
      const next = String(updated.attrs.language ?? "");
      if (next !== lastLanguage) {
        lastLanguage = next;
        syncLanguage(parts, next);
      }
      syncEditable(parts, editor.isEditable);
      return true;
    },
    ignoreMutation(mutation: ViewMutationRecord): boolean {
      // Header chrome (language select / copy button) is not editable content.
      if (parts.header.contains(mutation.target)) return true;
      // data-language is maintained by the node view itself.
      return mutation.type === "attributes" && mutation.target === parts.wrapper;
    },
    stopEvent(event: Event): boolean {
      return parts.header.contains(event.target as Node);
    },
    destroy() {
      if (copyTimer !== null) window.clearTimeout(copyTimer);
    },
  };
}

/**
 * Code block with a light-weight, framework-free node view: a non-editable
 * header carries the language switcher and copy button, while the regular
 * <pre><code> content area stays managed by ProseMirror.
 */
export const NotevaCodeBlock = CodeBlockLowlight.extend({
  addNodeView() {
    return (props: NodeViewRendererProps) => createCodeBlockNodeView(props);
  },
});
