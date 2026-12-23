// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { Editor, getSchema } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { TextSelection } from "@tiptap/pm/state";
import { blockHandleLeft } from "../markdown/helpers";
import type { Node as PMNode } from "@tiptap/pm/model";
import {
  HeadingFold,
  computeHeadingFold,
  getFoldedHeadingInfos,
  getHeadingFoldState,
  isHeadingFolded,
  resetHeadingFolds,
  toggleHeadingFold,
  unfoldHeadingFold,
  unfoldHeadingFoldsForRange,
  unfoldPositionsForRange,
} from "./HeadingFold";

const schema = getSchema([
  StarterKit.configure({
    heading: { levels: [1, 2, 3, 4, 5, 6] },
    blockquote: false,
    codeBlock: false,
    listItem: false,
    bulletList: false,
    orderedList: false,
    hardBreak: false,
  }),
]);

const editors: Editor[] = [];

function makeEditor(html: string): Editor {
  const element = document.createElement("div");
  document.body.appendChild(element);
  const editor = new Editor({
    element,
    extensions: [
      StarterKit.configure({
        heading: { levels: [1, 2, 3, 4, 5, 6] },
        blockquote: false,
        codeBlock: false,
        listItem: false,
        bulletList: false,
        orderedList: false,
        hardBreak: false,
      }),
      HeadingFold,
    ],
    content: html,
  });
  editors.push(editor);
  return editor;
}

afterEach(() => {
  for (const editor of editors.splice(0)) {
    const element = editor.options.element as HTMLElement;
    editor.destroy();
    element.remove();
  }
});

function topLevelPos(doc: PMNode, type: string, text: string): number {
  let offset = 0;
  let found = -1;
  for (let index = 0; index < doc.childCount; index += 1) {
    const node = doc.child(index);
    if (node.type.name === type && node.textContent === text) return offset;
    offset += node.nodeSize;
  }
  return found;
}

function headingPos(editor: Editor, text: string): number {
  return topLevelPos(editor.state.doc, "heading", text);
}

function hiddenTexts(editor: Editor): string[] {
  return Array.from(editor.view.dom.children)
    .filter(
      (child): child is HTMLElement =>
        child instanceof HTMLElement && child.classList.contains("md-fold-hidden"),
    )
    .map((child) => {
      const clone = child.cloneNode(true) as HTMLElement;
      clone.querySelectorAll(".fold-hint").forEach((hint) => hint.remove());
      return clone.textContent ?? "";
    });
}

function pressKey(
  editor: Editor,
  key: string,
  modifiers: {
    ctrlKey?: boolean;
    altKey?: boolean;
    metaKey?: boolean;
    shiftKey?: boolean;
  } = {},
): { handled: boolean; event: KeyboardEvent } {
  const event = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
    ...modifiers,
  });
  const handled = Boolean(
    editor.view.someProp("handleKeyDown", (handler) =>
      handler(editor.view, event),
    ),
  );
  return { handled, event };
}

describe("fold rail geometry", () => {
  it("keeps the fold arrow on-screen and preserves +/grip coordinates when unclamped", () => {
    // Wide panes: reserving one fold-button width puts the fold arrow left of
    // `+` while `+`/grip keep their old rail positions.
    expect(blockHandleLeft(400, false)).toBe(358);
    expect(blockHandleLeft(400, true)).toBe(337);
    expect(blockHandleLeft(400, true) + 21).toBe(blockHandleLeft(400, false));

    // Narrow panes: the clamped rail left is still on-screen for the arrow.
    expect(blockHandleLeft(40, false)).toBe(6);
    expect(blockHandleLeft(40, true)).toBe(6);
    expect(blockHandleLeft(69, true)).toBe(6);
    expect(blockHandleLeft(70, true)).toBe(7);
  });
});

describe("computeHeadingFold", () => {
  it("hides top-level blocks up to the next heading of equal or higher rank", () => {
    const doc = schema.nodeFromJSON({
      type: "doc",
      content: [
        { type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: "One" }] },
        { type: "paragraph", content: [{ type: "text", text: "a" }] },
        { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Two" }] },
        { type: "paragraph", content: [{ type: "text", text: "b" }] },
        { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Three" }] },
        { type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: "Four" }] },
      ],
    });
    const posOne = topLevelPos(doc, "heading", "One");
    const infoOne = computeHeadingFold(doc, posOne);
    expect(infoOne).not.toBeNull();
    expect(infoOne?.blockCount).toBe(4);
    expect(infoOne?.rangeStart).toBe(posOne + doc.child(0).nodeSize);

    const posTwo = topLevelPos(doc, "heading", "Two");
    const infoTwo = computeHeadingFold(doc, posTwo);
    expect(infoTwo?.blockCount).toBe(1);
    expect(infoTwo?.level).toBe(2);

    // Nothing after the last heading (and a heading followed only by an equal
    // or higher heading) is not foldable.
    const posLast = topLevelPos(doc, "heading", "Four");
    expect(computeHeadingFold(doc, posLast)).toBeNull();
    const posThree = topLevelPos(doc, "heading", "Three");
    expect(computeHeadingFold(doc, posThree)).toBeNull();
  });

  it("returns null for non-heading blocks and unknown positions", () => {
    const doc = schema.nodeFromJSON({
      type: "doc",
      content: [
        { type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: "H" }] },
        { type: "paragraph", content: [{ type: "text", text: "p" }] },
      ],
    });
    expect(computeHeadingFold(doc, 0)).not.toBeNull();
    expect(computeHeadingFold(doc, 1)).toBeNull();
    expect(computeHeadingFold(doc, 999)).toBeNull();
  });
});

describe("HeadingFold editor plugin", () => {
  it("folds blocks, adds a hint widget, and keeps the document/update untouched", () => {
    const editor = makeEditor(
      "<h1>One</h1><p>a</p><p>b</p><h2>Two</h2><p>c</p><h1>Three</h1><p>d</p>",
    );
    const before = editor.getJSON();
    const beforeMarkdown = editor.state.doc.textContent;
    let updates = 0;
    editor.on("update", () => {
      updates += 1;
    });

    const posOne = headingPos(editor, "One");
    toggleHeadingFold(editor.view, posOne);
    expect(isHeadingFolded(editor.state, posOne)).toBe(true);
    expect(hiddenTexts(editor)).toEqual(["a", "b", "Two", "c"]);
    expect(Array.from(editor.view.dom.children).map((el) => el.textContent)).toContain(
      "Three",
    );
    expect(editor.getJSON()).toEqual(before);
    expect(editor.state.doc.textContent).toBe(beforeMarkdown);
    expect(updates).toBe(0);

    const hint = editor.view.dom.querySelector(".fold-hint") as HTMLButtonElement;
    expect(hint).not.toBeNull();
    expect(hint.tagName).toBe("BUTTON");
    expect(hint.type).toBe("button");
    expect(hint.textContent).toBe("已折叠 4 块");
    expect(hint.contentEditable).toBe("false");
    expect(hint.getAttribute("aria-expanded")).toBe("false");

    hint.click();
    expect(isHeadingFolded(editor.state, posOne)).toBe(false);
    expect(hiddenTexts(editor)).toEqual([]);
    expect(editor.getJSON()).toEqual(before);
    expect(updates).toBe(0);
  });

  it("supports nested folds and preserves the inner fold when the outer unfolds", () => {
    const editor = makeEditor(
      "<h1>A</h1><p>x</p><h2>B</h2><p>y</p><h3>C</h3><p>z</p><h1>D</h1><p>w</p>",
    );
    const posA = headingPos(editor, "A");
    const posB = headingPos(editor, "B");
    toggleHeadingFold(editor.view, posB);
    toggleHeadingFold(editor.view, posA);
    expect(getHeadingFoldState(editor.state).folds).toEqual([posA, posB]);
    expect(hiddenTexts(editor)).toEqual(["x", "B", "y", "C", "z"]);

    unfoldHeadingFold(editor.view, posA);
    expect(getHeadingFoldState(editor.state).folds).toEqual([posB]);
    expect(hiddenTexts(editor)).toEqual(["y", "C", "z"]);
    expect(
      Array.from(editor.view.dom.children).some((el) =>
        (el.textContent ?? "").startsWith("B"),
      ),
    ).toBe(true);
  });

  it("auto-unfolds innermost containing folds when selection lands in hidden blocks", () => {
    const editor = makeEditor(
      "<h1>A</h1><p>x</p><h2>B</h2><h3>C</h3><p>z</p><h1>D</h1><p>w</p>",
    );
    const posA = headingPos(editor, "A");
    const posB = headingPos(editor, "B");
    toggleHeadingFold(editor.view, posB);
    toggleHeadingFold(editor.view, posA);
    const zPos = topLevelPos(editor.state.doc, "paragraph", "z") + 1;
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, zPos)),
    );
    // Selection was in both nested hidden ranges: both folds unfold so the
    // caret can never remain inside a hidden block.
    expect(getHeadingFoldState(editor.state).folds).toEqual([]);
    expect(hiddenTexts(editor)).toEqual([]);
    expect(editor.state.selection.from).toBe(zPos);

    // A single fold containing the selection unfolds in the same update.
    toggleHeadingFold(editor.view, posB);
    const yPos = topLevelPos(editor.state.doc, "paragraph", "z") + 1;
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, yPos)),
    );
    expect(getHeadingFoldState(editor.state).folds).toEqual([]);
    expect(hiddenTexts(editor)).toEqual([]);
  });

  it("moves selection to the heading text end when folding over it", () => {
    const editor = makeEditor("<h1>A</h1><p>x</p><h1>D</h1><p>w</p>");
    const posA = headingPos(editor, "A");
    const info = computeHeadingFold(editor.state.doc, posA);
    const xPos = topLevelPos(editor.state.doc, "paragraph", "x") + 1;
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, xPos)),
    );
    toggleHeadingFold(editor.view, posA);
    expect(isHeadingFolded(editor.state, posA)).toBe(true);
    expect(editor.state.selection.from).toBe(info?.headingContentEnd);
    expect(editor.state.selection.empty).toBe(true);
  });

  it("swallows Delete at folded heading end and Backspace after the hidden range", () => {
    const editor = makeEditor("<h1>A</h1><p>x</p><h1>D</h1><p>w</p>");
    const posA = headingPos(editor, "A");
    const info = computeHeadingFold(editor.state.doc, posA);
    const beforeDoc = editor.state.doc;
    toggleHeadingFold(editor.view, posA);

    editor.view.dispatch(
      editor.state.tr.setSelection(
        TextSelection.create(editor.state.doc, info!.headingContentEnd),
      ),
    );
    const del = pressKey(editor, "Delete");
    expect(del.handled).toBe(true);
    expect(del.event.defaultPrevented).toBe(true);
    expect(getHeadingFoldState(editor.state).folds).toEqual([]);
    expect(editor.state.doc.eq(beforeDoc)).toBe(true);

    // Fold again, put the caret at the start of the first visible block after
    // the hidden range, and press Backspace.
    toggleHeadingFold(editor.view, posA);
    expect(isHeadingFolded(editor.state, posA)).toBe(true);
    const headingDPos = topLevelPos(editor.state.doc, "heading", "D");
    expect(headingDPos).toBe(info!.rangeEnd);
    editor.view.dispatch(
      editor.state.tr.setSelection(
        TextSelection.create(editor.state.doc, headingDPos + 1),
      ),
    );
    const backspace = pressKey(editor, "Backspace");
    expect(backspace.handled).toBe(true);
    expect(backspace.event.defaultPrevented).toBe(true);
    expect(getHeadingFoldState(editor.state).folds).toEqual([]);
    expect(editor.state.doc.eq(beforeDoc)).toBe(true);
  });

  it("unfolds the fold containing the caret on Escape and leaves others alone", () => {
    const editor = makeEditor("<h1>A</h1><p>x</p><h1>D</h1><p>w</p>");
    const posA = headingPos(editor, "A");
    toggleHeadingFold(editor.view, posA);
    const posD = headingPos(editor, "D");
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, posD + 1)),
    );
    const outside = pressKey(editor, "Escape");
    expect(outside.handled).toBe(false);
    expect(isHeadingFolded(editor.state, posA)).toBe(true);

    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, posA + 1)),
    );
    const inside = pressKey(editor, "Escape");
    expect(inside.handled).toBe(true);
    expect(inside.event.defaultPrevented).toBe(true);
    expect(getHeadingFoldState(editor.state).folds).toEqual([]);
  });

  it("maps fold positions through edits and drops folds whose heading is gone", () => {
    const editor = makeEditor("<h1>A</h1><p>x</p><h1>D</h1><p>w</p>");
    const posA = headingPos(editor, "A");
    toggleHeadingFold(editor.view, posA);

    const inserted = editor.schema.nodes.paragraph.create(
      null,
      editor.schema.text("top"),
    );
    editor.view.dispatch(editor.state.tr.insert(0, inserted));
    const mapped = posA + inserted.nodeSize;
    expect(getHeadingFoldState(editor.state).folds).toEqual([mapped]);
    expect(hiddenTexts(editor)).toEqual(["x"]);
    expect(isHeadingFolded(editor.state, mapped)).toBe(true);

    // Replacing the heading with a paragraph drops the stale fold.
    const headingSize = editor.state.doc.nodeAt(mapped)!.nodeSize;
    const paragraph = editor.schema.nodes.paragraph.create(
      null,
      editor.schema.text("not heading"),
    );
    editor.view.dispatch(editor.state.tr.replaceWith(mapped, mapped + headingSize, paragraph));
    expect(getHeadingFoldState(editor.state).folds).toEqual([]);
    expect(hiddenTexts(editor)).toEqual([]);
  });

  it("drops folds when the folded heading is deleted instead of latching onto the next heading", () => {
    const editor = makeEditor(
      "<h1>A</h1><h2>B</h2><p>x</p><h1>C</h1>",
    );
    const posA = headingPos(editor, "A");
    const headingA = editor.state.doc.nodeAt(posA)!;
    toggleHeadingFold(editor.view, posA);
    expect(hiddenTexts(editor)).toEqual(["B", "x"]);

    editor.view.dispatch(editor.state.tr.delete(posA, posA + headingA.nodeSize));
    expect(getHeadingFoldState(editor.state).folds).toEqual([]);
    expect(hiddenTexts(editor)).toEqual([]);
    expect(editor.state.doc.textContent).toContain("Bx");

    // Deleting a folded heading followed by a paragraph also drops the fold.
    const editor2 = makeEditor("<h1>A</h1><p>x</p><h1>C</h1>");
    const a2 = headingPos(editor2, "A");
    const nodeA2 = editor2.state.doc.nodeAt(a2)!;
    toggleHeadingFold(editor2.view, a2);
    editor2.view.dispatch(editor2.state.tr.delete(a2, a2 + nodeA2.nodeSize));
    expect(getHeadingFoldState(editor2.state).folds).toEqual([]);
    expect(hiddenTexts(editor2)).toEqual([]);
  });

  it("drops folds when the folded heading is merged into the previous heading", () => {
    const editor = makeEditor("<h1>A</h1><h2>B</h2><p>x</p><h1>C</h1>");
    const posB = headingPos(editor, "B");
    toggleHeadingFold(editor.view, posB);
    expect(hiddenTexts(editor)).toEqual(["x"]);

    editor.view.dispatch(editor.state.tr.join(posB));
    expect(editor.state.doc.firstChild?.textContent).toBe("AB");
    expect(getHeadingFoldState(editor.state).folds).toEqual([]);
    expect(hiddenTexts(editor)).toEqual([]);
  });

  it("drops folds when a folded heading changes level or stops being a heading", () => {
    const editor = makeEditor("<h1>A</h1><h2>B</h2><p>x</p><p>y</p>");
    const posA = headingPos(editor, "A");
    const nodeA = editor.state.doc.nodeAt(posA)!;
    toggleHeadingFold(editor.view, posA);

    // Retyping H1 -> H2 is still a heading but it is a different heading.
    editor.view.dispatch(
      editor.state.tr.setBlockType(posA, posA + nodeA.nodeSize, editor.schema.nodes.heading, {
        level: 2,
      }),
    );
    expect(editor.state.doc.firstChild?.attrs.level).toBe(2);
    expect(getHeadingFoldState(editor.state).folds).toEqual([]);
    expect(hiddenTexts(editor)).toEqual([]);

    // Converting to a paragraph drops it too.
    toggleHeadingFold(editor.view, posA);
    editor.view.dispatch(
      editor.state.tr.setBlockType(posA, posA + nodeA.nodeSize, editor.schema.nodes.paragraph),
    );
    expect(getHeadingFoldState(editor.state).folds).toEqual([]);
  });

  it("drops folds when the folded heading block is moved with delete+insert", () => {
    const editor = makeEditor("<h1>A</h1><h2>B</h2><p>x</p><p>y</p>");
    const posA = headingPos(editor, "A");
    const nodeA = editor.state.doc.nodeAt(posA)!;
    toggleHeadingFold(editor.view, posA);
    expect(hiddenTexts(editor)).toEqual(["B", "x", "y"]);

    const tr = editor.state.tr.delete(posA, posA + nodeA.nodeSize);
    const insertPos = tr.doc.content.size;
    tr.insert(insertPos, nodeA);
    editor.view.dispatch(tr);
    // The old spot is now heading B; it must not inherit A's fold.
    expect(editor.state.doc.firstChild?.textContent).toBe("B");
    expect(getHeadingFoldState(editor.state).folds).toEqual([]);
    expect(hiddenTexts(editor)).toEqual([]);
  });

  it("keeps folds attached while editing the heading or surrounding blocks", () => {
    const editor = makeEditor("<h1>A</h1><p>x</p><h1>D</h1><p>w</p>");
    const posA = headingPos(editor, "A");
    toggleHeadingFold(editor.view, posA);

    // Typing inside the folded heading keeps the fold.
    editor.view.dispatch(editor.state.tr.insertText("!", posA + 2));
    expect(editor.state.doc.firstChild?.textContent).toBe("A!");
    expect(getHeadingFoldState(editor.state).folds).toEqual([posA]);
    expect(hiddenTexts(editor)).toEqual(["x"]);

    // Editing a hidden paragraph keeps the fold anchored to its heading.
    const xPos = topLevelPos(editor.state.doc, "paragraph", "x");
    editor.view.dispatch(editor.state.tr.insertText("y", xPos + 2));
    expect(getHeadingFoldState(editor.state).folds).toEqual([posA]);
    expect(hiddenTexts(editor)).toEqual(["xy"]);

    // Inserting a paragraph after the hidden range leaves the fold alone.
    const insertAt = editor.state.doc.content.size;
    editor.view.dispatch(
      editor.state.tr.insert(
        insertAt,
        editor.schema.nodes.paragraph.create(null, editor.schema.text("tail")),
      ),
    );
    expect(getHeadingFoldState(editor.state).folds).toEqual([posA]);
    expect(hiddenTexts(editor)).toEqual(["xy"]);
  });

  it("does not restore a dropped fold on undo, and the document recovers cleanly", () => {
    const editor = makeEditor("<h1>A</h1><h2>B</h2><p>x</p><h1>C</h1>");
    const posA = headingPos(editor, "A");
    const nodeA = editor.state.doc.nodeAt(posA)!;
    toggleHeadingFold(editor.view, posA);
    editor.view.dispatch(editor.state.tr.delete(posA, posA + nodeA.nodeSize));
    expect(getHeadingFoldState(editor.state).folds).toEqual([]);

    editor.commands.undo();
    expect(editor.state.doc.firstChild?.textContent).toBe("A");
    expect(editor.state.doc.textContent).toContain("Bx");
    expect(getHeadingFoldState(editor.state).folds).toEqual([]);
    expect(hiddenTexts(editor)).toEqual([]);
  });

  it("keeps modifier+Delete/Backspace guarded so hidden blocks cannot be edited, while modifier+Escape passes through", () => {
    const editor = makeEditor("<h1>A</h1><p>x</p><h1>D</h1><p>w</p>");
    const posA = headingPos(editor, "A");
    const info = computeHeadingFold(editor.state.doc, posA)!;
    const before = editor.state.doc;

    const fire = (
      key: string,
      modifiers: { ctrlKey?: boolean; altKey?: boolean; metaKey?: boolean },
    ) => {
      const event = new KeyboardEvent("keydown", {
        key,
        bubbles: true,
        cancelable: true,
        ...modifiers,
      });
      editor.view.dom.dispatchEvent(event);
      return event;
    };

    // Directly re-fold for each modifier: every combination unfolds and
    // swallows Delete so ProseMirror's Mod-Delete cannot join/delete `x`.
    for (const mod of [{ ctrlKey: true }, { altKey: true }, { metaKey: true }]) {
      if (!isHeadingFolded(editor.state, posA)) toggleHeadingFold(editor.view, posA);
      editor.view.dispatch(
        editor.state.tr.setSelection(
          TextSelection.create(editor.state.doc, info.headingContentEnd),
        ),
      );
      const del = fire("Delete", mod);
      expect(del.defaultPrevented).toBe(true);
      expect(isHeadingFolded(editor.state, posA)).toBe(false);
      expect(editor.state.doc.eq(before)).toBe(true);

      if (!isHeadingFolded(editor.state, posA)) toggleHeadingFold(editor.view, posA);
      const headingD = topLevelPos(editor.state.doc, "heading", "D");
      editor.view.dispatch(
        editor.state.tr.setSelection(
          TextSelection.create(editor.state.doc, headingD + 1),
        ),
      );
      const bs = fire("Backspace", mod);
      expect(bs.defaultPrevented).toBe(true);
      expect(isHeadingFolded(editor.state, posA)).toBe(false);
      expect(editor.state.doc.eq(before)).toBe(true);
    }

    // Modifier+Escape is not consumed by the fold plugin and keeps the fold.
    if (!isHeadingFolded(editor.state, posA)) toggleHeadingFold(editor.view, posA);
    editor.view.dispatch(
      editor.state.tr.setSelection(
        TextSelection.create(editor.state.doc, posA + 1),
      ),
    );
    for (const mod of [{ ctrlKey: true }, { altKey: true }, { metaKey: true }]) {
      const esc = fire("Escape", mod);
      expect(esc.defaultPrevented).toBe(false);
      expect(isHeadingFolded(editor.state, posA)).toBe(true);
      expect(editor.state.doc.eq(before)).toBe(true);
    }
  });

  it("lets the host suppress Escape-to-unfold in immersive focus and reading mode", () => {
    let suppress = true;
    const element = document.createElement("div");
    document.body.appendChild(element);
    const editor = new Editor({
      element,
      extensions: [
        StarterKit.configure({
          heading: { levels: [1, 2, 3, 4, 5, 6] },
          blockquote: false,
          codeBlock: false,
          listItem: false,
          bulletList: false,
          orderedList: false,
          hardBreak: false,
        }),
        HeadingFold.configure({ suppressEscape: () => suppress }),
      ],
      content: "<h1>A</h1><p>x</p><h1>D</h1><p>w</p>",
    });
    editors.push(editor);
    const posA = headingPos(editor, "A");
    toggleHeadingFold(editor.view, posA);
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, posA + 1)),
    );

    const suppressed = pressKey(editor, "Escape");
    expect(suppressed.handled).toBe(false);
    expect(suppressed.event.defaultPrevented).toBe(false);
    expect(isHeadingFolded(editor.state, posA)).toBe(true);

    suppress = false;
    const normal = pressKey(editor, "Escape");
    expect(normal.handled).toBe(true);
    expect(normal.event.defaultPrevented).toBe(true);
    expect(isHeadingFolded(editor.state, posA)).toBe(false);
  });

  it("resets folds when switching documents without touching history", () => {
    const editor = makeEditor("<h1>A</h1><p>x</p><h1>D</h1><p>w</p>");
    const posA = headingPos(editor, "A");
    toggleHeadingFold(editor.view, posA);
    expect(getHeadingFoldState(editor.state).folds).toEqual([posA]);
    const beforeDoc = editor.state.doc;
    resetHeadingFolds(editor.view);
    expect(getHeadingFoldState(editor.state).folds).toEqual([]);
    expect(hiddenTexts(editor)).toEqual([]);
    expect(editor.state.doc.eq(beforeDoc)).toBe(true);
    // A reset with no active folds is a no-op (no extra transaction).
    let transactions = 0;
    editor.on("transaction", () => {
      transactions += 1;
    });
    resetHeadingFolds(editor.view);
    expect(transactions).toBe(0);
  });

  it("exposes folds that overlap a target range for unfold-before-jump paths", () => {
    const editor = makeEditor("<h1>A</h1><p>x</p><h1>D</h1><p>w</p>");
    const posA = headingPos(editor, "A");
    toggleHeadingFold(editor.view, posA);
    const xPos = topLevelPos(editor.state.doc, "paragraph", "x");
    expect(unfoldPositionsForRange(editor.state, xPos + 1, xPos + 2)).toEqual([posA]);
    const posD = headingPos(editor, "D");
    expect(unfoldPositionsForRange(editor.state, posD + 1, posD + 2)).toEqual([]);

    // Target heading block overlaps its own fold's range descriptor, so jumping
    // to the folded heading itself unfolds it.
    expect(unfoldPositionsForRange(editor.state, posA, posA + 3)).toEqual([posA]);
    expect(unfoldHeadingFoldsForRange(editor.view, xPos + 1, xPos + 2)).toBe(true);
    expect(getHeadingFoldState(editor.state).folds).toEqual([]);
    expect(getFoldedHeadingInfos(editor.state)).toEqual([]);
  });
});
