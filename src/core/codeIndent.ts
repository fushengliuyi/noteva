/**
 * Code-block indentation helpers shared by the Markdown editor's Tab handler.
 * Kept pure so the outdent rules are unit-tested.
 */

import type { CodeBlockIndent } from "./editorPrefs";

export const INDENT_2 = "  ";
export const INDENT_4 = "    ";
export const INDENT_TAB = "\t";

/** Literal text inserted for one Tab step under the chosen indent unit. */
export function indentText(unit: CodeBlockIndent): string {
  if (unit === "4") return INDENT_4;
  if (unit === "tab") return INDENT_TAB;
  return INDENT_2;
}

/** Width used when outdenting leading spaces (a tab always counts as one). */
export function indentWidth(unit: CodeBlockIndent): number {
  if (unit === "4") return 4;
  if (unit === "tab") return 4;
  return 2;
}

/**
 * Characters a single Shift+Tab step removes from the start of a code line:
 * one leading tab (in every unit mode), or up to the unit's space width.
 * Returns 0 when the line has no removable indent.
 */
export function outdentWidth(
  text: string,
  lineStart: number,
  unit: CodeBlockIndent = "2",
): number {
  if (text.charCodeAt(lineStart) === 9) return 1;
  const max = indentWidth(unit);
  let remove = 0;
  while (remove < max && text.charCodeAt(lineStart + remove) === 32) {
    remove += 1;
  }
  return remove;
}
