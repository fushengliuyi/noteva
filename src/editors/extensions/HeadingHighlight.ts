import type { Editor } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

export const HEADING_HIGHLIGHT_MS = 1200;

// The highlight after a heading jump (TOC, outline, anchor link, navigation
// replay) is a ProseMirror node decoration rather than a class toggled on the
// heading DOM: ProseMirror's MutationObserver treats external class changes on
// its nodes as damage and redraws them, which would wipe a directly added
// class.
export const headingHighlightKey = new PluginKey<{ pos: number | null }>(
  "headingHighlight",
);

export const headingHighlightPlugin = new Plugin<{ pos: number | null }>({
  key: headingHighlightKey,
  state: {
    init: () => ({ pos: null }),
    apply(tr, value) {
      const meta = tr.getMeta(headingHighlightKey);
      if (meta !== undefined) {
        return { pos: typeof meta === "number" ? meta : null };
      }
      if (value.pos != null && tr.docChanged) return { pos: null };
      return value;
    },
  },
  props: {
    decorations(state) {
      const pos = headingHighlightKey.getState(state)?.pos;
      if (pos == null) return DecorationSet.empty;
      const node = state.doc.nodeAt(pos);
      if (!node || node.type.name !== "heading") return DecorationSet.empty;
      return DecorationSet.create(state.doc, [
        Decoration.node(pos, pos + node.nodeSize, {
          class: "noteva-toc-target",
        }),
      ]);
    },
  },
});

const flashTimers = new WeakMap<Editor, number>();

/** Highlight a heading node briefly without touching selection or undo. */
export function flashHeading(editor: Editor, pos: number): void {
  const existing = flashTimers.get(editor);
  if (existing !== undefined) window.clearTimeout(existing);
  editor.view.dispatch(
    editor.state.tr
      .setMeta(headingHighlightKey, pos)
      .setMeta("addToHistory", false),
  );
  const timer = window.setTimeout(() => {
    flashTimers.delete(editor);
    if (editor.isDestroyed) return;
    if (headingHighlightKey.getState(editor.state)?.pos != null) {
      editor.view.dispatch(
        editor.state.tr
          .setMeta(headingHighlightKey, null)
          .setMeta("addToHistory", false),
      );
    }
  }, HEADING_HIGHLIGHT_MS);
  flashTimers.set(editor, timer);
}
