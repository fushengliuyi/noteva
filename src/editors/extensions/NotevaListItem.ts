import { mergeAttributes, Node } from "@tiptap/core";

/**
 * Markdown allows a heading to be the first block of a list item
 * (`1. # 标题`). StarterKit's ListItem only accepts `paragraph block*`, so
 * such markup is parsed as an empty list item with the heading hoisted out,
 * and toggling a heading inside a list item replaces the whole list.
 *
 * This node mirrors the upstream ListItem extension (same name, parsing,
 * rendering and keyboard shortcuts) but widens the content expression so a
 * paragraph or heading may open the item. A paragraph stays the default
 * first block, so pressing Enter at the end of a heading still starts a new
 * item with a normal paragraph.
 */
export const NotevaListItem = Node.create({
  name: "listItem",
  addOptions() {
    return {
      HTMLAttributes: {},
      bulletListTypeName: "bulletList",
      orderedListTypeName: "orderedList",
    };
  },
  content: "(paragraph | heading) block*",
  defining: true,
  parseHTML() {
    return [{ tag: "li" }];
  },
  renderHTML({ HTMLAttributes }) {
    return [
      "li",
      mergeAttributes(this.options.HTMLAttributes, HTMLAttributes),
      0,
    ];
  },
  addKeyboardShortcuts() {
    return {
      Enter: () => this.editor.commands.splitListItem(this.name),
      Tab: () => this.editor.commands.sinkListItem(this.name),
      "Shift-Tab": () => this.editor.commands.liftListItem(this.name),
    };
  },
});