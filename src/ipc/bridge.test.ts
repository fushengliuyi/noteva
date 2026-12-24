// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { ipc } from "./bridge";

afterEach(() => {
  vi.restoreAllMocks();
});

function save(path: string, content: string) {
  return ipc.saveDocument({ path, content, eol: "lf", encoding: "utf-8" });
}

describe("browser mock createdTimes bookkeeping", () => {
  it("keeps createdMs across file renames and clears it when trashed", async () => {
    let now = 1_700_000_100_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const oldPath = "F:/Notes/mock-created-rename-a.md";
    const newPath = "F:/Notes/mock-created-rename-b.md";

    const saved = await save(oldPath, "a");
    expect(saved.createdMs).toBe(now);
    const created = saved.createdMs;

    await ipc.renamePath(oldPath, newPath);
    now += 5_000;
    const renamed = await ipc.readDocument(newPath);
    expect(renamed.createdMs).toBe(created);
    expect(renamed.modifiedMs).toBe(1_700_000_100_000);
    await expect(ipc.readDocument(oldPath)).rejects.toThrow();

    // Saving the renamed path keeps the original creation time.
    now += 5_000;
    const resaved = await save(newPath, "a2");
    expect(resaved.createdMs).toBe(created);

    await ipc.trashPath(newPath);
    await expect(ipc.readDocument(newPath)).rejects.toThrow();
    const freshTime = now + 10_000;
    now = freshTime;
    const recreated = await save(newPath, "fresh");
    expect(recreated.createdMs).toBe(freshTime);
    expect(recreated.createdMs).not.toBe(created);
  });

  it("migrates createdTimes for every file under a renamed directory prefix", async () => {
    let now = 1_700_000_200_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const oldDir = "F:/Notes/mock-dir-old";
    const newDir = "F:/Notes/mock-dir-new";
    const aOld = `${oldDir}/a.md`;
    const bOld = `${oldDir}/sub/b.md`;

    const a = await save(aOld, "a");
    now += 1_000;
    const b = await save(bOld, "b");
    await ipc.renamePath(oldDir, newDir);

    const aNew = await ipc.readDocument(`${newDir}/a.md`);
    const bNew = await ipc.readDocument(`${newDir}/sub/b.md`);
    expect(aNew.createdMs).toBe(a.createdMs);
    expect(bNew.createdMs).toBe(b.createdMs);
    await expect(ipc.readDocument(aOld)).rejects.toThrow();
    await expect(ipc.readDocument(bOld)).rejects.toThrow();
  });

  it("moves createdTimes with movePathEntry", async () => {
    let now = 1_700_000_300_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const source = "F:/Notes/mock-move-source.md";
    const destDir = "F:/Notes/mock-move-dest";
    const saved = await save(source, "move me");

    const result = await ipc.movePathEntry(source, destDir);
    expect(result.finalPath).toBe(`${destDir}/mock-move-source.md`);
    const moved = await ipc.readDocument(result.finalPath);
    expect(moved.createdMs).toBe(saved.createdMs);
    await expect(ipc.readDocument(source)).rejects.toThrow();
  });

  it("moves createdTimes for every file under a moved directory prefix", async () => {
    let now = 1_700_000_350_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const sourceDir = "F:/Notes/mock-move-dir-src";
    const destParent = "F:/Notes/mock-move-dir-dest";
    const firstOld = `${sourceDir}/a.md`;
    const secondOld = `${sourceDir}/nested/b.md`;

    const first = await save(firstOld, "a");
    now += 2_000;
    const second = await save(secondOld, "b");
    const result = await ipc.movePathEntry(sourceDir, destParent);
    expect(result.finalPath).toBe(`${destParent}/mock-move-dir-src`);

    const firstNew = await ipc.readDocument(`${result.finalPath}/a.md`);
    const secondNew = await ipc.readDocument(`${result.finalPath}/nested/b.md`);
    expect(firstNew.createdMs).toBe(first.createdMs);
    expect(secondNew.createdMs).toBe(second.createdMs);
    await expect(ipc.readDocument(firstOld)).rejects.toThrow();
    await expect(ipc.readDocument(secondOld)).rejects.toThrow();
  });

  it("clears createdTimes under a trashed directory prefix", async () => {
    let now = 1_700_000_370_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const dir = "F:/Notes/mock-trash-dir";
    const fileA = `${dir}/a.md`;
    const fileB = `${dir}/nested/b.md`;
    const savedA = await save(fileA, "a");
    now += 1_000;
    await save(fileB, "b");

    await ipc.trashPath(dir);
    await expect(ipc.readDocument(fileA)).rejects.toThrow();
    await expect(ipc.readDocument(fileB)).rejects.toThrow();

    const freshTime = now + 30_000;
    now = freshTime;
    const recreated = await save(fileA, "fresh");
    expect(recreated.createdMs).toBe(freshTime);
    expect(recreated.createdMs).not.toBe(savedA.createdMs);
  });

  it("drops createdTimes for assets removed by trashUnusedAssets", async () => {
    let now = 1_700_000_400_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const root = "F:/Notes/mock-trash-root";
    const asset = `${root}/assets/unused.png`;
    const saved = await save(asset, "png");

    const trashed = await ipc.trashUnusedAssets(root, ["assets/unused.png"]);
    expect(trashed).toEqual(["assets/unused.png"]);
    await expect(ipc.readDocument(asset)).rejects.toThrow();

    const freshTime = now + 20_000;
    now = freshTime;
    const recreated = await save(asset, "new png");
    expect(recreated.createdMs).toBe(freshTime);
    expect(recreated.createdMs).not.toBe(saved.createdMs);
  });
});

describe("browser mock comments", () => {
  const documentAnchor = { version: 1 as const, quote: "", prefix: "", suffix: "", offset: 0 };
  const selection = (quote = "hello") => ({
    version: 1 as const,
    quote,
    prefix: "pre ",
    suffix: " post",
    offset: 4,
  });

  it("supports CRUD, replies, resolution and cascade delete", async () => {
    let now = 1_700_000_500_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const docPath = "F:/Notes/mock-comments-a/doc.md";
    const root = await ipc.saveComment({
      docPath,
      kind: "selection",
      anchor: selection(),
      body: "  root  ",
    });
    expect(root.body).toBe("root");
    expect(root.author).toBe("我");
    expect(root.parentId).toBeNull();
    expect(root.resolved).toBe(false);

    // Same document resolves case-insensitively and across verbatim prefixes.
    expect(await ipc.listComments("f:/notes/mock-comments-a/DOC.md")).toHaveLength(1);
    expect(
      await ipc.listComments("\\\\?\\F:\\Notes\\mock-comments-a\\doc.md"),
    ).toHaveLength(1);

    now += 1_000;
    const reply = await ipc.saveComment({
      docPath: "F:/Notes/mock-comments-a/doc.md",
      parentId: root.id,
      body: "reply",
    });
    expect(reply.parentId).toBe(root.id);
    expect(reply.kind).toBe("selection");
    expect(reply.anchor.quote).toBe("hello");

    // Reply-to-reply folds to the root.
    const nested = await ipc.saveComment({
      docPath: "F:/Notes/mock-comments-a/doc.md",
      parentId: reply.id,
      body: "nested",
    });
    expect(nested.parentId).toBe(root.id);

    now += 1_000;
    const edited = await ipc.saveComment({ id: root.id, body: " edited " });
    expect(edited.body).toBe("edited");
    expect(edited.updatedAt).toBe(now);

    await expect(ipc.resolveComment(reply.id, true)).rejects.toMatchObject({
      code: "INVALID_COMMENT",
    });
    const resolved = await ipc.resolveComment(root.id, true);
    expect(resolved.resolved).toBe(true);
    expect(resolved.resolvedAt).toBe(now);
    const reopened = await ipc.resolveComment(root.id, false);
    expect(reopened.resolved).toBe(false);
    expect(reopened.resolvedAt).toBeNull();

    const relocated = await ipc.relocateComment(root.id, {
      ...selection("world"),
      offset: 12,
    });
    expect(relocated.anchor.quote).toBe("world");

    await ipc.deleteComment(root.id);
    expect(await ipc.listComments(docPath)).toEqual([]);
    await expect(ipc.deleteComment(root.id)).rejects.toMatchObject({
      code: "COMMENT_NOT_FOUND",
    });
  });

  it("validates document kinds, anchors, body bounds and parent ownership", async () => {
    const docPath = "F:/Notes/mock-comments-b/doc.md";
    const otherDoc = "F:/Notes/mock-comments-b/other.md";
    await expect(
      ipc.saveComment({ docPath: "F:/Notes/mock-comments-b/doc.txt", kind: "document", body: "x" }),
    ).rejects.toMatchObject({ code: "INVALID_COMMENT" });
    await expect(
      ipc.saveComment({ docPath, kind: "selection", anchor: selection("  "), body: "x" }),
    ).rejects.toMatchObject({ code: "INVALID_COMMENT" });
    await expect(
      ipc.saveComment({
        docPath,
        kind: "block",
        anchor: { ...selection(), blockOrdinal: undefined },
        body: "x",
      }),
    ).rejects.toMatchObject({ code: "INVALID_COMMENT" });
    await expect(
      ipc.saveComment({ docPath, kind: "document", body: "   " }),
    ).rejects.toMatchObject({ code: "INVALID_COMMENT" });
    await expect(
      ipc.saveComment({ docPath, kind: "document", body: "x".repeat(4001) }),
    ).rejects.toMatchObject({ code: "INVALID_COMMENT" });

    const docComment = await ipc.saveComment({
      docPath,
      kind: "document",
      anchor: { version: 1, quote: "", prefix: "", suffix: "", offset: 0 },
      body: "doc level",
    });
    expect(docComment.kind).toBe("document");
    await expect(
      ipc.relocateComment(docComment.id, selection()),
    ).rejects.toMatchObject({ code: "INVALID_COMMENT" });
    await expect(
      ipc.saveComment({ docPath: otherDoc, parentId: docComment.id, body: "cross doc" }),
    ).rejects.toMatchObject({ code: "INVALID_COMMENT" });
  });

  it("groups folder comments with unresolved first and keeps replies with roots", async () => {
    let now = 1_700_000_600_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const root = "F:/Notes/mock-comments-c";
    const docA = `${root}/a.md`;
    const docB = `${root}/sub/b.md`;
    const sibling = "F:/Notes/mock-comments-c2/c.md";

    const a1 = await ipc.saveComment({ docPath: docA, kind: "document", anchor: documentAnchor, body: "a1" });
    now += 1_000;
    const aResolved = await ipc.saveComment({ docPath: docA, kind: "document", anchor: documentAnchor, body: "a2" });
    now += 1_000;
    const aReply = await ipc.saveComment({ docPath: docA, parentId: a1.id, body: "reply" });
    await ipc.resolveComment(aResolved.id, true);
    now += 1_000;
    const b1 = await ipc.saveComment({ docPath: docB, kind: "document", anchor: documentAnchor, body: "b1" });
    now += 1_000;
    await ipc.saveComment({ docPath: sibling, kind: "document", anchor: documentAnchor, body: "sibling" });

    const result = await ipc.listFolderComments(root);
    expect(result.rootPath).toBe(root);
    expect(result.totalUnresolved).toBe(2);
    expect(result.totalResolved).toBe(1);
    expect(result.groups.map((group) => group.docPath)).toEqual([docA, docB]);
    // Unresolved root first, then its reply, then the resolved root.
    expect(result.groups[0].comments.map((comment) => comment.id)).toEqual([
      a1.id,
      aReply.id,
      aResolved.id,
    ]);
    expect(result.groups[1].comments.map((comment) => comment.id)).toEqual([b1.id]);
    expect(result.groups[0].unresolvedCount).toBe(1);
    expect(result.groups[0].resolvedCount).toBe(1);

    // A sibling prefix that merely shares characters must not be included.
    const exact = await ipc.listFolderComments(sibling);
    expect(exact.groups.map((group) => group.docPath)).toEqual([sibling]);
  });

  it("remaps and removes comments with rename, move and trash", async () => {
    const dir = "F:/Notes/mock-comments-d";
    const doc = `${dir}/Doc.md`;
    const subDoc = `${dir}/sub/Child.md`;
    await save(doc, "# doc");
    await save(subDoc, "child");
    const rootComment = await ipc.saveComment({ docPath: doc, kind: "document", anchor: documentAnchor, body: "root" });
    const childComment = await ipc.saveComment({ docPath: subDoc, kind: "document", anchor: documentAnchor, body: "child" });

    const renamedDir = "F:/Notes/mock-comments-d-new";
    await ipc.renamePath(dir, renamedDir);
    expect(await ipc.listComments("f:/notes/mock-comments-d-new/doc.md")).toHaveLength(1);
    expect(await ipc.listComments(`${renamedDir}/sub/Child.md`)).toHaveLength(1);
    expect(await ipc.listComments(doc)).toEqual([]);
    // The suffix casing is preserved when remapping under a renamed folder.
    expect((await ipc.listComments(`${renamedDir}/sub/Child.md`))[0].docPath).toBe(
      `${renamedDir}/sub/Child.md`,
    );

    // Case-only rename of a file still matches the stored doc key.
    const caseRenamed = `${renamedDir}/DOC.md`;
    await ipc.renamePath(`${renamedDir}/Doc.md`, caseRenamed);
    expect(await ipc.listComments(caseRenamed)).toHaveLength(1);

    // Move a file to another folder.
    const destDir = "F:/Notes/mock-comments-dest";
    await save(destDir + "/placeholder.md", "x");
    const moved = await ipc.movePathEntry(caseRenamed, destDir);
    expect(await ipc.listComments(moved.finalPath)).toHaveLength(1);
    expect(await ipc.listComments(caseRenamed)).toEqual([]);

    // Move a folder prefix.
    const movedDir = "F:/Notes/mock-comments-d-moved";
    const movedFolder = await ipc.movePathEntry(renamedDir, movedDir);
    expect(await ipc.listComments(`${movedFolder.finalPath}/sub/Child.md`)).toHaveLength(1);

    // Trash removes only comments under the trashed prefix.
    await ipc.trashPath(movedFolder.finalPath);
    expect(await ipc.listComments(`${movedFolder.finalPath}/sub/Child.md`)).toEqual([]);
    expect(await ipc.listComments(moved.finalPath)).toHaveLength(1);
    void rootComment;
    void childComment;
  });
});

describe("browser mock recycle bin", () => {
  const docAnchor = { version: 1 as const, quote: "", prefix: "", suffix: "", offset: 0 };

  afterEach(async () => {
    await ipc.setTrashSettings(30);
    await ipc.emptyTrash();
  });

  it("trashes files and folders with entry metadata and sidecar cleanup", async () => {
    let now = 1_700_100_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const root = "F:/Notes/mock-trash-sidecar";
    const doc = `${root}/doc.md`;
    const nested = `${root}/sub/nested.md`;
    await save(doc, "hello");
    now += 1_000;
    await save(nested, "nested");
    await ipc.saveComment({ docPath: doc, kind: "document", anchor: docAnchor, body: "note" });
    await ipc.setFilePinned(nested, true);
    await ipc.setFolderSortOverride(root, "modified");
    await ipc.setManualSortOrder(root, ["doc.md", "sub"]);

    now += 1_000;
    const entry = await ipc.trashEntry(root);
    expect(entry.kind).toBe("dir");
    expect(entry.displayName).toBe("mock-trash-sidecar");
    expect(entry.originalPath).toBe(root);
    expect(entry.childCount).toBe(2);
    expect(entry.sizeBytes).toBe("hello".length + "nested".length);
    expect(entry.deletedAt).toBe(now);
    expect(entry.expiresAt).toBe(now + 30 * 86_400_000);
    expect(entry.payloadMissing).toBe(false);
    expect(entry.rootPath).toBe("F:/Notes");

    await expect(ipc.readDocument(doc)).rejects.toThrow();
    await expect(ipc.readDocument(nested)).rejects.toThrow();
    expect((await ipc.listRecentFiles()).map((item) => item.path)).not.toContain(doc);
    expect(await ipc.listPinnedFiles()).toEqual([]);
    expect(await ipc.listComments(doc)).toEqual([]);
    const prefs = await ipc.getSidebarSortPrefs();
    expect(Object.keys(prefs.folderOverrides)).not.toContain("f:/notes/mock-trash-sidecar");
    expect(Object.keys(prefs.manualOrders)).not.toContain("f:/notes/mock-trash-sidecar");

    const trash = await ipc.listTrash();
    expect(trash).toContainEqual(expect.objectContaining({ id: entry.id, kind: "dir", childCount: 2 }));

    const restored = await ipc.restoreTrash(entry.id, null);
    expect(restored.restoredPath).toBe(root);
    expect(restored.renamedTo).toBeUndefined();
    expect((await ipc.readDocument(doc)).content).toBe("hello");
    expect((await ipc.readDocument(nested)).content).toBe("nested");
    // Restoring does not silently restore pins, recents, comments or sort state.
    expect(await ipc.listPinnedFiles()).toEqual([]);
    expect((await ipc.listRecentFiles()).map((item) => item.path)).not.toContain(doc);
    expect(await ipc.listComments(doc)).toEqual([]);
    expect(await ipc.listTrash()).toEqual([]);
  });

  it("names restore conflicts with (2) and (3) suffixes", async () => {
    let now = 1_700_100_100_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const dir = "F:/Notes/mock-trash-conflict";
    const file = `${dir}/Note.md`;
    await save(file, "first");
    const first = await ipc.trashEntry(file);
    await save(file, "second");
    const second = await ipc.trashEntry(file);
    await save(file, "third");

    now += 1_000;
    const restoreFirst = await ipc.restoreTrash(first.id, null);
    expect(restoreFirst.restoredPath).toBe(`${dir}/Note (2).md`);
    expect(restoreFirst.renamedTo).toBe("Note (2).md");
    expect((await ipc.readDocument(`${dir}/Note (2).md`)).content).toBe("first");
    expect((await ipc.readDocument(file)).content).toBe("third");

    const restoreSecond = await ipc.restoreTrash(second.id, null);
    expect(restoreSecond.restoredPath).toBe(`${dir}/Note (3).md`);
    expect(restoreSecond.renamedTo).toBe("Note (3).md");
    expect((await ipc.readDocument(`${dir}/Note (3).md`)).content).toBe("second");
  });

  it("checks conflicts case-insensitively for folders and restores empty folders", async () => {
    const dir = "F:/Notes/mock-trash-folder-case";
    const folder = `${dir}/Folder`;
    const nested = `${folder}/sub/a.md`;
    await save(nested, "inside");
    const entry = await ipc.trashEntry(folder);
    expect(entry.kind).toBe("dir");
    expect(entry.childCount).toBe(1);

    // Recreate the original name under a different case.
    await save(`${dir}/folder/new.md`, "other");
    const restored = await ipc.restoreTrash(entry.id, null);
    expect(restored.restoredPath).toBe(`${dir}/Folder (2)`);
    expect(restored.renamedTo).toBe("Folder (2)");
    expect((await ipc.readDocument(`${dir}/Folder (2)/sub/a.md`)).content).toBe("inside");
    expect((await ipc.readDocument(`${dir}/folder/new.md`)).content).toBe("other");

    const emptyRoot = "F:/Notes/mock-trash-empty-folder";
    const emptyFolder = `${emptyRoot}/empty`;
    await save(`${emptyFolder}/seed.md`, "x");
    await ipc.trashEntry(`${emptyFolder}/seed.md`);
    const emptyEntry = await ipc.trashEntry(emptyFolder);
    expect(emptyEntry.kind).toBe("dir");
    expect(emptyEntry.childCount).toBe(0);
    expect(emptyEntry.sizeBytes).toBe(0);
    const restoredEmpty = await ipc.restoreTrash(emptyEntry.id, null);
    expect(restoredEmpty.restoredPath).toBe(emptyFolder);
    // The restored directory exists even though it contains no files.
    const retrashed = await ipc.trashEntry(emptyFolder);
    expect(retrashed.kind).toBe("dir");
    expect(retrashed.childCount).toBe(0);
    await ipc.purgeTrash(retrashed.id);
    // Avoid leaving the seed file dangling in the mock path tracking.
    await ipc.trashEntry(emptyRoot).catch(() => undefined);
  });

  it("validates source authorization, missing sources and restore targets", async () => {
    const dir = "F:/Notes/mock-trash-validate";
    const file = `${dir}/a.md`;
    await save(file, "content");

    await expect(ipc.trashEntry("F:/Notes/mock-trash-validate-missing")).rejects.toMatchObject({
      code: "TRASH_SOURCE_MISSING",
    });
    await expect(ipc.trashEntry("C:/Elsewhere/a.md")).rejects.toMatchObject({
      code: "PATH_OUTSIDE_WORKSPACE",
    });

    const entry = await ipc.trashEntry(file);
    await expect(ipc.restoreTrash(entry.id, "C:/Elsewhere")).rejects.toMatchObject({
      code: "TRASH_TARGET_NOT_AUTHORIZED",
    });
    await expect(ipc.restoreTrash(entry.id, "F:/Notes/mock-no-such-dir")).rejects.toMatchObject({
      code: "TRASH_TARGET_NOT_AUTHORIZED",
    });
    await expect(ipc.restoreTrash("missing-id", null)).rejects.toMatchObject({
      code: "TRASH_NOT_FOUND",
    });

    // The entry survives failed restore attempts and can still be restored.
    expect(await ipc.listTrash()).toHaveLength(1);
    const dest = "F:/Notes/mock-trash-validate-dest";
    await save(`${dest}/placeholder.md`, "p");
    const restored = await ipc.restoreTrash(entry.id, dest);
    expect(restored.restoredPath).toBe(`${dest}/a.md`);
    expect((await ipc.readDocument(`${dest}/a.md`)).content).toBe("content");
    await expect(ipc.purgeTrash(entry.id)).rejects.toMatchObject({ code: "TRASH_NOT_FOUND" });
  });

  it("reports a missing original folder when restoring in place", async () => {
    const parent = "F:/Notes/mock-trash-parent-gone";
    const file = `${parent}/a.md`;
    await save(file, "orphan");
    const entry = await ipc.trashEntry(file);
    expect(entry.canRestoreInPlace).toBe(true);
    await ipc.trashEntry(parent);

    await expect(ipc.restoreTrash(entry.id, null)).rejects.toMatchObject({
      code: "TRASH_PARENT_MISSING",
    });
    expect((await ipc.listTrash()).map((item) => item.id)).toContain(entry.id);
    expect(await ipc.listTrash()).toHaveLength(2);
    const restored = await ipc.restoreTrash(entry.id, "F:/Notes");
    expect(restored.restoredPath).toBe("F:/Notes/a.md");
    await ipc.trashEntry("F:/Notes/a.md").catch(() => undefined);
  });

  it("purges entries, empties the bin and sweeps expired entries", async () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const dir = "F:/Notes/mock-trash-purge";
    const first = `${dir}/one.md`;
    const second = `${dir}/two.md`;
    const third = `${dir}/three.md`;
    await save(first, "111");
    await save(second, "22222");
    await save(third, "3333333");

    const e1 = await ipc.trashEntry(first);
    const e2 = await ipc.trashEntry(second);
    const e3 = await ipc.trashEntry(third);
    expect((await ipc.listTrash()).map((item) => item.id)).toEqual([e3.id, e2.id, e1.id]);

    await ipc.purgeTrash(e2.id);
    expect((await ipc.listTrash()).map((item) => item.id)).toEqual([e3.id, e1.id]);

    const emptied = await ipc.emptyTrash();
    expect(emptied.purgedCount).toBe(2);
    expect(emptied.freedBytes).toBe(3 + 7);
    expect(emptied.failedCount).toBe(0);
    expect(await ipc.listTrash()).toEqual([]);

    const far = now + 365 * 86_400_000;
    await save(second, "55555");
    const old = await ipc.trashEntry(second);
    now = far;
    const swept = await ipc.cleanupExpiredTrash();
    expect(swept.purgedCount).toBe(1);
    expect(swept.freedBytes).toBe(5);
    expect(await ipc.listTrash()).toEqual([]);
    void old;
  });

  it("validates retention settings and recalculates expiry without purging immediately", async () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const dir = "F:/Notes/mock-trash-retention";
    const file = `${dir}/r.md`;
    await save(file, "retention");

    expect((await ipc.getTrashSettings()).retentionDays).toBe(30);
    await expect(ipc.setTrashSettings(14 as never)).rejects.toMatchObject({
      code: "TRASH_INVALID_RETENTION",
    });

    await ipc.setTrashSettings(7);
    const entry = await ipc.trashEntry(file);
    expect(entry.expiresAt).toBe(entry.deletedAt + 7 * 86_400_000);

    // Shortening retention below the current age does not delete immediately.
    now = entry.deletedAt + 10 * 86_400_000;
    await ipc.setTrashSettings(7);
    expect((await ipc.listTrash())[0].expiresAt).toBe(entry.deletedAt + 7 * 86_400_000);
    expect(await ipc.listTrash()).toHaveLength(1);

    await ipc.setTrashSettings(90);
    expect((await ipc.listTrash())[0].expiresAt).toBe(entry.deletedAt + 90 * 86_400_000);

    await ipc.setTrashSettings(null);
    expect((await ipc.getTrashSettings()).retentionDays).toBeNull();
    expect((await ipc.listTrash())[0].expiresAt).toBeNull();
    now += 1_000 * 86_400_000;
    expect((await ipc.cleanupExpiredTrash()).purgedCount).toBe(0);
    expect(await ipc.listTrash()).toHaveLength(1);

    await ipc.setTrashSettings(7);
    expect((await ipc.listTrash())[0].expiresAt).toBe(entry.deletedAt + 7 * 86_400_000);
    const purged = await ipc.cleanupExpiredTrash();
    expect(purged.purgedCount).toBe(1);
    expect(await ipc.listTrash()).toEqual([]);
  });
});

describe("browser mock document templates", () => {
  it("creates a template document with exact content and refreshes the tree", async () => {
    const content = "# 模板测试 创建\n\n日期：2026-12-25\n";
    const created = await ipc.createTemplateDocument({
      parentDir: "F:/Notes",
      title: "模板测试 创建",
      content,
    });
    expect(created).toBe("F:/Notes/模板测试 创建.md");
    const doc = await ipc.readDocument(created);
    expect(doc.content).toBe(content);
    expect(await ipc.readNotePreview(created)).toBe(content);
    const tree = await ipc.scanFolder("F:/Notes");
    expect(tree.map((node) => node.name)).toContain("模板测试 创建.md");
  });

  it("auto-renames conflicts with (2) and leaves existing files untouched", async () => {
    const first = await ipc.createTemplateDocument({
      parentDir: "F:/Notes",
      title: "模板测试 冲突",
      content: "first",
    });
    const second = await ipc.createTemplateDocument({
      parentDir: "F:/Notes",
      title: "模板测试 冲突",
      content: "second",
    });
    // A title that already ends in .md is kept as-is; the conflict still renames.
    const third = await ipc.createTemplateDocument({
      parentDir: "F:/Notes",
      title: "模板测试 冲突.md",
      content: "third",
    });
    expect(first).toBe("F:/Notes/模板测试 冲突.md");
    expect(second).toBe("F:/Notes/模板测试 冲突 (2).md");
    expect(third).toBe("F:/Notes/模板测试 冲突 (3).md");
    expect((await ipc.readDocument(first)).content).toBe("first");
    expect((await ipc.readDocument(second)).content).toBe("second");
  });

  it("creates inside a subfolder and rejects invalid titles or unauthorized parents", async () => {
    const created = await ipc.createTemplateDocument({
      parentDir: "F:/Notes/scripts",
      title: "模板测试 子目录",
      content: "sub",
    });
    expect(created).toBe("F:/Notes/scripts/模板测试 子目录.md");

    for (const title of ["", "   ", "a/b", "CON", "模板测试."]) {
      await expect(
        ipc.createTemplateDocument({ parentDir: "F:/Notes", title, content: "x" }),
      ).rejects.toMatchObject({ code: "INVALID_PATH" });
    }

    const outside = await ipc
      .createTemplateDocument({ parentDir: "C:/Windows", title: "模板测试 越权", content: "x" })
      .catch((err: unknown) => err);
    expect(outside).toMatchObject({ code: "PATH_OUTSIDE_WORKSPACE" });

    const tree = await ipc.scanFolder("F:/Notes");
    const names = tree.map((node) => node.name);
    expect(names).not.toContain("模板测试 越权.md");
    expect(names).not.toContain("模板测试.md");
  });

  it("exposes demo templates under the 模板 folder and reads their preview", async () => {
    const tree = await ipc.scanFolder("F:/Notes");
    const templateDir = tree.find((node) => node.isDir && node.name === "模板");
    expect(templateDir).toBeTruthy();
    const childNames = (templateDir?.children ?? []).map((node) => node.name);
    expect(childNames).toContain("周报模板.md");
    expect(childNames).toContain("会议纪要模板.md");

    const preview = await ipc.readNotePreview("F:/Notes/模板/周报模板.md");
    expect(preview).toContain("# {{title}}");
    expect(preview).toContain("{{date}}");
  });
});
