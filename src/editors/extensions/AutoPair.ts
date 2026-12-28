import { Extension } from "@tiptap/core";
import { closeHistory } from "@tiptap/pm/history";
import { Plugin, PluginKey, TextSelection } from "@tiptap/pm/state";
import type { ResolvedPos } from "@tiptap/pm/model";
import type { EditorView } from "@tiptap/pm/view";
import { isKeyRecording } from "../../core/keyRecording";
import {
  DEFAULT_EDITOR_PREFS,
  type EditorPrefs,
} from "../../core/editorPrefs";
import { decideAutoPair, isPairedBackspace } from "../../core/pairing";

export interface AutoPairOptions {
  getPrefs: () => EditorPrefs;
  isComposingRef?: { current: boolean };
}

const autoPairKey = new PluginKey("notevaAutoPair");

function inCodeContext(view: EditorView, $from: ResolvedPos, $to: ResolvedPos): boolean {
  const { state } = view;
  for (let depth = $from.depth; depth >= 0; depth -= 1) {
    if ($from.node(depth).type.name === "codeBlock") return true;
  }
  const codeType = state.schema.marks.code;
  if (!codeType) return false;
  const marks = [
    ...$from.marks(),
    ...($to.marks?.() ?? []),
    ...(state.storedMarks ?? []),
    ...($from.nodeBefore?.marks ?? []),
    ...($from.nodeAfter?.marks ?? []),
    ...($to.nodeBefore?.marks ?? []),
    ...($to.nodeAfter?.marks ?? []),
  ];
  if (marks.some((mark) => mark.type === codeType)) return true;
  if ($from.pos < $to.pos) {
    try {
      return state.doc.rangeHasMark($from.pos, $to.pos, codeType);
    } catch {
      return false;
    }
  }
  return false;
}

function isComposing(view: EditorView, ref?: { current: boolean }): boolean {
  return Boolean(view.composing || ref?.current);
}

export const AutoPair = Extension.create<AutoPairOptions>({
  name: "notevaAutoPair",

  addOptions() {
    return {
      getPrefs: () => DEFAULT_EDITOR_PREFS as EditorPrefs,
      isComposingRef: undefined,
    };
  },

  addProseMirrorPlugins() {
    const options = this.options;
    const getPrefs = options.getPrefs;
    const isComposingRef = options.isComposingRef;

    return [
      new Plugin({
        key: autoPairKey,
        props: {
          handleTextInput(view, from, to, text) {
            if (!view.editable) return false;
            if (isKeyRecording() || isComposing(view, isComposingRef)) return false;
            const prefs = getPrefs();
            if (!prefs.autoPair) return false;
            if (text.length !== 1) return false;

            const { state } = view;
            const $from = state.doc.resolve(from);
            const $to = state.doc.resolve(to);
            if ($from.parent.type.name === "codeBlock") return false;
            const singleBlockSelection = $from.sameParent($to);
            if (!singleBlockSelection) return false;
            const inCode = inCodeContext(view, $from, $to);
            const parent = $from.parent;
            const before = parent.textBetween(0, $from.parentOffset);
            const after = parent.textBetween(
              $from.parentOffset,
              parent.content.size,
            );
            const decision = decideAutoPair({
              char: text,
              selectionEmpty: from === to,
              before,
              after,
              inCode,
              singleBlockSelection,
            });

            if (decision.kind === "plain") return false;
            if (decision.kind === "pair") {
              const tr = state.tr.insertText(
                decision.open + decision.close,
                from,
                to,
              );
              tr.setSelection(TextSelection.create(tr.doc, from + 1));
              closeHistory(tr);
              view.dispatch(tr.scrollIntoView());
              return true;
            }
            if (decision.kind === "wrap") {
              const selected = state.doc.textBetween(from, to);
              const replacement =
                decision.open + selected + decision.close;
              const tr = state.tr.insertText(replacement, from, to);
              tr.setSelection(
                TextSelection.create(
                  tr.doc,
                  from + 1,
                  from + 1 + selected.length,
                ),
              );
              closeHistory(tr);
              view.dispatch(tr.scrollIntoView());
              return true;
            }
            // skip: only move past an identical character that really sits there.
            if (state.doc.textBetween(from, from + 1) !== text) return false;
            const tr = state.tr.setSelection(
              TextSelection.create(state.doc, from + 1),
            );
            tr.setMeta("addToHistory", false);
            view.dispatch(tr);
            return true;
          },

          handleKeyDown(view, event) {
            if (event.key !== "Backspace") return false;
            if (
              event.ctrlKey ||
              event.metaKey ||
              event.altKey ||
              event.shiftKey
            ) {
              return false;
            }
            if (event.isComposing || event.keyCode === 229) return false;
            if (!view.editable) return false;
            if (isKeyRecording() || isComposing(view, isComposingRef)) return false;
            const prefs = getPrefs();
            if (!prefs.autoPair) return false;
            const { state } = view;
            const { selection } = state;
            if (!selection.empty) return false;
            const $from = selection.$from;
            const $to = selection.$to;
            if ($from.parent.type.name === "codeBlock") return false;
            if (inCodeContext(view, $from, $to)) return false;
            const parent = $from.parent;
            if ($from.parentOffset <= 0) return false;
            if ($from.parentOffset >= parent.content.size) return false;
            const before = parent.textBetween(0, $from.parentOffset);
            const after = parent.textBetween(
              $from.parentOffset,
              parent.content.size,
            );
            if (!isPairedBackspace(before, after)) return false;
            const tr = state.tr.delete(selection.from - 1, selection.from + 1);
            closeHistory(tr);
            view.dispatch(tr);
            event.preventDefault();
            return true;
          },
        },
      }),
    ];
  },
});
