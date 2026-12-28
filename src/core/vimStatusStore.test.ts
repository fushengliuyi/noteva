import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearVimModeStatus,
  getVimStatusSnapshot,
  resetVimStatusStoreForTests,
  setVimModeStatus,
  subscribeVimModeStatus,
} from "./vimStatusStore";

describe("vimStatusStore", () => {
  beforeEach(() => {
    resetVimStatusStoreForTests();
  });

  it("starts empty", () => {
    expect(getVimStatusSnapshot()).toEqual({ editorId: null, mode: null });
  });

  it("publishes the focused editor mode and notifies subscribers", () => {
    const listener = vi.fn();
    subscribeVimModeStatus(listener);
    setVimModeStatus("doc-1", "normal");
    expect(getVimStatusSnapshot()).toEqual({ editorId: "doc-1", mode: "normal" });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("ignores identical snapshots", () => {
    const listener = vi.fn();
    subscribeVimModeStatus(listener);
    setVimModeStatus("doc-1", "normal");
    setVimModeStatus("doc-1", "normal");
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("transitions through all four modes for the owner", () => {
    setVimModeStatus("doc-1", "normal");
    setVimModeStatus("doc-1", "visual");
    setVimModeStatus("doc-1", "visual-line");
    setVimModeStatus("doc-1", "insert");
    expect(getVimStatusSnapshot()).toEqual({ editorId: "doc-1", mode: "insert" });
  });

  it("a newer publisher takes ownership", () => {
    setVimModeStatus("doc-1", "normal");
    setVimModeStatus("doc-2", "visual");
    expect(getVimStatusSnapshot()).toEqual({ editorId: "doc-2", mode: "visual" });
  });

  it("clearing a non-owner is ignored", () => {
    setVimModeStatus("doc-1", "normal");
    clearVimModeStatus("doc-2");
    expect(getVimStatusSnapshot()).toEqual({ editorId: "doc-1", mode: "normal" });
  });

  it("clearing the owner resets and notifies", () => {
    const listener = vi.fn();
    subscribeVimModeStatus(listener);
    setVimModeStatus("doc-1", "normal");
    clearVimModeStatus("doc-1");
    expect(getVimStatusSnapshot()).toEqual({ editorId: null, mode: null });
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("clearing when already empty does not notify", () => {
    const listener = vi.fn();
    subscribeVimModeStatus(listener);
    clearVimModeStatus("doc-1");
    expect(listener).not.toHaveBeenCalled();
  });

  it("set with null clears only the owner", () => {
    setVimModeStatus("doc-1", "normal");
    setVimModeStatus("doc-2", null);
    expect(getVimStatusSnapshot()).toEqual({ editorId: "doc-1", mode: "normal" });
    setVimModeStatus("doc-1", null);
    expect(getVimStatusSnapshot()).toEqual({ editorId: null, mode: null });
  });

  it("unsubscribe stops notifications", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeVimModeStatus(listener);
    unsubscribe();
    setVimModeStatus("doc-1", "normal");
    expect(listener).not.toHaveBeenCalled();
  });

  it("reset clears the state for tests", () => {
    setVimModeStatus("doc-1", "normal");
    resetVimStatusStoreForTests();
    expect(getVimStatusSnapshot()).toEqual({ editorId: null, mode: null });
  });
});
