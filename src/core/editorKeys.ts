/**
 * Pure predicates for MarkdownEditor's Enter handling (issue #26).
 *
 * Plain Enter inside a code block always inserts a newline. The caret only
 * escapes when it sits on the trailing empty line of the trailing top-level
 * code block: the block's text already ends with "\n" and the caret is at the
 * very end, so pressing Enter again means "I'm done with this block".
 */
export interface TrailingCodeBlockEnter {
  /** Selection depth: 1 for a top-level code block. */
  depth: number;
  /** Index of the code block's parent among the doc's top-level children. */
  index: number;
  /** Number of top-level children in the document. */
  docChildCount: number;
  /** Caret offset inside the code block's text. */
  parentOffset: number;
  /** Size of the code block's text content. */
  contentSize: number;
  /** The code block's text. */
  text: string;
}

export function shouldExitTrailingCodeBlock(
  input: TrailingCodeBlockEnter,
): boolean {
  return (
    input.depth === 1 &&
    input.docChildCount > 0 &&
    input.index === input.docChildCount - 1 &&
    input.parentOffset === input.contentSize &&
    input.text.endsWith("\n")
  );
}
