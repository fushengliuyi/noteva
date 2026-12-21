import { describe, expect, it } from "vitest";
import type { WorkspaceNote } from "../types/workspace";
import {
  filterWikiNotes,
  findWikiLinkAtOffset,
  formatWikiLink,
  matchWikiTrigger,
  parseWikiLinkInner,
  resolveWikiNote,
} from "./wikiLinks";

const notes: WorkspaceNote[] = [
  {
    relPath: "架构设计.md",
    fileName: "架构设计.md",
    title: "架构设计",
    absolutePath: "F:/Notes/架构设计.md",
  },
  {
    relPath: "docs/spec.md",
    fileName: "spec.md",
    title: "spec",
    absolutePath: "F:/Notes/docs/spec.md",
  },
];

describe("wiki link parsing", () => {
  it("parses plain, aliased, and heading links", () => {
    expect(parseWikiLinkInner("架构设计")).toEqual({
      target: "架构设计",
      label: null,
      heading: null,
    });
    expect(parseWikiLinkInner("架构设计|显示名")).toEqual({
      target: "架构设计",
      label: "显示名",
      heading: null,
    });
    expect(parseWikiLinkInner("架构设计#概览|别名")).toEqual({
      target: "架构设计",
      label: "别名",
      heading: "概览",
    });
    expect(parseWikiLinkInner("SPEC#Install")).toEqual({
      target: "SPEC",
      label: null,
      heading: "Install",
    });
    expect(parseWikiLinkInner("|alias")).toBeNull();
    expect(parseWikiLinkInner("  ")).toBeNull();
  });

  it("finds the link covering a click position", () => {
    const text = "见 [[架构设计|设计稿]] 的说明";
    const from = text.indexOf("[[");
    expect(findWikiLinkAtOffset(text, from)?.target).toBe("架构设计");
    expect(findWikiLinkAtOffset(text, from + 3)?.label).toBe("设计稿");
    expect(findWikiLinkAtOffset(text, from + "[[架构设计|设计稿]]".length)?.target).toBe(
      "架构设计",
    );
    expect(findWikiLinkAtOffset(text, 0)).toBeNull();
    expect(findWikiLinkAtOffset(text, text.length)).toBeNull();
    // Incomplete or nested brackets do not form a link.
    expect(findWikiLinkAtOffset("[[未闭合", 2)).toBeNull();
    expect(findWikiLinkAtOffset("[[]]", 1)).toBeNull();
  });

  it("detects the typed trigger before the caret", () => {
    expect(matchWikiTrigger("see [[架")).toEqual({ query: "架", length: 3 });
    expect(matchWikiTrigger("[[")).toEqual({ query: "", length: 2 });
    expect(matchWikiTrigger("[[done]]")).toBeNull();
    expect(matchWikiTrigger("[[note|alias")).toBeNull();
    expect(matchWikiTrigger("plain")).toBeNull();
  });

  it("resolves targets by title, file name, and relative sub-path", () => {
    expect(resolveWikiNote(notes, "架构设计")?.relPath).toBe("架构设计.md");
    expect(resolveWikiNote(notes, "架构设计.md")?.relPath).toBe("架构设计.md");
    expect(resolveWikiNote(notes, "SPEC")?.relPath).toBe("docs/spec.md");
    expect(resolveWikiNote(notes, "docs/spec")?.relPath).toBe("docs/spec.md");
    expect(resolveWikiNote(notes, "missing")).toBeNull();
    expect(resolveWikiNote(notes, "")).toBeNull();
  });

  it("prefers a same-directory note for bare targets", () => {
    const duplicated: WorkspaceNote[] = [
      {
        relPath: "a/note.md",
        fileName: "note.md",
        title: "note",
        absolutePath: "F:/Notes/a/note.md",
      },
      {
        relPath: "b/note.md",
        fileName: "note.md",
        title: "note",
        absolutePath: "F:/Notes/b/note.md",
      },
    ];
    expect(
      resolveWikiNote(duplicated, "NOTE", "F:/Notes/b/current.md")?.relPath,
    ).toBe("b/note.md");
    expect(
      resolveWikiNote(duplicated, "NOTE", "F:/Notes/c/current.md")?.relPath,
    ).toBe("a/note.md");
    // Explicit sub-paths still win regardless of the current folder.
    expect(
      resolveWikiNote(duplicated, "a/note", "F:/Notes/b/current.md")?.relPath,
    ).toBe("a/note.md");
  });

  it("formats the inserted link without duplicating extensions", () => {
    expect(formatWikiLink(notes[0])).toBe("[[架构设计]]");
    expect(formatWikiLink(notes[1])).toBe("[[spec]]");
  });

  it("filters and ranks workspace notes by title, file name and path", () => {
    const candidates = [
      {
        relPath: "notes/周报.md",
        fileName: "周报.md",
        title: "周报",
        absolutePath: "F:/Notes/notes/周报.md",
      },
      {
        relPath: "archive/周报-旧.md",
        fileName: "周报-旧.md",
        title: "周报-旧",
        absolutePath: "F:/Notes/archive/周报-旧.md",
      },
      {
        relPath: "spec/weekly.md",
        fileName: "weekly.md",
        title: "weekly",
        absolutePath: "F:/Notes/spec/weekly.md",
      },
    ];
    expect(filterWikiNotes(candidates, "").map((n) => n.title)).toEqual([
      "周报",
      "周报-旧",
      "weekly",
    ]);
    expect(filterWikiNotes(candidates, " 周报 ").map((n) => n.title)).toEqual([
      "周报",
      "周报-旧",
    ]);
    expect(filterWikiNotes(candidates, "weekly").map((n) => n.title)).toEqual([
      "weekly",
    ]);
    expect(filterWikiNotes(candidates, "archive").map((n) => n.title)).toEqual([
      "周报-旧",
    ]);
    expect(filterWikiNotes(candidates, "missing")).toEqual([]);
  });
});
