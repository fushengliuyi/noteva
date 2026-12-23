import { Extension } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import type { EditorState } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import type { EditorView } from "@tiptap/pm/view";
import { formatDocInfo } from "../../core/docInfoFormat";

export interface DocInfoRowState {
  show: boolean;
  untitled: boolean;
  createdMs: number | null;
  modifiedMs: number | null;
}

export interface DocInfoRowMeta {
  show?: boolean;
  untitled?: boolean;
  createdMs?: number | null;
  modifiedMs?: number | null;
}

export const docInfoRowKey = new PluginKey<DocInfoRowState>("docInfoRow");

const INITIAL_STATE: DocInfoRowState = {
  show: false,
  untitled: false,
  createdMs: null,
  modifiedMs: null,
};

function firstH1End(doc: PMNode): number | null {
  let found: number | null = null;
  doc.forEach((node, offset) => {
    if (found !== null) return;
    if (node.type.name === "heading" && Number(node.attrs.level) === 1) {
      found = offset + node.nodeSize;
    }
  });
  return found;
}

function buildDocInfoRow(
  state: DocInfoRowState,
  afterH1: boolean,
): HTMLElement {
  const row = document.createElement("div");
  row.className = `doc-info-row${afterH1 ? "" : " doc-info-top"}`;
  row.setAttribute("contenteditable", "false");
  row.contentEditable = "false";
  row.setAttribute("data-doc-info-row", "true");
  if (state.untitled) {
    row.textContent = "尚未保存到磁盘";
    row.title = "尚未保存到磁盘";
  } else {
    const formatted = formatDocInfo(
      state.createdMs,
      state.modifiedMs,
      Date.now(),
    );
    row.textContent = formatted.text;
    row.title = formatted.title;
  }
  return row;
}

const docInfoRowPlugin = new Plugin<DocInfoRowState>({
  key: docInfoRowKey,
  state: {
    init: () => INITIAL_STATE,
    apply(tr, value) {
      const meta = tr.getMeta(docInfoRowKey) as DocInfoRowMeta | undefined;
      if (!meta) return value;
      return { ...value, ...meta };
    },
  },
  props: {
    decorations(state) {
      const info = docInfoRowKey.getState(state);
      if (!info?.show) return DecorationSet.empty;
      const h1End = firstH1End(state.doc);
      const pos = h1End ?? 0;
      const key = [
        "doc-info-row",
        info.untitled ? "u" : "s",
        info.createdMs ?? "-",
        info.modifiedMs ?? "-",
        h1End != null ? "h1" : "top",
      ].join(":");
      return DecorationSet.create(state.doc, [
        Decoration.widget(
          pos,
          () => buildDocInfoRow(info, h1End != null),
          {
            side: -1,
            key,
            ignoreSelection: true,
          },
        ),
      ]);
    },
  },
});

/** Refresh the info row via a document-free, history-free metadata transaction. */
export function setDocInfoRowData(
  view: EditorView,
  data: Partial<DocInfoRowMeta>,
): void {
  const tr = view.state.tr;
  tr.setMeta(docInfoRowKey, data);
  tr.setMeta("addToHistory", false);
  view.dispatch(tr);
}

export function getDocInfoRowState(state: EditorState): DocInfoRowState {
  return docInfoRowKey.getState(state) ?? INITIAL_STATE;
}

export const DocInfoRow = Extension.create({
  name: "docInfoRow",
  addProseMirrorPlugins() {
    return [docInfoRowPlugin];
  },
});
