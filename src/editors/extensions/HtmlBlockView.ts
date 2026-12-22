import type { Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { NodeSelection } from "@tiptap/pm/state";
import {
  buildHtmlBlockInteractiveDocument,
  buildHtmlBlockPreviewDocument,
  formatHtmlBlockSize,
  HTML_BLOCK_DEFAULT_NAME,
  HTML_BLOCK_INTERACTIVE_SANDBOX,
  HTML_INTERACTIVE_VIEW_SUPPORTED,
  HTML_BLOCK_LOAD_SOURCE_EVENT,
  HTML_BLOCK_PREVIEW_SANDBOX,
  HTML_BLOCK_SET_VIEW_EVENT,
  HTML_BLOCK_TYPE_LABEL,
  HTML_BLOCK_VIEW_EVENT,
  htmlSourceLoadErrorMessage,
  isHtmlBlockEmpty,
  isHtmlFileName,
  markHtmlBlockSource,
  normalizeHtmlBlockView,
  type HtmlBlockView,
} from "../../core/htmlBlock";
import { classifyRawHtml } from "../../core/htmlSafety";
import { pushToast } from "../../core/toastStore";
import { ipc } from "../../ipc/bridge";
import type { AuthorizedPath } from "../../types/workspace";

export interface HtmlBlockViewDeps {
  pickHtmlFile: () => Promise<AuthorizedPath | null>;
  readHtmlSource: (path: string) => Promise<string>;
  notify: (message: string, type?: "info" | "success" | "error") => void;
}

export const defaultHtmlBlockDeps: HtmlBlockViewDeps = {
  pickHtmlFile: () => ipc.pickHtmlFile(),
  readHtmlSource: (path) => ipc.readHtmlSource(path),
  notify: (message, type = "info") => {
    pushToast({ message, type });
  },
};

export interface HtmlBlockController {
  update: (node: PMNode) => void;
  destroy: () => void;
}

/**
 * Pure-DOM node view controller for an HTML block. All view/file-name state is
 * closure-local (session memory); only source edits dispatch a transaction, so
 * switching views never marks the document dirty or triggers a write-back.
 */
export function createHtmlBlockController(
  root: HTMLElement,
  editor: Editor,
  getPos: () => number | undefined,
  initialNode: PMNode,
  deps: HtmlBlockViewDeps = defaultHtmlBlockDeps,
): HtmlBlockController {
  let source = String(initialNode.attrs.source ?? "");
  let view: HtmlBlockView = "preview";
  let fileName = HTML_BLOCK_DEFAULT_NAME;
  let destroyed = false;
  let selfEditing = false;
  let textarea: HTMLTextAreaElement | null = null;
  let metaEl: HTMLElement | null = null;

  const isEditable = () => editor.isEditable;

  const dispatchSource = (nextSource: string) => {
    if (!isEditable()) return;
    const pos = getPos();
    if (typeof pos !== "number") return;
    const node = editor.state.doc.nodeAt(pos);
    if (!node || node.type.name !== "rawHtmlBlock") return;
    markHtmlBlockSource(nextSource);
    const tr = editor.state.tr.setNodeMarkup(pos, undefined, {
      ...node.attrs,
      source: nextSource,
      kind: classifyRawHtml(nextSource),
    });
    selfEditing = true;
    try {
      editor.view.dispatch(tr);
    } finally {
      selfEditing = false;
    }
  };

  const selectSelf = () => {
    const pos = getPos();
    if (typeof pos !== "number") return;
    try {
      const tr = editor.state.tr.setSelection(
        NodeSelection.create(editor.state.doc, pos),
      );
      editor.view.dispatch(tr);
    } catch {
      // Position may be stale while the node is being replaced.
    }
  };

  const setView = (next: HtmlBlockView, notify = true) => {
    let target = next;
    if (target === "interactive" && !HTML_INTERACTIVE_VIEW_SUPPORTED) {
      target = "preview";
    }
    if (target === view) return;
    view = target;
    paint();
    if (notify) window.dispatchEvent(new Event(HTML_BLOCK_VIEW_EVENT));
  };

  const loadSource = (nextSource: string, name: string) => {
    if (destroyed || !isEditable()) return;
    fileName = name || HTML_BLOCK_DEFAULT_NAME;
    markHtmlBlockSource(nextSource);
    view = "preview";
    dispatchSource(nextSource);
    paint();
  };

  const pickAndLoad = async () => {
    if (!isEditable()) return;
    let picked: AuthorizedPath | null;
    try {
      picked = await deps.pickHtmlFile();
    } catch (err) {
      deps.notify(htmlSourceLoadErrorMessage(err), "error");
      return;
    }
    if (!picked || destroyed) return;
    if (!isHtmlFileName(picked.name)) {
      deps.notify("只能选择 .html 或 .htm 文件", "error");
      return;
    }
    let text: string;
    try {
      text = await deps.readHtmlSource(picked.path);
    } catch (err) {
      deps.notify(htmlSourceLoadErrorMessage(err), "error");
      return;
    }
    if (destroyed) return;
    loadSource(text, picked.name);
  };

  const button = (
    className: string,
    label: string,
    onClick: () => void,
  ): HTMLButtonElement => {
    const el = document.createElement("button");
    el.type = "button";
    el.className = className;
    el.textContent = label;
    el.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      onClick();
    });
    return el;
  };

  const appendPrintSource = () => {
    const printSource = document.createElement("span");
    printSource.className = "noteva-html-block-source";
    printSource.textContent = source;
    root.appendChild(printSource);
  };

  const renderHeader = () => {
    const header = document.createElement("div");
    header.className = "noteva-html-block-header";

    const icon = document.createElement("span");
    icon.className = "noteva-html-block-icon";
    icon.textContent = "HTML";
    icon.setAttribute("aria-hidden", "true");

    const info = document.createElement("div");
    info.className = "noteva-html-block-info";
    const nameEl = document.createElement("span");
    nameEl.className = "noteva-html-block-name";
    nameEl.textContent = fileName;
    metaEl = document.createElement("span");
    metaEl.className = "noteva-html-block-meta";
    metaEl.textContent = `${formatHtmlBlockSize(source)} · ${HTML_BLOCK_TYPE_LABEL}`;
    info.append(nameEl, metaEl);

    const actions = document.createElement("div");
    actions.className = "noteva-html-block-actions";
    actions.appendChild(
      button("noteva-html-block-action", "源码", () => setView("source")),
    );
    if (isEditable()) {
      actions.appendChild(
        button("noteva-html-block-action", "选择文件", () => {
          void pickAndLoad();
        }),
      );
    }
    header.append(icon, info, actions);
    return header;
  };

  const renderEmpty = () => {
    const empty = document.createElement("div");
    empty.className = "noteva-html-block-empty";
    const icon = document.createElement("span");
    icon.className = "noteva-html-block-icon";
    icon.textContent = "HTML";
    icon.setAttribute("aria-hidden", "true");

    const body = document.createElement("div");
    body.className = "noteva-html-block-empty-body";
    const title = document.createElement("strong");
    title.textContent = "空 HTML 块";
    const hint = document.createElement("span");
    hint.textContent = "粘贴 HTML 源码，或拖入 / 选择 .html 文件";
    body.append(title, hint);

    const actions = document.createElement("div");
    actions.className = "noteva-html-block-actions";
    if (isEditable()) {
      actions.appendChild(
        button("noteva-html-block-action", "选择 HTML 文件", () => {
          void pickAndLoad();
        }),
      );
      actions.appendChild(
        button("noteva-html-block-action", "输入源码", () => setView("source")),
      );
    }
    empty.append(icon, body, actions);
    root.appendChild(empty);
  };

  const renderLink = () => {
    const link = document.createElement("button");
    link.type = "button";
    link.className = "noteva-html-block-link";
    link.title = "点击展开预览";
    const icon = document.createElement("span");
    icon.className = "noteva-html-block-icon";
    icon.textContent = "HTML";
    icon.setAttribute("aria-hidden", "true");
    const name = document.createElement("span");
    name.className = "noteva-html-block-link-name";
    name.textContent = fileName;
    link.append(icon, name);
    link.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      setView("preview");
    });
    root.appendChild(link);
    appendPrintSource();
  };

  const renderCard = () => {
    const card = document.createElement("button");
    card.type = "button";
    card.className = "noteva-html-block-card";
    card.title = "点击展开预览";
    const icon = document.createElement("span");
    icon.className = "noteva-html-block-icon";
    icon.textContent = "HTML";
    icon.setAttribute("aria-hidden", "true");
    const info = document.createElement("span");
    info.className = "noteva-html-block-card-info";
    const name = document.createElement("span");
    name.className = "noteva-html-block-name";
    name.textContent = fileName;
    const meta = document.createElement("span");
    meta.className = "noteva-html-block-meta";
    meta.textContent = `${formatHtmlBlockSize(source)} · ${HTML_BLOCK_TYPE_LABEL}`;
    info.append(name, meta);
    card.append(icon, info);
    card.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      setView("preview");
    });
    root.appendChild(card);
    appendPrintSource();
  };

  const renderFrame = (interactive: boolean) => {
    root.appendChild(renderHeader());
    const doc = interactive
      ? buildHtmlBlockInteractiveDocument(source)
      : buildHtmlBlockPreviewDocument(source);
    if (!doc) {
      const fallback = document.createElement("div");
      fallback.className = "noteva-html-block-fallback";
      const text = document.createElement("span");
      text.textContent =
        "无法安全预览：源码为空、超过 512 KiB 或无法解析，请查看源码。";
      fallback.append(
        text,
        button("noteva-html-block-action", "查看源码", () =>
          setView("source"),
        ),
      );
      root.appendChild(fallback);
      appendPrintSource();
      return;
    }
    const frame = document.createElement("iframe");
    frame.className = "noteva-html-block-frame";
    frame.setAttribute(
      "sandbox",
      interactive ? HTML_BLOCK_INTERACTIVE_SANDBOX : HTML_BLOCK_PREVIEW_SANDBOX,
    );
    frame.setAttribute("referrerpolicy", "no-referrer");
    frame.setAttribute("title", interactive ? "HTML 交互视图" : "HTML 预览");
    frame.setAttribute("srcdoc", doc);
    root.appendChild(frame);
    appendPrintSource();
  };

  const renderSource = () => {
    root.appendChild(renderHeader());
    const editorEl = document.createElement("textarea");
    editorEl.className = "noteva-html-block-source-input";
    editorEl.setAttribute("spellcheck", "false");
    editorEl.setAttribute("aria-label", "HTML 块源码");
    editorEl.value = source;
    editorEl.readOnly = !isEditable();
    editorEl.placeholder = "在此输入或粘贴 HTML 源码";
    editorEl.addEventListener("input", () => {
      if (!isEditable()) return;
      const value = editorEl.value;
      markHtmlBlockSource(value);
      dispatchSource(value);
    });
    textarea = editorEl;
    root.appendChild(editorEl);
    appendPrintSource();
  };

  const paint = () => {
    if (destroyed) return;
    if (view === "interactive" && !HTML_INTERACTIVE_VIEW_SUPPORTED) {
      view = "preview";
    }
    const empty = isHtmlBlockEmpty(source);
    root.classList.add("noteva-html-block");
    root.setAttribute("data-html-block", "true");
    root.setAttribute("data-html-view", view);
    root.classList.toggle("is-empty", empty);
    root.classList.toggle("is-link", !empty && view === "link");
    root.classList.toggle("is-card", !empty && view === "card");
    root.classList.toggle("is-preview", !empty && view === "preview");
    root.classList.toggle(
      "is-interactive",
      !empty && view === "interactive" && HTML_INTERACTIVE_VIEW_SUPPORTED,
    );
    root.classList.toggle("is-source", view === "source");
    root.replaceChildren();
    textarea = null;
    metaEl = null;

    if (empty && view !== "source") {
      renderEmpty();
      return;
    }
    if (view === "source") {
      renderSource();
      return;
    }
    if (empty) {
      renderEmpty();
      return;
    }
    if (view === "link") {
      renderLink();
      return;
    }
    if (view === "card") {
      renderCard();
      return;
    }
    renderFrame(view === "interactive" && HTML_INTERACTIVE_VIEW_SUPPORTED);
  };

  const onRootClick = (event: MouseEvent) => {
    const target = event.target instanceof Element ? event.target : null;
    if (
      target?.closest(
        "button, a, input, textarea, select, iframe, .noteva-html-block-frame",
      )
    ) {
      return;
    }
    selectSelf();
  };

  const onSetView = (event: Event) => {
    const detail = (event as CustomEvent<{ view?: string }>).detail;
    if (!detail || typeof detail.view !== "string") return;
    setView(normalizeHtmlBlockView(detail.view));
  };

  const onLoadSource = (event: Event) => {
    const detail = (
      event as CustomEvent<{ source?: unknown; name?: unknown }>
    ).detail;
    if (!detail || typeof detail.source !== "string") return;
    if (!isHtmlBlockEmpty(source)) return;
    loadSource(
      detail.source,
      typeof detail.name === "string"
        ? detail.name
        : HTML_BLOCK_DEFAULT_NAME,
    );
  };

  root.addEventListener("click", onRootClick);
  root.addEventListener(HTML_BLOCK_SET_VIEW_EVENT, onSetView);
  root.addEventListener(HTML_BLOCK_LOAD_SOURCE_EVENT, onLoadSource);

  paint();

  return {
    update(next: PMNode) {
      if (destroyed) return;
      const prevSource = source;
      source = String(next.attrs.source ?? "");
      if (source !== prevSource) {
        if (isHtmlBlockEmpty(source)) {
          fileName = HTML_BLOCK_DEFAULT_NAME;
        } else {
          markHtmlBlockSource(source);
        }
        if (view === "source" && textarea) {
          if (!selfEditing) textarea.value = source;
          if (metaEl) {
            metaEl.textContent = `${formatHtmlBlockSize(source)} · ${HTML_BLOCK_TYPE_LABEL}`;
          }
          root.classList.toggle("is-empty", isHtmlBlockEmpty(source));
          return;
        }
        if (selfEditing) return;
        paint();
      }
    },
    destroy() {
      destroyed = true;
      root.removeEventListener("click", onRootClick);
      root.removeEventListener(HTML_BLOCK_SET_VIEW_EVENT, onSetView);
      root.removeEventListener(HTML_BLOCK_LOAD_SOURCE_EVENT, onLoadSource);
      textarea = null;
      metaEl = null;
    },
  };
}
