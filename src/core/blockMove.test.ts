import { describe, expect, it } from "vitest";
import { planSiblingMove, type SiblingMoveInput } from "./blockMove";

function input(overrides: Partial<SiblingMoveInput>): SiblingMoveInput {
  return {
    index: 1,
    count: 3,
    delta: -1,
    nodeStart: 40,
    nodeSize: 25,
    offsetInNode: 4,
    prevSize: 10,
    nextSize: 15,
    ...overrides,
  };
}

describe("planSiblingMove", () => {
  it("moves a block up in front of the previous sibling", () => {
    const plan = planSiblingMove(input({}));
    expect(plan).toEqual({ from: 40, to: 65, insertPos: 30, caret: 34 });
  });

  it("moves a block down behind the next sibling", () => {
    const plan = planSiblingMove(
      input({ index: 0, delta: 1, nodeStart: 1, nodeSize: 10, offsetInNode: 3 }),
    );
    // Deleted [1,11); the next block now starts at 1, so insert at 1 + 15.
    expect(plan).toEqual({ from: 1, to: 11, insertPos: 16, caret: 19 });
  });

  it("refuses to move up when there is no previous sibling", () => {
    expect(
      planSiblingMove(input({ index: 0, nodeStart: 0, offsetInNode: 0, prevSize: 0 })),
    ).toBeNull();
  });

  it("refuses to move the first block up or the last block down", () => {
    expect(planSiblingMove(input({ index: 0, delta: -1 }))).toBeNull();
    expect(planSiblingMove(input({ index: 2, count: 3, delta: 1 }))).toBeNull();
  });

  it("rejects inconsistent inputs", () => {
    expect(planSiblingMove(input({ index: -1 }))).toBeNull();
    expect(planSiblingMove(input({ index: 3 }))).toBeNull();
    expect(planSiblingMove(input({ count: 0 }))).toBeNull();
    expect(planSiblingMove(input({ prevSize: 0 }))).toBeNull();
    expect(planSiblingMove(input({ index: 0, delta: 1, nextSize: 0 }))).toBeNull();
  });
});
