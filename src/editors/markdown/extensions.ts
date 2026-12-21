import { Extension, mergeAttributes, Node } from "@tiptap/core";
import type { NodeViewRendererProps } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { NodeView } from "@tiptap/pm/view";
import Image, { type ImageOptions } from "@tiptap/extension-image";
import TableHeader from "@tiptap/extension-table-header";
import TableCell from "@tiptap/extension-table-cell";
import {
  decodeHtmlSource,
  encodeHtmlSource,
  RAW_HTML_SOURCE_ATTR,
} from "../../core/htmlSafety";
import {
  formatImageWidthCss,
  isLocalImageSrc,
  normalizeImageHeight,
  normalizeImageWidth,
} from "../../core/imagePath";

const ALIGN_VALUES = new Set(["left", "center", "right"]);

/**
 * TipTap table cells with a GFM-aware `textAlign` attribute.
 * Parses `data-align` (set by markdownCodec from `<th align="...">`) and renders
 * the alignment back as an inline style so the toolbar and serializer agree.
 */
export const NotevaTableCell = TableCell.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      textAlign: {
        default: null,
        parseHTML: (element: HTMLElement) => {
          const raw = (
            element.getAttribute("data-align") ??
            element.style?.textAlign ??
            ""
          )
            .trim()
            .toLowerCase();
          return ALIGN_VALUES.has(raw) ? raw : null;
        },
        renderHTML: (attributes: Record<string, unknown>) => {
          const value = String(attributes.textAlign ?? "");
          if (!ALIGN_VALUES.has(value)) return {};
          return { "data-align": value, style: `text-align: ${value}` };
        },
      },
    };
  },
});

export const NotevaTableHeader = TableHeader.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      textAlign: {
        default: null,
        parseHTML: (element: HTMLElement) => {
          const raw = (
            element.getAttribute("data-align") ??
            element.style?.textAlign ??
            ""
          )
            .trim()
            .toLowerCase();
          return ALIGN_VALUES.has(raw) ? raw : null;
        },
        renderHTML: (attributes: Record<string, unknown>) => {
          const value = String(attributes.textAlign ?? "");
          if (!ALIGN_VALUES.has(value)) return {};
          return { "data-align": value, style: `text-align: ${value}` };
        },
      },
    };
  },
});

/**
 * Image node that remembers the original relative Markdown path. The DOM `src`
 * may be an asset:// display URL, while `mdSrc` is what gets written back.
 */
export interface MarkdownImageOptions extends ImageOptions {
  /** Authorize a local image reference and return its loadable display URL. */
  resolveLocalImage?: ((mdSrc: string) => Promise<string | null>) | null;
}

function applyImageSizeToDom(
  img: HTMLImageElement,
  attrs: Record<string, unknown>,
): void {
  const width = normalizeImageWidth(attrs.width);
  const height = normalizeImageHeight(attrs.height);
  if (width) {
    img.setAttribute("width", width);
    img.setAttribute("data-width", width);
    img.style.width = formatImageWidthCss(width);
  } else {
    img.removeAttribute("width");
    img.removeAttribute("data-width");
    img.style.removeProperty("width");
  }
  if (height) {
    img.setAttribute("height", height);
    img.setAttribute("data-height", height);
    img.style.height = `${height}px`;
  } else {
    img.removeAttribute("height");
    img.removeAttribute("data-height");
    img.style.removeProperty("height");
  }
}

function createImageNodeView(
  props: NodeViewRendererProps,
  options: MarkdownImageOptions,
): NodeView {
  let current: PMNode = props.node;
  let disposed = false;
  let requestId = 0;

  const root = document.createElement("span");
  root.className = "noteva-image-node";
  root.setAttribute("contenteditable", "false");

  const img = document.createElement("img");
  const configuredClass = options.HTMLAttributes?.class;
  img.className =
    typeof configuredClass === "string" && configuredClass
      ? configuredClass
      : "noteva-inline-img";
  img.draggable = false;

  const missing = document.createElement("span");
  missing.className = "noteva-image-missing";
  missing.textContent = "图片无法读取";
  missing.hidden = true;

  root.append(img, missing);

  const setMissing = (value: boolean) => {
    root.classList.toggle("is-missing", value);
    missing.hidden = !value;
    img.hidden = value;
    if (value) img.removeAttribute("src");
  };

  const syncAttributes = (node: PMNode) => {
    const attrs = node.attrs as Record<string, unknown>;
    img.alt = String(attrs.alt ?? "");
    applyImageSizeToDom(img, attrs);
    if (attrs.title) img.setAttribute("title", String(attrs.title));
    else img.removeAttribute("title");
    const mdSrc = typeof attrs.mdSrc === "string" ? attrs.mdSrc : "";
    if (mdSrc) img.setAttribute("data-md-src", mdSrc);
    else img.removeAttribute("data-md-src");
    if (attrs.syntax === "pipe" || attrs.syntax === "wiki") {
      img.setAttribute("data-md-syntax", attrs.syntax);
    } else {
      img.removeAttribute("data-md-syntax");
    }
  };

  const loadNode = async (node: PMNode) => {
    const request = ++requestId;
    const attrs = node.attrs as Record<string, unknown>;
    const rawSrc = typeof attrs.src === "string" ? attrs.src.trim() : "";
    const mdSrc = typeof attrs.mdSrc === "string" ? attrs.mdSrc.trim() : "";

    setMissing(false);
    if (
      rawSrc &&
      (rawSrc !== mdSrc || !isLocalImageSrc(rawSrc) || !options.resolveLocalImage)
    ) {
      img.src = rawSrc;
      return;
    }
    if (!mdSrc) {
      setMissing(true);
      return;
    }
    if (!options.resolveLocalImage) {
      img.src = mdSrc;
      return;
    }

    img.removeAttribute("src");
    let resolved: string | null = null;
    try {
      resolved = await options.resolveLocalImage(mdSrc);
    } catch {
      resolved = null;
    }
    if (disposed || request !== requestId) return;
    if (resolved) {
      setMissing(false);
      img.src = resolved;
    } else {
      setMissing(true);
    }
  };

  img.addEventListener("load", () => {
    if (!disposed) setMissing(false);
  });
  img.addEventListener("error", () => {
    if (!disposed) setMissing(true);
  });

  syncAttributes(current);
  void loadNode(current);

  return {
    dom: root,
    update(updated: PMNode): boolean {
      if (updated.type.name !== "image") return false;
      const previous = current;
      current = updated;
      syncAttributes(current);
      if (
        updated.attrs.src !== previous.attrs.src ||
        updated.attrs.mdSrc !== previous.attrs.mdSrc
      ) {
        void loadNode(current);
      }
      return true;
    },
    ignoreMutation(): boolean {
      return true;
    },
    destroy() {
      disposed = true;
    },
  };
}

export const MarkdownImage = Image.extend<MarkdownImageOptions>({
  addOptions() {
    return {
      ...(this.parent?.() ?? {}),
      resolveLocalImage: null,
    };
  },
  addAttributes() {
    return {
      ...this.parent?.(),
      mdSrc: {
        default: null,
        parseHTML: (element: HTMLElement) => element.getAttribute("data-md-src"),
        renderHTML: (attributes: Record<string, unknown>) => {
          const value = String(attributes.mdSrc ?? "");
          return value ? { "data-md-src": value } : {};
        },
      },
      width: {
        default: null,
        // Percent widths come from `<img width="50%">`; pixel widths come from
        // Obsidian `![alt|300]` / `![[img|300]]` syntax.
        parseHTML: (element: HTMLElement) => {
          const raw = (
            element.getAttribute("data-width") ??
            element.getAttribute("width") ??
            ""
          ).trim();
          return normalizeImageWidth(raw);
        },
        renderHTML: (attributes: Record<string, unknown>) => {
          const value = normalizeImageWidth(attributes.width);
          if (!value) return {};
          return {
            "data-width": value,
            width: value,
            style: `width: ${formatImageWidthCss(value)};`,
          };
        },
      },
      height: {
        default: null,
        parseHTML: (element: HTMLElement) => {
          const raw = (
            element.getAttribute("data-height") ??
            element.getAttribute("height") ??
            ""
          ).trim();
          return normalizeImageHeight(raw);
        },
        renderHTML: (attributes: Record<string, unknown>) => {
          const value = normalizeImageHeight(attributes.height);
          if (!value) return {};
          return { "data-height": value, height: value };
        },
      },
      syntax: {
        default: null,
        parseHTML: (element: HTMLElement) => {
          const raw = element.getAttribute("data-md-syntax");
          return raw === "pipe" || raw === "wiki" ? raw : null;
        },
        renderHTML: (attributes: Record<string, unknown>) => {
          const value = String(attributes.syntax ?? "");
          return value === "pipe" || value === "wiki"
            ? { "data-md-syntax": value }
            : {};
        },
      },
      rawSource: {
        default: null,
        parseHTML: (element: HTMLElement) => {
          const encoded = element.getAttribute(RAW_HTML_SOURCE_ATTR);
          return encoded ? decodeHtmlSource(encoded) : null;
        },
        renderHTML: (attributes: Record<string, unknown>) => {
          const value = String(attributes.rawSource ?? "");
          return value
            ? { [RAW_HTML_SOURCE_ATTR]: encodeHtmlSource(value) }
            : {};
        },
      },
    };
  },
  addNodeView() {
    return (props: NodeViewRendererProps) =>
      createImageNodeView(props, this.options);
  },
});

/**
 * Hard break that remembers whether the source used a trailing backslash
 * (`\`) or two spaces. The default remains `spaces` for existing documents.
 */
declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    notevaHardBreak: {
      setHardBreak: () => ReturnType;
    };
  }
}

export const NotevaHardBreak = Node.create({
  name: "hardBreak",
  inline: true,
  group: "inline",
  selectable: false,
  linebreakReplacement: true,
  addAttributes() {
    return {
      style: {
        default: "spaces",
        parseHTML: (element: HTMLElement) =>
          element.getAttribute("data-hard-break-style") === "backslash"
            ? "backslash"
            : "spaces",
        renderHTML: (attributes: Record<string, unknown>) =>
          attributes.style === "backslash"
            ? { "data-hard-break-style": "backslash" }
            : {},
      },
    };
  },
  parseHTML() {
    return [{ tag: "br" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["br", mergeAttributes(HTMLAttributes)];
  },
  renderText() {
    return "\n";
  },
  addCommands() {
    return {
      setHardBreak:
        () =>
        ({ commands, chain, state, editor }) =>
          commands.first([
            () => commands.exitCode(),
            () =>
              commands.command(() => {
                const { selection, storedMarks } = state;
                if (selection.$from.parent.type.spec.isolating) return false;
                const marks =
                  storedMarks ||
                  (selection.$to.parentOffset && selection.$from.marks());
                return chain()
                  .insertContent({ type: this.name })
                  .command(({ tr, dispatch }) => {
                    if (dispatch && marks) {
                      const filtered = marks.filter((mark) =>
                        editor.extensionManager.splittableMarks.includes(
                          mark.type.name,
                        ),
                      );
                      tr.ensureMarks(filtered);
                    }
                    return true;
                  })
                  .run();
              }),
          ]),
    };
  },
  addKeyboardShortcuts() {
    return {
      "Mod-Enter": () => this.editor.commands.setHardBreak(),
      "Shift-Enter": () => this.editor.commands.setHardBreak(),
    };
  },
});

export interface FindRange {
  from: number;
  to: number;
  /** Regex captures (index 0 is the whole match) for `$n` replacements. */
  groups?: string[];
}

export interface FindDecorationMeta {
  matches: FindRange[];
  activeIndex: number;
}

export const findHighlightKey =
  new PluginKey<DecorationSet>("notevaFindHighlight");

/**
 * Highlight every match with a subtle background and paint the active match
 * with a stronger color. The decoration set lives in plugin state so it can be
 * cleared on close (or after a document switch) with one meta transaction.
 */
export function buildFindDecorations(
  doc: PMNode,
  matches: FindRange[],
  activeIndex: number,
): DecorationSet {
  if (matches.length === 0) return DecorationSet.empty;
  const decorations = matches.map((match, index) =>
    Decoration.inline(match.from, match.to, {
      class:
        index === activeIndex
          ? "noteva-find-match noteva-find-match-active"
          : "noteva-find-match",
    }),
  );
  return DecorationSet.create(doc, decorations);
}

export const FindHighlightExtension = Extension.create({
  name: "notevaFindHighlight",
  addProseMirrorPlugins() {
    return [
      new Plugin<DecorationSet>({
        key: findHighlightKey,
        state: {
          init: () => DecorationSet.empty,
          apply(tr, previous) {
            const meta = tr.getMeta(findHighlightKey) as
              | FindDecorationMeta
              | undefined;
            if (meta) {
              return buildFindDecorations(
                tr.doc,
                meta.matches,
                meta.activeIndex,
              );
            }
            if (tr.docChanged) return previous.map(tr.mapping, tr.doc);
            return previous;
          },
        },
        props: {
          decorations(state) {
            return findHighlightKey.getState(state) ?? DecorationSet.empty;
          },
        },
      }),
    ];
  },
});
