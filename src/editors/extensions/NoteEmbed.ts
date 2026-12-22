import {
  mergeAttributes,
  Node,
  type NodeViewRendererProps,
} from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { NodeView } from "@tiptap/pm/view";
import { decodeHtmlSource, encodeHtmlSource } from "../../core/htmlSafety";
import { renderNotePreviewHtml } from "../../core/notePreview";
import {
  NOTE_EMBED_HEADING_ATTR,
  NOTE_EMBED_LABEL_ATTR,
  NOTE_EMBED_SOURCE_ATTR,
  NOTE_EMBED_TARGET_ATTR,
} from "../../core/noteEmbed";
import { resolveWikiNote } from "../../core/wikiLinks";
import { ipc } from "../../ipc/bridge";
import type { WorkspaceNote } from "../../types/workspace";

export const WORKSPACE_NOTES_CHANGED_EVENT = "noteva:workspace-notes-changed";

/** Preview panel height limits (CSS pixels) for the drag handle. */
export const NOTE_PREVIEW_MIN_HEIGHT = 160;
export const NOTE_PREVIEW_MAX_HEIGHT = 800;
export const NOTE_PREVIEW_DEFAULT_HEIGHT = 320;
const NOTE_PREVIEW_KEYBOARD_STEP = 24;
/** Quiet in-card hint when the read-only preview cannot be produced. */
export const NOTE_PREVIEW_FAILED_MESSAGE =
  "无法预览：目标笔记不存在、超出大小限制或无法读取";

export interface NoteEmbedOptions {
  getWorkspaceNotes: () => WorkspaceNote[];
  getDocPath: () => string | null;
  onOpenWikiLink: (target: string, heading?: string | null) => void;
  readSummary: (absolutePath: string) => Promise<string | null>;
  readPreview: (absolutePath: string) => Promise<string | null>;
}

// One request per target path per app session; a failed read is cached as
// null so a broken note does not retry on every re-render.
const summaryCache = new Map<string, Promise<string | null>>();

function loadSummary(
  path: string,
  read: NoteEmbedOptions["readSummary"],
): Promise<string | null> {
  const cached = summaryCache.get(path);
  if (cached) return cached;
  if (summaryCache.size > 200) summaryCache.clear();
  const pending = read(path).catch(() => null);
  summaryCache.set(path, pending);
  return pending;
}

// Successful preview reads are cached in memory for the session (bounded to
// keep large notes from accumulating). Failures are never cached so a target
// that appears or becomes readable later can be retried quietly.
const NOTE_PREVIEW_CACHE_LIMIT = 30;
const previewCache = new Map<string, string>();
const previewRequests = new Map<string, Promise<string | null>>();

function loadPreview(
  path: string,
  read: NoteEmbedOptions["readPreview"],
): Promise<string | null> {
  const cached = previewCache.get(path);
  if (cached !== undefined) return Promise.resolve(cached);
  const existing = previewRequests.get(path);
  if (existing) return existing;
  let pending: Promise<string | null>;
  pending = read(path)
    .then((text) => {
      if (typeof text !== "string") return null;
      if (previewCache.size >= NOTE_PREVIEW_CACHE_LIMIT) {
        const oldest = previewCache.keys().next().value;
        if (oldest !== undefined) previewCache.delete(oldest);
      }
      previewCache.set(path, text);
      return text;
    })
    .catch(() => null)
    .finally(() => {
      if (previewRequests.get(path) === pending) {
        previewRequests.delete(path);
      }
    });
  previewRequests.set(path, pending);
  return pending;
}

function optionalString(value: unknown): string | null {
  const text = typeof value === "string" ? value : "";
  return text ? text : null;
}

function clampPreviewHeight(height: number): number {
  if (!Number.isFinite(height)) return NOTE_PREVIEW_DEFAULT_HEIGHT;
  return Math.min(
    NOTE_PREVIEW_MAX_HEIGHT,
    Math.max(NOTE_PREVIEW_MIN_HEIGHT, Math.round(height)),
  );
}

function noteEmbedAttributes() {
  return {
    source: {
      default: "",
      parseHTML: (element: HTMLElement) =>
        decodeHtmlSource(element.getAttribute(NOTE_EMBED_SOURCE_ATTR) ?? ""),
      renderHTML: (attributes: Record<string, unknown>) => ({
        [NOTE_EMBED_SOURCE_ATTR]: encodeHtmlSource(
          String(attributes.source ?? ""),
        ),
      }),
    },
    target: {
      default: "",
      parseHTML: (element: HTMLElement) =>
        element.getAttribute(NOTE_EMBED_TARGET_ATTR) ?? "",
      renderHTML: (attributes: Record<string, unknown>) => ({
        [NOTE_EMBED_TARGET_ATTR]: String(attributes.target ?? ""),
      }),
    },
    label: {
      default: null,
      parseHTML: (element: HTMLElement) =>
        element.getAttribute(NOTE_EMBED_LABEL_ATTR),
      renderHTML: (attributes: Record<string, unknown>) => {
        const label = optionalString(attributes.label);
        return label ? { [NOTE_EMBED_LABEL_ATTR]: label } : {};
      },
    },
    heading: {
      default: null,
      parseHTML: (element: HTMLElement) =>
        element.getAttribute(NOTE_EMBED_HEADING_ATTR),
      renderHTML: (attributes: Record<string, unknown>) => {
        const heading = optionalString(attributes.heading);
        return heading ? { [NOTE_EMBED_HEADING_ATTR]: heading } : {};
      },
    },
  };
}

export function createNoteEmbedNodeView(
  { node }: NodeViewRendererProps,
  options: NoteEmbedOptions,
): NodeView {
  let current: PMNode = node;
  let mode: "card" | "preview" = "card";
  let previewHeight = NOTE_PREVIEW_DEFAULT_HEIGHT;
  let previewLoadedFor: string | null = null;
  let requestId = 0;
  let previewRequestId = 0;
  let disposed = false;
  let dragging = false;
  let dragStartY = 0;
  let dragStartHeight = 0;

  const root = document.createElement("div");
  root.className = "noteva-note-embed";
  root.setAttribute("data-type", "note-embed");
  root.setAttribute("contenteditable", "false");

  const header = document.createElement("div");
  header.className = "noteva-note-embed-header";

  const icon = document.createElement("span");
  icon.className = "noteva-note-embed-icon";
  icon.textContent = "▤";

  const body = document.createElement("div");
  body.className = "noteva-note-embed-body";
  const title = document.createElement("div");
  title.className = "noteva-note-embed-title";
  const meta = document.createElement("div");
  meta.className = "noteva-note-embed-meta";
  const summary = document.createElement("div");
  summary.className = "noteva-note-embed-summary";
  summary.hidden = true;
  body.append(title, meta, summary);

  const actions = document.createElement("div");
  actions.className = "noteva-note-embed-actions";
  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "noteva-note-embed-toggle";
  const open = document.createElement("button");
  open.type = "button";
  open.className = "noteva-note-embed-open";
  open.textContent = "打开";
  actions.append(toggle, open);

  header.append(icon, body, actions);

  const preview = document.createElement("div");
  preview.className = "noteva-note-embed-preview";
  preview.hidden = true;
  const scroll = document.createElement("div");
  scroll.className = "noteva-note-embed-preview-scroll";
  const content = document.createElement("div");
  content.className = "noteva-note-embed-preview-content";
  scroll.appendChild(content);
  const handle = document.createElement("div");
  handle.className = "noteva-note-embed-resize";
  handle.setAttribute("role", "separator");
  handle.setAttribute("aria-orientation", "horizontal");
  handle.tabIndex = 0;
  handle.setAttribute("aria-label", "调整预览高度");
  handle.setAttribute("aria-valuemin", String(NOTE_PREVIEW_MIN_HEIGHT));
  handle.setAttribute("aria-valuemax", String(NOTE_PREVIEW_MAX_HEIGHT));
  handle.setAttribute("aria-valuenow", String(previewHeight));
  handle.title = "拖拽调整预览高度";
  preview.append(scroll, handle);

  // Print shows the original Obsidian source, never the interactive card.
  const source = document.createElement("span");
  source.className = "noteva-note-embed-source";

  root.append(header, preview, source);

  const resolvedNote = (): WorkspaceNote | null => {
    const target = String(current.attrs.target ?? "");
    if (!target) return null;
    return resolveWikiNote(
      options.getWorkspaceNotes(),
      target,
      options.getDocPath(),
    );
  };

  const applyPreviewHeight = () => {
    scroll.style.height = `${previewHeight}px`;
    handle.setAttribute("aria-valuenow", String(previewHeight));
  };

  const setPreviewHeight = (next: number) => {
    const clamped = clampPreviewHeight(next);
    if (clamped === previewHeight) return;
    previewHeight = clamped;
    applyPreviewHeight();
  };

  const applyMode = () => {
    const previewing = mode === "preview";
    root.classList.toggle("is-preview", previewing);
    preview.hidden = !previewing;
    toggle.textContent = previewing ? "卡片" : "预览";
    const label = previewing ? "返回卡片视图" : "预览嵌入笔记";
    toggle.setAttribute("aria-label", label);
    toggle.title = label;
  };

  const resetPreviewPanel = () => {
    previewLoadedFor = null;
    content.classList.remove(
      "noteva-note-embed-preview-loading",
      "noteva-note-embed-preview-failed",
    );
    content.textContent = "";
  };

  const ensurePreview = (note: WorkspaceNote) => {
    const path = note.absolutePath;
    if (previewLoadedFor === path) return;
    const id = ++previewRequestId;
    previewLoadedFor = null;
    content.classList.remove("noteva-note-embed-preview-failed");
    content.classList.add("noteva-note-embed-preview-loading");
    content.textContent = "正在读取预览…";
    void loadPreview(path, options.readPreview).then((text) => {
      if (disposed || id !== previewRequestId || mode !== "preview") return;
      content.classList.remove("noteva-note-embed-preview-loading");
      if (text === null) {
        content.classList.add("noteva-note-embed-preview-failed");
        content.textContent = NOTE_PREVIEW_FAILED_MESSAGE;
        return;
      }
      content.innerHTML = renderNotePreviewHtml(text);
      previewLoadedFor = path;
    });
  };

  const openTarget = (event: Event) => {
    event.preventDefault();
    event.stopPropagation();
    const target = String(current.attrs.target ?? "");
    if (!target) return;
    const note = resolvedNote();
    if (!note) return;
    options.onOpenWikiLink(target, optionalString(current.attrs.heading));
  };

  const toggleView = (event: Event) => {
    event.preventDefault();
    event.stopPropagation();
    if (toggle.disabled) return;
    mode = mode === "preview" ? "card" : "preview";
    paint();
  };

  const paint = () => {
    const target = String(current.attrs.target ?? "");
    const label = optionalString(current.attrs.label);
    const heading = optionalString(current.attrs.heading);
    const note = resolvedNote();

    title.textContent = label ?? note?.title ?? target;
    meta.textContent = note
      ? `${note.relPath}${heading ? `#${heading}` : ""}`
      : target
        ? `未找到笔记${heading ? ` · #${heading}` : ""}`
        : "未指定目标";
    root.classList.toggle("is-missing", !note);
    open.disabled = !note;
    toggle.disabled = !note;
    source.textContent = String(current.attrs.source ?? "");

    if (!note) {
      if (mode === "preview") mode = "card";
      previewRequestId += 1;
      resetPreviewPanel();
    }
    applyMode();
    if (note && mode === "preview") ensurePreview(note);

    const id = ++requestId;
    summary.textContent = "";
    summary.hidden = true;
    if (!note) return;
    void loadSummary(note.absolutePath, options.readSummary).then((text) => {
      if (disposed || id !== requestId) return;
      summary.textContent = text ?? "";
      summary.hidden = !text;
    });
  };

  const onNotesChanged = () => {
    const note = resolvedNote();
    if (note) {
      previewCache.delete(note.absolutePath);
      if (previewLoadedFor === note.absolutePath) previewLoadedFor = null;
    }
    paint();
  };

  const onPointerMove = (event: PointerEvent) => {
    if (!dragging) return;
    setPreviewHeight(dragStartHeight + (event.clientY - dragStartY));
  };

  const stopResize = () => {
    if (!dragging) return;
    dragging = false;
    root.classList.remove("is-resizing");
    window.removeEventListener("pointermove", onPointerMove);
    window.removeEventListener("pointerup", stopResize);
    window.removeEventListener("pointercancel", stopResize);
  };

  const startResize = (event: PointerEvent) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    dragging = true;
    dragStartY = event.clientY;
    dragStartHeight = previewHeight;
    root.classList.add("is-resizing");
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", stopResize);
    window.addEventListener("pointercancel", stopResize);
  };

  const resizeKeyDown = (event: KeyboardEvent) => {
    let next: number;
    switch (event.key) {
      case "ArrowUp":
        next = previewHeight - NOTE_PREVIEW_KEYBOARD_STEP;
        break;
      case "ArrowDown":
        next = previewHeight + NOTE_PREVIEW_KEYBOARD_STEP;
        break;
      case "PageUp":
        next = previewHeight - NOTE_PREVIEW_KEYBOARD_STEP * 4;
        break;
      case "PageDown":
        next = previewHeight + NOTE_PREVIEW_KEYBOARD_STEP * 4;
        break;
      case "Home":
        next = NOTE_PREVIEW_MIN_HEIGHT;
        break;
      case "End":
        next = NOTE_PREVIEW_MAX_HEIGHT;
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    setPreviewHeight(next);
  };

  toggle.addEventListener("click", toggleView);
  open.addEventListener("click", openTarget);
  title.addEventListener("click", openTarget);
  handle.addEventListener("pointerdown", startResize);
  handle.addEventListener("keydown", resizeKeyDown);
  window.addEventListener(WORKSPACE_NOTES_CHANGED_EVENT, onNotesChanged);

  applyPreviewHeight();
  paint();

  return {
    dom: root,
    update(updated: PMNode): boolean {
      if (updated.type.name !== current.type.name) return false;
      const changed =
        updated.attrs.source !== current.attrs.source ||
        updated.attrs.target !== current.attrs.target ||
        updated.attrs.label !== current.attrs.label ||
        updated.attrs.heading !== current.attrs.heading;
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
      disposed = true;
      requestId += 1;
      previewRequestId += 1;
      stopResize();
      window.removeEventListener(WORKSPACE_NOTES_CHANGED_EVENT, onNotesChanged);
      toggle.removeEventListener("click", toggleView);
      open.removeEventListener("click", openTarget);
      title.removeEventListener("click", openTarget);
      handle.removeEventListener("pointerdown", startResize);
      handle.removeEventListener("keydown", resizeKeyDown);
    },
  };
}

/**
 * Obsidian-style `![[note]]` document embed. The card resolves metadata from
 * `workspaceNotes`; its read-only preview loads the target's Markdown through
 * a constrained Rust IPC and renders static sanitized HTML without creating a
 * second editor or ever writing view state back to the document.
 */
export const NoteEmbed = Node.create<NoteEmbedOptions>({
  name: "noteEmbed",
  group: "block",
  atom: true,
  selectable: true,
  addOptions() {
    return {
      getWorkspaceNotes: () => [],
      getDocPath: () => null,
      onOpenWikiLink: () => {},
      readSummary: (absolutePath: string) => ipc.readNoteSummary(absolutePath),
      readPreview: (absolutePath: string) => ipc.readNotePreview(absolutePath),
    };
  },
  addAttributes() {
    return noteEmbedAttributes();
  },
  parseHTML() {
    return [{ tag: 'div[data-type="note-embed"]' }];
  },
  renderHTML({ HTMLAttributes }) {
    return [
      "div",
      mergeAttributes(HTMLAttributes, { "data-type": "note-embed" }),
    ];
  },
  addNodeView() {
    const options = this.options as NoteEmbedOptions;
    return (props: NodeViewRendererProps) =>
      createNoteEmbedNodeView(props, options);
  },
});
