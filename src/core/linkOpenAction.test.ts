import { describe, expect, it } from "vitest";
import {
  hasSplitModifier,
  resolveSearchResultOpenIntent,
  searchResultOpenOptions,
  toOpenPathIntent,
} from "./linkOpenAction";

describe("resolveSearchResultOpenIntent", () => {
  it("opens in the current pane for a plain click or Enter", () => {
    expect(resolveSearchResultOpenIntent({ button: 0 })).toBe("current");
    expect(resolveSearchResultOpenIntent({})).toBe("current");
  });

  it("opens in the right split pane on Ctrl or Cmd activation", () => {
    expect(resolveSearchResultOpenIntent({ ctrlKey: true })).toBe("split");
    expect(resolveSearchResultOpenIntent({ metaKey: true, button: 0 })).toBe(
      "split",
    );
  });

  it("opens a background tab on middle click, even with modifiers", () => {
    expect(resolveSearchResultOpenIntent({ button: 1 })).toBe("background");
    expect(
      resolveSearchResultOpenIntent({ button: 1, ctrlKey: true }),
    ).toBe("background");
  });

  it("ignores non-primary buttons and unrelated modifiers", () => {
    expect(resolveSearchResultOpenIntent({ button: 2 })).toBe("current");
    expect(hasSplitModifier({})).toBe(false);
  });
});

describe("searchResultOpenOptions / toOpenPathIntent", () => {
  it("maps intents to component options", () => {
    expect(searchResultOpenOptions("current")).toBeUndefined();
    expect(searchResultOpenOptions("split")).toEqual({ split: true });
    expect(searchResultOpenOptions("background")).toEqual({
      background: true,
    });
  });

  it("maps component options to openPath options", () => {
    expect(toOpenPathIntent(undefined)).toEqual({});
    expect(toOpenPathIntent({ split: true })).toEqual({ split: true });
    expect(toOpenPathIntent({ background: true })).toEqual({
      activate: false,
    });
    // Split takes precedence if both flags ever reach the app.
    expect(toOpenPathIntent({ split: true, background: true })).toEqual({
      split: true,
    });
  });
});
