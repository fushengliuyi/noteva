import { describe, expect, it } from "vitest";
import {
  applyRelocatedFilesToTabs,
  findOpenTabForRelocatedFile,
  reverseAssetMoves,
} from "./relocation";
import type { DocumentSession, RelocatedFile } from "../types/document";

function session(overrides: Partial<DocumentSession> = {}): DocumentSession {
  return {
    key: "F:/Notes/docs/a.md",
    path: "F:/Notes/docs/a.md",
    fileName: "a.md",
    extension: "md",
    editorKind: "md",
    content: "![x](assets/x.png)",
    diskSha256: "old-sha",
    encoding: "utf-8",
    eol: "lf",
    sizeBytes: 10,
    isLargeFile: false,
    isDirty: false,
    pinned: false,
    reloadVersion: 3,
    saveState: "clean",
    lastSavedAt: null,
    ...overrides,
  };
}

function relocated(path: string, content = "![x](../assets/x.png)"): RelocatedFile {
  return {
    path,
    content,
    sha256: "new-sha",
    sizeBytes: content.length,
    modifiedMs: 1234,
  };
}

describe("relocation tab sync", () => {
  it("finds a tab by its new path or through the pre-move prefix", () => {
    const tab = session();
    const file = relocated("F:\\Notes\\archive\\a.md");
    expect(findOpenTabForRelocatedFile([tab], file)).toBeNull();
    expect(
      findOpenTabForRelocatedFile([tab], file, {
        oldAbs: "F:/Notes/docs/a.md",
        newAbs: "F:\\Notes\\archive\\a.md",
      }),
    ).toBe(tab);

    const renamed = session({
      key: "F:\\Notes\\docs\\b.md",
      path: "F:\\Notes\\docs\\b.md",
      fileName: "b.md",
    });
    expect(findOpenTabForRelocatedFile([renamed], relocated("F:/Notes/docs/b.md"))).toBe(
      renamed,
    );
  });

  it("applies rewritten content without marking tabs dirty or touching others", () => {
    const active = session({ isDirty: true, saveState: "dirty", errorMessage: "boom" });
    const other = session({
      key: "F:/Notes/docs/other.md",
      path: "F:/Notes/docs/other.md",
      content: "unchanged",
    });
    const file = relocated("F:/Notes/docs/a.md");
    const next = applyRelocatedFilesToTabs([active, other], [file]);
    expect(next).not.toBe([active, other]);
    expect(next[0]).toMatchObject({
      key: active.key,
      path: active.path,
      content: file.content,
      diskSha256: "new-sha",
      sizeBytes: file.sizeBytes,
      isDirty: false,
      saveState: "clean",
      reloadVersion: 4,
    });
    expect(next[0].errorMessage).toBeUndefined();
    expect(next[1]).toBe(other);
  });

  it("returns the same array when no open tab matches", () => {
    const tabs = [session()];
    expect(applyRelocatedFilesToTabs(tabs, [relocated("F:/Notes/docs/missing.md")])).toBe(tabs);
    expect(applyRelocatedFilesToTabs(tabs, [])).toBe(tabs);
  });

  it("reverses asset records for undo restore hints", () => {
    expect(
      reverseAssetMoves([
        { from: "F:/Notes/docs/assets/pic.png", to: "F:/Notes/archive/assets/pic (2).png" },
      ]),
    ).toEqual([
      { from: "F:/Notes/archive/assets/pic (2).png", to: "F:/Notes/docs/assets/pic.png" },
    ]);
  });
});
