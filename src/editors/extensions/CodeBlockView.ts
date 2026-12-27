import type { NodeViewRendererProps } from "@tiptap/core";
import CodeBlockLowlight from "@tiptap/extension-code-block-lowlight";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { NodeView, ViewMutationRecord } from "@tiptap/pm/view";
import { resolveMermaidTheme, type MermaidTheme } from "../../core/theme";
import { isKeyRecording } from "../../core/keyRecording";
import { CODE_LANGUAGES } from "./lowlight";

const COPY_LABEL = "复制";
const COPIED_LABEL = "已复制";

interface CodeBlockParts {
  wrapper: HTMLDivElement;
  header: HTMLDivElement;
  select: HTMLSelectElement;
  copy: HTMLButtonElement;
  code: HTMLElement;
  pre: HTMLPreElement;
  preview: HTMLDivElement;
  mermaidToggle: HTMLButtonElement;
  mermaidZoom: HTMLButtonElement;
}

type MermaidModule = (typeof import("mermaid"))["default"];

let mermaidPromise: Promise<MermaidModule> | null = null;
let mermaidIdCounter = 0;
// Mermaid keeps global parser/theme state, so renders run one at a time.
let mermaidQueue: Promise<unknown> = Promise.resolve();

/** Load Mermaid only when a document actually contains a mermaid block. */
function loadMermaid(): Promise<MermaidModule> {
  if (!mermaidPromise) {
    mermaidPromise = import("mermaid").then(
      (mod) => mod.default as MermaidModule,
    );
  }
  return mermaidPromise;
}

function currentMermaidTheme(): MermaidTheme {
  if (typeof document === "undefined") return "default";
  const root = document.documentElement;
  return resolveMermaidTheme(
    root.dataset.theme,
    root.dataset.colorScheme,
  );
}

function renderMermaidSvg(code: string, theme: MermaidTheme): Promise<string> {
  const run = mermaidQueue.then(async () => {
    const mermaid = await loadMermaid();
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      theme,
      fontFamily:
        '-apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif',
    });
    const id = `noteva-mermaid-${++mermaidIdCounter}`;
    try {
      const { svg } = await mermaid.render(id, code);
      return svg;
    } catch (error) {
      // Mermaid may leave its scratch node behind when a diagram fails.
      document.getElementById(`d${id}`)?.remove();
      document.getElementById(id)?.remove();
      throw error;
    }
  });
  mermaidQueue = run.catch(() => undefined);
  return run;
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

  const mermaidToggle = document.createElement("button");
  mermaidToggle.type = "button";
  mermaidToggle.className = "noteva-codeblock-action noteva-codeblock-mermaid-toggle";
  mermaidToggle.setAttribute("contenteditable", "false");
  mermaidToggle.hidden = true;
  mermaidToggle.textContent = "编辑代码";

  const mermaidZoom = document.createElement("button");
  mermaidZoom.type = "button";
  mermaidZoom.className = "noteva-codeblock-action noteva-codeblock-zoom";
  mermaidZoom.setAttribute("contenteditable", "false");
  mermaidZoom.hidden = true;
  mermaidZoom.title = "放大查看图表";
  mermaidZoom.textContent = "放大";

  const copy = document.createElement("button");
  copy.type = "button";
  copy.className = "noteva-codeblock-copy";
  copy.setAttribute("contenteditable", "false");
  copy.title = "复制代码";
  copy.textContent = COPY_LABEL;

  header.append(select, spacer, mermaidToggle, mermaidZoom, copy);

  const pre = document.createElement("pre");
  const code = document.createElement("code");
  pre.appendChild(code);

  const preview = document.createElement("div");
  preview.className = "noteva-mermaid-preview";
  preview.setAttribute("contenteditable", "false");
  preview.hidden = true;

  wrapper.append(header, pre, preview);

  const parts: CodeBlockParts = {
    wrapper,
    header,
    select,
    copy,
    code,
    pre,
    preview,
    mermaidToggle,
    mermaidZoom,
  };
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
  let destroyed = false;
  let mermaidMode: "preview" | "code" =
    lastLanguage === "mermaid" ? "preview" : "code";
  let mermaidToken = 0;
  let lastRenderedCode: string | null = null;
  let lastRenderedTheme: MermaidTheme | null = null;
  let zoomOverlay: HTMLDivElement | null = null;
  let zoomKeyHandler: ((event: KeyboardEvent) => void) | null = null;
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

  const closeZoom = () => {
    if (zoomKeyHandler) {
      window.removeEventListener("keydown", zoomKeyHandler, true);
      zoomKeyHandler = null;
    }
    zoomOverlay?.remove();
    zoomOverlay = null;
  };

  const openZoom = () => {
    const svg = parts.preview.querySelector("svg");
    if (!svg) return;
    closeZoom();
    const overlay = document.createElement("div");
    overlay.className = "noteva-mermaid-zoom";
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");
    overlay.setAttribute("aria-label", "Mermaid 图表放大预览");

    const panel = document.createElement("div");
    panel.className = "noteva-mermaid-zoom-panel";

    const close = document.createElement("button");
    close.type = "button";
    close.className = "noteva-mermaid-zoom-close";
    close.title = "关闭 (Esc)";
    close.setAttribute("aria-label", "关闭");
    close.textContent = "×";

    const body = document.createElement("div");
    body.className = "noteva-mermaid-zoom-body";

    const clone = svg.cloneNode(true) as SVGSVGElement;
    clone.removeAttribute("width");
    clone.removeAttribute("height");
    clone.style.maxWidth = "100%";
    clone.style.width = "100%";
    clone.style.height = "auto";
    body.appendChild(clone);

    panel.append(close, body);
    overlay.appendChild(panel);

    overlay.addEventListener("mousedown", (event) => {
      event.stopPropagation();
      if (event.target === overlay) closeZoom();
    });
    close.addEventListener("click", (event) => {
      event.stopPropagation();
      closeZoom();
    });
    zoomKeyHandler = (event: KeyboardEvent) => {
      if (isKeyRecording()) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeZoom();
      }
    };
    window.addEventListener("keydown", zoomKeyHandler, true);
    document.body.appendChild(overlay);
    zoomOverlay = overlay;
  };

  const paintMermaidControls = () => {
    const isMermaid = lastLanguage === "mermaid";
    const previewing = isMermaid && mermaidMode === "preview";
    parts.wrapper.classList.toggle("is-mermaid", isMermaid);
    parts.wrapper.classList.toggle("is-mermaid-preview", previewing);
    parts.mermaidToggle.hidden = !isMermaid || !editor.isEditable;
    parts.mermaidToggle.textContent =
      mermaidMode === "preview" ? "编辑代码" : "预览";
    parts.mermaidToggle.title =
      mermaidMode === "preview"
        ? "编辑 Mermaid 源码"
        : "渲染为图表";
    parts.mermaidZoom.hidden = !previewing;
    parts.preview.hidden = !previewing;
    parts.pre.hidden = previewing;
  };

  const renderMermaid = async () => {
    if (destroyed || lastLanguage !== "mermaid" || mermaidMode !== "preview") {
      return;
    }
    const code = current.textContent.trim();
    const theme = currentMermaidTheme();
    const state = parts.preview.dataset.state;
    if (
      code === lastRenderedCode &&
      theme === lastRenderedTheme &&
      (state === "ready" || state === "error" || state === "empty")
    ) {
      return;
    }
    const token = ++mermaidToken;
    if (!code) {
      parts.preview.textContent = "";
      const empty = document.createElement("div");
      empty.className = "noteva-mermaid-placeholder";
      empty.textContent = "空 Mermaid 图表 — 点击「编辑代码」输入图表定义";
      parts.preview.appendChild(empty);
      parts.preview.dataset.state = "empty";
      lastRenderedCode = code;
      lastRenderedTheme = theme;
      return;
    }
    parts.preview.dataset.state = "loading";
    if (!parts.preview.querySelector("svg")) {
      parts.preview.textContent = "";
      const loading = document.createElement("div");
      loading.className = "noteva-mermaid-placeholder";
      loading.textContent = "正在渲染图表…";
      parts.preview.appendChild(loading);
    }
    try {
      const svg = await renderMermaidSvg(code, theme);
      if (destroyed || token !== mermaidToken) return;
      parts.preview.textContent = "";
      parts.preview.innerHTML = svg;
      parts.preview.dataset.state = "ready";
      lastRenderedCode = code;
      lastRenderedTheme = theme;
    } catch (error) {
      if (destroyed || token !== mermaidToken) return;
      parts.preview.textContent = "";
      const box = document.createElement("div");
      box.className = "noteva-mermaid-error";
      const head = document.createElement("div");
      head.className = "noteva-mermaid-error-title";
      head.textContent = "Mermaid 渲染失败";
      const message = document.createElement("pre");
      message.className = "noteva-mermaid-error-msg";
      message.textContent = error instanceof Error ? error.message : String(error);
      box.append(head, message);
      parts.preview.appendChild(box);
      parts.preview.dataset.state = "error";
      lastRenderedCode = code;
      lastRenderedTheme = theme;
    }
  };

  const enterCodeMode = () => {
    if (lastLanguage !== "mermaid" || mermaidMode !== "preview") return;
    mermaidMode = "code";
    paintMermaidControls();
    const pos = getPos();
    if (typeof pos !== "number") {
      editor.commands.focus();
      return;
    }
    const target = editor.state.doc.nodeAt(pos);
    if (!target) {
      editor.commands.focus();
      return;
    }
    const end = pos + 1 + target.content.size;
    editor.chain().focus().setTextSelection(end).run();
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

  parts.mermaidToggle.addEventListener("click", () => {
    if (lastLanguage !== "mermaid") return;
    if (mermaidMode === "preview") {
      enterCodeMode();
    } else {
      mermaidMode = "preview";
      paintMermaidControls();
      void renderMermaid();
    }
  });

  parts.mermaidZoom.addEventListener("click", () => {
    openZoom();
  });

  parts.preview.addEventListener("mousedown", (event) => {
    if (lastLanguage === "mermaid" && mermaidMode === "preview") {
      event.stopPropagation();
    }
  });

  parts.preview.addEventListener("dblclick", (event) => {
    if (lastLanguage !== "mermaid" || mermaidMode !== "preview") return;
    if (!editor.isEditable) return;
    event.preventDefault();
    event.stopPropagation();
    enterCodeMode();
  });

  // Re-render the diagram when the preset or the resolved color scheme changes.
  let themeObserver: MutationObserver | null = null;
  if (typeof MutationObserver !== "undefined") {
    themeObserver = new MutationObserver(() => {
      if (lastLanguage === "mermaid" && mermaidMode === "preview") {
        void renderMermaid();
      }
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-color-scheme"],
    });
  }

  paintMermaidControls();
  if (lastLanguage === "mermaid") {
    void renderMermaid();
  }

  return {
    dom: parts.wrapper,
    contentDOM: parts.code,
    update(updated: PMNode): boolean {
      if (updated.type.name !== current.type.name) return false;
      const prevLanguage = lastLanguage;
      const prevText = current.textContent;
      current = updated;
      const next = String(updated.attrs.language ?? "");
      if (next !== lastLanguage) {
        lastLanguage = next;
        syncLanguage(parts, next);
        mermaidMode = next === "mermaid" ? "preview" : "code";
        if (next !== "mermaid") closeZoom();
      }
      syncEditable(parts, editor.isEditable);
      paintMermaidControls();
      if (lastLanguage === "mermaid") {
        if (next !== prevLanguage || updated.textContent !== prevText) {
          void renderMermaid();
        }
      }
      return true;
    },
    ignoreMutation(mutation: ViewMutationRecord): boolean {
      // Header chrome (language select / copy button) is not editable content.
      if (parts.header.contains(mutation.target)) return true;
      // Mermaid preview panel is managed entirely by the node view.
      if (
        mutation.target instanceof Node &&
        parts.preview.contains(mutation.target)
      ) {
        return true;
      }
      if (mutation.target === parts.preview) return true;
      // data-language and hidden toggles are maintained by the node view itself.
      if (
        mutation.type === "attributes" &&
        (mutation.target === parts.wrapper || mutation.target === parts.pre)
      ) {
        return true;
      }
      return false;
    },
    stopEvent(event: Event): boolean {
      const target = event.target as Node;
      return parts.header.contains(target) || parts.preview.contains(target);
    },
    destroy() {
      destroyed = true;
      mermaidToken += 1;
      closeZoom();
      themeObserver?.disconnect();
      if (copyTimer !== null) window.clearTimeout(copyTimer);
    },
  };
}

/**
 * Code block with a light-weight, framework-free node view: a non-editable
 * header carries the language switcher and copy button, while the regular
 * <pre><code> content area stays managed by ProseMirror. `mermaid` blocks also
 * get an on-demand SVG preview with a code/preview toggle and zoom view.
 */
export const NotevaCodeBlock = CodeBlockLowlight.extend({
  addNodeView() {
    return (props: NodeViewRendererProps) => createCodeBlockNodeView(props);
  },
});
