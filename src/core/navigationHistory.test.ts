import { describe, expect, it } from "vitest";
import {
  NAV_HISTORY_LIMIT,
  canGoBack,
  canGoForward,
  createNavigationHistory,
  currentNavigationEntry,
  pushNavigationEntry,
  remapNavigationHistory,
  stepBack,
  stepForward,
  updateCurrentScroll,
  type NavigationEntry,
} from "./navigationHistory";

function entry(tabKey: string, overrides: Partial<NavigationEntry> = {}): NavigationEntry {
  return { tabKey, path: tabKey, scrollTop: 0, target: null, ...overrides };
}

describe("navigationHistory", () => {
  it("starts empty with index -1 and no can-go flags", () => {
    const h = createNavigationHistory();
    expect(h).toEqual({ entries: [], index: -1 });
    expect(currentNavigationEntry(h)).toBeNull();
    expect(canGoBack(h)).toBe(false);
    expect(canGoForward(h)).toBe(false);
    expect(stepBack(h)).toBeNull();
    expect(stepForward(h)).toBeNull();
  });

  it("pushes entries immutably and tracks current/back/forward", () => {
    const h0 = createNavigationHistory();
    const h1 = pushNavigationEntry(h0, entry("a"));
    expect(h0.entries).toHaveLength(0);
    expect(h1.index).toBe(0);
    expect(currentNavigationEntry(h1)?.tabKey).toBe("a");
    expect(canGoBack(h1)).toBe(false);
    expect(canGoForward(h1)).toBe(false);

    const h2 = pushNavigationEntry(h1, entry("b"));
    expect(h2.entries.map((e) => e.tabKey)).toEqual(["a", "b"]);
    expect(h2.index).toBe(1);
    expect(canGoBack(h2)).toBe(true);
    expect(canGoForward(h2)).toBe(false);
  });

  it("dedupes identical tab + target by updating current scrollTop", () => {
    const h1 = pushNavigationEntry(createNavigationHistory(), entry("a", { scrollTop: 10 }));
    const h2 = pushNavigationEntry(
      h1,
      entry("a", { scrollTop: 42, target: { anchorHref: "#x" } }),
    );
    expect(h2.entries).toHaveLength(2);
    const h3 = pushNavigationEntry(
      h2,
      entry("a", { scrollTop: 99, target: { anchorHref: "#x" } }),
    );
    expect(h3.entries).toHaveLength(2);
    expect(h3.index).toBe(1);
    expect(h3.entries[1].scrollTop).toBe(99);

    // A different target on the same tab is a distinct entry.
    const h4 = pushNavigationEntry(
      h3,
      entry("a", { scrollTop: 5, target: { anchorHref: "#y" } }),
    );
    expect(h4.entries).toHaveLength(3);
    expect(h4.entries[2].scrollTop).toBe(5);
  });

  it("dedupes heading and line target signatures independently", () => {
    const h1 = pushNavigationEntry(
      createNavigationHistory(),
      entry("a", { target: { heading: { text: "Intro", occurrence: 0 } } }),
    );
    const h2 = pushNavigationEntry(
      h1,
      entry("a", { target: { heading: { text: "Intro", occurrence: 0 } }, scrollTop: 20 }),
    );
    expect(h2.entries).toHaveLength(1);
    expect(h2.entries[0].scrollTop).toBe(20);
    const h3 = pushNavigationEntry(
      h2,
      entry("a", { target: { heading: { text: "Intro", occurrence: 1 } } }),
    );
    expect(h3.entries).toHaveLength(2);

    const l1 = pushNavigationEntry(createNavigationHistory(), entry("b", { target: { line: 10, keyword: "foo" } }));
    const l2 = pushNavigationEntry(l1, entry("b", { target: { line: 10, keyword: "foo" }, scrollTop: 3 }));
    expect(l2.entries).toHaveLength(1);
    const l3 = pushNavigationEntry(l2, entry("b", { target: { line: 10, keyword: "bar" } }));
    expect(l3.entries).toHaveLength(2);
  });

  it("truncates the forward stack when pushing after stepping back", () => {
    const h1 = pushNavigationEntry(createNavigationHistory(), entry("a"));
    const h2 = pushNavigationEntry(h1, entry("b"));
    const h3 = pushNavigationEntry(h2, entry("c"));
    const back = stepBack(h3)!;
    expect(back.entry.tabKey).toBe("b");
    expect(back.history.index).toBe(1);
    expect(canGoForward(back.history)).toBe(true);

    const h4 = pushNavigationEntry(back.history, entry("d"));
    expect(h4.entries.map((e) => e.tabKey)).toEqual(["a", "b", "d"]);
    expect(h4.index).toBe(2);
    expect(canGoForward(h4)).toBe(false);
  });

  it("trims the oldest entries beyond NAV_HISTORY_LIMIT", () => {
    let history = createNavigationHistory();
    const total = NAV_HISTORY_LIMIT + 10;
    for (let i = 0; i < total; i += 1) {
      history = pushNavigationEntry(history, entry(`t${i}`));
    }
    expect(history.entries).toHaveLength(NAV_HISTORY_LIMIT);
    expect(history.index).toBe(NAV_HISTORY_LIMIT - 1);
    expect(history.entries[0].tabKey).toBe("t10");
    expect(history.entries[history.entries.length - 1].tabKey).toBe(`t${total - 1}`);
  });

  it("steps back/forward immutably and returns null at the boundaries", () => {
    const h1 = pushNavigationEntry(createNavigationHistory(), entry("a"));
    const h2 = pushNavigationEntry(h1, entry("b"));
    const back = stepBack(h2)!;
    expect(h2.index).toBe(1);
    expect(back.history.index).toBe(0);
    expect(back.entry.tabKey).toBe("a");
    expect(stepBack(back.history)).toBeNull();

    const forward = stepForward(back.history)!;
    expect(forward.history.index).toBe(1);
    expect(forward.entry.tabKey).toBe("b");
    expect(stepForward(forward.history)).toBeNull();
  });

  it("updates current scrollTop safely on empty stacks", () => {
    const empty = createNavigationHistory();
    expect(updateCurrentScroll(empty, 50)).toEqual(empty);
    const h = pushNavigationEntry(createNavigationHistory(), entry("a", { scrollTop: 1 }));
    const updated = updateCurrentScroll(h, 80);
    expect(updated.entries[0].scrollTop).toBe(80);
    expect(h.entries[0].scrollTop).toBe(1);
  });

  it("remaps an unsaved buffer history to its saved path", () => {
    const h = pushNavigationEntry(
      createNavigationHistory(),
      entry("untitled:2", { path: null, scrollTop: 40 }),
    );
    const next = remapNavigationHistory(h, (tabKey) =>
      tabKey === "untitled:2"
        ? { tabKey: "/notes/a.md", path: "/notes/a.md" }
        : null,
    );
    expect(next.entries).toEqual([
      { tabKey: "/notes/a.md", path: "/notes/a.md", scrollTop: 40, target: null },
    ]);
    expect(next.index).toBe(0);
    // Original history is untouched.
    expect(h.entries[0]).toMatchObject({ tabKey: "untitled:2", path: null });
  });

  it("remaps renamed/moved paths by prefix and leaves unrelated entries alone", () => {
    let h = pushNavigationEntry(createNavigationHistory(), entry("/old/a.md", { scrollTop: 1 }));
    h = pushNavigationEntry(h, entry("/other/b.md", { scrollTop: 2 }));
    h = pushNavigationEntry(h, entry("/old/sub/c.md", { scrollTop: 3 }));
    const next = remapNavigationHistory(h, (_tabKey, path) => {
      if (!path || !path.startsWith("/old/")) return null;
      const moved = `/new/${path.slice("/old/".length)}`;
      return { tabKey: moved, path: moved };
    });
    expect(next.entries.map((e) => e.tabKey)).toEqual([
      "/new/a.md",
      "/other/b.md",
      "/new/sub/c.md",
    ]);
    expect(next.entries.map((e) => e.path)).toEqual([
      "/new/a.md",
      "/other/b.md",
      "/new/sub/c.md",
    ]);
    expect(next.index).toBe(2);
    expect(h.entries[0].tabKey).toBe("/old/a.md");
  });

  it("merges adjacent entries that map to the same tabKey + target and keeps index", () => {
    let h = pushNavigationEntry(createNavigationHistory(), entry("/old/a.md", { scrollTop: 10 }));
    h = pushNavigationEntry(h, entry("/tmp/a.md", { scrollTop: 20 }));
    h = pushNavigationEntry(h, entry("/other/b.md", { scrollTop: 30 }));
    const remap = (tabKey: string) =>
      tabKey === "/old/a.md" || tabKey === "/tmp/a.md"
        ? { tabKey: "/new/a.md", path: "/new/a.md" }
        : null;
    // Current entry is the second duplicate: its data wins in the merge.
    const back = stepBack(h)!;
    expect(back.history.index).toBe(1);
    const merged = remapNavigationHistory(back.history, remap);
    expect(merged.entries).toHaveLength(2);
    expect(merged.entries[0]).toMatchObject({ tabKey: "/new/a.md", scrollTop: 20 });
    expect(merged.index).toBe(0);

    // Current entry after the merged pair: index shifts down by one.
    const h2 = pushNavigationEntry(h, entry("/other/c.md", { scrollTop: 40 }));
    const merged2 = remapNavigationHistory(h2, remap);
    expect(merged2.entries.map((e) => e.tabKey)).toEqual([
      "/new/a.md",
      "/other/b.md",
      "/other/c.md",
    ]);
    expect(merged2.index).toBe(2);
  });

  it("keeps adjacent entries with different targets distinct after remap", () => {
    let h = pushNavigationEntry(createNavigationHistory(), entry("untitled:1", { path: null, target: { anchorHref: "#a" } }));
    h = pushNavigationEntry(h, entry("untitled:1", { path: null, target: { heading: { text: "B", occurrence: 0 } } }));
    const next = remapNavigationHistory(h, (tabKey) =>
      tabKey === "untitled:1"
        ? { tabKey: "/notes/a.md", path: "/notes/a.md" }
        : null,
    );
    expect(next.entries).toHaveLength(2);
    expect(next.index).toBe(1);
  });
});
