import { describe, expect, it } from "vitest";
import { getSchema } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import TaskList from "@tiptap/extension-task-list";
import TaskItem from "@tiptap/extension-task-item";
import { EditorState } from "@tiptap/pm/state";
import {
  DOMParser as PMDOMParser,
  type Node as PMNode,
} from "@tiptap/pm/model";
import { markdownToHtml, tiptapJsonToMarkdown } from "../../core/markdownCodec";
import { NotevaListItem } from "../extensions/NotevaListItem";
import { NoteEmbed } from "../extensions/NoteEmbed";
import { buildNoteEmbedTransaction } from "./wikiInsert";

const schema = getSchema([
  StarterKit.configure({
    heading: { levels: [1, 2, 3, 4, 5, 6] },
    listItem: false,
  }),
  NotevaListItem,
  TaskList,
  TaskItem.configure({ nested: true }),
  NoteEmbed,
]);

function stateFromJson(json: Record<string, unknown>): EditorState {
  return EditorState.create({ schema, doc: schema.nodeFromJSON(json) });
}

function paragraphState(text: string): EditorState {
  return stateFromJson({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: text ? [{ type: "text", text }] : [],
      },
    ],
  });
}

function caretAfter(doc: PMNode, needle: string): number {
  let result = -1;
  doc.descendants((node, pos) => {
    if (result >= 0 || !node.isTextblock) return;
    const text = node.textBetween(0, node.content.size, undefined, "\ufffc");
    const index = text.indexOf(needle);
    if (index >= 0) result = pos + 1 + index + needle.length;
  });
  return result;
}

function htmlToJson(markdown: string) {
  const doc = new window.DOMParser().parseFromString(
    `<body>${markdownToHtml(markdown)}</body>`,
    "text/html",
  );
  return PMDOMParser.fromSchema(schema).parse(doc.body).toJSON();
}

function roundTrip(markdown: string): string {
  return tiptapJsonToMarkdown(htmlToJson(markdown));
}

function accept(state: EditorState, from: number, to: number, title = "周报") {
  const tr = buildNoteEmbedTransaction(state, from, to, title);
  expect(tr).not.toBeNull();
  return state.apply(tr!);
}

describe("buildNoteEmbedTransaction", () => {
  it("replaces an empty paragraph with the card", () => {
    const state = paragraphState("");
    const next = accept(state, 1, 1);
    expect(next.doc.toJSON()).toMatchObject({
      content: [{ type: "noteEmbed", attrs: { target: "周报" } }],
    });
    expect(tiptapJsonToMarkdown(next.doc.toJSON())).toBe("![[周报]]\n");
  });

  it("splits around prefix/suffix text and trims whitespace", () => {
    const state = paragraphState("前言  后缀");
    const from = caretAfter(state.doc, "前言 ");
    const next = accept(state, from, from);
    const json = next.doc.toJSON();
    expect(json.content?.map((n: { type: string }) => n.type)).toEqual([
      "paragraph",
      "noteEmbed",
      "paragraph",
    ]);
    expect(json.content?.[0].content?.[0].text).toBe("前言");
    expect(json.content?.[2].content?.[0].text).toBe("后缀");
    const markdown = "前言\n\n![[周报]]\n\n后缀\n";
    expect(tiptapJsonToMarkdown(json)).toBe(markdown);
    expect(roundTrip(markdown)).toBe(markdown);
  });

  it("keeps earlier `[[...` text and does not recompute the trigger", () => {
    const state = paragraphState("看 [[文档 ");
    const from = caretAfter(state.doc, "看 [[文档 ");
    const next = accept(state, from, from);
    const json = next.doc.toJSON();
    expect(json.content?.map((n: { type: string }) => n.type)).toEqual([
      "paragraph",
      "noteEmbed",
    ]);
    expect(json.content?.[0].content?.[0].text).toBe("看 [[文档");
    expect(tiptapJsonToMarkdown(json)).toBe("看 [[文档\n\n![[周报]]\n");
  });

  it("handles text on both sides and preserves marks", () => {
    const state = stateFromJson({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", marks: [{ type: "bold" }], text: "前" },
            { type: "text", text: "言  后" },
          ],
        },
      ],
    });
    const from = caretAfter(state.doc, "前言 ");
    const next = accept(state, from, from);
    const json = next.doc.toJSON();
    expect(json.content?.map((n: { type: string }) => n.type)).toEqual([
      "paragraph",
      "noteEmbed",
      "paragraph",
    ]);
    expect(json.content?.[0].content?.[0].marks?.[0].type).toBe("bold");
    expect(json.content?.[0].content?.[1].text).toBe("言");
    expect(json.content?.[2].content?.[0].text).toBe("后");
    expect(roundTrip(tiptapJsonToMarkdown(json))).toBe(
      tiptapJsonToMarkdown(json),
    );
  });

  it("inserts a card after an empty or non-empty list item paragraph", () => {
    const emptyItem = stateFromJson({
      type: "doc",
      content: [
        {
          type: "bulletList",
          content: [{ type: "listItem", content: [{ type: "paragraph" }] }],
        },
      ],
    });
    const from = caretAfter(emptyItem.doc, "");
    const next = accept(emptyItem, from, from);
    const json = next.doc.toJSON();
    const item = json.content?.[0].content?.[0];
    expect(item.content?.map((n: { type: string }) => n.type)).toEqual([
      "paragraph",
      "noteEmbed",
    ]);
    expect(tiptapJsonToMarkdown(json)).toBe("- ![[周报]]\n");

    const withText = stateFromJson({
      type: "doc",
      content: [
        {
          type: "bulletList",
          content: [
            {
              type: "listItem",
              content: [{ type: "paragraph", content: [{ type: "text", text: "前言 " }] }],
            },
          ],
        },
      ],
    });
    const at = caretAfter(withText.doc, "前言 ");
    const nextWithText = accept(withText, at, at);
    const md = tiptapJsonToMarkdown(nextWithText.doc.toJSON());
    expect(md).toBe("- 前言\n  ![[周报]]\n");
    expect(roundTrip(md)).toBe(md);

    const bothSides = stateFromJson({
      type: "doc",
      content: [
        {
          type: "bulletList",
          content: [
            {
              type: "listItem",
              content: [
                {
                  type: "paragraph",
                  content: [{ type: "text", text: "前言  后缀" }],
                },
              ],
            },
          ],
        },
      ],
    });
    const atBoth = caretAfter(bothSides.doc, "前言 ");
    const nextBoth = accept(bothSides, atBoth, atBoth);
    const mdBoth = tiptapJsonToMarkdown(nextBoth.doc.toJSON());
    expect(mdBoth).toBe("- 前言 后缀\n  ![[周报]]\n");
    expect(roundTrip(mdBoth)).toBe(mdBoth);
  });

  it("inserts a card into a task item and round-trips", () => {
    const state = stateFromJson({
      type: "doc",
      content: [
        {
          type: "taskList",
          content: [
            {
              type: "taskItem",
              attrs: { checked: false },
              content: [{ type: "paragraph" }],
            },
          ],
        },
      ],
    });
    const from = caretAfter(state.doc, "");
    const next = accept(state, from, from);
    const md = tiptapJsonToMarkdown(next.doc.toJSON());
    expect(md).toBe("- [ ] ![[周报]]\n");
    expect(roundTrip(md)).toBe(md);
  });

  it("replaces an empty heading and keeps a non-empty heading as a sibling", () => {
    const emptyHeading = stateFromJson({
      type: "doc",
      content: [
        { type: "heading", attrs: { level: 2 }, content: [] },
      ],
    });
    const emptyFrom = caretAfter(emptyHeading.doc, "");
    const emptyNext = accept(emptyHeading, emptyFrom, emptyFrom);
    expect(emptyNext.doc.toJSON().content?.map((n: { type: string }) => n.type)).toEqual([
      "noteEmbed",
    ]);

    const headingWithText = stateFromJson({
      type: "doc",
      content: [
        {
          type: "heading",
          attrs: { level: 2 },
          content: [{ type: "text", text: "标题 " }],
        },
      ],
    });
    const from = caretAfter(headingWithText.doc, "标题 ");
    const next = accept(headingWithText, from, from);
    const md = tiptapJsonToMarkdown(next.doc.toJSON());
    expect(md).toBe("## 标题\n\n![[周报]]\n");
    expect(roundTrip(md)).toBe(md);
  });
});
