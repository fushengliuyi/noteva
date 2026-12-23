// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { tiptapJsonToMarkdown } from "../../core/markdownCodec";
import {
  DocInfoRow,
  getDocInfoRowState,
  setDocInfoRowData,
} from "./DocInfoRow";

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
      DocInfoRow,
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

const CREATED = new Date(2024, 0, 2, 3, 4, 5).getTime();
const MODIFIED = new Date(2023, 4, 6, 7, 8, 9).getTime();

describe("DocInfoRow", () => {
  it("is off by default and shows one line below the first top-level H1", () => {
    const editor = makeEditor("<p>intro</p><h1>标题</h1><p>正文</p>");
    expect(editor.view.dom.querySelector(".doc-info-row")).toBeNull();
    expect(getDocInfoRowState(editor.state).show).toBe(false);

    const before = editor.getJSON();
    let updates = 0;
    editor.on("update", () => {
      updates += 1;
    });
    setDocInfoRowData(editor.view, {
      show: true,
      untitled: false,
      createdMs: CREATED,
      modifiedMs: MODIFIED,
    });

    const row = editor.view.dom.querySelector(".doc-info-row") as HTMLElement;
    expect(row).not.toBeNull();
    expect(row.previousElementSibling?.tagName).toBe("H1");
    expect(row.textContent).toBe(
      "修改于 2023-05-06 07:08 · 创建于 2024-01-02 03:04",
    );
    expect(row.title).toBe(
      "修改于 2023-05-06 07:08:09 · 创建于 2024-01-02 03:04:05",
    );
    expect(row.getAttribute("contenteditable")).toBe("false");
    expect(row.classList.contains("doc-info-top")).toBe(false);
    expect(editor.getJSON()).toEqual(before);
    expect(updates).toBe(0);
    expect(editor.can().undo()).toBe(false);
    expect(tiptapJsonToMarkdown(editor.getJSON())).not.toContain("创建于");
  });

  it("refreshes timestamps/untitled state without touching the document", () => {
    const editor = makeEditor("<h1>标题</h1><p>正文</p>");
    setDocInfoRowData(editor.view, {
      show: true,
      untitled: false,
      createdMs: null,
      modifiedMs: MODIFIED,
    });
    let row = editor.view.dom.querySelector(".doc-info-row") as HTMLElement;
    expect(row.textContent).toBe("修改于 2023-05-06 07:08");
    expect(row.title).toBe("修改于 2023-05-06 07:08:09 · 创建于 —");

    setDocInfoRowData(editor.view, { createdMs: CREATED });
    row = editor.view.dom.querySelector(".doc-info-row") as HTMLElement;
    expect(row.textContent).toBe(
      "修改于 2023-05-06 07:08 · 创建于 2024-01-02 03:04",
    );

    setDocInfoRowData(editor.view, { untitled: true });
    row = editor.view.dom.querySelector(".doc-info-row") as HTMLElement;
    expect(row.textContent).toBe("尚未保存到磁盘");
    expect(row.title).toBe("尚未保存到磁盘");

    setDocInfoRowData(editor.view, { show: false });
    expect(editor.view.dom.querySelector(".doc-info-row")).toBeNull();
  });

  it("shows a single dash when both timestamps are missing", () => {
    const editor = makeEditor("<h1>标题</h1>");
    setDocInfoRowData(editor.view, {
      show: true,
      untitled: false,
      createdMs: 0,
      modifiedMs: 0,
    });
    const row = editor.view.dom.querySelector(".doc-info-row") as HTMLElement;
    expect(row.textContent).toBe("—");
    expect(row.title).toBe("修改于 — · 创建于 —");
  });

  it("places the row at the top of the body when there is no top-level H1", () => {
    const editor = makeEditor("<p>正文</p><h2>二级标题</h2>");
    setDocInfoRowData(editor.view, {
      show: true,
      untitled: false,
      createdMs: CREATED,
      modifiedMs: MODIFIED,
    });
    const row = editor.view.dom.querySelector(".doc-info-row") as HTMLElement;
    expect(row).not.toBeNull();
    expect(row.classList.contains("doc-info-top")).toBe(true);
    expect(editor.view.dom.firstElementChild).toBe(row);
  });
});
