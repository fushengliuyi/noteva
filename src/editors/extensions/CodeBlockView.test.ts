// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { NotevaCodeBlock } from "./CodeBlockView";
import { mdLowlight } from "./lowlight";

const OriginalMutationObserver = globalThis.MutationObserver;
const observed: Array<{ target: Node; options?: MutationObserverInit }> = [];
const instances: Array<{ disconnected: boolean }> = [];

class CapturingMutationObserver extends OriginalMutationObserver {
  private record = { disconnected: false };

  constructor(callback: MutationCallback) {
    super(callback);
    instances.push(this.record);
  }

  observe(target: Node, options?: MutationObserverInit): void {
    observed.push({ target, options });
    super.observe(target, options);
  }

  disconnect(): void {
    this.record.disconnected = true;
    super.disconnect();
  }
}

const editors: Editor[] = [];

afterEach(() => {
  for (const editor of editors.splice(0)) {
    const element = editor.options.element as HTMLElement;
    editor.destroy();
    element.remove();
  }
  observed.length = 0;
  instances.length = 0;
  vi.unstubAllGlobals();
});

describe("NotevaCodeBlock theme observer (AC-50)", () => {
  it("watches data-theme and data-color-scheme on documentElement and disconnects on destroy", () => {
    vi.stubGlobal("MutationObserver", CapturingMutationObserver);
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
        NotevaCodeBlock.configure({
          lowlight: mdLowlight,
          defaultLanguage: null,
        }),
      ],
      content: {
        type: "doc",
        content: [
          {
            type: "codeBlock",
            attrs: { language: "javascript" },
            content: [{ type: "text", text: "const a = 1;" }],
          },
        ],
      },
    });
    editors.push(editor);

    const themeCalls = observed.filter((entry) =>
      entry.options?.attributeFilter?.includes("data-theme"),
    );
    expect(themeCalls).toHaveLength(1);
    expect(themeCalls[0].target).toBe(document.documentElement);
    expect(themeCalls[0].options).toEqual({
      attributes: true,
      attributeFilter: ["data-theme", "data-color-scheme"],
    });
    // The node view observer must not watch only the legacy data-theme attr.
    expect(
      observed.some(
        (entry) =>
          entry.options?.attributeFilter?.length === 1 &&
          entry.options.attributeFilter[0] === "data-theme",
      ),
    ).toBe(false);
    expect(instances.length).toBeGreaterThan(0);
    expect(instances.at(-1)?.disconnected).toBe(false);

    editor.destroy();
    editors.splice(editors.indexOf(editor), 1);
    expect(instances.at(-1)?.disconnected).toBe(true);
  });
});
