import { describe, expect, it } from "vitest";
import {
  clearJumpRequestBySeq,
  isJumpRequestForTarget,
} from "./jumpRequest";

describe("jumpRequest targeting", () => {
  it("matches only the targeted pane and tab", () => {
    const request = { paneId: "left" as const, tabKey: "/a.md", seq: 3 };
    expect(isJumpRequestForTarget(request, "left", "/a.md")).toBe(true);
    expect(isJumpRequestForTarget(request, "right", "/a.md")).toBe(false);
    expect(isJumpRequestForTarget(request, "left", "/b.md")).toBe(false);
    expect(isJumpRequestForTarget(request, "left", null)).toBe(false);
    expect(isJumpRequestForTarget(request, "left", "")).toBe(false);
  });

  it("never matches an absent request", () => {
    expect(isJumpRequestForTarget(null, "left", "/a.md")).toBe(false);
    expect(isJumpRequestForTarget(undefined, "left", "/a.md")).toBe(false);
  });

  it("matches a request carrying extra fields (line/heading/restore)", () => {
    const restore = {
      paneId: "right" as const,
      tabKey: "untitled:2",
      seq: 7,
      top: 95,
    };
    expect(isJumpRequestForTarget(restore, "right", "untitled:2")).toBe(true);
    expect(isJumpRequestForTarget(restore, "left", "untitled:2")).toBe(false);
  });

  it("clears a request only by its own sequence number", () => {
    const request = { paneId: "left" as const, tabKey: "/a.md", seq: 4 };
    expect(clearJumpRequestBySeq(request, 5)).toBe(request);
    expect(clearJumpRequestBySeq(request, 4)).toBeNull();
    expect(clearJumpRequestBySeq(null, 4)).toBeNull();
  });
});
