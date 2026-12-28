import type { NodeViewRendererProps } from "@tiptap/core";
import CodeBlockLowlight, {
  type CodeBlockLowlightOptions,
} from "@tiptap/extension-code-block-lowlight";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { NodeView, ViewMutationRecord } from "@tiptap/pm/view";
import { resolveMermaidTheme, type MermaidTheme } from "../../core/theme";
import { isKeyRecording } from "../../core/keyRecording";
import { codeBlockLineNumbers } from "../../core/codeBlockDisplay";
import {
  DEFAULT_EDITOR_PREFS_SOURCE,
  type EditorPrefs,
  type EditorPrefsSource,
} from "../../core/editorPrefs";
import { CODE_LANGUAGES, languageDisplayLabel } from "./lowlight";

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
  body: HTMLDivElement;
  gutter: HTMLDivElement;
}

function nextFrame(callback: () => void): number {
  if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
    return window.requestAnimationFrame(callback);
  }
  return window.setTimeout(callback, 16);
}

function cancelFrame(id: number): void {
  if (typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
    window.cancelAnimationFrame(id);
    return;
  }
  window.clearTimeout(id);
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
  option.textContent = languageDisplayLabel(language);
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
  prefs: EditorPrefs,
): CodeBlockParts {
  const wrapper = document.createElement("div");
  wrapper.className = "noteva-codeblock";
  wrapper.setAttribute("spellcheck", "false");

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
  pre.setAttribute("spellcheck", "false");
  const code = document.createElement("code");
  code.setAttribute("spellcheck", "false");
  pre.appendChild(code);

  const body = document.createElement("div");
  body.className = "noteva-codeblock-body";
  const gutter = document.createElement("div");
  gutter.className = "noteva-codeblock-gutter";
  gutter.setAttribute("contenteditable", "false");
  gutter.setAttribute("aria-hidden", "true");
  gutter.setAttribute("spellcheck", "false");
  body.append(gutter, pre);

  const preview = document.createElement("div");
  preview.className = "noteva-mermaid-preview";
  preview.setAttribute("contenteditable", "false");
  preview.hidden = true;

  wrapper.append(header, body, preview);
  wrapper.classList.toggle("has-line-numbers", prefs.codeBlockLineNumbers);
  wrapper.classList.toggle("is-wrap", prefs.codeBlockWrap);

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
    body,
    gutter,
  };
  syncLanguage(parts, language);
  syncEditable(parts, editable);
  return parts;
}

function createCodeBlockNodeView(
  { node, editor, getPos }: NodeViewRendererProps,
  editorPrefs: EditorPrefsSource = DEFAULT_EDITOR_PREFS_SOURCE,
): NodeView {
  let current: PMNode = node;
  let lastLanguage = String(node.attrs.language ?? "");
  let copyTimer: number | null = null;
  let destroyed = false;
  let prefs: EditorPrefs = editorPrefs.getSnapshot();
  let gutterFrame: number | null = null;
  let lastGutterLineCount = 0;
  let resizeObserver: ResizeObserver | null = null;
  let mermaidMode: "preview" | "code" =
    lastLanguage === "mermaid" ? "preview" : "code";
  let mermaidToken = 0;
  let lastRenderedCode: string | null = null;
  let lastRenderedTheme: MermaidTheme | null = null;
  let zoomOverlay: HTMLDivElement | null = null;
  let zoomKeyHandler: ((event: KeyboardEvent) => void) | null = null;
  const parts = buildCodeBlockDom(lastLanguage, editor.isEditable, prefs);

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

  const measureLineHeight = (): number => {
    try {
      const computed = window.getComputedStyle(parts.pre);
      const lineHeight = parseFloat(computed.lineHeight);
      if (Number.isFinite(lineHeight) && lineHeight > 0) return lineHeight;
      const fontSize = parseFloat(computed.fontSize);
      if (Number.isFinite(fontSize) && fontSize > 0) return fontSize * 1.65;
    } catch {
      // Fall through to a conservative default.
    }
    return 20;
  };

  const measureGutter = (text: string) => {
    if (!prefs.codeBlockLineNumbers) return;
    const spans = Array.from(
      parts.gutter.querySelectorAll<HTMLElement>(".noteva-codeblock-ln"),
    );
    if (spans.length === 0) return;
    if (!prefs.codeBlockWrap) {
      // Without wrapping every logical line is one gutter row; drop inline
      // heights measured during an earlier wrapped session.
      for (const span of spans) span.style.removeProperty("height");
      return;
    }
    if (parts.pre.hidden) return;
    // Hidden tabs/zero-layout blocks keep the equal-height default.
    if (parts.pre.getClientRects().length === 0) return;
    const textNodes: Array<{ node: Text; start: number }> = [];
    let cursor = 0;
    const walker = document.createTreeWalker(parts.code, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node) {
      const textNode = node as Text;
      textNodes.push({ node: textNode, start: cursor });
      cursor += textNode.data.length;
      node = walker.nextNode();
    }
    const fallbackHeight = measureLineHeight();
    let lineStart = 0;
    let firstIdx = 0;
    let lastIdx = 0;
    for (let line = 0; line < spans.length; line += 1) {
      const newlineAt = text.indexOf("\n", lineStart);
      const lineEnd = newlineAt < 0 ? text.length : newlineAt;
      while (
        firstIdx < textNodes.length &&
        textNodes[firstIdx].start + textNodes[firstIdx].node.data.length <=
          lineStart
      ) {
        firstIdx += 1;
      }
      let height = 0;
      if (lineEnd > lineStart && firstIdx < textNodes.length) {
        if (lastIdx < firstIdx) lastIdx = firstIdx;
        while (
          lastIdx + 1 < textNodes.length &&
          textNodes[lastIdx + 1].start < lineEnd
        ) {
          lastIdx += 1;
        }
        const first = textNodes[firstIdx];
        const last = textNodes[lastIdx];
        if (first.start < lineEnd && last.start + last.node.data.length > lineStart) {
          try {
            const range = document.createRange();
            range.setStart(
              first.node,
              Math.max(0, lineStart - first.start),
            );
            range.setEnd(
              last.node,
              Math.max(0, Math.min(last.node.data.length, lineEnd - last.start)),
            );
            const rects = Array.from(range.getClientRects()).filter(
              (rect) => rect.height > 0,
            );
            if (rects.length > 0) {
              let top = Infinity;
              let bottom = -Infinity;
              const tops: number[] = [];
              for (const rect of rects) {
                if (rect.top < top) top = rect.top;
                if (rect.bottom > bottom) bottom = rect.bottom;
                tops.push(rect.top);
              }
              tops.sort((a, b) => a - b);
              // Inline rects only cover the glyph box, not the leading above
              // and below. Count distinct visual rows and charge each by the
              // full line box so wrapped rows match the pre's line height.
              const rowThreshold = Math.max(1, fallbackHeight * 0.5);
              let rows = 1;
              let rowTop = tops[0];
              for (let i = 1; i < tops.length; i += 1) {
                if (tops[i] - rowTop >= rowThreshold) {
                  rows += 1;
                  rowTop = tops[i];
                }
              }
              height = Math.max(
                rows * fallbackHeight,
                bottom - top,
              );
            }
          } catch {
            height = 0;
          }
        }
      }
      const measured =
        Math.round(Math.max(fallbackHeight, height || fallbackHeight) * 100) /
        100;
      spans[line].style.height = `${measured}px`;
      if (newlineAt < 0) break;
      lineStart = newlineAt + 1;
    }
  };

  const syncGutter = () => {
    if (destroyed) return;
    if (!prefs.codeBlockLineNumbers) {
      if (parts.gutter.childElementCount > 0) {
        parts.gutter.textContent = "";
        lastGutterLineCount = 0;
      }
      return;
    }
    const text = current.textContent;
    const numbers = codeBlockLineNumbers(text);
    if (numbers.length !== lastGutterLineCount) {
      const fragment = document.createDocumentFragment();
      for (const label of numbers) {
        const span = document.createElement("span");
        span.className = "noteva-codeblock-ln";
        span.setAttribute("data-lineno", label);
        fragment.appendChild(span);
      }
      parts.gutter.textContent = "";
      parts.gutter.appendChild(fragment);
      lastGutterLineCount = numbers.length;
    }
    measureGutter(text);
  };

  const scheduleGutter = () => {
    if (destroyed) return;
    if (gutterFrame !== null) return;
    gutterFrame = nextFrame(() => {
      gutterFrame = null;
      syncGutter();
    });
  };

  const applyPrefs = (next: EditorPrefs) => {
    prefs = next;
    parts.wrapper.classList.toggle("has-line-numbers", next.codeBlockLineNumbers);
    parts.wrapper.classList.toggle("is-wrap", next.codeBlockWrap);
    syncGutter();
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
  syncGutter();
  const unsubscribePrefs = editorPrefs.subscribe((next) => {
    if (destroyed) return;
    applyPrefs(next);
  });
  if (typeof ResizeObserver !== "undefined") {
    try {
      resizeObserver = new ResizeObserver(() => scheduleGutter());
      resizeObserver.observe(parts.pre);
    } catch {
      resizeObserver = null;
    }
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
      if (updated.textContent !== prevText) {
        scheduleGutter();
      }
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
      // Gutter line spans are managed entirely by the node view.
      if (
        mutation.target instanceof Node &&
        (parts.gutter.contains(mutation.target) || mutation.target === parts.gutter)
      ) {
        return true;
      }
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
      resizeObserver?.disconnect();
      resizeObserver = null;
      unsubscribePrefs();
      if (gutterFrame !== null) cancelFrame(gutterFrame);
      gutterFrame = null;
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
export interface NotevaCodeBlockOptions extends CodeBlockLowlightOptions {
  editorPrefs: EditorPrefsSource;
}

export const NotevaCodeBlock = CodeBlockLowlight.extend<NotevaCodeBlockOptions>({
  addOptions() {
    return {
      ...(this.parent?.() as CodeBlockLowlightOptions),
      editorPrefs: DEFAULT_EDITOR_PREFS_SOURCE,
    };
  },
  addNodeView() {
    const editorPrefs =
      this.options.editorPrefs ?? DEFAULT_EDITOR_PREFS_SOURCE;
    return (props: NodeViewRendererProps) =>
      createCodeBlockNodeView(props, editorPrefs);
  },
});
