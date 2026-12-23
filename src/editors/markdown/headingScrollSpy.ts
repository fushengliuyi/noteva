/**
 * Scroll-spy helper for the outline drawer (pure, unit-testable).
 *
 * Headings hidden by a heading fold (`.md-fold-hidden`, including ancestors)
 * and headings without any layout box never become the active item. Filtering
 * only decides which elements are candidates: the returned index is always the
 * element's original document-order index, matching the outline panel's list
 * and the selection-driven `reportActiveHeading` path.
 */
export interface ScrollSpyHeading {
  closest(selector: string): Element | null;
  getBoundingClientRect(): DOMRect;
}

export const FOLD_HIDDEN_SELECTOR = ".md-fold-hidden";

export function computeActiveHeadingIndex<T extends ScrollSpyHeading>(
  elements: ArrayLike<T>,
  top: number,
): number {
  let index = -1;
  for (let elementIndex = 0; elementIndex < elements.length; elementIndex += 1) {
    const element = elements[elementIndex];
    if (element.closest(FOLD_HIDDEN_SELECTOR) !== null) continue;
    const rect = element.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) continue;
    if (rect.top <= top) index = elementIndex;
  }
  return index;
}
