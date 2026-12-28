import { describe, expect, it } from "vitest";
import type { SessionTabSnapshot } from "../types/document";
import type { FolderRoot } from "../types/workspace";
import { buildSessionSnapshot } from "./sessionSnapshot";

const tabs: SessionTabSnapshot[] = [
  {
    path: "F:/Notes/a.md",
    fileName: "a.md",
    content: "hello",
    encoding: "utf-8",
    eol: "lf",
    dirty: false,
  },
];

describe("buildSessionSnapshot", () => {
  it("double-writes roots and the first root as folder, plus searchScope", () => {
    const roots: FolderRoot[] = [
      { path: "F:/Notes", name: "Notes", collapsed: true, pinned: true },
      { path: "F:/Work", name: "Work", collapsed: false, pinned: false },
    ];
    const split = {
      ratio: 0.5,
      activePane: "left" as const,
      leftOrder: ["F:/Notes/a.md"],
      rightOrder: [],
      leftActive: "F:/Notes/a.md",
      rightActive: null,
    };
    const snapshot = buildSessionSnapshot({
      roots,
      searchScope: "all",
      activeTab: "F:/Notes/a.md",
      sidebarOpen: false,
      tabs,
      split,
    });
    expect(snapshot).toEqual({
      folder: "F:/Notes",
      roots: [
        { path: "F:/Notes", name: "Notes", collapsed: true, pinned: true },
        { path: "F:/Work", name: "Work", collapsed: false, pinned: false },
      ],
      searchScope: "all",
      activeTab: "F:/Notes/a.md",
      sidebarOpen: false,
      tabs,
      split,
    });
  });

  it("writes folder:null and empty roots when no root is open", () => {
    const snapshot = buildSessionSnapshot({
      roots: [],
      searchScope: "active",
      activeTab: null,
      sidebarOpen: true,
      tabs: [],
      split: null,
    });
    expect(snapshot).toEqual({
      folder: null,
      roots: [],
      searchScope: "active",
      activeTab: null,
      sidebarOpen: true,
      tabs: [],
      split: null,
    });
  });

  it("never persists tree data on the root entries", () => {
    const roots: FolderRoot[] = [
      { path: "F:/Notes", name: "Notes", collapsed: false, pinned: false },
    ];
    const snapshot = buildSessionSnapshot({
      roots,
      searchScope: "active",
      activeTab: null,
      sidebarOpen: true,
      tabs: [],
      split: null,
    });
    expect(Object.keys(snapshot.roots![0]).sort()).toEqual([
      "collapsed",
      "name",
      "path",
      "pinned",
    ]);
    expect(snapshot.roots).not.toBe(roots);
  });

  it("passes overview tab fields through and keeps legacy tabs untouched", () => {
    const overviewTab: SessionTabSnapshot = {
      path: null,
      fileName: "概览 · Notes",
      content: "",
      encoding: "utf-8",
      eol: "lf",
      dirty: false,
      pinned: true,
      scrollTop: 0,
      modifiedMs: null,
      createdMs: null,
      kind: "overview",
      overviewRootPath: "F:/Notes",
      overviewRelDir: "Archive",
    };
    const legacyTab: SessionTabSnapshot = {
      path: "F:/Notes/a.md",
      fileName: "a.md",
      content: "hello",
      encoding: "utf-8",
      eol: "lf",
      dirty: false,
    };
    const roots: FolderRoot[] = [
      { path: "F:/Notes", name: "Notes", collapsed: false, pinned: false },
    ];
    const snapshot = buildSessionSnapshot({
      roots,
      searchScope: "active",
      activeTab: overviewTab.fileName,
      sidebarOpen: true,
      tabs: [overviewTab, legacyTab],
      split: null,
    });
    expect(snapshot.tabs[0]).toEqual(overviewTab);
    expect(snapshot.tabs[0]).toMatchObject({
      path: null,
      kind: "overview",
      overviewRootPath: "F:/Notes",
      overviewRelDir: "Archive",
      dirty: false,
      pinned: true,
    });
    expect(snapshot.tabs[1]).toEqual(legacyTab);
    expect("kind" in snapshot.tabs[1]).toBe(false);
    expect("kind" in snapshot.tabs[0]).toBe(true);
  });
});
