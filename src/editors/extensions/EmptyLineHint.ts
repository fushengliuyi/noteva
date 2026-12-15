import { Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

const emptyLineHintKey = new PluginKey<DecorationSet>("notevaEmptyLineHint");

/**
 * Faint "输入 / 插入内容块" hint on the focused empty top-level paragraph.
 *
 * The full-document Placeholder already covers a pristine one-paragraph
 * document, so this only decorates an empty paragraph that appears once the
 * document has more content. Focus / read-only / immersive / print hiding is
 * handled in CSS so the plugin never has to observe focus or props.
 */
export const EmptyLineHint = Extension.create({
  name: "notevaEmptyLineHint",
  addProseMirrorPlugins() {
    return [
      new Plugin<DecorationSet>({
        key: emptyLineHintKey,
        props: {
          decorations(state) {
            const { selection } = state;
            if (!selection.empty) return null;
            const { $from } = selection;
            if ($from.depth !== 1) return null;
            const node = $from.parent;
            if (node.type.name !== "paragraph" || node.content.size > 0) {
              return null;
            }
            // Single empty paragraph: the document Placeholder owns it.
            if (state.doc.childCount === 1) return null;
            const from = $from.before(1);
            return DecorationSet.create(state.doc, [
              Decoration.node(from, from + node.nodeSize, {
                class: "is-empty-active",
              }),
            ]);
          },
        },
      }),
    ];
  },
});
