import { mergeAttributes, Node } from "@tiptap/core";

/**
 * Markdown allows a heading to be the first block of a list item
 * (`1. # 标题`). StarterKit's ListItem only accepts `paragraph block*`, so
 * such markup is parsed as an empty list item with the heading hoisted out,
 * and toggling a heading inside a list item replaces the whole list.
 *
 * This node mirrors the upstream ListItem extension (same name, parsing and
 * rendering) but widens the content expression so a paragraph or heading may
 * open the item, and teaches Enter to keep a numbered heading going: Feishu
 * treats `1. # 标题` as a numbered heading, so Enter at its end starts another
 * heading at the same level, while Enter on an empty numbered heading leaves
 * the list as a normal paragraph.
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
      Enter: () => {
        const editor = this.editor;
        const { $from, empty } = editor.state.selection;
        const heading = $from.parent;
        if (!empty || heading.type.name !== "heading") {
          return editor.commands.splitListItem(this.name);
        }

        const item =
          $from.depth >= 2 ? $from.node($from.depth - 1) : null;
        if (!item || item.type.name !== this.name) {
          return editor.commands.splitListItem(this.name);
        }

        // Only a lone heading is treated as a numbered heading; a heading with
        // body blocks under it keeps the default split behavior.
        const lone = item.childCount === 1;

        if (lone && heading.content.size === 0) {
          // Wrap up the numbered heading list: leave it as a plain paragraph.
          const lifted = editor.commands.liftListItem(this.name);
          return lifted ? editor.commands.setParagraph() : false;
        }

        if (lone && $from.parentOffset === heading.content.size) {
          // Continue `1. # 标题` with another heading at the same level.
          // Read `commands` again after the split: a captured manager still
          // points at the pre-split transaction and maps positions twice.
          const level = heading.attrs.level as 1 | 2 | 3 | 4 | 5 | 6;
          const split = editor.commands.splitListItem(this.name);
          return split ? editor.commands.setHeading({ level }) : false;
        }

        return editor.commands.splitListItem(this.name);
      },
      Tab: () => this.editor.commands.sinkListItem(this.name),
      "Shift-Tab": () => this.editor.commands.liftListItem(this.name),
    };
  },
});