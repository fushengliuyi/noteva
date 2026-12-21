import { Extension, mergeAttributes, Node } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import type { Node as PMNode } from "@tiptap/pm/model";
import Image from "@tiptap/extension-image";
import TableHeader from "@tiptap/extension-table-header";
import TableCell from "@tiptap/extension-table-cell";
import {
  decodeHtmlSource,
  encodeHtmlSource,
  RAW_HTML_SOURCE_ATTR,
} from "../../core/htmlSafety";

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
export const MarkdownImage = Image.extend({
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
        // Custom widths come from `<img width="50%">` written by the serializer.
        parseHTML: (element: HTMLElement) => {
          const raw = (
            element.getAttribute("data-width") ??
            element.getAttribute("width") ??
            ""
          ).trim();
          const match = raw.match(/^(\d{1,3})%$/);
          if (!match) return null;
          const value = Number(match[1]);
          if (value <= 0 || value > 100) return null;
          // 100% is the default: treat it as "no custom width" so saving keeps
          // the compact `![alt](src)` form.
          return value === 100 ? null : `${value}%`;
        },
        renderHTML: (attributes: Record<string, unknown>) => {
          const value = String(attributes.width ?? "").trim();
          if (!/^(\d{1,3})%$/.test(value)) return {};
          return { "data-width": value, style: `width: ${value};` };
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
