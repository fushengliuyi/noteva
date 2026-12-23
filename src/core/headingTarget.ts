import type { Node as PMNode } from "@tiptap/pm/model";

/** Document range of a heading matched by label (any nesting depth). */
export interface HeadingTarget {
  pos: number;
  end: number;
}

/**
 * Collect every heading at any depth whose trimmed text matches `label`
 * case-insensitively, in document order. Nested headings (inside blockquotes,
 * list items, callouts) are included so navigation can unfold outer folds
 * hiding them before scrolling.
 */
export function findHeadingTargets(doc: PMNode, label: string): HeadingTarget[] {
  const normalized = label.trim().toLowerCase();
  const targets: HeadingTarget[] = [];
  doc.descendants((node, pos) => {
    if (
      node.type.name === "heading" &&
      node.textContent.trim().toLowerCase() === normalized
    ) {
      targets.push({ pos, end: pos + node.nodeSize });
    }
    return true;
  });
  return targets;
}
