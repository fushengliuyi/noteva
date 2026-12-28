import { describe, expect, it } from "vitest";
import type { SessionRootSnapshot, SessionSnapshot } from "../types/document";
import type { FolderRoot } from "../types/workspace";
import {
  addRootToList,
  baseNameOfPath,
  buildSessionRoots,
  findRootForPath,
  migrateSessionSnapshot,
  removeRootFromList,
  resolveActiveRootKey,
  rootKeyOf,
  setRootCollapsed,
  setRootPinned,
  sortRootsForDisplay,
} from "./folderRoots";

function root(path: string, overrides: Partial<FolderRoot> = {}): FolderRoot {
  return {
    path,
    name: overrides.name ?? baseNameOfPath(path),
    collapsed: overrides.collapsed ?? false,
    pinned: overrides.pinned ?? false,
  };
}

describe("rootKeyOf", () => {
  it("normalizes separators, case, trailing slashes and verbatim prefixes", () => {
    expect(rootKeyOf("F:\\Notes\\")).toBe("f:/notes");
    expect(rootKeyOf("F:/Notes")).toBe("f:/notes");
    expect(rootKeyOf("f:/NOTES///")).toBe("f:/notes");
    expect(rootKeyOf("\\\\?\\F:\\Notes\\Sub\\")).toBe("f:/notes/sub");
    expect(rootKeyOf("//?/F:/Notes")).toBe("f:/notes");
    expect(rootKeyOf("\\\\?\\UNC\\server\\share\\Docs\\")).toBe(
      "//server/share/docs",
    );
    expect(rootKeyOf("//?/UNC/server/share/Docs")).toBe("//server/share/docs");
    expect(rootKeyOf("\\\\Server\\Share")).toBe("//server/share");
  });
});

describe("baseNameOfPath", () => {
  it("returns the last segment and tolerates trailing separators", () => {
    expect(baseNameOfPath("F:/Notes")).toBe("Notes");
    expect(baseNameOfPath("F:/Notes/")).toBe("Notes");
    expect(baseNameOfPath("F:\\Notes\\Sub\\")).toBe("Sub");
    expect(baseNameOfPath("F:/")).toBe("F:");
    expect(baseNameOfPath("")).toBe("");
  });
});

describe("findRootForPath", () => {
  const notes = root("F:/Notes");
  const notes2 = root("F:/Notes2");
  const misc = root("F:/Misc");
  const roots = [notes, misc, notes2];

  it("matches at a path boundary and rejects sibling prefixes", () => {
    expect(findRootForPath(roots, "F:/notes/a.md")).toBe(notes);
    expect(findRootForPath(roots, "F:/Notes2/a.md")).toBe(notes2);
    expect(findRootForPath(roots, "F:/Notes2/a.md")).not.toBe(notes);
    expect(findRootForPath([notes], "F:/Notes2/a.md")).toBeNull();
    expect(findRootForPath([notes], "F:/NotesOld/a.md")).toBeNull();
  });

  it("prefers the longest prefix for nested roots and matches root equality", () => {
    const sub = root("F:/Notes/Sub");
    const nested = [notes, sub];
    expect(findRootForPath(nested, "F:/Notes/Sub/a.md")).toBe(sub);
    expect(findRootForPath(nested, "F:/Notes/Sub/Deep/a.md")).toBe(sub);
    expect(findRootForPath(nested, "F:/Notes/a.md")).toBe(notes);
    expect(findRootForPath(nested, "F:/Notes/Sub")).toBe(sub);
    expect(findRootForPath(nested, "F:/Notes")).toBe(notes);
  });

  it("normalizes trailing slashes, verbatim prefixes and separators", () => {
    const trailing = root("F:/Notes/");
    expect(findRootForPath([trailing], "F:/Notes/a.md")).toBe(trailing);
    expect(findRootForPath([trailing], "f:\\notes\\a.md")).toBe(trailing);
    expect(findRootForPath([notes], "\\\\?\\F:\\Notes\\a.md")).toBe(notes);
    expect(findRootForPath([notes], "//?/F:/Notes/a.md")).toBe(notes);
  });

  it("returns null when nothing matches or the list is empty", () => {
    expect(findRootForPath(roots, "F:/Other/a.md")).toBeNull();
    expect(findRootForPath([], "F:/Notes/a.md")).toBeNull();
    expect(findRootForPath(roots, "")).toBeNull();
  });
});

describe("sortRootsForDisplay", () => {
  it("keeps pinned roots first in open order and unpinned roots in open order", () => {
    const a = root("F:/A");
    const b = root("F:/B", { pinned: true });
    const c = root("F:/C", { pinned: true });
    const d = root("F:/D");
    expect(sortRootsForDisplay([a, b, c, d]).map((r) => r.path)).toEqual([
      "F:/B",
      "F:/C",
      "F:/A",
      "F:/D",
    ]);
  });

  it("restores the original position when a root is unpinned", () => {
    const a = root("F:/A");
    const b = root("F:/B");
    const c = root("F:/C");
    const pinned = setRootPinned([a, b, c], rootKeyOf("F:/C"), true);
    expect(sortRootsForDisplay(pinned).map((r) => r.path)).toEqual([
      "F:/C",
      "F:/A",
      "F:/B",
    ]);
    const unpinned = setRootPinned(pinned, rootKeyOf("F:/C"), false);
    expect(sortRootsForDisplay(unpinned).map((r) => r.path)).toEqual([
      "F:/A",
      "F:/B",
      "F:/C",
    ]);
  });

  it("does not mutate the input array or roots", () => {
    const input = [root("F:/A"), root("F:/B", { pinned: true })];
    const sorted = sortRootsForDisplay(input);
    expect(sorted).not.toBe(input);
    expect(input.map((r) => r.path)).toEqual(["F:/A", "F:/B"]);
  });
});

describe("addRootToList", () => {
  it("appends a new root with defaults and a name fallback", () => {
    const existing = [root("F:/A")];
    const added = addRootToList(existing, "F:/B/");
    expect(added.added).toBe(true);
    expect(added.index).toBe(1);
    expect(added.roots).toHaveLength(2);
    expect(added.roots[1]).toEqual({
      path: "F:/B/",
      name: "B",
      collapsed: false,
      pinned: false,
    });
    expect(existing).toHaveLength(1);
  });

  it("uses a trimmed explicit name and falls back when empty", () => {
    expect(addRootToList([], "F:/B", "  Work  ").roots[0].name).toBe("Work");
    expect(addRootToList([], "F:/B", "   ").roots[0].name).toBe("B");
  });

  it("treats same-path, case, trailing slash and verbatim variants as duplicates", () => {
    const existing = [root("F:/A"), root("F:/Notes")];
    for (const variant of [
      "F:/Notes",
      "f:/notes",
      "F:/Notes/",
      "F:\\Notes\\",
      "\\\\?\\F:\\Notes",
    ]) {
      const result = addRootToList(existing, variant);
      expect(result.added).toBe(false);
      expect(result.index).toBe(1);
      expect(result.roots.map((r) => r.path)).toEqual(["F:/A", "F:/Notes"]);
    }
  });

  it("allows nested roots as distinct entries", () => {
    const existing = [root("F:/Notes")];
    const result = addRootToList(existing, "F:/Notes/Sub");
    expect(result.added).toBe(true);
    expect(result.roots.map((r) => r.path)).toEqual([
      "F:/Notes",
      "F:/Notes/Sub",
    ]);
  });
});

describe("removeRootFromList / setRootPinned / setRootCollapsed", () => {
  const roots = [root("F:/A"), root("F:/B"), root("F:/C")];

  it("removes by normalized key and leaves the list unchanged when absent", () => {
    const removed = removeRootFromList(roots, rootKeyOf("F:/B/"));
    expect(removed.map((r) => r.path)).toEqual(["F:/A", "F:/C"]);
    expect(roots).toHaveLength(3);
    const same = removeRootFromList(roots, rootKeyOf("F:/Missing"));
    expect(same.map((r) => r.path)).toEqual(["F:/A", "F:/B", "F:/C"]);
    expect(same).not.toBe(roots);
  });

  it("pins/collapses by normalized key without mutating other roots", () => {
    const pinned = setRootPinned(roots, rootKeyOf("f:/b/"), true);
    expect(pinned.find((r) => r.path === "F:/B")?.pinned).toBe(true);
    expect(pinned.find((r) => r.path === "F:/A")?.pinned).toBe(false);
    expect(roots[1].pinned).toBe(false);

    const collapsed = setRootCollapsed(roots, rootKeyOf("F:/C"), true);
    expect(collapsed.find((r) => r.path === "F:/C")?.collapsed).toBe(true);
    expect(collapsed.find((r) => r.path === "F:/A")?.collapsed).toBe(false);

    const missPin = setRootPinned(roots, rootKeyOf("F:/Nope"), true);
    expect(missPin.map((r) => r.pinned)).toEqual([false, false, false]);
    const missCollapse = setRootCollapsed(roots, rootKeyOf("F:/Nope"), true);
    expect(missCollapse.map((r) => r.collapsed)).toEqual([false, false, false]);
  });
});

describe("migrateSessionSnapshot", () => {
  const tabs = [
    {
      path: "F:/Notes/a.md",
      fileName: "a.md",
      content: "hi",
      encoding: "utf-8" as const,
      eol: "lf" as const,
      dirty: false,
    },
  ];

  it("returns defaults for null/undefined input", () => {
    const expected = {
      roots: [],
      searchScope: "active",
      tabs: [],
      activeTab: null,
      sidebarOpen: true,
      split: null,
    };
    expect(migrateSessionSnapshot(null)).toEqual(expected);
    expect(migrateSessionSnapshot(undefined)).toEqual(expected);
  });

  it("synthesizes a single root from a legacy folder snapshot", () => {
    const legacy: SessionSnapshot = {
      folder: "F:/Notes",
      activeTab: "F:/Notes/a.md",
      sidebarOpen: false,
      tabs,
      split: {
        ratio: 0.5,
        activePane: "right",
        leftOrder: ["F:/Notes/a.md"],
        rightOrder: [],
        leftActive: "F:/Notes/a.md",
        rightActive: null,
      },
    };
    const migrated = migrateSessionSnapshot(legacy);
    expect(migrated.roots).toEqual([
      {
        path: "F:/Notes",
        name: "Notes",
        collapsed: false,
        pinned: false,
      },
    ]);
    expect(migrated.searchScope).toBe("active");
    expect(migrated.tabs).toEqual(tabs);
    expect(migrated.activeTab).toBe("F:/Notes/a.md");
    expect(migrated.sidebarOpen).toBe(false);
    expect(migrated.split).toEqual(legacy.split);
  });

  it("prefers roots and keeps order, flags and names", () => {
    const raw = {
      folder: "F:/Stale",
      roots: [
        { path: "F:/A", name: "Alpha", collapsed: true, pinned: false },
        { path: "F:/B", name: "", collapsed: 1, pinned: "yes" },
      ],
      searchScope: "all",
      activeTab: null,
      sidebarOpen: true,
      tabs,
      split: null,
      unknownField: { nested: true },
    } as unknown as SessionSnapshot;
    const migrated = migrateSessionSnapshot(raw);
    expect(migrated.roots).toEqual([
      { path: "F:/A", name: "Alpha", collapsed: true, pinned: false },
      { path: "F:/B", name: "B", collapsed: true, pinned: true },
    ]);
    expect(migrated.searchScope).toBe("all");
    expect(migrated.split).toBeNull();
  });

  it("synthesizes from folder when roots is empty, invalid or non-array", () => {
    for (const roots of [[], "bad", null, undefined, {}]) {
      const raw = {
        folder: "F:/Notes/",
        roots,
        searchScope: "all",
        activeTab: null,
        sidebarOpen: true,
        tabs: [],
      } as unknown as SessionSnapshot;
      const migrated = migrateSessionSnapshot(raw);
      expect(migrated.roots).toEqual([
        { path: "F:/Notes/", name: "Notes", collapsed: false, pinned: false },
      ]);
      expect(migrated.searchScope).toBe("all");
    }
  });

  it("returns zero roots when both roots and folder are empty", () => {
    const raw = {
      folder: null,
      roots: [],
      activeTab: null,
      sidebarOpen: true,
      tabs: [],
    } as SessionSnapshot;
    expect(migrateSessionSnapshot(raw).roots).toEqual([]);
    expect(migrateSessionSnapshot({ ...raw, folder: "   " }).roots).toEqual([]);
    expect(migrateSessionSnapshot({ ...raw, folder: "" }).roots).toEqual([]);
  });

  it("skips invalid root entries and dedupes by normalized key keeping the first", () => {
    const raw = {
      folder: null,
      roots: [
        null,
        "text",
        { name: "No path" },
        { path: "   " },
        { path: 42 },
        { path: "F:/A", name: "First" },
        { path: "f:/a/", name: "Duplicate" },
        { path: "\\\\?\\F:\\A" },
        { path: "F:/B", pinned: true },
      ],
      activeTab: null,
      sidebarOpen: true,
      tabs: [],
    } as unknown as SessionSnapshot;
    const migrated = migrateSessionSnapshot(raw);
    expect(migrated.roots).toEqual([
      { path: "F:/A", name: "First", collapsed: false, pinned: false },
      { path: "F:/B", name: "B", collapsed: false, pinned: true },
    ]);
  });

  it("falls back to active for invalid searchScope and defaults missing fields", () => {
    for (const value of ["bogus", "", null, 1, "ALL", undefined]) {
      const raw = {
        folder: null,
        roots: [],
        searchScope: value,
      } as unknown as SessionSnapshot;
      const migrated = migrateSessionSnapshot(raw);
      expect(migrated.searchScope).toBe("active");
      expect(migrated.tabs).toEqual([]);
      expect(migrated.activeTab).toBeNull();
      expect(migrated.sidebarOpen).toBe(true);
      expect(migrated.split).toBeNull();
    }
  });

  it("preserves tabs, split and sidebarOpen=false", () => {
    const split = {
      ratio: 0.4,
      activePane: "left" as const,
      leftOrder: ["F:/Notes/a.md"],
      rightOrder: [],
      leftActive: "F:/Notes/a.md",
      rightActive: null,
    };
    const migrated = migrateSessionSnapshot({
      folder: null,
      roots: [],
      activeTab: "F:/Notes/a.md",
      sidebarOpen: false,
      tabs,
      split,
    });
    expect(migrated.tabs).toEqual(tabs);
    expect(migrated.split).toEqual(split);
    expect(migrated.sidebarOpen).toBe(false);
    expect(migrated.activeTab).toBe("F:/Notes/a.md");
  });
});

describe("buildSessionRoots", () => {
  it("emits all four persisted fields in order", () => {
    const roots: FolderRoot[] = [
      { path: "F:/B", name: "Beta", collapsed: true, pinned: true },
      { path: "F:/A", name: "Alpha", collapsed: false, pinned: false },
    ];
    const snapshot: SessionRootSnapshot[] = buildSessionRoots(roots);
    expect(snapshot).toEqual([
      { path: "F:/B", name: "Beta", collapsed: true, pinned: true },
      { path: "F:/A", name: "Alpha", collapsed: false, pinned: false },
    ]);
    // round-trips through migrateSessionSnapshot
    expect(migrateSessionSnapshot({ folder: null, roots: snapshot, activeTab: null, sidebarOpen: true, tabs: [] }).roots).toEqual(roots);
  });
});

describe("resolveActiveRootKey", () => {
  const a = root("F:/A");
  const b = root("F:/B", { pinned: true });
  const c = root("F:/C");

  it("follows the active tab's owning root first", () => {
    expect(resolveActiveRootKey([a, b, c], "F:/C/doc.md", rootKeyOf("F:/A"))).toBe(
      rootKeyOf("F:/C"),
    );
  });

  it("falls back to the last interacted root, then the first displayed root", () => {
    expect(resolveActiveRootKey([a, b, c], null, rootKeyOf("F:/C"))).toBe(
      rootKeyOf("F:/C"),
    );
    // Pinned root B is first in display order.
    expect(resolveActiveRootKey([a, b, c], null, null)).toBe(rootKeyOf("F:/B"));
    expect(resolveActiveRootKey([a, c], null, rootKeyOf("F:/B"))).toBe(
      rootKeyOf("F:/A"),
    );
  });

  it("falls back when the active tab is outside every root", () => {
    expect(
      resolveActiveRootKey([a, b, c], "F:/Loose/file.md", rootKeyOf("F:/C")),
    ).toBe(rootKeyOf("F:/C"));
    expect(
      resolveActiveRootKey([a, b, c], "F:/Loose/file.md", null),
    ).toBe(rootKeyOf("F:/B"));
    expect(resolveActiveRootKey([a, b, c], "F:/A2/x.md", null)).toBe(
      rootKeyOf("F:/B"),
    );
  });

  it("returns null for an empty root list", () => {
    expect(resolveActiveRootKey([], "F:/A/x.md", "f:/a")).toBeNull();
  });
});
