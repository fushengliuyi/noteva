/**
 * Open-intent decisions shared by search results and editor links.
 *
 * - Plain click / Enter opens in the current pane (existing behaviour).
 * - Ctrl/Cmd + click or Ctrl/Cmd + Enter opens in the right split pane, the
 *   same shortcut the sidebar already supports.
 * - Middle click opens a background tab without stealing focus.
 */

export interface OpenIntentModifiers {
  /** Mouse button for pointer events: 0 = left, 1 = middle, 2 = right. */
  button?: number;
  ctrlKey?: boolean;
  metaKey?: boolean;
}

export type SearchResultOpenIntent = "current" | "split" | "background";

/** Options a search result hands to the app's open callbacks. */
export interface SearchResultOpenOptions {
  split?: boolean;
  background?: boolean;
}

/** Options forwarded to `openPath` for the same intent. */
export interface OpenPathIntentOptions {
  split?: boolean;
  activate?: boolean;
}

/** Ctrl/Cmd held: open the target in the right split pane. */
export function hasSplitModifier(modifiers: OpenIntentModifiers): boolean {
  return Boolean(modifiers.ctrlKey || modifiers.metaKey);
}

/**
 * Classify how a search-result activation should open its target.
 * Middle button wins over modifiers: it always means "background tab".
 */
export function resolveSearchResultOpenIntent(
  modifiers: OpenIntentModifiers,
): SearchResultOpenIntent {
  if (modifiers.button === 1) return "background";
  if (hasSplitModifier(modifiers)) return "split";
  return "current";
}

export function searchResultOpenOptions(
  intent: SearchResultOpenIntent,
): SearchResultOpenOptions | undefined {
  if (intent === "split") return { split: true };
  if (intent === "background") return { background: true };
  return undefined;
}

/** Translate search-result options into `openPath` options. */
export function toOpenPathIntent(
  options?: SearchResultOpenOptions,
): OpenPathIntentOptions {
  if (options?.split) return { split: true };
  if (options?.background) return { activate: false };
  return {};
}
