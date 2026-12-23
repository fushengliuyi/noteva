import { describe, expect, it } from "vitest";
import { Schema, type Mark, type Node as PMNode } from "@tiptap/pm/model";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { CellSelection } from "@tiptap/pm/tables";
import { markdownToHtml, tiptapJsonToMarkdown } from "./markdownCodec";
import {
  TABLE_DRAG_THRESHOLD_PX,
  insertColumnRightTransaction,
  insertRowBelowTransaction,
  isEditableTableCellTarget,
  isHeaderFixedRow,
  isRectangularTable,
  moveColumnTransaction,
  moveRowTransaction,
  moveTableSelectionTransaction,
  resolveColumnDropTarget,
  resolveRowDropTarget,
  tableColCount,
  tableContextAt,
  tableRowCount,
} from "./tableOps";

const schema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: {
      group: "block",
      content: "inline*",
      parseDOM: [{ tag: "p" }],
      toDOM: () => ["p", 0],
    },
    text: { group: "inline" },
    bulletList: {
      group: "block",
      content: "listItem+",
      parseDOM: [{ tag: "ul" }],
      toDOM: () => ["ul", 0],
    },
    listItem: {
      content: "paragraph+",
      parseDOM: [{ tag: "li" }],
      toDOM: () => ["li", 0],
    },
    image: {
      inline: true,
      group: "inline",
      atom: true,
      attrs: { src: { default: "" }, alt: { default: "" } },
      parseDOM: [{ tag: "img[src]" }],
      toDOM: () => ["img"],
    },
    table: {
      group: "block",
      content: "tableRow+",
      isolating: true,
      parseDOM: [{ tag: "table" }],
      toDOM: () => ["table", ["tbody", 0]],
      tableRole: "table",
    },
    tableRow: {
      content: "(tableCell | tableHeader)+",
      parseDOM: [{ tag: "tr" }],
      toDOM: () => ["tr", 0],
      tableRole: "row",
    },
    tableCell: {
      content: "block+",
      isolating: true,
      attrs: {
        textAlign: { default: null },
        colwidth: { default: null },
        colspan: { default: 1 },
        rowspan: { default: 1 },
      },
      parseDOM: [{ tag: "td" }],
      toDOM: () => ["td", 0],
      tableRole: "cell",
    },
    tableHeader: {
      content: "block+",
      isolating: true,
      attrs: {
        textAlign: { default: null },
        colwidth: { default: null },
        colspan: { default: 1 },
        rowspan: { default: 1 },
      },
      parseDOM: [{ tag: "th" }],
      toDOM: () => ["th", 0],
      tableRole: "header_cell",
    },
  },
  marks: {
    bold: {
      parseDOM: [{ tag: "strong" }],
      toDOM: () => ["strong", 0],
    },
  },
});

function paragraph(text: string, marks?: readonly Mark[] | null): PMNode {
  const content: PMNode[] = [];
  if (text) content.push(schema.text(text, marks));
  return schema.node("paragraph", null, content);
}

function cell(
  text: string,
  options: {
    header?: boolean;
    attrs?: Record<string, unknown> | null;
    content?: PMNode[];
  } = {},
): PMNode {
  const type = options.header ? "tableHeader" : "tableCell";
  return schema.node(type, options.attrs ?? null, options.content ?? [paragraph(text)]);
}

function row(...cells: PMNode[]): PMNode {
  return schema.node("tableRow", null, cells);
}

function tableOf(rows: PMNode[]): PMNode {
  return schema.node("table", null, rows);
}

function makeTable(input: {
  rows: number;
  cols: number;
  aligns?: Array<string | null>;
  widths?: Array<number | null>;
  header?: boolean;
  prefix?: string;
}): PMNode {
  const { rows, cols, aligns, widths, header = true, prefix = "" } = input;
  const rowNodes: PMNode[] = [];
  for (let r = 0; r < rows; r++) {
    const cells: PMNode[] = [];
    for (let c = 0; c < cols; c++) {
      const isHeader = header && r === 0;
      const attrs: Record<string, unknown> = {};
      const align = aligns ? aligns[c] ?? null : null;
      const width = widths ? widths[c] ?? null : null;
      if (align !== null) attrs.textAlign = align;
      if (width !== null) attrs.colwidth = [width];
      const text = prefix ? `${prefix}r${r}c${c}` : `${isHeader ? "H" : "r"}:${r}:${c}`;
      cells.push(cell(text, { header: isHeader, attrs: Object.keys(attrs).length > 0 ? attrs : null }));
    }
    rowNodes.push(row(...cells));
  }
  return tableOf(rowNodes);
}

function buildDoc(table: PMNode = makeTable({ rows: 3, cols: 3 })): PMNode {
  return schema.node("doc", null, [table]);
}

function tablesIn(doc: PMNode): Array<{ node: PMNode; pos: number }> {
  const tables: Array<{ node: PMNode; pos: number }> = [];
  doc.descendants((node, pos) => {
    if (node.type.name === "table") tables.push({ node, pos });
    return true;
  });
  return tables;
}

function textStart(doc: PMNode, label: string): number {
  let found = -1;
  doc.descendants((node, pos) => {
    if (found >= 0) return false;
    if (node.isText && node.text === label) {
      found = pos;
      return false;
    }
    return true;
  });
  if (found < 0) throw new Error(`label not found: ${label}`);
  return found;
}

function selectionIn(doc: PMNode, label: string, offset = 0): TextSelection {
  return TextSelection.create(doc, textStart(doc, label) + offset) as TextSelection;
}

function stateWithSelection(doc: PMNode, label: string, offset = 0): EditorState {
  return EditorState.create({ schema, doc, selection: selectionIn(doc, label, offset) });
}

function apply(state: EditorState, tr: ReturnType<typeof moveRowTransaction>): EditorState {
  expect(tr).not.toBeNull();
  return state.apply(tr!);
}

function rowTexts(table: PMNode, rowIndex: number): string[] {
  const out: string[] = [];
  table.child(rowIndex).forEach((c) => out.push(c.textContent));
  return out;
}

function rowAligns(table: PMNode, rowIndex: number): Array<string | null> {
  const out: Array<string | null> = [];
  table.child(rowIndex).forEach((c) => out.push((c.attrs.textAlign as string | null) ?? null));
  return out;
}

function rowWidths(table: PMNode, rowIndex: number): Array<number | null> {
  const out: Array<number | null> = [];
  table.child(rowIndex).forEach((c) => {
    const colwidth = c.attrs.colwidth as number[] | null;
    out.push(colwidth && colwidth.length > 0 ? colwidth[0] : null);
  });
  return out;
}

function cellTypes(table: PMNode, rowIndex: number): string[] {
  const out: string[] = [];
  table.child(rowIndex).forEach((c) => out.push(c.type.name));
  return out;
}

function expectTableTypes(table: PMNode): void {
  expect(cellTypes(table, 0)).toEqual(Array.from({ length: tableColCount(table) }, () => "tableHeader"));
  for (let r = 1; r < tableRowCount(table); r++) {
    expect(cellTypes(table, r)).toEqual(Array.from({ length: tableColCount(table) }, () => "tableCell"));
  }
}

function expectCursorInCell(
  appliedState: EditorState,
  rowIndex: number,
  colIndex: number,
  offset = 0,
): void {
  const selection = appliedState.selection;
  expect(selection).toBeInstanceOf(TextSelection);
  const context = tableContextAt(appliedState.doc, selection.from);
  expect(context).not.toBeNull();
  expect(context!.rowIndex).toBe(rowIndex);
  expect(context!.colIndex).toBe(colIndex);
  expect(selection.$from.parent.type.name).toBe("paragraph");
  expect(selection.$from.parentOffset).toBe(offset);
}

describe("tableOps primitives", () => {
  it("exposes the drag threshold constant", () => {
    expect(TABLE_DRAG_THRESHOLD_PX).toBe(5);
  });

  it("describes rectangular tables and reports row/column counts safely", () => {
    const table = makeTable({ rows: 3, cols: 4 });
    expect(isRectangularTable(table)).toBe(true);
    expect(tableRowCount(table)).toBe(3);
    expect(tableColCount(table)).toBe(4);
    expect(isHeaderFixedRow(0)).toBe(true);
    expect(isHeaderFixedRow(1)).toBe(false);

    const noHeader = makeTable({ rows: 2, cols: 2, header: false });
    expect(isRectangularTable(noHeader)).toBe(true);
    expect(tableRowCount(noHeader)).toBe(2);
    expect(tableColCount(noHeader)).toBe(2);

    const minimalSchema = new Schema({
      nodes: {
        doc: { content: "block+" },
        paragraph: { group: "block", content: "text*" },
        text: { group: "inline" },
        table: { group: "block", content: "tableRow+" },
        tableRow: { content: "tableCell+" },
        tableCell: { content: "paragraph+" },
      },
    });
    const minimalTable = minimalSchema.node("table", null, [
      minimalSchema.node("tableRow", null, [
        minimalSchema.node("tableCell", null, [minimalSchema.node("paragraph")]),
      ]),
    ]);
    expect(isRectangularTable(minimalTable)).toBe(true);
    expect(tableRowCount(minimalTable)).toBe(1);
    expect(tableColCount(minimalTable)).toBe(1);
  });

  it("resolves table contexts for positions inside cells and returns null outside", () => {
    const doc = buildDoc();
    const table = tablesIn(doc)[0];
    const inside = textStart(doc, "r:1:2") + 2;
    const context = tableContextAt(doc, inside);
    expect(context).not.toBeNull();
    expect(context!.tablePos).toBe(table.pos);
    expect(context!.table).toBe(table.node);
    expect(context!.rowIndex).toBe(1);
    expect(context!.colIndex).toBe(2);
    expect(context!.cellDepth).toBeGreaterThan(context!.tableDepth);

    expect(tableContextAt(doc, 0)).toBeNull();
    const docWithParagraph = schema.node("doc", null, [paragraph("outside"), table.node]);
    const outside = textStart(docWithParagraph, "outside");
    expect(tableContextAt(docWithParagraph, outside)).toBeNull();
    const secondTable = tablesIn(docWithParagraph)[0];
    const secondInside = textStart(docWithParagraph, "r:2:1");
    expect(tableContextAt(docWithParagraph, secondInside)!.tablePos).toBe(secondTable.pos);
    expect(tableContextAt(docWithParagraph, secondTable.pos)).toBeNull();
    expect(tableContextAt(doc, -1)).toBeNull();
    expect(tableContextAt(doc, doc.content.size + 50)).toBeNull();
    expect(tableContextAt(doc, Number.NaN)).toBeNull();
  });

  it("treats merged cells as non-rectangular and keeps count helpers safe", () => {
    const base = makeTable({ rows: 2, cols: 3 });
    const mergedTable = (attr: "colspan" | "rowspan"): PMNode => {
      const r0 = base.child(0);
      const r1 = base.child(1);
      const cell0 = r0.child(0);
      const merged = cell0.type.create({ ...cell0.attrs, [attr]: 2 }, cell0.content);
      return tableOf([
        row(merged, r0.child(1).type.create(r0.child(1).attrs, r0.child(1).content, r0.child(1).marks), r0.child(2)),
        r1,
      ]);
    };

    for (const attr of ["colspan", "rowspan"] as const) {
      const table = mergedTable(attr);
      const doc = schema.node("doc", null, [table]);
      expect(isRectangularTable(table)).toBe(false);
      expect(tableRowCount(table)).toBe(2);
      expect(tableColCount(table)).toBe(3);
      expect(tableContextAt(doc, textStart(doc, "H:0:1"))).toBeNull();

      const state = stateWithSelection(doc, "r:1:1", 1);
      const tablePos = tablesIn(doc)[0].pos;
      expect(moveRowTransaction(state, tablePos, 1, 0)).toBeNull();
      expect(moveRowTransaction(state, tablePos, 1, 2)).toBeNull();
      expect(moveColumnTransaction(state, tablePos, 0, 2)).toBeNull();
      expect(moveColumnTransaction(state, tablePos, 2, 0)).toBeNull();
      expect(insertRowBelowTransaction(state, tablePos, 0)).toBeNull();
      expect(insertColumnRightTransaction(state, tablePos, 0)).toBeNull();
      expect(moveTableSelectionTransaction(state, "down")).toBeNull();
      expect(moveTableSelectionTransaction(state, "right")).toBeNull();
      expect(resolveRowDropTarget({ rowCount: 2, fromRow: 1, gapIndex: 2 })).toBeNull();
      expect(resolveColumnDropTarget({ colCount: 3, fromCol: 0, gapIndex: 0 })).toBeNull();
    }
  });
});

describe("resolveRowDropTarget / resolveColumnDropTarget", () => {
  it("maps every gap for a data row and treats gaps around the source as no-op", () => {
    const rowCount = 4;
    const fromRow = 2;
    const result = new Map<number, number | null>();
    for (let gap = 0; gap <= rowCount; gap++) {
      result.set(gap, resolveRowDropTarget({ rowCount, fromRow, gapIndex: gap }));
    }
    expect(result.get(0)).toBe(1);
    expect(result.get(1)).toBe(1);
    expect(result.get(2)).toBeNull();
    expect(result.get(3)).toBeNull();
    expect(result.get(4)).toBe(3);
  });

  it("clamps the header boundary for row 1 and ignores invalid row inputs", () => {
    expect(resolveRowDropTarget({ rowCount: 4, fromRow: 1, gapIndex: 0 })).toBeNull();
    expect(resolveRowDropTarget({ rowCount: 4, fromRow: 1, gapIndex: 1 })).toBeNull();
    expect(resolveRowDropTarget({ rowCount: 4, fromRow: 1, gapIndex: 2 })).toBeNull();
    expect(resolveRowDropTarget({ rowCount: 4, fromRow: 1, gapIndex: 3 })).toBe(2);
    expect(resolveRowDropTarget({ rowCount: 4, fromRow: 1, gapIndex: 4 })).toBe(3);
    expect(resolveRowDropTarget({ rowCount: 4, fromRow: 3, gapIndex: -5 })).toBe(1);
    expect(resolveRowDropTarget({ rowCount: 4, fromRow: 2, gapIndex: 99 })).toBe(3);

    expect(resolveRowDropTarget({ rowCount: 1, fromRow: 0, gapIndex: 1 })).toBeNull();
    expect(resolveRowDropTarget({ rowCount: 2, fromRow: 0, gapIndex: 2 })).toBeNull();
    expect(resolveRowDropTarget({ rowCount: 3, fromRow: 3, gapIndex: 3 })).toBeNull();
    expect(resolveRowDropTarget({ rowCount: Number.NaN, fromRow: 1, gapIndex: 1 })).toBeNull();
  });

  it("maps column gaps without any header clamp", () => {
    const colCount = 4;
    const fromCol = 1;
    const result = new Map<number, number | null>();
    for (let gap = 0; gap <= colCount; gap++) {
      result.set(gap, resolveColumnDropTarget({ colCount, fromCol, gapIndex: gap }));
    }
    expect(result.get(0)).toBe(0);
    expect(result.get(1)).toBeNull();
    expect(result.get(2)).toBeNull();
    expect(result.get(3)).toBe(2);
    expect(result.get(4)).toBe(3);

    expect(resolveColumnDropTarget({ colCount: 3, fromCol: 0, gapIndex: -10 })).toBeNull();
    expect(resolveColumnDropTarget({ colCount: 3, fromCol: 0, gapIndex: 99 })).toBe(2);
    expect(resolveColumnDropTarget({ colCount: 1, fromCol: 0, gapIndex: 1 })).toBeNull();
    expect(resolveColumnDropTarget({ colCount: 3, fromCol: 3, gapIndex: 2 })).toBeNull();
    expect(resolveColumnDropTarget({ colCount: Number.POSITIVE_INFINITY, fromCol: 0, gapIndex: 1 })).toBeNull();
  });
});

describe("moveRowTransaction", () => {
  it("moves a data row down and up while keeping the header fixed", () => {
    const doc = buildDoc();
    const tablePos = tablesIn(doc)[0].pos;

    let state = stateWithSelection(doc, "r:1:1", 1);
    let applied = apply(state, moveRowTransaction(state, tablePos, 1, 2));
    let table = tablesIn(applied.doc)[0].node;
    expect(tableRowCount(table)).toBe(3);
    expect(rowTexts(table, 0)).toEqual(["H:0:0", "H:0:1", "H:0:2"]);
    expect(rowTexts(table, 1)).toEqual(["r:2:0", "r:2:1", "r:2:2"]);
    expect(rowTexts(table, 2)).toEqual(["r:1:0", "r:1:1", "r:1:2"]);
    expectTableTypes(table);
    expect(doc.toJSON()).toEqual(buildDoc().toJSON());
    expect(tableContextAt(state.doc, state.selection.from)!.rowIndex).toBe(1);

    state = stateWithSelection(doc, "r:2:2", 1);
    applied = apply(state, moveRowTransaction(state, tablePos, 2, 1));
    table = tablesIn(applied.doc)[0].node;
    expect(rowTexts(table, 1)).toEqual(["r:2:0", "r:2:1", "r:2:2"]);
    expect(rowTexts(table, 2)).toEqual(["r:1:0", "r:1:1", "r:1:2"]);
    expectTableTypes(table);
  });

  it("is a single replace step and returns null for header, bounds and same row", () => {
    const doc = buildDoc();
    const tablePos = tablesIn(doc)[0].pos;
    const state = stateWithSelection(doc, "r:1:0", 0);

    expect(moveRowTransaction(state, tablePos, 0, 1)).toBeNull();
    expect(moveRowTransaction(state, tablePos, 1, 0)).toBeNull();
    expect(moveRowTransaction(state, tablePos, 1, 1)).toBeNull();
    expect(moveRowTransaction(state, tablePos, -1, 1)).toBeNull();
    expect(moveRowTransaction(state, tablePos, 1, 3)).toBeNull();
    expect(moveRowTransaction(state, tablePos, 1.5, 2)).toBeNull();
    expect(moveRowTransaction(state, tablePos + 1, 1, 2)).toBeNull();
    expect(moveRowTransaction(state, -1, 1, 2)).toBeNull();

    const tr = moveRowTransaction(state, tablePos, 1, 2);
    expect(tr).not.toBeNull();
    expect(tr!.steps.length).toBe(1);
    expect(tr!.docChanged).toBe(true);
    expect(state.doc.toJSON()).toEqual(buildDoc().toJSON());

    const singleRow = buildDoc(makeTable({ rows: 1, cols: 3 }));
    const singleState = stateWithSelection(singleRow, "H:0:1", 0);
    expect(moveRowTransaction(singleState, 0, 0, 1)).toBeNull();
    expect(moveRowTransaction(singleState, 0, 1, 2)).toBeNull();
  });

  it("maps a drop at gap 0 for row 2 through resolveRowDropTarget to row 1", () => {
    const doc = buildDoc();
    const tablePos = tablesIn(doc)[0].pos;
    const target = resolveRowDropTarget({ rowCount: 3, fromRow: 2, gapIndex: 0 });
    expect(target).toBe(1);
    const state = stateWithSelection(doc, "r:2:0", 0);
    const applied = apply(state, moveRowTransaction(state, tablePos, 2, target!));
    const table = tablesIn(applied.doc)[0].node;
    expect(rowTexts(table, 1)).toEqual(["r:2:0", "r:2:1", "r:2:2"]);
    expect(rowTexts(table, 2)).toEqual(["r:1:0", "r:1:1", "r:1:2"]);
    expectTableTypes(table);
  });

  it("preserves the header cell type, alignment and column widths", () => {
    const table = makeTable({ rows: 3, cols: 2, aligns: ["right", "center"], widths: [80, 120] });
    const doc = buildDoc(table);
    const state = stateWithSelection(doc, "r:1:0", 0);
    const applied = apply(state, moveRowTransaction(state, 0, 1, 2));
    const moved = tablesIn(applied.doc)[0].node;
    expectTableTypes(moved);
    expect(rowAligns(moved, 0)).toEqual(["right", "center"]);
    expect(rowWidths(moved, 0)).toEqual([80, 120]);
    for (let r = 1; r < 3; r++) {
      expect(rowAligns(moved, r)).toEqual(["right", "center"]);
      expect(rowWidths(moved, r)).toEqual([80, 120]);
    }
  });

  it("keeps multi-paragraph text, lists, images, marks and all attrs intact", () => {
    const richCell = cell("", {
      attrs: { textAlign: "center", colwidth: [140], colspan: 1, rowspan: 1 },
      content: [
        schema.node("paragraph", null, [
          schema.text("alpha", [schema.marks.bold.create()]),
          schema.node("image", { src: "https://example.com/a.png", alt: "A" }),
        ]),
        paragraph("second paragraph", [schema.marks.bold.create()]),
        schema.node("bulletList", null, [
          schema.node("listItem", null, [paragraph("item one")]),
        ]),
      ],
    });
    const before = row(
      cell("A", { attrs: { textAlign: "center", colwidth: [90] } }),
      richCell,
      cell("C"),
    );
    const other = row(cell("D"), cell("E"), cell("F"));
    const table = tableOf([
      row(cell("H1", { header: true }), cell("H2", { header: true }), cell("H3", { header: true })),
      before,
      other,
    ]);
    const doc = buildDoc(table);
    const state = stateWithSelection(doc, "D", 0);
    const applied = apply(state, moveRowTransaction(state, 0, 1, 2));
    const moved = tablesIn(applied.doc)[0].node;
    expect(moved.child(2).toJSON()).toEqual(before.toJSON());
    expect(moved.child(1).toJSON()).toEqual(other.toJSON());
    expect(moved.child(0).toJSON()).toEqual(table.child(0).toJSON());
  });

  it("places the cursor on the moved cell at the same offset, and falls back to column 0", () => {
    const table = tableOf([
      row(cell("H1", { header: true }), cell("H2", { header: true }), cell("H3", { header: true })),
      row(cell("alpha"), cell("beta"), cell("gamma")),
      row(cell("delta"), cell("epsilon"), cell("zeta")),
    ]);
    const doc = buildDoc(table);

    let state = stateWithSelection(doc, "beta", 3);
    let applied = apply(state, moveRowTransaction(state, 0, 1, 2));
    expectCursorInCell(applied, 2, 1, 3);
    expect(applied.selection.$from.parent.textContent).toBe("beta");

    state = stateWithSelection(doc, "H2", 2);
    applied = apply(state, moveRowTransaction(state, 0, 1, 2));
    expectCursorInCell(applied, 2, 0, 0);

    state = stateWithSelection(doc, "epsilon", 2);
    applied = apply(state, moveRowTransaction(state, 0, 1, 2));
    expectCursorInCell(applied, 2, 0, 0);

    state = stateWithSelection(doc, "beta", "beta".length);
    applied = apply(state, moveRowTransaction(state, 0, 1, 2));
    expectCursorInCell(applied, 2, 1, "beta".length);
  });

  it("accepts a CellSelection as input and still produces a TextSelection", () => {
    const doc = buildDoc();
    const tablePos = tablesIn(doc)[0].pos;
    const selection = CellSelection.create(doc, tablePos + 2);
    const state = EditorState.create({ schema, doc, selection });
    const applied = apply(state, moveRowTransaction(state, tablePos, 1, 2));
    expect(applied.selection).toBeInstanceOf(TextSelection);
    expectCursorInCell(applied, 2, 0, 0);
  });

  it("round-trips the reordered table through GFM helpers", () => {
    const doc = buildDoc(makeTable({ rows: 3, cols: 3 }));
    const state = stateWithSelection(doc, "r:1:0", 0);
    const applied = apply(state, moveRowTransaction(state, 0, 1, 2));
    const md = tiptapJsonToMarkdown(applied.doc.toJSON());
    expect(md).toContain("| H:0:0 | H:0:1 | H:0:2 |");
    expect(md.indexOf("| r:2:0 | r:2:1 | r:2:2 |")).toBeLessThan(
      md.indexOf("| r:1:0 | r:1:1 | r:1:2 |"),
    );
    const html = markdownToHtml(md);
    expect(html).toContain("r:2:0");
    expect(html).toContain("r:1:0");
    expect(html.indexOf("r:2:0")).toBeLessThan(html.indexOf("r:1:0"));
  });
});

describe("moveColumnTransaction", () => {
  it("moves whole columns with alignment, widths and cell contents", () => {
    const table = makeTable({
      rows: 3,
      cols: 3,
      aligns: [null, "center", "right"],
      widths: [80, 120, 160],
    });
    const doc = buildDoc(table);
    const state = stateWithSelection(doc, "r:1:0", 0);
    const applied = apply(state, moveColumnTransaction(state, 0, 0, 2));
    const moved = tablesIn(applied.doc)[0].node;

    for (let r = 0; r < 3; r++) {
      expect(rowAligns(moved, r)).toEqual(["center", "right", null]);
      expect(rowWidths(moved, r)).toEqual([120, 160, 80]);
      const expectedTexts =
        r === 0
          ? ["H:0:1", "H:0:2", "H:0:0"]
          : [`r:${r}:1`, `r:${r}:2`, `r:${r}:0`];
      expect(rowTexts(moved, r)).toEqual(expectedTexts);
    }
    expectTableTypes(moved);
    expect(moved.child(0).child(2).attrs.textAlign).toBeNull();
    expect(moved.child(1).child(2).attrs.textAlign).toBeNull();

    const md = tiptapJsonToMarkdown(applied.doc.toJSON());
    expect(md).toContain("| :---: | ---: | --- |");
  });

  it("moves columns left and keeps dirty per-cell alignment with its cell", () => {
    const table = tableOf([
      row(
        cell("H1", { header: true, attrs: { textAlign: "center" } }),
        cell("H2", { header: true, attrs: { textAlign: "right" } }),
        cell("H3", { header: true }),
      ),
      row(
        cell("a", { attrs: { textAlign: "right" } }),
        cell("b", { attrs: { textAlign: "center" } }),
        cell("c"),
      ),
      row(cell("d"), cell("e"), cell("f")),
    ]);
    const doc = buildDoc(table);
    const state = stateWithSelection(doc, "a", 0);
    const applied = apply(state, moveColumnTransaction(state, 0, 2, 0));
    const moved = tablesIn(applied.doc)[0].node;

    expect(rowTexts(moved, 0)).toEqual(["H3", "H1", "H2"]);
    expect(rowAligns(moved, 0)).toEqual([null, "center", "right"]);
    expect(rowTexts(moved, 1)).toEqual(["c", "a", "b"]);
    expect(rowAligns(moved, 1)).toEqual([null, "right", "center"]);
    expect(rowTexts(moved, 2)).toEqual(["f", "d", "e"]);
    expect(rowAligns(moved, 2)).toEqual([null, null, null]);
  });

  it("rejects no-op, single-column and out-of-range column requests", () => {
    const doc = buildDoc();
    const tablePos = tablesIn(doc)[0].pos;
    const state = stateWithSelection(doc, "r:1:1", 0);
    expect(moveColumnTransaction(state, tablePos, 0, 0)).toBeNull();
    expect(moveColumnTransaction(state, tablePos, 1, 1)).toBeNull();
    expect(moveColumnTransaction(state, tablePos, -1, 1)).toBeNull();
    expect(moveColumnTransaction(state, tablePos, 0, 3)).toBeNull();
    expect(moveColumnTransaction(state, tablePos, 3, 0)).toBeNull();
    expect(moveColumnTransaction(state, tablePos, 0.5, 1)).toBeNull();
    expect(moveColumnTransaction(state, tablePos + 2, 0, 1)).toBeNull();

    const singleCol = buildDoc(makeTable({ rows: 3, cols: 1 }));
    const singleState = stateWithSelection(singleCol, "r:1:0", 0);
    expect(moveColumnTransaction(singleState, 0, 0, 1)).toBeNull();
    expect(moveColumnTransaction(singleState, 0, 0, 0)).toBeNull();

    const tr = moveColumnTransaction(state, tablePos, 0, 2);
    expect(tr).not.toBeNull();
    expect(tr!.steps.length).toBe(1);
  });

  it("keeps the cursor in the moved cell with its row and text offset", () => {
    const table = tableOf([
      row(cell("H1", { header: true }), cell("H2", { header: true }), cell("H3", { header: true })),
      row(cell("alpha"), cell("beta"), cell("gamma")),
      row(cell("delta"), cell("epsilon"), cell("zeta")),
    ]);
    const doc = buildDoc(table);
    const state = stateWithSelection(doc, "beta", 3);
    const applied = apply(state, moveColumnTransaction(state, 0, 1, 2));
    expectCursorInCell(applied, 1, 2, 3);
    expect(applied.selection.$from.parent.textContent).toBe("beta");
    expect(rowTexts(tablesIn(applied.doc)[0].node, 1)).toEqual(["alpha", "gamma", "beta"]);
  });
});

describe("insertRowBelowTransaction", () => {
  it("inserts a blank data row below the header, in the middle and at the end", () => {
    const baseTable = makeTable({ rows: 3, cols: 3 });
    const doc = buildDoc(baseTable);
    const tablePos = tablesIn(doc)[0].pos;

    for (const [rowIndex, expectedAt] of [
      [0, 1],
      [1, 2],
      [2, 3],
    ] as const) {
      const state = stateWithSelection(doc, "r:1:1", 0);
      const applied = apply(state, insertRowBelowTransaction(state, tablePos, rowIndex));
      const table = tablesIn(applied.doc)[0].node;
      expect(tableRowCount(table)).toBe(4);
      expect(cellTypes(table, expectedAt)).toEqual(["tableCell", "tableCell", "tableCell"]);
      for (let c = 0; c < 3; c++) {
        const newCell = table.child(expectedAt).child(c);
        expect(newCell.childCount).toBe(1);
        expect(newCell.child(0).type.name).toBe("paragraph");
        expect(newCell.child(0).content.size).toBe(0);
        expect(newCell.attrs.textAlign).toBeNull();
        expect(newCell.attrs.colwidth).toBeNull();
        expect(newCell.attrs.colspan).toBe(1);
        expect(newCell.attrs.rowspan).toBe(1);
      }
      expectTableTypes(table);
      expect(table.child(0).toJSON()).toEqual(baseTable.child(0).toJSON());
      for (let r = 0; r < 3; r++) {
        const targetRow = r < expectedAt ? r : r + 1;
        expect(table.child(targetRow).toJSON()).toEqual(baseTable.child(r).toJSON());
      }
      expectCursorInCell(applied, expectedAt, 0, 0);
      expect(applied.selection.from).not.toBe(state.selection.from);
    }
  });

  it("works for a one-row table and for a table without headers", () => {
    const oneRow = buildDoc(makeTable({ rows: 1, cols: 2 }));
    const oneState = stateWithSelection(oneRow, "H:0:0", 0);
    const applied = apply(oneState, insertRowBelowTransaction(oneState, 0, 0));
    const table = tablesIn(applied.doc)[0].node;
    expect(tableRowCount(table)).toBe(2);
    expect(rowTexts(table, 0)).toEqual(["H:0:0", "H:0:1"]);
    expect(cellTypes(table, 1)).toEqual(["tableCell", "tableCell"]);
    expectCursorInCell(applied, 1, 0, 0);

    const noHeader = buildDoc(makeTable({ rows: 2, cols: 2, header: false }));
    const state = stateWithSelection(noHeader, "r:0:0", 0);
    const applied2 = apply(state, insertRowBelowTransaction(state, 0, 1));
    const table2 = tablesIn(applied2.doc)[0].node;
    expect(tableRowCount(table2)).toBe(3);
    expect(cellTypes(table2, 2)).toEqual(["tableCell", "tableCell"]);
    expectCursorInCell(applied2, 2, 0, 0);
  });

  it("targets the correct table in a multi-table document and validates inputs", () => {
    const first = makeTable({ rows: 2, cols: 2, prefix: "first-" });
    const second = makeTable({ rows: 2, cols: 2, prefix: "sec-" });
    const doc = schema.node("doc", null, [paragraph("before"), first, paragraph("middle"), second]);
    const secondPos = tablesIn(doc)[1].pos;
    const state = stateWithSelection(doc, "sec-r1c1", 0);
    const applied = apply(state, insertRowBelowTransaction(state, secondPos, 0));
    const tables = tablesIn(applied.doc);
    expect(tableRowCount(tables[0].node)).toBe(2);
    expect(tableRowCount(tables[1].node)).toBe(3);
    expect(rowTexts(tables[1].node, 1)).toEqual(["", ""]);
    expect(rowTexts(tables[1].node, 2)).toEqual(["sec-r1c0", "sec-r1c1"]);
    expectCursorInCell(applied, 1, 0, 0);

    expect(insertRowBelowTransaction(state, secondPos, -1)).toBeNull();
    expect(insertRowBelowTransaction(state, secondPos, 2)).toBeNull();
    expect(insertRowBelowTransaction(state, secondPos, 1.2)).toBeNull();
    expect(insertRowBelowTransaction(state, secondPos + 1, 0)).toBeNull();
  });
});

describe("insertColumnRightTransaction", () => {
  it("inserts a column at the start, middle and end while preserving existing columns", () => {
    const baseTable = makeTable({
      rows: 3,
      cols: 3,
      aligns: [null, "center", "right"],
      widths: [80, 120, 160],
    });
    const doc = buildDoc(baseTable);
    const tablePos = tablesIn(doc)[0].pos;

    for (const [colIndex, expectedAt] of [
      [0, 1],
      [1, 2],
      [2, 3],
    ] as const) {
      const state = stateWithSelection(doc, "r:1:1", 0);
      const applied = apply(state, insertColumnRightTransaction(state, tablePos, colIndex));
      const table = tablesIn(applied.doc)[0].node;
      expect(tableColCount(table)).toBe(4);
      for (let r = 0; r < 3; r++) {
        expect(table.child(r).childCount).toBe(4);
        const newCell = table.child(r).child(expectedAt);
        expect(newCell.type.name).toBe(r === 0 ? "tableHeader" : "tableCell");
        expect(newCell.childCount).toBe(1);
        expect(newCell.child(0).type.name).toBe("paragraph");
        expect(newCell.child(0).content.size).toBe(0);
        expect(newCell.attrs.textAlign).toBeNull();
        expect(newCell.attrs.colwidth).toBeNull();
        expect(newCell.attrs.colspan).toBe(1);
        expect(newCell.attrs.rowspan).toBe(1);
      }
      for (let r = 0; r < 3; r++) {
        const original = baseTable.child(r);
        for (let c = 0; c < 3; c++) {
          const moved = table.child(r).child(c < expectedAt ? c : c + 1);
          expect(moved.toJSON()).toEqual(original.child(c).toJSON());
        }
      }
      expectCursorInCell(applied, 0, expectedAt, 0);

      const md = tiptapJsonToMarkdown(applied.doc.toJSON());
      const lines = md.split("\n");
      const headerLine = lines.find((line) => line.includes("H:0:0")) ?? "";
      const separator = lines.find((line) => line.includes(":---:")) ?? "";
      expect(headerLine.split("|").slice(1, -1).length).toBe(4);
      expect(separator.split("|").slice(1, -1).length).toBe(4);
    }
  });

  it("keeps the new header cell type in line with the row's left neighbour", () => {
    const noHeader = makeTable({ rows: 2, cols: 2, header: false });
    const doc = buildDoc(noHeader);
    const state = stateWithSelection(doc, "r:1:0", 0);
    const applied = apply(state, insertColumnRightTransaction(state, 0, 0));
    const table = tablesIn(applied.doc)[0].node;
    expect(cellTypes(table, 0)).toEqual(["tableCell", "tableCell", "tableCell"]);
    expect(cellTypes(table, 1)).toEqual(["tableCell", "tableCell", "tableCell"]);
    expectCursorInCell(applied, 0, 1, 0);
  });

  it("validates indices and targets the right table in a multi-table document", () => {
    const first = makeTable({ rows: 2, cols: 2, prefix: "first-" });
    const second = makeTable({ rows: 2, cols: 2, prefix: "sec-" });
    const doc = schema.node("doc", null, [first, paragraph("between"), second]);
    const secondPos = tablesIn(doc)[1].pos;
    const state = stateWithSelection(doc, "sec-r1c0", 0);

    const applied = apply(state, insertColumnRightTransaction(state, secondPos, 1));
    const tables = tablesIn(applied.doc);
    expect(tableColCount(tables[0].node)).toBe(2);
    expect(tableColCount(tables[1].node)).toBe(3);
    expect(rowTexts(tables[1].node, 0)).toEqual(["sec-r0c0", "sec-r0c1", ""]);
    expectCursorInCell(applied, 0, 2, 0);

    expect(insertColumnRightTransaction(state, secondPos, -1)).toBeNull();
    expect(insertColumnRightTransaction(state, secondPos, 2)).toBeNull();
    expect(insertColumnRightTransaction(state, secondPos, 0.5)).toBeNull();
    expect(insertColumnRightTransaction(state, -1, 0)).toBeNull();
  });
});

describe("moveTableSelectionTransaction", () => {
  it("moves rows up/down and columns left/right and preserves text offsets", () => {
    const doc = buildDoc();
    let state = stateWithSelection(doc, "r:2:1", 3);
    let applied = apply(state, moveTableSelectionTransaction(state, "up"));
    let table = tablesIn(applied.doc)[0].node;
    expect(rowTexts(table, 1)).toEqual(["r:2:0", "r:2:1", "r:2:2"]);
    expectCursorInCell(applied, 1, 1, 3);

    state = stateWithSelection(doc, "r:1:1", 2);
    applied = apply(state, moveTableSelectionTransaction(state, "down"));
    table = tablesIn(applied.doc)[0].node;
    expect(rowTexts(table, 2)).toEqual(["r:1:0", "r:1:1", "r:1:2"]);
    expectCursorInCell(applied, 2, 1, 2);

    state = stateWithSelection(doc, "r:1:2", 2);
    applied = apply(state, moveTableSelectionTransaction(state, "left"));
    table = tablesIn(applied.doc)[0].node;
    expect(rowTexts(table, 1)).toEqual(["r:1:0", "r:1:2", "r:1:1"]);
    expectCursorInCell(applied, 1, 1, 2);

    state = stateWithSelection(doc, "r:1:0", 2);
    applied = apply(state, moveTableSelectionTransaction(state, "right"));
    table = tablesIn(applied.doc)[0].node;
    expect(rowTexts(table, 1)).toEqual(["r:1:1", "r:1:0", "r:1:2"]);
    expectCursorInCell(applied, 1, 1, 2);
  });

  it("returns null at every boundary and for header row moves up", () => {
    const doc = buildDoc();
    const at = (label: string) => stateWithSelection(doc, label, 0);

    expect(moveTableSelectionTransaction(at("H:0:1"), "up")).toBeNull();
    expect(moveTableSelectionTransaction(at("r:1:1"), "up")).toBeNull();
    expect(moveTableSelectionTransaction(at("r:1:1"), "down")).not.toBeNull();
    expect(moveTableSelectionTransaction(at("r:2:1"), "down")).toBeNull();
    expect(moveTableSelectionTransaction(at("r:1:0"), "left")).toBeNull();
    expect(moveTableSelectionTransaction(at("r:1:1"), "left")).not.toBeNull();
    expect(moveTableSelectionTransaction(at("r:1:2"), "right")).toBeNull();
    expect(moveTableSelectionTransaction(at("r:1:1"), "right")).not.toBeNull();
  });

  it("returns null for CellSelection, non-table positions and merged tables", () => {
    const doc = buildDoc();
    const tablePos = tablesIn(doc)[0].pos;
    const cellSel = CellSelection.create(doc, tablePos + 2);
    const cellState = EditorState.create({ schema, doc, selection: cellSel });
    expect(moveTableSelectionTransaction(cellState, "down")).toBeNull();
    expect(moveTableSelectionTransaction(cellState, "right")).toBeNull();

    const docWithParagraph = schema.node("doc", null, [
      paragraph("outside text"),
      makeTable({ rows: 2, cols: 2 }),
    ]);
    const outside = stateWithSelection(docWithParagraph, "outside text", 2);
    expect(moveTableSelectionTransaction(outside, "up")).toBeNull();
    expect(moveTableSelectionTransaction(outside, "left")).toBeNull();

    const merged = schema.node("doc", null, [
      schema.node("table", null, [row(cell("a", { attrs: { colspan: 2 } }))]),
    ]);
    const mergedState = stateWithSelection(merged, "a", 0);
    expect(moveTableSelectionTransaction(mergedState, "left")).toBeNull();

    const state = stateWithSelection(doc, "r:1:1", 0);
    const before = state.doc.toJSON();
    const selectionBefore = state.selection.from;
    moveTableSelectionTransaction(state, "down");
    expect(state.doc.toJSON()).toEqual(before);
    expect(state.selection.from).toBe(selectionBefore);
  });

  it("handles multiple tables independently", () => {
    const first = makeTable({ rows: 3, cols: 2, prefix: "A:" });
    const second = makeTable({ rows: 3, cols: 2, prefix: "B:" });
    const doc = schema.node("doc", null, [first, paragraph("mid"), second]);
    const state = stateWithSelection(doc, "B:r2c0", 1);
    const applied = apply(state, moveTableSelectionTransaction(state, "up"));
    const tables = tablesIn(applied.doc);
    expect(rowTexts(tables[0].node, 1)).toEqual(["A:r1c0", "A:r1c1"]);
    expect(rowTexts(tables[1].node, 1)).toEqual(["B:r2c0", "B:r2c1"]);
    expectCursorInCell(applied, 1, 0, 1);
  });
});

describe("isEditableTableCellTarget", () => {
  it("is true when closest() matches the editable cell selector", () => {
    let seen = "";
    const target = {
      closest(selector: string) {
        seen = selector;
        return {} as Element;
      },
    };
    expect(isEditableTableCellTarget(target)).toBe(true);
    expect(seen).toBe('[contenteditable="true"] td, [contenteditable="true"] th');

    const editableTd = { tagName: "TD" };
    const editableParent = {
      closest(selector: string) {
        return selector === '[contenteditable="true"] td, [contenteditable="true"] th'
          ? editableTd
          : null;
      },
    };
    const readOnlyParent = {
      closest() {
        return null;
      },
    };
    expect(isEditableTableCellTarget(editableParent)).toBe(true);
    expect(isEditableTableCellTarget(readOnlyParent)).toBe(false);
  });

  it("resolves a contenteditable editor root whose live selection is in a cell", () => {
    const cell = {
      closest(selector: string) {
        return selector === "td, th" ? cell : null;
      },
    };
    const paragraph = {
      closest(selector: string) {
        return selector === "td, th" ? cell : null;
      },
    };
    const anchorText = { nodeType: 3, parentElement: paragraph };
    const makeRoot = (anchorNode: unknown) => {
      const root = {
        closest(selector: string) {
          return selector === '[contenteditable="true"]' ? root : null;
        },
        querySelector(selector: string) {
          return selector === "table" ? {} : null;
        },
        ownerDocument: {
          getSelection: () => ({ anchorNode }),
        },
        contains(node: unknown) {
          return node === cell || node === paragraph || node === root;
        },
      };
      return root;
    };
    expect(isEditableTableCellTarget(makeRoot(anchorText))).toBe(true);
    expect(isEditableTableCellTarget(makeRoot({ nodeType: 3, parentElement: { closest: () => null } }))).toBe(false);
    expect(isEditableTableCellTarget(makeRoot(null))).toBe(false);
    const noTable = makeRoot(anchorText);
    noTable.querySelector = () => null;
    expect(isEditableTableCellTarget(noTable)).toBe(false);
  });

  it("is false for non-cell targets, missing closest() and throwing closest()", () => {
    expect(isEditableTableCellTarget(null)).toBe(false);
    expect(isEditableTableCellTarget(undefined)).toBe(false);
    expect(isEditableTableCellTarget("td")).toBe(false);
    expect(isEditableTableCellTarget(42)).toBe(false);
    expect(isEditableTableCellTarget({})).toBe(false);
    expect(isEditableTableCellTarget({ closest: "nope" })).toBe(false);
    expect(isEditableTableCellTarget({ closest: () => null })).toBe(false);
    expect(
      isEditableTableCellTarget({
        closest() {
          throw new Error("boom");
        },
      }),
    ).toBe(false);
  });
});
