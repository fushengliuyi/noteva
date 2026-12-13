/**
 * Code-block indentation helpers shared by the Markdown editor's Tab handler.
 * Kept pure so the outdent rules are unit-tested.
 */

/**
 * Characters a single Shift+Tab step removes from the start of a code line:
 * one leading tab, or up to two leading spaces. Returns 0 when the line has no
 * removable indent.
 */
export function outdentWidth(text: string, lineStart: number): number {
  if (text.charCodeAt(lineStart) === 9) return 1;
  let remove = 0;
  while (remove < 2 && text.charCodeAt(lineStart + remove) === 32) {
    remove += 1;
  }
  return remove;
}
