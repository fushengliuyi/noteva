import {
  mergeAttributes,
  Node,
  type NodeViewRendererProps,
} from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { NodeView } from "@tiptap/pm/view";
import { decodeHtmlSource, encodeHtmlSource } from "../../core/htmlSafety";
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

export interface NoteEmbedOptions {
  getWorkspaceNotes: () => WorkspaceNote[];
  getDocPath: () => string | null;
  onOpenWikiLink: (target: string, heading?: string | null) => void;
  readSummary: (absolutePath: string) => Promise<string | null>;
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

function optionalString(value: unknown): string | null {
  const text = typeof value === "string" ? value : "";
  return text ? text : null;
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

function createNoteEmbedNodeView(
  { node }: NodeViewRendererProps,
  options: NoteEmbedOptions,
): NodeView {
  let current: PMNode = node;
  let requestId = 0;
  let disposed = false;

  const root = document.createElement("div");
  root.className = "noteva-note-embed";
  root.setAttribute("data-type", "note-embed");
  root.setAttribute("contenteditable", "false");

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

  const open = document.createElement("button");
  open.type = "button";
  open.className = "noteva-note-embed-open";
  open.textContent = "打开";

  // Print shows the original Obsidian source, never the interactive card.
  const source = document.createElement("span");
  source.className = "noteva-note-embed-source";

  root.append(icon, body, open, source);

  const openTarget = (event: Event) => {
    event.preventDefault();
    event.stopPropagation();
    const target = String(current.attrs.target ?? "");
    if (!target) return;
    const note = resolveWikiNote(
      options.getWorkspaceNotes(),
      target,
      options.getDocPath(),
    );
    if (!note) return;
    options.onOpenWikiLink(target, optionalString(current.attrs.heading));
  };
  open.addEventListener("click", openTarget);
  title.addEventListener("click", openTarget);

  const paint = () => {
    const target = String(current.attrs.target ?? "");
    const label = optionalString(current.attrs.label);
    const heading = optionalString(current.attrs.heading);
    const note = target
      ? resolveWikiNote(options.getWorkspaceNotes(), target, options.getDocPath())
      : null;

    title.textContent = label ?? note?.title ?? target;
    meta.textContent = note
      ? `${note.relPath}${heading ? `#${heading}` : ""}`
      : target
        ? `未找到笔记${heading ? ` · #${heading}` : ""}`
        : "未指定目标";
    root.classList.toggle("is-missing", !note);
    open.disabled = !note;
    source.textContent = String(current.attrs.source ?? "");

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

  const onNotesChanged = () => paint();
  window.addEventListener(WORKSPACE_NOTES_CHANGED_EVENT, onNotesChanged);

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
      window.removeEventListener(WORKSPACE_NOTES_CHANGED_EVENT, onNotesChanged);
      open.removeEventListener("click", openTarget);
      title.removeEventListener("click", openTarget);
    },
  };
}

/**
 * Obsidian-style `![[note]]` document embed (stage 1: read-only card). The
 * original `source` attribute is written back to Markdown verbatim; the card
 * only resolves metadata already present in `workspaceNotes` and never reads
 * a path when the target is missing.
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
