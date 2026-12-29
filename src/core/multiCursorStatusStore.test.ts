// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearMultiCursorStatus,
  getMultiCursorStatusSnapshot,
  resetMultiCursorStatusStoreForTests,
  setMultiCursorCount,
  subscribeMultiCursorStatus,
} from "./multiCursorStatusStore";

describe("multiCursorStatusStore", () => {
  beforeEach(() => {
    resetMultiCursorStatusStoreForTests();
  });

  it("starts empty", () => {
    expect(getMultiCursorStatusSnapshot()).toEqual({ editorId: null, count: 0 });
  });

  it("stores a count >= 2 for the owning editor", () => {
    setMultiCursorCount("doc-1", 3);
    expect(getMultiCursorStatusSnapshot()).toEqual({
      editorId: "doc-1",
      count: 3,
    });
  });

  it("notifies subscribers and skips duplicate publishes", () => {
    const listener = vi.fn();
    subscribeMultiCursorStatus(listener);
    setMultiCursorCount("doc-1", 2);
    setMultiCursorCount("doc-1", 2);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("treats counts below 2 as clearing the owned badge", () => {
    setMultiCursorCount("doc-1", 4);
    setMultiCursorCount("doc-1", 1);
    expect(getMultiCursorStatusSnapshot()).toEqual({ editorId: null, count: 0 });
    setMultiCursorCount("doc-2", 0);
    expect(getMultiCursorStatusSnapshot()).toEqual({ editorId: null, count: 0 });
  });

  it("ignores a missing editorId", () => {
    setMultiCursorCount(undefined, 3);
    setMultiCursorCount(null, 3);
    expect(getMultiCursorStatusSnapshot()).toEqual({ editorId: null, count: 0 });
  });

  it("replaces the owner when another focused editor publishes", () => {
    setMultiCursorCount("doc-1", 3);
    setMultiCursorCount("doc-2", 5);
    expect(getMultiCursorStatusSnapshot()).toEqual({
      editorId: "doc-2",
      count: 5,
    });
  });

  it("clears only when the owner asks", () => {
    setMultiCursorCount("doc-1", 3);
    clearMultiCursorStatus("doc-2");
    expect(getMultiCursorStatusSnapshot()).toEqual({
      editorId: "doc-1",
      count: 3,
    });
    clearMultiCursorStatus("doc-1");
    expect(getMultiCursorStatusSnapshot()).toEqual({ editorId: null, count: 0 });
  });

  it("does not emit when clearing a non-owner and allows unsubscribe", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeMultiCursorStatus(listener);
    setMultiCursorCount("doc-1", 2);
    listener.mockClear();
    clearMultiCursorStatus("doc-other");
    expect(listener).not.toHaveBeenCalled();
    unsubscribe();
    setMultiCursorCount("doc-1", 4);
    expect(listener).not.toHaveBeenCalled();
  });

  it("floors fractional counts and rejects NaN", () => {
    setMultiCursorCount("doc-1", 3.9);
    expect(getMultiCursorStatusSnapshot().count).toBe(3);
    setMultiCursorCount("doc-1", Number.NaN);
    expect(getMultiCursorStatusSnapshot()).toEqual({ editorId: null, count: 0 });
  });
});
