import { describe, expect, it } from "vitest";
import { getSchema } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import type { Node as PMNode } from "@tiptap/pm/model";
import { buildCommentDecorationModel } from "./commentDecorations";
import {
  buildCommentPositionSnapshot,
  pmRangeToTextRange,
  textRangeToPmRanges,
} from "./commentPositions";
import { extractSelectionAnchor } from "../../core/commentAnchor";
import type { CommentRecord } from "../../ipc/commands";

const schema = getSchema([StarterKit.configure({ codeBlock: false })]);

function bigDoc(): PMNode {
  const paragraphs: PMNode[] = [];
  for (let index = 0; index < 500; index += 1) {
    const prefix = `Paragraph ${String(index).padStart(3, "0")} — `;
    const body = "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango uniform victor whiskey xray yankee zulu one two three four five six seven eight nine ten ";
    // ~240 characters per paragraph, about 120k characters of text total.
    paragraphs.push(
      schema.node("paragraph", null, [
        schema.text(prefix + body + `marker-${index}`),
      ]),
    );
  }
  return schema.node("doc", null, paragraphs);
}

function selectionComment(
  index: number,
  docPath: string,
  anchor: CommentRecord["anchor"],
): CommentRecord {
  return {
    id: `stress-${index}`,
    docPath,
    kind: "selection",
    anchor,
    body: `stress comment ${index}`,
    author: "我",
    createdAt: index + 1,
    updatedAt: index + 1,
    resolved: false,
    resolvedAt: null,
    parentId: null,
  };
}

describe("comment stress baseline", () => {
  it("resolves and decorates 200 comments over a ~100k character document quickly", () => {
    const doc = bigDoc();
    const snapshot = buildCommentPositionSnapshot(doc);
    expect(snapshot.text.length).toBeGreaterThanOrEqual(100_000);
    expect(snapshot.topBlocks).toHaveLength(500);

    const records: CommentRecord[] = [];
    for (let index = 0; index < 200; index += 1) {
      const block = snapshot.topBlocks[index];
      const from = block.textFrom + 15;
      const to = from + 12;
      const anchor = extractSelectionAnchor(snapshot.text, from, to)!;
      records.push(selectionComment(index, "C:/docs/big.md", anchor));
    }

    const started = performance.now();
    const model = buildCommentDecorationModel(doc, records, "stress-100");
    const elapsed = performance.now() - started;

    expect(model.entries).toHaveLength(200);
    expect(model.entries.every((entry) => entry.ranges.length === 1)).toBe(true);
    const resolved = model.resolutions.get("stress-100");
    expect(resolved?.status).toBe("located");
    if (resolved?.status === "located") {
      expect(resolved.match).toBe("exact");
    }
    // 200 inline decorations, one split range each.
    expect(model.decorations.find()).toHaveLength(200);

    // Also exercise mapping a cross-paragraph range and splitting it.
    const range = pmRangeToTextRange(snapshot, 2, 20_000)!;
    expect(textRangeToPmRanges(snapshot, range.from, range.to).length).toBeGreaterThan(
      50,
    );

    // Generous ceiling to catch algorithmic regressions without making the
    // suite flaky on slower CI machines.
    expect(elapsed).toBeLessThan(4000);
  });
});
