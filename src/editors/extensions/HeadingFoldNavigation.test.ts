// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { TextSelection } from "@tiptap/pm/state";
import { findHeadingTargets } from "../../core/headingTarget";
import {
  HeadingFold,
  getHeadingFoldState,
  headingFoldKey,
  toggleHeadingFold,
  unfoldPositionsForRange,
} from "./HeadingFold";

const editors: Editor[] = [];

function makeEditor(html: string): Editor {
  const element = document.createElement("div");
  document.body.appendChild(element);
  const editor = new Editor({
    element,
    extensions: [
      StarterKit.configure({
        heading: { levels: [1, 2, 3, 4, 5, 6] },
        codeBlock: false,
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

function hiddenTexts(editor: Editor): string[] {
  return Array.from(editor.view.dom.children)
    .filter(
      (child): child is HTMLElement =>
        child instanceof HTMLElement &&
        child.classList.contains("md-fold-hidden"),
    )
    .map((child) => child.textContent ?? "");
}

/** Mirror the jumpToHeadingText wiring: resolve target -> unfold -> DOM lookup. */
function jumpToHeading(editor: Editor, label: string, occurrence = 0): HTMLElement | null {
  const targets = findHeadingTargets(editor.state.doc, label);
  const destination = targets[occurrence] ?? targets[0];
  if (destination) {
    const unfoldPositions = unfoldPositionsForRange(
      editor.state,
      destination.pos,
      destination.end,
    );
    if (unfoldPositions.length > 0) {
      editor.view.dispatch(
        editor.state.tr
          .setMeta(headingFoldKey, { unfoldPositions })
          .setMeta("addToHistory", false),
      );
    }
  }
  const matches = Array.from(
    editor.view.dom.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6"),
  ).filter(
    (el) =>
      (el.textContent ?? "").trim().toLowerCase() === label.trim().toLowerCase() &&
      el.closest(".md-fold-hidden") === null,
  );
  return matches[occurrence] ?? matches[0] ?? null;
}

describe("heading jump with nested targets", () => {
  it("unfolds an outer fold hiding a blockquote-nested heading before locating it", () => {
    const editor = makeEditor(
      "<h1>Top</h1><blockquote><h2>Nested</h2><p>inside</p></blockquote><h1>Next</h1><p>out</p>",
    );
    const topPos = 0;
    toggleHeadingFold(editor.view, topPos);
    expect(hiddenTexts(editor)).toEqual(["Nestedinside"]);
    const target = findHeadingTargets(editor.state.doc, "Nested")[0];
    expect(target).toBeDefined();
    // Without unfolding, the nested DOM heading sits inside a hidden block.
    const hiddenBefore = editor.view.nodeDOM(target.pos);
    expect(
      hiddenBefore instanceof HTMLElement &&
        hiddenBefore.closest(".md-fold-hidden") !== null,
    ).toBe(true);
    // A closest-based DOM filter would skip the hidden nested heading.
    const visibleBefore = Array.from(
      editor.view.dom.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6"),
    ).filter(
      (el) =>
        (el.textContent ?? "").trim().toLowerCase() === "nested" &&
        el.closest(".md-fold-hidden") === null,
    );
    expect(visibleBefore).toEqual([]);

    const dom = jumpToHeading(editor, "Nested");
    expect(dom).not.toBeNull();
    expect(getHeadingFoldState(editor.state).folds).toEqual([]);
    expect(hiddenTexts(editor)).toEqual([]);
    expect(dom?.closest(".md-fold-hidden")).toBeNull();
    expect(dom?.textContent).toBe("Nested");
  });

  it("unfolds an outer fold hiding a list-item nested heading and handles duplicates", () => {
    const editor = makeEditor(
      "<h1>Top</h1><blockquote><h2>Deep</h2></blockquote><ul><li><p>item</p><h3>Deep</h3></li></ul><h1>Next</h1><p>out</p>",
    );
    toggleHeadingFold(editor.view, 0);
    const target = findHeadingTargets(editor.state.doc, "Deep")[0];
    expect(target).toBeDefined();
    expect(unfoldPositionsForRange(editor.state, target.pos, target.end)).toEqual([0]);

    const dom = jumpToHeading(editor, "Deep", 1);
    expect(getHeadingFoldState(editor.state).folds).toEqual([]);
    expect(dom?.textContent).toBe("Deep");
    expect(dom?.closest(".md-fold-hidden")).toBeNull();
    // Occurrence order follows document order: the second Deep wins.
    const all = Array.from(
      editor.view.dom.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6"),
    ).filter((el) => (el.textContent ?? "").trim().toLowerCase() === "deep");
    expect(all).toHaveLength(2);
    expect(all[1]).toBe(dom);
  });

  it("keeps a non-folded nested jump working with normal selection setup", () => {
    const editor = makeEditor(
      "<h1>Top</h1><blockquote><h2>Nested</h2><p>inside</p></blockquote>",
    );
    const dom = jumpToHeading(editor, "Nested");
    expect(dom?.textContent).toBe("Nested");
    const target = findHeadingTargets(editor.state.doc, "Nested")[0];
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, target.pos + 1)),
    );
    expect(editor.state.selection.from).toBe(target.pos + 1);
  });
});
