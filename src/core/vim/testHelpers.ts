import { getSchema } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import TaskList from "@tiptap/extension-task-list";
import TaskItem from "@tiptap/extension-task-item";
import Table from "@tiptap/extension-table";
import TableRow from "@tiptap/extension-table-row";
import TableHeader from "@tiptap/extension-table-header";
import TableCell from "@tiptap/extension-table-cell";
import type { Node as PMNode } from "@tiptap/pm/model";
import { buildVimBuffer } from "./buffer";
import { reduceVimKey } from "./reducer";
import type {
  VimBuffer,
  VimEffect,
  VimKey,
  VimReducerResult,
  VimState,
} from "./types";
import { createInitialVimState } from "./types";

export const schema = getSchema([
  StarterKit,
  TaskList,
  TaskItem.configure({ nested: true }),
  Table,
  TableRow,
  TableHeader,
  TableCell,
]);

export function p(text = ""): PMNode {
  return schema.nodes.paragraph.create(null, text ? schema.text(text) : null);
}

export function h(level: number, text: string): PMNode {
  return schema.nodes.heading.create({ level }, text ? schema.text(text) : null);
}

export function codeBlock(text: string): PMNode {
  return schema.nodes.codeBlock.create(null, text ? schema.text(text) : null);
}

export function quote(...blocks: PMNode[]): PMNode {
  return schema.nodes.blockquote.create(null, blocks);
}

export function ul(...items: PMNode[]): PMNode {
  return schema.nodes.bulletList.create(
    null,
    items.map((item) =>
      schema.nodes.listItem.create(null, [item]),
    ),
  );
}

export function ol(...items: PMNode[]): PMNode {
  return schema.nodes.orderedList.create(
    null,
    items.map((item) =>
      schema.nodes.listItem.create(null, [item]),
    ),
  );
}

export function nestedList(outerText: string, innerText: string): PMNode {
  return schema.nodes.bulletList.create(null, [
    schema.nodes.listItem.create(null, [
      p(outerText),
      schema.nodes.bulletList.create(null, [
        schema.nodes.listItem.create(null, [p(innerText)]),
      ]),
    ]),
  ]);
}

export function table(rows: string[][]): PMNode {
  return schema.nodes.table.create(
    null,
    rows.map((row) =>
      schema.nodes.tableRow.create(
        null,
        row.map((text, col) =>
          (col === 0 ? schema.nodes.tableHeader : schema.nodes.tableCell).create(
            null,
            [p(text)],
          ),
        ),
      ),
    ),
  );
}

export function hr(): PMNode {
  return schema.nodes.horizontalRule.create();
}

export function image(): PMNode {
  return schema.nodes.image
    ? schema.nodes.image.create()
    : schema.nodes.horizontalRule.create();
}

export function docOf(...blocks: PMNode[]): PMNode {
  return schema.node("doc", null, blocks);
}

export function buf(
  doc: PMNode,
  cursor = 1,
  options: { codeIndent?: string; editable?: boolean } = {},
): VimBuffer {
  return buildVimBuffer(doc, {
    cursor,
    editable: options.editable ?? true,
    codeIndent: options.codeIndent,
  });
}

export function k(key: string, mods: Partial<VimKey> = {}): VimKey {
  return {
    key,
    ctrl: false,
    meta: false,
    alt: false,
    shift: false,
    ...mods,
  };
}

export function types(text: string | string[]): VimKey[] {
  return (Array.isArray(text) ? text : [...text]).map((ch) =>
    ch === " " ? k("Space") : k(ch),
  );
}

/** Feed keys while advancing the synthetic buffer cursor from move effects. */
export function feed(
  state: VimState,
  buffer: VimBuffer,
  keys: (string | VimKey)[],
): { state: VimState; effects: VimEffect[]; buffer: VimBuffer } {
  let current = state;
  let currentBuffer = buffer;
  const effects: VimEffect[] = [];
  for (const raw of keys) {
    const key = typeof raw === "string" ? (raw === " " ? k("Space") : k(raw)) : raw;
    const result: VimReducerResult = reduceVimKey(current, key, currentBuffer);
    current = result.state;
    effects.push(...result.effects);
    let cursor = currentBuffer.cursor;
    let selection = { ...currentBuffer.selection };
    const collapse = (pos: number) => {
      cursor = pos;
      selection = {
        from: pos,
        to: pos,
        anchor: pos,
        head: pos,
        empty: true,
      };
    };
    for (const effect of result.effects) {
      if (effect.kind === "moveTo") collapse(effect.pos);
      else if (effect.kind === "exitVisual") collapse(effect.pos);
      else if (effect.kind === "visualSelect") {
        cursor = effect.head;
        selection = {
          from: Math.min(effect.anchor, effect.head),
          to: Math.max(effect.anchor, effect.head),
          anchor: effect.anchor,
          head: effect.head,
          empty: effect.anchor === effect.head,
        };
      } else if (effect.kind === "enterVisual") {
        cursor = effect.head;
        selection = {
          from: Math.min(effect.anchor, effect.head),
          to: Math.max(effect.anchor, effect.head),
          anchor: effect.anchor,
          head: effect.head,
          empty: effect.anchor === effect.head,
        };
      } else if (effect.kind === "deleteRange") collapse(effect.cursor);
      else if (effect.kind === "replaceRange") collapse(effect.cursor);
      else if (effect.kind === "enterInsert") collapse(effect.pos);
      else if (effect.kind === "paste") collapse(effect.cursor);
    }
    currentBuffer = { ...currentBuffer, cursor, selection };
  }
  return { state: current, effects, buffer: currentBuffer };
}

export function initial(mode: VimState["mode"] = "normal"): VimState {
  return createInitialVimState(mode);
}

export function reduce(
  state: VimState,
  buffer: VimBuffer,
  key: string | VimKey,
): VimReducerResult {
  return reduceVimKey(
    state,
    typeof key === "string" ? (key === " " ? k("Space") : k(key)) : key,
    buffer,
  );
}

export function effectsOf(result: VimReducerResult): VimEffect["kind"][] {
  return result.effects.map((effect) => effect.kind);
}

export function lastEffect<K extends VimEffect["kind"]>(
  result: VimReducerResult,
  kind: K,
): Extract<VimEffect, { kind: K }> | undefined {
  const list = result.effects.filter(
    (effect): effect is Extract<VimEffect, { kind: K }> => effect.kind === kind,
  );
  return list[list.length - 1];
}
