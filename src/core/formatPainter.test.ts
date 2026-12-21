import { describe, expect, it } from "vitest";
import { getSchema } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import TaskList from "@tiptap/extension-task-list";
import TaskItem from "@tiptap/extension-task-item";
import Highlight from "@tiptap/extension-highlight";
import Link from "@tiptap/extension-link";
import Table from "@tiptap/extension-table";
import TableRow from "@tiptap/extension-table-row";
import TableHeader from "@tiptap/extension-table-header";
import TableCell from "@tiptap/extension-table-cell";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { history, undo, undoDepth } from "@tiptap/pm/history";
import { DOMParser as PMDOMParser, type Mark, type Node as PMNode } from "@tiptap/pm/model";
import { NotevaListItem } from "../editors/extensions/NotevaListItem";
import { markdownToHtml, tiptapJsonToMarkdown } from "./markdownCodec";
import {
  applyPaintPlan,
  formatShortcutAction,
  isCodeBlockRange,
  paintFormat,
  pickFormat,
  type FormatSnapshot,
} from "./formatPainter";

const schema = getSchema([
  StarterKit.configure({ listItem: false }),
  NotevaListItem,
  TaskList,
  TaskItem.configure({ nested: true }),
  Highlight,
  Link.configure({ openOnClick: false, autolink: true }),
  Table.configure({ resizable: true }),
  TableRow,
  TableHeader,
  TableCell,
]);

const bold = () => schema.marks.bold.create();
const italic = () => schema.marks.italic.create();
const strike = () => schema.marks.strike.create();
const highlight = () => schema.marks.highlight.create();
const code = () => schema.marks.code.create();
const link = (href = "https://example.com") =>
  schema.marks.link.create({ href });

function t(text: string, ...marks: Mark[]): PMNode {
  return schema.text(text, marks);
}

function p(...content: PMNode[]): PMNode {
  return schema.nodes.paragraph.create(null, content);
}

function h(level: number, ...content: PMNode[]): PMNode {
  return schema.nodes.heading.create({ level }, content);
}

function docOf(...blocks: PMNode[]): PMNode {
  return schema.node("doc", null, blocks);
}

interface BlockHit {
  pos: number;
  from: number;
  to: number;
  node: PMNode;
}

/** Locate the first textblock whose text contains `needle`. */
function block(doc: PMNode, needle: string): BlockHit {
  let found: BlockHit | null = null;
  doc.descendants((node, pos) => {
    if (found) return false;
    if (node.isTextblock && node.textContent.includes(needle)) {
      found = {
        pos,
        from: pos + 1,
        to: pos + 1 + node.content.size,
        node,
      };
      return false;
    }
    return true;
  });
  if (!found) throw new Error(`textblock not found: ${needle}`);
  return found;
}

function textRange(doc: PMNode, needle: string): { from: number; to: number } {
  let hit: { from: number; to: number } | null = null;
  doc.descendants((node, pos) => {
    if (hit) return false;
    if (node.isText && node.text?.includes(needle)) {
      const offset = node.text.indexOf(needle);
      hit = { from: pos + offset, to: pos + offset + needle.length };
      return false;
    }
    return true;
  });
  if (!hit) throw new Error(`text not found: ${needle}`);
  return hit;
}

function docFromMarkdown(markdown: string): PMNode {
  const html = markdownToHtml(markdown);
  const dom = new window.DOMParser().parseFromString(
    `<body>${html}</body>`,
    "text/html",
  );
  return PMDOMParser.fromSchema(schema).parse(dom.body);
}

function marksOfText(doc: PMNode, needle: string): string[] {
  let names: string[] = [];
  let done = false;
  doc.descendants((node) => {
    if (done) return false;
    if (node.isText && node.text?.includes(needle)) {
      names = node.marks.map((mark) => mark.type.name).sort();
      done = true;
      return false;
    }
    return true;
  });
  return names;
}

function applyToDoc(
  doc: PMNode,
  from: number,
  to: number,
  snapshot: FormatSnapshot,
): PMNode {
  const plan = paintFormat(doc, from, to, snapshot);
  expect(plan).not.toBeNull();
  const state = EditorState.create({
    doc,
    selection: TextSelection.create(doc, from, to),
  });
  const tr = state.tr;
  applyPaintPlan(tr, plan!, state.schema);
  return state.apply(tr).doc;
}

describe("pickFormat — inline marks", () => {
  it("takes the supported marks at the selection start, in canonical order", () => {
    const doc = docOf(
      p(
        t("plain "),
        t("bold", bold()),
        t(" "),
        t("both", italic(), strike()),
      ),
    );
    const first = block(doc, "bold");
    const both = block(doc, "both");
    const boldFrom = first.from + first.node.textContent.indexOf("bold");
    const bothFrom = both.from + both.node.textContent.indexOf("both");
    // Starts on the bold word.
    expect(pickFormat(doc, boldFrom, both.to).marks).toEqual(["bold"]);
    // Starts inside the italic+strike word.
    expect(pickFormat(doc, bothFrom + 1, both.to).marks).toEqual([
      "italic",
      "strike",
    ]);
    // Starts on plain text: plain selection carries no inline marks.
    expect(pickFormat(doc, 1, both.to).marks).toEqual([]);
  });

  it("never carries link or inline code, and carries highlight", () => {
    const doc = docOf(
      p(
        t("docs", bold(), link()),
        t(" "),
        t("run()", code()),
        t(" "),
        t("mark", highlight()),
      ),
    );
    const docs = block(doc, "docs");
    expect(pickFormat(doc, docs.from, docs.from + 4).marks).toEqual(["bold"]);
    const run = block(doc, "run()");
    const runFrom = run.from + run.node.textContent.indexOf("run()");
    expect(pickFormat(doc, runFrom, runFrom + 5).marks).toEqual([]);
    const mark = block(doc, "mark");
    const markFrom = mark.from + mark.node.textContent.indexOf("mark");
    expect(pickFormat(doc, markFrom, markFrom + 4).marks).toEqual([
      "highlight",
    ]);
  });

  it("uses the caret marks for an empty selection", () => {
    const doc = docOf(p(t("hello ", bold()), t("world")));
    const hit = block(doc, "hello");
    const snapshot = pickFormat(doc, hit.from + 2, hit.from + 2);
    expect(snapshot.marks).toEqual(["bold"]);
    expect(snapshot.block).toEqual({ kind: "paragraph" });
  });
});

describe("pickFormat — block type", () => {
  it("carries paragraph/heading only when the whole block is covered", () => {
    const doc = docOf(p(t("alpha")), h(3, t("beta")));
    const alpha = block(doc, "alpha");
    const beta = block(doc, "beta");

    expect(pickFormat(doc, alpha.from, alpha.to).block).toEqual({
      kind: "paragraph",
    });
    expect(pickFormat(doc, alpha.from, alpha.to - 1).block).toBeNull();
    expect(pickFormat(doc, beta.from, beta.to).block).toEqual({
      kind: "heading",
      level: 3,
    });
    expect(pickFormat(doc, beta.from + 1, beta.to).block).toBeNull();
  });

  it("carries the block type for several whole same-type blocks only", () => {
    const doc = docOf(
      p(t("one")),
      p(t("two")),
      h(2, t("title")),
    );
    const one = block(doc, "one");
    const two = block(doc, "two");
    const title = block(doc, "title");

    expect(pickFormat(doc, one.from, two.to).block).toEqual({
      kind: "paragraph",
    });
    // Mixed paragraph + heading.
    expect(pickFormat(doc, one.from, title.to).block).toBeNull();
    // Whole paragraph followed by a partial paragraph.
    expect(pickFormat(doc, one.from, two.from + 1).block).toBeNull();
  });

  it("maps list items and blockquotes to their container type", () => {
    const bullet = docOf(
      schema.nodes.bulletList.create(null, [
        schema.nodes.listItem.create(null, [p(t("bullet item"))]),
      ]),
    );
    const ordered = docOf(
      schema.nodes.orderedList.create({ start: 1 }, [
        schema.nodes.listItem.create(null, [p(t("ordered item"))]),
      ]),
    );
    const task = docOf(
      schema.nodes.taskList.create(null, [
        schema.nodes.taskItem.create({ checked: false }, [p(t("task item"))]),
      ]),
    );
    const quote = docOf(
      schema.nodes.blockquote.create(null, [p(t("quoted"))]),
    );

    const b = block(bullet, "bullet item");
    expect(pickFormat(bullet, b.from, b.to).block).toEqual({
      kind: "bulletList",
    });
    const o = block(ordered, "ordered item");
    expect(pickFormat(ordered, o.from, o.to).block).toEqual({
      kind: "orderedList",
    });
    const tk = block(task, "task item");
    expect(pickFormat(task, tk.from, tk.to).block).toEqual({ kind: "taskList" });
    const q = block(quote, "quoted");
    expect(pickFormat(quote, q.from, q.to).block).toEqual({ kind: "blockquote" });
  });

  it("returns null for code blocks, table cells and non-text leaves", () => {
    const codeDoc = docOf(
      schema.nodes.codeBlock.create(null, [t("const x = 1")]),
    );
    const codeHit = block(codeDoc, "const");
    expect(pickFormat(codeDoc, codeHit.from, codeHit.to)).toEqual({
      marks: [],
      block: null,
    });

    const tableDoc = docOf(
      schema.nodes.table.create(null, [
        schema.nodes.tableRow.create(null, [
          schema.nodes.tableHeader.create(null, [p(t("head"))]),
          schema.nodes.tableCell.create(null, [p(t("cell"))]),
        ]),
      ]),
    );
    const cell = block(tableDoc, "cell");
    expect(pickFormat(tableDoc, cell.from, cell.to).block).toBeNull();

    const ruleDoc = docOf(
      p(t("before")),
      schema.nodes.horizontalRule.create(),
      p(t("after")),
    );
    const before = block(ruleDoc, "before");
    const after = block(ruleDoc, "after");
    expect(pickFormat(ruleDoc, before.from, after.to).block).toBeNull();
  });

  it("reads the block at the caret for an empty selection", () => {
    const doc = docOf(h(2, t("title")), p(t("body")));
    const title = block(doc, "title");
    expect(pickFormat(doc, title.from, title.from).block).toEqual({
      kind: "heading",
      level: 2,
    });
    const listDoc = docOf(
      schema.nodes.bulletList.create(null, [
        schema.nodes.listItem.create(null, [p(t("item"))]),
      ]),
    );
    const item = block(listDoc, "item");
    expect(pickFormat(listDoc, item.from, item.from).block).toEqual({
      kind: "bulletList",
    });
  });
});

describe("paintFormat — inline marks", () => {
  it("sets the copied marks and clears the other painter marks", () => {
    const doc = docOf(p(t("target text")));
    const hit = block(doc, "target");
    const result = applyToDoc(doc, hit.from, hit.to, {
      marks: ["bold", "italic"],
      block: null,
    });
    expect(marksOfText(result, "target text")).toEqual(["bold", "italic"]);
  });

  it("preserves the target's existing link and inline code", () => {
    const doc = docOf(
      p(
        t("see "),
        t("docs", link("https://example.com")),
        t(" "),
        t("run()", code()),
        t(" now"),
      ),
    );
    const hit = block(doc, "see");
    const result = applyToDoc(doc, hit.from, hit.to, {
      marks: ["bold"],
      block: null,
    });
    expect(marksOfText(result, "docs")).toEqual(["bold", "link"]);
    // Inline code excludes every other mark: it stays code and gains nothing.
    expect(marksOfText(result, "run()")).toEqual(["code"]);
    expect(marksOfText(result, "now")).toEqual(["bold"]);
  });

  it("clears painter marks without touching link or code", () => {
    const doc = docOf(
      p(
        t("plain", bold()),
        t(" "),
        t("linked", bold(), link("https://example.com")),
        t(" "),
        t("code", code()),
      ),
    );
    const hit = block(doc, "plain");
    const result = applyToDoc(doc, hit.from, hit.to, {
      marks: [],
      block: null,
    });
    expect(marksOfText(result, "plain")).toEqual([]);
    expect(marksOfText(result, "linked")).toEqual(["link"]);
    expect(marksOfText(result, "code")).toEqual(["code"]);
  });

  it("does not plan a transaction when the target already matches", () => {
    const doc = docOf(p(t("already", bold())));
    const hit = block(doc, "already");
    expect(
      paintFormat(doc, hit.from, hit.to, { marks: ["bold"], block: null }),
    ).toBeNull();

    const codeDoc = docOf(p(t("snippet", code())));
    const codeHit = block(codeDoc, "snippet");
    expect(
      paintFormat(codeDoc, codeHit.from, codeHit.to, {
        marks: ["bold"],
        block: null,
      }),
    ).toBeNull();
  });
});

describe("paintFormat — block types", () => {
  it("converts a fully selected paragraph to a heading and back", () => {
    const doc = docOf(p(t("body")));
    const hit = block(doc, "body");
    const heading = applyToDoc(doc, hit.from, hit.to, {
      marks: [],
      block: { kind: "heading", level: 2 },
    });
    expect(heading.child(0).type.name).toBe("heading");
    expect(heading.child(0).attrs.level).toBe(2);

    const back = applyToDoc(heading, hit.from, hit.to, {
      marks: [],
      block: { kind: "paragraph" },
    });
    expect(back.child(0).type.name).toBe("paragraph");
  });

  it("ignores block changes for a partial target selection", () => {
    const doc = docOf(p(t("partial")));
    const hit = block(doc, "partial");
    const snapshot: FormatSnapshot = {
      marks: ["bold"],
      block: { kind: "heading", level: 1 },
    };
    const plan = paintFormat(doc, hit.from, hit.from + 3, snapshot);
    expect(plan?.blocks).toEqual([]);
    const result = applyToDoc(doc, hit.from, hit.from + 3, snapshot);
    expect(result.child(0).type.name).toBe("paragraph");
    expect(marksOfText(result, "par")).toEqual(["bold"]);
    expect(marksOfText(result, "tial")).toEqual([]);
  });

  it("wraps a whole paragraph into bullet, ordered, task lists and blockquotes", () => {
    const doc = docOf(p(t("item")));
    const hit = block(doc, "item");
    const bullet = applyToDoc(doc, hit.from, hit.to, {
      marks: [],
      block: { kind: "bulletList" },
    });
    expect(bullet.child(0).type.name).toBe("bulletList");
    expect(bullet.child(0).child(0).type.name).toBe("listItem");
    expect(bullet.textContent).toBe("item");

    const ordered = applyToDoc(doc, hit.from, hit.to, {
      marks: [],
      block: { kind: "orderedList" },
    });
    expect(ordered.child(0).type.name).toBe("orderedList");
    expect(ordered.child(0).attrs.start).toBe(1);

    const task = applyToDoc(doc, hit.from, hit.to, {
      marks: [],
      block: { kind: "taskList" },
    });
    expect(task.child(0).type.name).toBe("taskList");
    expect(task.child(0).child(0).type.name).toBe("taskItem");
    expect(task.child(0).child(0).attrs.checked).toBe(false);

    const quote = applyToDoc(doc, hit.from, hit.to, {
      marks: [],
      block: { kind: "blockquote" },
    });
    expect(quote.child(0).type.name).toBe("blockquote");
    expect(quote.child(0).child(0).type.name).toBe("paragraph");
  });

  it("wraps adjacent whole paragraphs into a single list", () => {
    const doc = docOf(p(t("first")), p(t("second")));
    const first = block(doc, "first");
    const second = block(doc, "second");
    const snapshot: FormatSnapshot = {
      marks: [],
      block: { kind: "bulletList" },
    };
    const plan = paintFormat(doc, first.from, second.to, snapshot);
    expect(plan?.blocks).toHaveLength(1);
    const result = applyToDoc(doc, first.from, second.to, snapshot);
    expect(result.childCount).toBe(1);
    expect(result.child(0).type.name).toBe("bulletList");
    expect(result.child(0).childCount).toBe(2);
    expect(result.textContent).toBe("firstsecond");
  });

  it("leaves list items alone when a paragraph/heading block is painted", () => {
    const doc = docOf(
      schema.nodes.bulletList.create(null, [
        schema.nodes.listItem.create(null, [p(t("listed"))]),
      ]),
    );
    const hit = block(doc, "listed");
    expect(
      paintFormat(doc, hit.from, hit.to, {
        marks: [],
        block: { kind: "heading", level: 2 },
      }),
    ).toBeNull();
  });

  it("converts the block at the caret for an empty target selection", () => {
    const doc = docOf(p(t("body")));
    const hit = block(doc, "body");
    const plan = paintFormat(doc, hit.from + 1, hit.from + 1, {
      marks: [],
      block: { kind: "heading", level: 3 },
    });
    expect(plan?.blocks).toEqual([
      { action: "setTextblock", pos: hit.pos, target: { kind: "heading", level: 3 } },
    ]);
  });

  it("refuses to paint inside a code block", () => {
    const doc = docOf(schema.nodes.codeBlock.create(null, [t("let a = 1")]));
    const hit = block(doc, "let");
    expect(isCodeBlockRange(doc, hit.from, hit.to)).toBe(true);
    expect(
      paintFormat(doc, hit.from, hit.to, {
        marks: ["bold"],
        block: { kind: "paragraph" },
      }),
    ).toBeNull();
  });
});

describe("Markdown round-trip after painting", () => {
  it("serializes painted marks back to Markdown and reparses identically", () => {
    const doc = docFromMarkdown("**bold** source\n\nplain target\n");
    const source = textRange(doc, "bold");
    const snapshot = pickFormat(doc, source.from, source.to);
    expect(snapshot.marks).toEqual(["bold"]);
    expect(snapshot.block).toBeNull();

    const target = textRange(doc, "target");
    const painted = applyToDoc(doc, target.from, target.to, snapshot);
    const markdown = tiptapJsonToMarkdown(painted.toJSON());
    expect(markdown).toContain("**target**");
    expect(docFromMarkdown(markdown).toJSON()).toEqual(painted.toJSON());
  });
});

describe("single transaction / single undo step", () => {
  it("applies inline marks and block conversion in one undoable transaction", () => {
    const doc = docOf(p(t("plain text")));
    const hit = block(doc, "plain");
    const state = EditorState.create({
      doc,
      selection: TextSelection.create(doc, hit.from, hit.to),
      plugins: [history()],
    });
    const plan = paintFormat(state.doc, hit.from, hit.to, {
      marks: ["bold", "highlight"],
      block: { kind: "heading", level: 2 },
    });
    expect(plan).not.toBeNull();

    const tr = state.tr;
    applyPaintPlan(tr, plan!, state.schema);
    const applied = state.apply(tr);
    expect(applied.doc.child(0).type.name).toBe("heading");
    expect(applied.doc.child(0).attrs.level).toBe(2);
    expect(marksOfText(applied.doc, "plain text")).toEqual(["bold", "highlight"]);

    expect(undoDepth(applied)).toBe(1);
    let undone: EditorState | null = null;
    const ok = undo(applied, (tr) => {
      undone = applied.apply(tr);
    });
    expect(ok).toBe(true);
    expect(undone).not.toBeNull();
    expect(undone!.doc.eq(doc)).toBe(true);
  });
});

describe("formatShortcutAction", () => {
  const base = { key: "c", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false };

  it("matches Windows/Linux Ctrl+Alt+Shift+C/V", () => {
    expect(
      formatShortcutAction({ ...base, key: "C", ctrlKey: true, altKey: true, shiftKey: true }),
    ).toBe("copy");
    expect(
      formatShortcutAction({ ...base, key: "v", ctrlKey: true, altKey: true, shiftKey: true }),
    ).toBe("paste");
  });

  it("matches macOS ⌃⌘⇧C/V", () => {
    expect(
      formatShortcutAction({ ...base, key: "c", ctrlKey: true, metaKey: true, shiftKey: true }),
    ).toBe("copy");
    expect(
      formatShortcutAction({ ...base, key: "v", ctrlKey: true, metaKey: true, shiftKey: true }),
    ).toBe("paste");
  });

  it("never claims plain-text paste or ordinary copy/paste", () => {
    expect(
      formatShortcutAction({ ...base, key: "v", ctrlKey: true, shiftKey: true }),
    ).toBeNull();
    expect(
      formatShortcutAction({ ...base, key: "v", metaKey: true, shiftKey: true }),
    ).toBeNull();
    expect(
      formatShortcutAction({ ...base, key: "v", ctrlKey: true }),
    ).toBeNull();
    expect(
      formatShortcutAction({ ...base, key: "c", metaKey: true, altKey: true }),
    ).toBeNull();
    expect(
      formatShortcutAction({ ...base, key: "x", ctrlKey: true, altKey: true, shiftKey: true }),
    ).toBeNull();
  });
});
