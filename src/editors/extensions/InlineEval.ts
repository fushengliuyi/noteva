import { Extension } from "@tiptap/core";
import { closeHistory } from "@tiptap/pm/history";
import { Plugin, PluginKey, TextSelection } from "@tiptap/pm/state";
import { isKeyRecording } from "../../core/keyRecording";
import {
  DEFAULT_EDITOR_PREFS,
  type EditorPrefs,
} from "../../core/editorPrefs";
import { tryInlineEval } from "../../core/expressionEval";

export interface InlineEvalOptions {
  getPrefs: () => EditorPrefs;
  isComposingRef?: { current: boolean };
}

const inlineEvalKey = new PluginKey("notevaInlineEval");
const OBJECT_PLACEHOLDER = "\uFFFC";

export const InlineEval = Extension.create<InlineEvalOptions>({
  name: "notevaInlineEval",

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
        key: inlineEvalKey,
        props: {
          handleTextInput(view, from, to, text) {
            if (text !== "=") return false;
            if (!view.editable) return false;
            if (view.composing || isComposingRef?.current) return false;
            if (isKeyRecording()) return false;
            if (from !== to) return false;
            const prefs = getPrefs();
            if (!prefs.inlineEval) return false;

            const { state } = view;
            const $from = state.doc.resolve(from);
            const parent = $from.parent;
            if (parent.type.name !== "paragraph") return false;
            const offset = $from.parentOffset;
            const prefix = parent.textBetween(0, offset, undefined, OBJECT_PLACEHOLDER);
            if (!prefix || prefix.includes("=") || prefix.includes(OBJECT_PLACEHOLDER)) {
              return false;
            }
            let blocked = false;
            parent.nodesBetween(0, offset, (node) => {
              if (blocked) return false;
              if (
                node.isText &&
                node.marks.some(
                  (mark) =>
                    mark.type.name === "code" || mark.type.name === "link",
                )
              ) {
                blocked = true;
                return false;
              }
              return true;
            });
            if (blocked) return false;

            const result = tryInlineEval(prefix);
            if (result === null) return false;
            const lead = /\s$/.test(prefix) ? "" : " ";
            const replacement = `${lead}= ${result}`;
            const tr = state.tr.insert(from, state.schema.text(replacement));
            tr.setSelection(
              TextSelection.create(tr.doc, from + replacement.length),
            );
            closeHistory(tr);
            view.dispatch(tr.scrollIntoView());
            return true;
          },
        },
      }),
    ];
  },
});
