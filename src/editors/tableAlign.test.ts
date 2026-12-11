import { describe, expect, it } from "vitest";
import { Schema, type Node as ProseMirrorNode } from "@tiptap/pm/model";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import {
  alignTableColumnTransaction,
  tableCellContextAt,
} from "./tableAlign";

// Mirrors the TipTap table schema node names used by MarkdownEditor:
// table, table_row, tableCell, tableHeader — cells carry a textAlign attr.
const schema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: {
      group: "block",
      content: "text*",
      toDOM: () => ["p", 0],
    },
    text: { group: "inline" },
    table: {
      group: "block",
      content: "table_row+",
      isolating: true,
      parseDOM: [{ tag: "table" }],
      toDOM: () => ["table", ["tbody", 0]],
    },
    table_row: {
      content: "(tableCell | tableHeader)*",
      parseDOM: [{ tag: "tr" }],
      toDOM: () => ["tr", 0],
    },
    tableCell: {
      content: "paragraph+",
      isolating: true,
      attrs: { textAlign: { default: null } },
      parseDOM: [{ tag: "td" }],
      toDOM: () => ["td", 0],
    },
    tableHeader: {
      content: "paragraph+",
      isolating: true,
      attrs: { textAlign: { default: null } },
      parseDOM: [{ tag: "th" }],
      toDOM: () => ["th", 0],
    },
  },
});

function paragraph(text: string): ProseMirrorNode {
  return schema.node("paragraph", null, text ? [schema.text(text)] : []);
}

function cell(
  text: string,
  header = false,
  attrs: Record<string, unknown> | null = null,
): ProseMirrorNode {
  return schema.node(header ? "tableHeader" : "tableCell", attrs, [
    paragraph(text),
  ]);
}

function row(...cells: ProseMirrorNode[]): ProseMirrorNode {
  return schema.node("table_row", null, cells);
}

const center = { textAlign: "center" };

/** 3x3 table: header row plus two data rows. */
function buildDoc(): ProseMirrorNode {
  const table = schema.node("table", null, [
    row(cell("H1", true), cell("H2", true), cell("H3", true)),
    row(cell("a"), cell("b"), cell("c")),
    row(cell("d"), cell("e"), cell("f")),
  ]);
  return schema.node("doc", null, [table]);
}

/** Same table with every cell already centered. */
function buildCenteredDoc(): ProseMirrorNode {
  const table = schema.node("table", null, [
    row(
      cell("H1", true, center),
      cell("H2", true, center),
      cell("H3", true, center),
    ),
    row(
      cell("a", false, center),
      cell("b", false, center),
      cell("c", false, center),
    ),
    row(
      cell("d", false, center),
      cell("e", false, center),
      cell("f", false, center),
    ),
  ]);
  return schema.node("doc", null, [table]);
}

/** Position of the cursor inside the paragraph holding `label`. */
function selectionIn(doc: ProseMirrorNode, label: string): TextSelection {
  let found = -1;
  doc.descendants((node, pos) => {
    if (found >= 0) return false;
    if (node.isText && node.text === label) {
      found = pos + 1;
      return false;
    }
    return true;
  });
  if (found < 0) throw new Error(`label not found: ${label}`);
  return TextSelection.create(doc, found);
}

function stateWithSelection(label: string, doc = buildDoc()): EditorState {
  return EditorState.create({
    schema,
    doc,
    selection: selectionIn(doc, label),
  });
}

function columnAligns(doc: ProseMirrorNode): Array<Array<unknown>> {
  const rows: Array<Array<unknown>> = [];
  doc.descendants((node) => {
    if (node.type.name === "table") {
      node.forEach((tableRow) => {
        const aligns: unknown[] = [];
        tableRow.forEach((tableCell) => {
          aligns.push(tableCell.attrs.textAlign ?? null);
        });
        rows.push(aligns);
      });
      return false;
    }
    return true;
  });
  return rows;
}

describe("tableCellContextAt", () => {
  it("reports the column of the cell holding the cursor", () => {
    for (const [label, column] of [
      ["H2", 1],
      ["b", 1],
      ["d", 0],
      ["f", 2],
    ] as const) {
      const state = stateWithSelection(label);
      const context = tableCellContextAt(state.selection.$from);
      expect(context?.columnIndex).toBe(column);
    }
  });

  it("returns null outside a table", () => {
    const doc = schema.node("doc", null, [paragraph("plain text")]);
    const state = EditorState.create({
      schema,
      doc,
      selection: TextSelection.create(doc, 3),
    });
    expect(tableCellContextAt(state.selection.$from)).toBeNull();
  });
});

describe("alignTableColumnTransaction", () => {
  it("aligns the second column across header and all body rows", () => {
    const state = stateWithSelection("b");
    const tr = alignTableColumnTransaction(state, "center");
    expect(tr).not.toBeNull();
    const next = state.apply(tr!);
    expect(columnAligns(next.doc)).toEqual([
      [null, "center", null],
      [null, "center", null],
      [null, "center", null],
    ]);
  });

  it("aligns the third column when the cursor is in the third column", () => {
    const state = stateWithSelection("f");
    const next = state.apply(alignTableColumnTransaction(state, "right")!);
    expect(columnAligns(next.doc)).toEqual([
      [null, null, "right"],
      [null, null, "right"],
      [null, null, "right"],
    ]);
  });

  it("aligns the first column too", () => {
    const state = stateWithSelection("d");
    const next = state.apply(alignTableColumnTransaction(state, "center")!);
    expect(columnAligns(next.doc)).toEqual([
      ["center", null, null],
      ["center", null, null],
      ["center", null, null],
    ]);
  });

  it("treats left alignment as clearing GFM alignment", () => {
    const doc = buildCenteredDoc();
    const state = stateWithSelection("e", doc);
    const next = state.apply(alignTableColumnTransaction(state, "left")!);
    expect(columnAligns(next.doc)).toEqual([
      ["center", null, "center"],
      ["center", null, "center"],
      ["center", null, "center"],
    ]);
  });

  it("returns null when the column is already aligned", () => {
    const state = stateWithSelection("b");
    const once = state.apply(alignTableColumnTransaction(state, "center")!);
    expect(alignTableColumnTransaction(once, "center")).toBeNull();
  });

  it("returns null outside a table", () => {
    const doc = schema.node("doc", null, [paragraph("plain text")]);
    const state = EditorState.create({
      schema,
      doc,
      selection: TextSelection.create(doc, 3),
    });
    expect(alignTableColumnTransaction(state, "center")).toBeNull();
  });
});