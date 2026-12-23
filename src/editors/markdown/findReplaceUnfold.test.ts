// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import type { Node as PMNode } from "@tiptap/pm/model";
import {
  HeadingFold,
  getHeadingFoldState,
  isHeadingFolded,
  toggleHeadingFold,
} from "../extensions/HeadingFold";
import type { FindRange } from "./extensions";
import {
  replaceAllMatchesInEditor,
  replaceCurrentMatchInEditor,
} from "./useFindReplace";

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

function textMatches(doc: PMNode, needle: string): FindRange[] {
  const out: FindRange[] = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    const text = node.textContent;
    let index = text.indexOf(needle);
    while (index >= 0) {
      out.push({ from: pos + 1 + index, to: pos + 1 + index + needle.length });
      index = text.indexOf(needle, index + needle.length);
    }
    return true;
  });
  return out;
}

describe("find/replace unfolds hidden matches", () => {
  it("unfolds the fold hiding the current match and replaces it in one undoable step", () => {
    const editor = makeEditor(
      "<h1>A</h1><p>hidden target</p><h1>D</h1><p>outside target</p>",
    );
    const originalText = editor.state.doc.textContent;
    toggleHeadingFold(editor.view, 0);
    expect(isHeadingFolded(editor.state, 0)).toBe(true);
    const matches = textMatches(editor.state.doc, "hidden target");
    expect(matches).toHaveLength(1);

    replaceCurrentMatchInEditor(editor, matches[0], "revealed result");
    expect(getHeadingFoldState(editor.state).folds).toEqual([]);
    expect(editor.state.doc.textContent).toContain("revealed result");
    expect(editor.state.doc.textContent).not.toContain("hidden target");
    // The other paragraph was untouched.
    expect(editor.state.doc.textContent).toContain("outside target");

    // One undo restores the replacement; the fold stays expanded (view-only).
    editor.commands.undo();
    expect(editor.state.doc.textContent).toBe(originalText);
    expect(getHeadingFoldState(editor.state).folds).toEqual([]);
  });

  it("unfolds all affected folds, replaces every match, and undoes as one step", () => {
    const editor = makeEditor(
      "<h1>A</h1><p>target one</p><p>target two</p><h1>D</h1><p>target three</p>",
    );
    const originalText = editor.state.doc.textContent;
    toggleHeadingFold(editor.view, 0);
    expect(isHeadingFolded(editor.state, 0)).toBe(true);
    const matches = textMatches(editor.state.doc, "target");
    expect(matches).toHaveLength(3);

    replaceAllMatchesInEditor(editor, matches, () => "hit");
    expect(getHeadingFoldState(editor.state).folds).toEqual([]);
    expect(editor.state.doc.textContent).toBe("Ahit onehit twoDhit three");

    editor.commands.undo();
    expect(editor.state.doc.textContent).toBe(originalText);
    expect(getHeadingFoldState(editor.state).folds).toEqual([]);
  });

  it("leaves folds untouched when no match is hidden", () => {
    const editor = makeEditor(
      "<h1>A</h1><p>hidden text</p><h1>D</h1><p>visible target</p>",
    );
    toggleHeadingFold(editor.view, 0);
    const matches = textMatches(editor.state.doc, "visible target");
    replaceCurrentMatchInEditor(editor, matches[0], "visible hit");
    expect(isHeadingFolded(editor.state, 0)).toBe(true);
    expect(editor.state.doc.textContent).toContain("visible hit");
    expect(editor.state.doc.textContent).toContain("hidden text");
  });
});
