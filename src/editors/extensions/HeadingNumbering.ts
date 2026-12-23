import { Extension } from "@tiptap/core";
import { closeHistory } from "@tiptap/pm/history";
import { Plugin, PluginKey, TextSelection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { nextHeadingNumber } from "../../core/headingNumber";

const headingNumberKey = new PluginKey("headingNumbering");

/**
 * Intercept Enter at the very end of a numbered heading and insert a sibling
 * heading with the next number. Everything else falls through to the default
 * Enter handler.
 */
function handleHeadingNumberEnter(view: EditorView, event: KeyboardEvent): boolean {
  if (event.key !== "Enter") return false;
  if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) {
    return false;
  }
  if (event.isComposing || event.keyCode === 229 || view.composing) {
    return false;
  }
  if (!view.editable) return false;
  const { state } = view;
  const { selection } = state;
  if (!selection.empty) return false;
  const $from = selection.$from;
  const parent = $from.parent;
  if (parent.type.name !== "heading") return false;
  if ($from.depth !== 1) return false;
  if ($from.parentOffset !== parent.content.size) return false;
  const next = nextHeadingNumber(parent.textContent);
  if (!next) return false;
  const level = Number(parent.attrs.level ?? 1);
  const headingType = state.schema.nodes.heading;
  if (!headingType || !Number.isFinite(level)) return false;

  const insertPos = $from.after(1);
  const heading = headingType.create({ level }, state.schema.text(next));
  const tr = state.tr.insert(insertPos, heading);
  const caret = insertPos + 1 + next.length;
  tr.setSelection(TextSelection.create(tr.doc, caret));
  // One undo step for the automatic sibling heading, separate from the typing
  // that produced the original heading.
  closeHistory(tr);
  view.dispatch(tr.scrollIntoView());
  return true;
}

const headingNumberPlugin = new Plugin({
  key: headingNumberKey,
  props: {
    handleKeyDown(view, event) {
      const handled = handleHeadingNumberEnter(view, event);
      if (handled) {
        event.preventDefault();
        event.stopPropagation();
      }
      return handled;
    },
  },
});

/** Enter continuation for multi-level heading numbers (e.g. `1.1` -> `1.2`). */
export const HeadingNumbering = Extension.create({
  name: "headingNumbering",
  // Higher priority so Enter is intercepted before StarterKit splits the heading.
  priority: 1000,
  addProseMirrorPlugins() {
    return [headingNumberPlugin];
  },
});
