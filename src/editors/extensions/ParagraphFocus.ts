import { Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

export interface ParagraphFocusState {
  enabled: boolean;
}

/**
 * Paragraph focus ("写作模式"): dim every top-level block except the one that
 * holds the caret, so the current paragraph stands out. Hovering a dimmed
 * block restores it via CSS, which keeps the mode non-destructive.
 */
export const paragraphFocusKey = new PluginKey<ParagraphFocusState>(
  "paragraphFocus",
);

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    paragraphFocus: {
      /** Turn paragraph dimming on or off without rebuilding the editor. */
      setParagraphFocus: (enabled: boolean) => ReturnType;
    };
  }
}

export const ParagraphFocus = Extension.create({
  name: "paragraphFocus",

  addCommands() {
    return {
      setParagraphFocus:
        (enabled: boolean) =>
        ({ state, dispatch }) => {
          if (paragraphFocusKey.getState(state)?.enabled === enabled) {
            return true;
          }
          if (dispatch) {
            dispatch(state.tr.setMeta(paragraphFocusKey, { enabled }));
          }
          return true;
        },
    };
  },

  addProseMirrorPlugins() {
    return [
      new Plugin<ParagraphFocusState>({
        key: paragraphFocusKey,
        state: {
          init: () => ({ enabled: false }),
          apply(tr, value) {
            const meta = tr.getMeta(paragraphFocusKey) as
              | { enabled?: boolean }
              | undefined;
            return meta ? { enabled: Boolean(meta.enabled) } : value;
          },
        },
        props: {
          decorations(state) {
            if (!paragraphFocusKey.getState(state)?.enabled) return null;
            const { $from } = state.selection;
            const doc = state.doc;
            let activeStart = 0;
            if ($from.depth > 0) {
              activeStart = $from.before(1);
            } else {
              // Top-level selections: a block node selection sits exactly at
              // its start; a collapsed selection at the very end starts the
              // gap after the document, so keep the last block bright.
              const pos = Math.min(Math.max($from.pos, 0), doc.content.size);
              if (pos < doc.content.size && doc.nodeAt(pos)) {
                activeStart = pos;
              } else {
                doc.forEach((_node, offset) => {
                  activeStart = offset;
                });
              }
            }
            const decorations: Decoration[] = [];
            state.doc.forEach((node, offset) => {
              if (offset !== activeStart) {
                decorations.push(
                  Decoration.node(offset, offset + node.nodeSize, {
                    class: "is-dimmed-block",
                  }),
                );
              }
            });
            return DecorationSet.create(state.doc, decorations);
          },
        },
      }),
    ];
  },
});
