import { describe, expect, it } from "vitest";
import type {
  DocumentSession,
  FolderOverviewFile,
  FolderOverviewFolder,
  FolderOverviewPrefs,
} from "../types/document";
import type { FolderRoot } from "../types/workspace";
import {
  OVERVIEW_SORT_LIMIT,
  absDirOf,
  breadcrumbSegments,
  compareOverviewEntries,
  createOverviewSession,
  defaultFolderOverviewPrefs,
  dirDisplayName,
  formatOverviewSize,
  formatOverviewTime,
  formatOverviewWords,
  isOverviewTab,
  isSafeRelDir,
  joinRelDir,
  matchesOverviewFilter,
  normalizeFolderOverviewPrefs,
  normalizeRelDir,
  overviewFileAbsPath,
  overviewFileTitle,
  overviewFileWordCount,
  overviewTabKey,
  overviewTabRootTag,
  overviewTabTitle,
  overviewTabsAffectedByPath,
  parentRelDir,
  partitionPinned,
  resolveOverviewRestoreTarget,
  resolveOverviewSort,
  resolveOverviewTargetAfterMove,
  sortOverviewFiles,
  sortOverviewFolders,
  toggleOverviewSort,
  withOverviewSort,
  withViewMode,
} from "./folderOverview";

function root(path: string, name = "Notes"): FolderRoot {
  return { path, name, collapsed: false, pinned: false };
}

function file(
  overrides: Partial<FolderOverviewFile> & Pick<FolderOverviewFile, "name">,
): FolderOverviewFile {
  const type = overrides.name.includes(".")
    ? overrides.name.slice(overrides.name.lastIndexOf(".") + 1).toLowerCase()
    : "";
  const kind = type === "md" || type === "markdown" ? "markdown" : "text";
  return {
    relPath: overrides.name,
    fileType: type || "md",
    kind,
    sizeBytes: 100,
    modifiedMs: 1000,
    summary: null,
    summaryTruncated: false,
    wordSample: null,
    wordCountTruncated: false,
    readable: true,
    isSymlink: false,
    linkBroken: false,
    ...overrides,
  };
}

describe("folder overview paths and tab identity", () => {
  it("normalizes relative directories without swallowing parent segments", () => {
    expect(normalizeRelDir("")).toBe("");
    expect(normalizeRelDir("\\docs\\sub\\")).toBe("docs/sub");
    expect(normalizeRelDir("/a//./b/")).toBe("a/b");
    expect(normalizeRelDir("a/../b")).toBe("a/../b");
  });

  it("validates safe relative directories", () => {
    expect(isSafeRelDir("")).toBe(true);
    expect(isSafeRelDir("docs/sub")).toBe(true);
    expect(isSafeRelDir("docs\\sub")).toBe(true);
    expect(isSafeRelDir("../secret")).toBe(false);
    expect(isSafeRelDir("docs/../secret")).toBe(false);
    expect(isSafeRelDir("/abs")).toBe(false);
    expect(isSafeRelDir("C:/abs")).toBe(false);
    expect(isSafeRelDir("c:relative")).toBe(false);
    expect(isSafeRelDir("docs/\0x")).toBe(false);
  });

  it("derives a case-insensitive dedupe key that keeps root identity", () => {
    expect(overviewTabKey("F:\\Notes\\", "Docs/Sub")).toBe(
      "overview:f:/notes::docs/sub",
    );
    expect(overviewTabKey("f:/notes", "docs\\sub\\")).toBe(
      overviewTabKey("F:/NOTES/", "Docs/Sub"),
    );
  });

  it("computes display names, breadcrumbs and parent links", () => {
    expect(dirDisplayName("根名", "")).toBe("根名");
    expect(dirDisplayName("Notes", "docs/子目录")).toBe("子目录");
    expect(overviewTabTitle("Notes", "docs/子目录")).toBe("概览 · 子目录");
    expect(parentRelDir("")).toBeNull();
    expect(parentRelDir("docs")).toBe("");
    expect(parentRelDir("docs/sub")).toBe("docs");
    expect(breadcrumbSegments("Notes", "docs/子目录")).toEqual([
      { label: "Notes", relDir: "" },
      { label: "docs", relDir: "docs" },
      { label: "子目录", relDir: "docs/子目录" },
    ]);
    expect(joinRelDir("docs", "sub")).toBe("docs/sub");
    expect(joinRelDir("", "sub")).toBe("sub");
    expect(absDirOf("F:\\Notes\\", "docs\\sub")).toBe("F:/Notes/docs/sub");
  });

  it("creates a clean overview session with the PRD shape", () => {
    const tab = createOverviewSession("F:/Notes", "Notes", "docs\\sub", {
      pinned: true,
    });
    expect(tab).toMatchObject({
      key: "overview:f:/notes::docs/sub",
      path: null,
      fileName: "概览 · sub",
      extension: "",
      editorKind: "text",
      content: "",
      diskSha256: "",
      encoding: "utf-8",
      eol: "lf",
      sizeBytes: 0,
      isLargeFile: false,
      isDirty: false,
      pinned: true,
      reloadVersion: 0,
      saveState: "clean",
      lastSavedAt: null,
      kind: "overview",
      overview: { rootPath: "F:/Notes", relDir: "docs/sub" },
    });
    expect(isOverviewTab(tab)).toBe(true);
    expect(isOverviewTab({ kind: "document" })).toBe(false);
    expect(isOverviewTab({})).toBe(false);
  });

  it("exposes root disambiguator only for overview tabs", () => {
    const tab = createOverviewSession("F:/Notes/Work", "Work", "");
    expect(overviewTabRootTag(tab)).toBe("Work");
    expect(overviewTabRootTag({ kind: "document" })).toBeNull();
    expect(
      overviewTabRootTag({ kind: "overview", overview: { rootPath: "", relDir: "" } }),
    ).toBeNull();
  });
});

describe("overview restore and lifecycle targeting", () => {
  it("recomputes owning root and relative directory after restore", () => {
    const roots = [root("F:/Notes"), root("F:/Notes/Work", "Work")];
    expect(
      resolveOverviewRestoreTarget(
        { rootPath: "f:/notes", relDir: "docs/Sub" },
        roots,
      ),
    ).toEqual({ rootPath: "F:/Notes", relDir: "docs/Sub" });
    // Nested root now owns the directory.
    expect(
      resolveOverviewRestoreTarget(
        { rootPath: "F:/Notes", relDir: "Work/项目" },
        roots,
      ),
    ).toEqual({ rootPath: "F:/Notes/Work", relDir: "项目" });
    expect(
      resolveOverviewRestoreTarget({ rootPath: "F:/Missing", relDir: "" }, roots),
    ).toBeNull();
    expect(
      resolveOverviewRestoreTarget({ rootPath: "F:/Notes", relDir: "../x" }, roots),
    ).toBeNull();
  });

  it("resolves moved directories and tab sets affected by a path", () => {
    const roots = [root("F:/Notes"), root("F:/Archive", "Archive")];
    expect(
      resolveOverviewTargetAfterMove(roots, "F:/Notes/docs", "F:/Archive/docs"),
    ).toEqual({ rootPath: "F:/Archive", relDir: "docs" });
    expect(
      resolveOverviewTargetAfterMove(roots, "F:/Notes/docs", "F:/Elsewhere/docs"),
    ).toBeNull();
    expect(
      resolveOverviewTargetAfterMove(roots, "F:/Notes/docs", "F:/Notes/renamed"),
    ).toEqual({ rootPath: "F:/Notes", relDir: "renamed" });

    const tabs: DocumentSession[] = [
      createOverviewSession("F:/Notes", "Notes", ""),
      createOverviewSession("F:/Notes", "Notes", "docs"),
      createOverviewSession("F:/Notes", "Notes", "docs/sub"),
      createOverviewSession("F:/Notes", "Notes", "docs2"),
    ];
    const affected = overviewTabsAffectedByPath(tabs, "F:/Notes/docs");
    expect(affected.rewrites.map((entry) => entry.tab.overview?.relDir)).toEqual([
      "docs",
      "docs/sub",
    ]);
    expect(affected.closes.map((entry) => entry.key)).toEqual([
      "overview:f:/notes::docs",
      "overview:f:/notes::docs/sub",
    ]);
  });
});

describe("overview sorting, pinning and filtering", () => {
  it("sorts folders by name with the shared locale collation", () => {
    const folders: FolderOverviewFolder[] = [
      { name: "b", relDir: "b", modifiedMs: 1, noteCount: 0, noteCountTruncated: false },
      { name: "a10", relDir: "a10", modifiedMs: 1, noteCount: 0, noteCountTruncated: false },
      { name: "A2", relDir: "A2", modifiedMs: 1, noteCount: 0, noteCountTruncated: false },
    ];
    expect(sortOverviewFolders(folders).map((entry) => entry.name)).toEqual([
      "A2",
      "a10",
      "b",
    ]);
  });

  it("sorts files by name, modified, size and words with nulls always last", () => {
    const files = [
      file({ name: "b.md", wordSample: "one two", sizeBytes: 300, modifiedMs: 10 }),
      file({ name: "a.md", wordSample: "one two three", sizeBytes: 100, modifiedMs: 30 }),
      file({ name: "c.txt", wordSample: null, sizeBytes: 200, modifiedMs: 20 }),
      file({
        name: "d.md",
        wordSample: null,
        readable: false,
        sizeBytes: 400,
        modifiedMs: 5,
      }),
    ];
    expect(sortOverviewFiles(files, { key: "name", dir: "asc" }).map((f) => f.name)).toEqual([
      "a.md",
      "b.md",
      "c.txt",
      "d.md",
    ]);
    expect(sortOverviewFiles(files, { key: "name", dir: "desc" }).map((f) => f.name)).toEqual([
      "d.md",
      "c.txt",
      "b.md",
      "a.md",
    ]);
    expect(sortOverviewFiles(files, { key: "modified", dir: "desc" }).map((f) => f.name)).toEqual([
      "a.md",
      "c.txt",
      "b.md",
      "d.md",
    ]);
    expect(sortOverviewFiles(files, { key: "size", dir: "asc" }).map((f) => f.name)).toEqual([
      "a.md",
      "c.txt",
      "b.md",
      "d.md",
    ]);
    // Non-markdown and unreadable entries have no word value and stay last both ways.
    expect(sortOverviewFiles(files, { key: "words", dir: "asc" }).map((f) => f.name)).toEqual([
      "b.md",
      "a.md",
      "c.txt",
      "d.md",
    ]);
    expect(sortOverviewFiles(files, { key: "words", dir: "desc" }).map((f) => f.name)).toEqual([
      "a.md",
      "b.md",
      "c.txt",
      "d.md",
    ]);
  });

  it("places folder nulls after files when comparing entries", () => {
    const folder: FolderOverviewFolder = {
      name: "folder",
      relDir: "folder",
      modifiedMs: 100,
      noteCount: 0,
      noteCountTruncated: false,
    };
    const text = file({ name: "a.txt", sizeBytes: 5 });
    expect(compareOverviewEntries({ key: "size", dir: "asc" }, text, folder)).toBeLessThan(0);
    expect(compareOverviewEntries({ key: "size", dir: "desc" }, text, folder)).toBeLessThan(0);
    expect(compareOverviewEntries({ key: "name", dir: "asc" }, folder, text)).toBeGreaterThan(0);
  });

  it("computes word values and word formatting", () => {
    const md = file({ name: "a.md", wordSample: "one two three" });
    expect(overviewFileWordCount(md)).toBeGreaterThan(0);
    const txt = file({ name: "a.txt", wordSample: "one two three" });
    expect(overviewFileWordCount(txt)).toBeNull();
    expect(formatOverviewWords(120, false)).toBe("120");
    expect(formatOverviewWords(120, true)).toBe("120+");
    expect(formatOverviewWords(null)).toBe("—");
  });

  it("partitions pinned files in pinnedPaths order and sorts the rest", () => {
    const files = [
      file({ name: "c.md" }),
      file({ name: "a.md" }),
      file({ name: "b.md" }),
    ];
    const result = partitionPinned(
      files,
      ["F:/Notes/b.md", "F:/Notes/c.md", "F:/Notes/missing.md"],
      "F:/Notes",
      { key: "name", dir: "desc" },
    );
    expect(result.pinned.map((f) => f.name)).toEqual(["b.md", "c.md"]);
    expect(result.unpinned.map((f) => f.name)).toEqual(["a.md"]);
    expect(overviewFileAbsPath("F:/Notes", files[0])).toBe("F:/Notes/c.md");
  });

  it("filters files and folders by name or relative path", () => {
    const entry = file({ name: "alpha.md", relPath: "docs/deep/alpha.md" });
    const folder: FolderOverviewFolder = {
      name: "项目",
      relDir: "docs/项目",
      modifiedMs: 0,
      noteCount: 2,
      noteCountTruncated: false,
    };
    expect(matchesOverviewFilter(entry, "")).toBe(true);
    expect(matchesOverviewFilter(entry, "ALPHA")).toBe(true);
    expect(matchesOverviewFilter(entry, "deep/")).toBe(true);
    expect(matchesOverviewFilter(entry, "other")).toBe(false);
    expect(matchesOverviewFilter(folder, "项目")).toBe(true);
    expect(matchesOverviewFilter(folder, "docs/")).toBe(true);
  });
});

describe("overview formatting helpers", () => {
  it("formats sizes, times, words and file titles", () => {
    expect(formatOverviewSize(0)).toBe("0 B");
    expect(formatOverviewSize(1023)).toBe("1023 B");
    expect(formatOverviewSize(1536)).toBe("1.5 KB");
    expect(formatOverviewSize(2 * 1024 * 1024)).toBe("2.0 MB");
    expect(formatOverviewSize(-1)).toBe("—");
    const stamp = new Date(2026, 0, 2, 3, 4, 5).getTime();
    expect(formatOverviewTime(stamp)).toBe("2026-01-02 03:04");
    expect(formatOverviewTime(0)).toBe("—");
    expect(formatOverviewTime(Number.NaN)).toBe("—");
    expect(overviewFileTitle(file({ name: "Note.MD" }))).toBe("Note");
    expect(overviewFileTitle(file({ name: "query.sql" }))).toBe("query");
    expect(
      overviewFileTitle(
        file({ name: "README", fileType: "", kind: "text" }),
      ),
    ).toBe("README");
  });
});

describe("folder overview preferences", () => {
  it("returns a defensive default and normalizes malformed persisted data", () => {
    expect(defaultFolderOverviewPrefs()).toEqual({
      version: 1,
      viewMode: "card",
      folderSorts: {},
    });
    expect(normalizeFolderOverviewPrefs(null)).toEqual(defaultFolderOverviewPrefs());
    expect(
      normalizeFolderOverviewPrefs({
        version: 99,
        viewMode: "bogus",
        folderSorts: {
          "F:\\Notes\\Docs": { key: "size", dir: "desc" },
          "": { key: "name", dir: "asc" },
          "F:/Notes/bad": { key: "nope", dir: "asc" },
          "F:/Notes/baddir": { key: "name", dir: "sideways" },
        },
      }),
    ).toEqual({
      version: 1,
      viewMode: "card",
      folderSorts: { "f:/notes/docs": { key: "size", dir: "desc" } },
    });
  });

  it("resolves per-directory sorts, toggles directions and defaults", () => {
    const prefs = defaultFolderOverviewPrefs();
    expect(resolveOverviewSort(prefs, "F:/Notes/Docs")).toEqual({
      key: "name",
      dir: "asc",
    });
    expect(toggleOverviewSort({ key: "name", dir: "asc" }, "name")).toEqual({
      key: "name",
      dir: "desc",
    });
    expect(toggleOverviewSort({ key: "name", dir: "asc" }, "modified")).toEqual({
      key: "modified",
      dir: "desc",
    });
    expect(toggleOverviewSort({ key: "modified", dir: "desc" }, "size")).toEqual({
      key: "size",
      dir: "desc",
    });
    expect(toggleOverviewSort({ key: "size", dir: "desc" }, "words")).toEqual({
      key: "words",
      dir: "desc",
    });
    expect(toggleOverviewSort({ key: "words", dir: "desc" }, "name")).toEqual({
      key: "name",
      dir: "asc",
    });
    const withSort = withOverviewSort(
      prefs,
      "F:/Notes/Docs",
      { key: "size", dir: "desc" },
    );
    expect(resolveOverviewSort(withSort, "f:/notes/docs")).toEqual({
      key: "size",
      dir: "desc",
    });
  });

  it("keeps at most 200 per-directory sorts, evicting the least recently used", () => {
    let prefs: FolderOverviewPrefs = defaultFolderOverviewPrefs();
    for (let i = 0; i < OVERVIEW_SORT_LIMIT; i += 1) {
      prefs = withOverviewSort(prefs, `F:/Notes/d${i}`, {
        key: "name",
        dir: "asc",
      });
    }
    // Touch the oldest key so it moves to the end and survives eviction.
    prefs = withOverviewSort(prefs, "F:/Notes/d0", { key: "name", dir: "desc" });
    prefs = withOverviewSort(prefs, "F:/Notes/extra", { key: "size", dir: "desc" });
    const keys = Object.keys(prefs.folderSorts);
    expect(keys).toHaveLength(OVERVIEW_SORT_LIMIT);
    expect(keys[0]).toBe("f:/notes/d2");
    expect(keys).toContain("f:/notes/d0");
    expect(keys).toContain("f:/notes/extra");
    expect(keys).not.toContain("f:/notes/d1");
  });

  it("updates the global view mode without dropping stored sorts", () => {
    const prefs = withOverviewSort(defaultFolderOverviewPrefs(), "F:/Notes", {
      key: "words",
      dir: "desc",
    });
    expect(withViewMode(prefs, "list")).toEqual({
      version: 1,
      viewMode: "list",
      folderSorts: { "f:/notes": { key: "words", dir: "desc" } },
    });
    expect(withViewMode(prefs, "list").folderSorts).toBeTypeOf("object");
  });
});
