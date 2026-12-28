// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { serializeOverrides } from "../core/keybindings";
import type { SessionSnapshot } from "../types/document";
import type { OpenPresentation, TraySettingsPatch } from "./commands";
import { ipc } from "./bridge";

const tauriMocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: tauriMocks.invoke,
  convertFileSrc: (path: string) => path,
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: tauriMocks.listen,
}));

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

describe("browser mock import wizard", () => {
  it("picks and analyzes the demo import source", async () => {
    const source = await ipc.pickImportSourceFolder();
    expect(source).toEqual({
      path: "F:/导入演示/我的知识库",
      isDir: true,
      name: "我的知识库",
    });

    const analyzed = await ipc.analyzeImportSource(source!.path, null);
    expect(analyzed.sourceDir).toBe("F:/导入演示/我的知识库");
    expect(analyzed.kind).toBe("obsidian");
    expect(analyzed.markers).toEqual([".obsidian/"]);
    expect(analyzed.warnings).toEqual([]);
    expect(analyzed.markdownCount).toBe(3);
    expect(analyzed.imageCount).toBe(1);
    expect(analyzed.attachmentCount).toBe(3);
    expect(analyzed.dirCount).toBe(5);
    expect(analyzed.hasImportable).toBe(true);
    expect(analyzed.markdownBytes).toBeGreaterThan(0);
    expect(analyzed.attachmentBytes).toBeGreaterThan(0);
    expect(analyzed.totalBytes).toBe(
      analyzed.markdownBytes + analyzed.attachmentBytes,
    );
    expect(analyzed.skippedTotal).toBe(8);
    expect(analyzed.skippedTruncated).toBe(false);
    expect(analyzed.scanTruncated).toBe(false);
    expect(analyzed.scanLimit).toBe(50000);
    expect(analyzed.conflict).toBeNull();
    const reasons = analyzed.skipped.map((entry) => entry.reason);
    expect(new Set(reasons)).toEqual(
      new Set([
        "app-config",
        "hidden",
        "ignored",
        "symlink",
        "too-large",
        "too-deep",
        "unreadable",
      ]),
    );
    expect(
      analyzed.skipped.filter((entry) => entry.reason === "app-config"),
    ).toHaveLength(2);
  });

  it("validates source/target folder relations for analysis", async () => {
    const root = await ipc.createPathEntry({
      parentDir: "F:/Notes",
      name: "mock-import-rel-root",
      kind: "folder",
    });
    const inside = await ipc.createPathEntry({
      parentDir: root,
      name: "inside",
      kind: "folder",
    });

    await expect(ipc.analyzeImportSource(root, root)).rejects.toMatchObject({
      code: "IMPORT_ERROR",
      message: "来源文件夹与目标文件夹不能相同",
    });
    await expect(ipc.analyzeImportSource(root, inside)).rejects.toMatchObject({
      message: "目标文件夹不能位于来源文件夹之内",
    });
    await expect(ipc.analyzeImportSource(inside, root)).rejects.toMatchObject({
      message: "来源文件夹不能位于目标文件夹之内",
    });
    await expect(
      ipc.analyzeImportSource("F:/Notes/mock-import-missing", root),
    ).rejects.toMatchObject({
      message: "来源文件夹不存在或不是文件夹",
    });
    await expect(
      ipc.analyzeImportSource(root, "F:/Notes/mock-import-rel-root/missing"),
    ).rejects.toMatchObject({
      message: "目标文件夹不存在或不是文件夹",
    });

    const sibling = await ipc.createPathEntry({
      parentDir: "F:/Notes",
      name: "mock-import-rel-target",
      kind: "folder",
    });
    const valid = await ipc.analyzeImportSource(root, sibling);
    expect(valid.kind).toBe("markdown");
    expect(valid.hasImportable).toBe(false);
    expect(valid.conflict).toEqual({
      existingFileConflicts: 0,
      existingDirMerges: 0,
      targetUnsafeCount: 0,
      tooLongPathCount: 0,
    });
  });

  it("creates folder entries and exposes them in the mock tree", async () => {
    const folderPath = await ipc.createPathEntry({
      parentDir: "F:/Notes",
      name: "mock-import-new-folder",
      kind: "folder",
    });
    expect(folderPath).toBe("F:/Notes/mock-import-new-folder");

    const tree = await ipc.scanFolder("F:/Notes");
    const created = tree.find(
      (node) => node.isDir && node.relPath === "mock-import-new-folder",
    );
    expect(created?.isDir).toBe(true);
    expect(created?.name).toBe("mock-import-new-folder");

    const child = await ipc.createPathEntry({
      parentDir: folderPath,
      name: "inside",
      kind: "file",
    });
    expect(child).toBe("F:/Notes/mock-import-new-folder/inside.md");

    await expect(
      ipc.createPathEntry({
        parentDir: "F:/Notes",
        name: "mock-import-new-folder",
        kind: "folder",
      }),
    ).rejects.toMatchObject({
      code: "INVALID_PATH",
      message:
        "Invalid path: Target already exists: F:/Notes/mock-import-new-folder",
    });
    await expect(
      ipc.createPathEntry({
        parentDir: "F:/Notes",
        name: "bad/name",
        kind: "folder",
      }),
    ).rejects.toMatchObject({ code: "INVALID_PATH" });
    await expect(
      ipc.createPathEntry({
        parentDir: "F:/Notes",
        name: "CON",
        kind: "folder",
      }),
    ).rejects.toMatchObject({ code: "INVALID_PATH" });
    await expect(
      ipc.createPathEntry({
        parentDir: "F:/Notes/mock-import-new-folder/inside.md",
        name: "nested",
        kind: "folder",
      }),
    ).rejects.toMatchObject({ code: "INVALID_PATH" });
  });

  it("executes an import with progress, conflict renames and skip-existing", async () => {
    const source = await ipc.pickImportSourceFolder();
    const target = await ipc.pickImportTargetFolder();
    const targetDir = target!.path;
    expect(targetDir).toBe("F:/导入演示/导入目标");

    const events: import("./commands").ImportProgress[] = [];
    const unlisten = await ipc.onImportProgress((progress) => {
      events.push(progress);
    });

    const first = await ipc.executeImport({
      jobId: "bridge-import-first",
      sourceDir: source!.path,
      targetDir,
      skipExisting: false,
    });
    unlisten();

    expect(first.jobId).toBe("bridge-import-first");
    expect(first.targetDir).toBe(targetDir);
    expect(first.kind).toBe("obsidian");
    expect(first.cancelled).toBe(false);
    expect(first.abortedReason).toBeNull();
    expect(first.importedCount).toBe(6);
    expect(first.renamedCount).toBe(0);
    expect(first.createdDirCount).toBe(5);
    expect(first.mergedDirCount).toBe(0);
    expect(first.renamedDirCount).toBe(0);
    expect(first.skippedExistingCount).toBe(0);
    expect(first.skippedCount).toBe(8);
    expect(first.failedCount).toBe(0);
    expect(first.bytesCopied).toBeGreaterThan(0);
    expect(first.notProcessedCount).toBe(0);

    expect(events.every((event) => event.jobId === "bridge-import-first")).toBe(
      true,
    );
    expect(events[0].phase).toBe("scanning");
    const copying = events.filter((event) => event.phase === "copying");
    expect(copying.length).toBeGreaterThanOrEqual(6);
    const last = copying[copying.length - 1];
    expect(last.processed).toBe(6);
    expect(last.total).toBe(6);
    expect(last.bytesDone).toBe(last.bytesTotal);
    expect(last.bytesTotal).toBe(first.bytesCopied);

    const copied = await ipc.readDocument(`${targetDir}/首页.md`);
    expect(copied.content).toContain("欢迎来到我的知识库");
    const tree = await ipc.scanFolder(targetDir);
    const dirNames = tree.map((node) => node.name);
    expect(dirNames).toContain("空目录");
    expect(dirNames).toContain("项目");
    expect(dirNames).toContain("附件");
    expect(dirNames).toContain("旧库");

    const conflicted = await ipc.analyzeImportSource(source!.path, targetDir);
    expect(conflicted.conflict).toEqual({
      existingFileConflicts: 6,
      existingDirMerges: 5,
      targetUnsafeCount: 0,
      tooLongPathCount: 0,
    });

    const renamed = await ipc.executeImport({
      jobId: "bridge-import-renamed",
      sourceDir: source!.path,
      targetDir,
      skipExisting: false,
    });
    expect(renamed.importedCount).toBe(6);
    expect(renamed.renamedCount).toBe(6);
    expect(renamed.createdDirCount).toBe(0);
    expect(renamed.mergedDirCount).toBe(5);
    const renamedDoc = await ipc.readDocument(`${targetDir}/首页 (2).md`);
    expect(renamedDoc.content).toContain("欢迎来到我的知识库");

    const skipped = await ipc.executeImport({
      jobId: "bridge-import-skip",
      sourceDir: source!.path,
      targetDir,
      skipExisting: true,
    });
    expect(skipped.importedCount).toBe(0);
    expect(skipped.renamedCount).toBe(0);
    expect(skipped.skippedExistingCount).toBe(6);
    expect(skipped.mergedDirCount).toBe(5);
    expect(skipped.skippedCount).toBe(8);
  });

  it("stops delivering progress after unlisten", async () => {
    const source = await ipc.pickImportSourceFolder();
    const target = await ipc.pickImportTargetFolder();
    let calls = 0;
    const unlisten = await ipc.onImportProgress(() => {
      calls += 1;
    });
    unlisten();
    await ipc.executeImport({
      jobId: "bridge-import-muted",
      sourceDir: source!.path,
      targetDir: target!.path,
      skipExisting: true,
    });
    expect(calls).toBe(0);
  });

  it("rejects sidebar drop imports as desktop-only in browser preview", async () => {
    await expect(
      ipc.importPathsIntoFolder({
        jobId: "drag-browser-mock",
        destDir: "F:/Notes",
        sourcePaths: ["F:/Notes/a.md"],
      }),
    ).rejects.toThrow("仅在桌面版可用");
  });

  it("cancels a running mock import and reports unprocessed files", async () => {
    const source = await ipc.pickImportSourceFolder();
    const target = await ipc.pickImportTargetFolder();
    const jobId = "bridge-import-cancel";
    const running = ipc.executeImport({
      jobId,
      sourceDir: source!.path,
      targetDir: target!.path,
      skipExisting: true,
    });
    const cancelRequested = await ipc.cancelImport(jobId);
    expect(cancelRequested).toBe(true);
    const result = await running;
    expect(result.cancelled).toBe(true);
    expect(result.importedCount).toBe(0);
    expect(result.notProcessedCount).toBe(6);
    expect(await ipc.cancelImport(jobId)).toBe(false);
  });
});

describe("browser mock folder ZIP export", () => {
  it("rejects the picker and export as desktop-only", async () => {
    await expect(
      ipc.pickFolderZipLocation("日志.zip", "F:/Notes/日志"),
    ).rejects.toThrow("仅在桌面版可用");
    await expect(
      ipc.exportFolderZip({
        jobId: "zip-browser-mock",
        sourceDir: "F:/Notes/日志",
        targetPath: "F:/Notes/日志.zip",
      }),
    ).rejects.toThrow("仅在桌面版可用");
  });

  it("returns false for cancel and a no-op unsubscribe for progress", async () => {
    expect(await ipc.cancelExportZip("zip-browser-mock")).toBe(false);
    const unlisten = await ipc.onExportProgress(() => {
      throw new Error("browser preview must not emit export progress");
    });
    expect(typeof unlisten).toBe("function");
    expect(() => unlisten()).not.toThrow();
  });
});

describe("browser mock appearance themes", () => {
  afterEach(() => {
    localStorage.clear();
  });

  it("persists appearance to the mirror and legacy keys and reads it back normalized", async () => {
    localStorage.clear();
    expect(await ipc.getAppearanceSettings()).toBeNull();

    const saved = await ipc.setAppearanceSettings({
      preset: "craft",
      colorScheme: "dark",
    });
    expect(saved).toEqual({ preset: "craft", colorScheme: "dark" });
    expect(JSON.parse(localStorage.getItem("noteva-appearance")!)).toEqual({
      v: 1,
      preset: "craft",
      colorScheme: "dark",
    });
    expect(localStorage.getItem("noteva-theme")).toBe("night");
    expect(await ipc.getAppearanceSettings()).toEqual({
      preset: "craft",
      colorScheme: "dark",
    });

    await ipc.setAppearanceSettings({ preset: "mist", colorScheme: "light" });
    expect(localStorage.getItem("noteva-theme")).toBe("mist");
    await ipc.setAppearanceSettings({ preset: "paper", colorScheme: "light" });
    expect(localStorage.getItem("noteva-theme")).toBe("paper");

    localStorage.setItem("noteva-appearance", "{bad");
    expect(await ipc.getAppearanceSettings()).toBeNull();
    localStorage.setItem(
      "noteva-appearance",
      JSON.stringify({ preset: "NOPE", colorScheme: "nope" }),
    );
    expect(await ipc.getAppearanceSettings()).toBeNull();
  });

  it("returns null for mirrored settings with invalid fields so legacy migration runs", async () => {
    localStorage.clear();
    for (const invalid of [
      { preset: "NOPE", colorScheme: "nope" },
      { preset: "night", colorScheme: "light" },
      { preset: "paper", colorScheme: "nope" },
      { preset: 42, colorScheme: "light" },
    ]) {
      localStorage.setItem("noteva-appearance", JSON.stringify(invalid));
      expect(await ipc.getAppearanceSettings()).toBeNull();
    }
    localStorage.setItem(
      "noteva-appearance",
      JSON.stringify({ v: 1, preset: "mist", colorScheme: "system" }),
    );
    expect(await ipc.getAppearanceSettings()).toEqual({
      preset: "mist",
      colorScheme: "system",
    });
  });

  it("lists no custom themes and rejects desktop-only theme operations", async () => {
    expect(await ipc.listCustomThemes()).toEqual({ themes: [], ignored: [] });
    for (const call of [
      () => ipc.readCustomTheme("custom-a"),
      () => ipc.saveCustomTheme("custom-a", "h1 { color: red; }"),
      () => ipc.importThemeCss("F:/themes/a.css", "custom-a"),
      () => ipc.pickThemeCssFile(),
      () => ipc.deleteCustomTheme("custom-a"),
      () => ipc.openThemesDir(),
    ]) {
      await expect(call()).rejects.toThrow("仅在桌面版可用");
    }
  });

  it("returns a no-op unsubscribe for theme broadcasts", async () => {
    const unlisten = await ipc.onThemeChanged(() => {
      throw new Error("browser preview must not emit theme broadcasts");
    });
    expect(typeof unlisten).toBe("function");
    expect(() => unlisten()).not.toThrow();
  });
});

describe("browser mock quick note", () => {
  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("reports browser preview runtime and defaults with an empty mirror", async () => {
    localStorage.clear();
    expect(ipc.isDesktopRuntime).toBe(false);
    expect(await ipc.getQuickNoteSettings()).toEqual({
      v: 1,
      enabled: false,
      shortcut: "Mod+Alt+N",
      targetDir: null,
      saveMode: "newFile",
    });
    expect(await ipc.getQuickNoteRuntimeStatus()).toEqual({
      hotkeyActive: false,
      lastError: null,
    });
  });

  it("persists canonical settings to the mirror key and normalizes enabled+null", async () => {
    localStorage.clear();
    const saved = await ipc.setQuickNoteSettings({
      v: 1,
      enabled: true,
      shortcut: "Mod+Alt+K",
      targetDir: "F:/Notes",
      saveMode: "append",
    });
    expect(saved).toEqual({
      v: 1,
      enabled: true,
      shortcut: "Mod+Alt+K",
      targetDir: "F:/Notes",
      saveMode: "append",
    });
    expect(JSON.parse(localStorage.getItem("noteva-quick-note")!)).toEqual(saved);
    expect(await ipc.getQuickNoteSettings()).toEqual(saved);

    const withoutShortcut = await ipc.setQuickNoteSettings({
      v: 1,
      enabled: true,
      shortcut: null,
      targetDir: null,
      saveMode: "newFile",
    });
    expect(withoutShortcut).toEqual({
      v: 1,
      enabled: false,
      shortcut: null,
      targetDir: null,
      saveMode: "newFile",
    });
    expect(localStorage.getItem("noteva-quick-note")).toBe(
      '{"v":1,"enabled":false,"shortcut":null,"targetDir":null,"saveMode":"newFile"}',
    );
  });

  it("falls back to defaults on malformed mirrors and invalid shortcuts", async () => {
    localStorage.clear();
    localStorage.setItem("noteva-quick-note", "{bad");
    expect(await ipc.getQuickNoteSettings()).toEqual({
      v: 1,
      enabled: false,
      shortcut: "Mod+Alt+N",
      targetDir: null,
      saveMode: "newFile",
    });
    for (const invalid of [
      { v: 2, enabled: true, shortcut: "Mod+Alt+K", targetDir: null, saveMode: "append" },
      { v: 1, enabled: true, shortcut: "Not+AChord", targetDir: null },
      { v: 1, enabled: true, shortcut: 42, targetDir: null },
    ]) {
      localStorage.setItem("noteva-quick-note", JSON.stringify(invalid));
      expect(await ipc.getQuickNoteSettings()).toEqual({
        v: 1,
        enabled: false,
        shortcut: "Mod+Alt+N",
        targetDir: null,
        saveMode: "newFile",
      });
    }
  });

  it("round-trips drafts in localStorage and tolerates bad draft data", async () => {
    localStorage.clear();
    expect(await ipc.getQuickNoteDraft()).toBeNull();
    let now = 1_700_200_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    await ipc.saveQuickNoteDraft("标题", "正文");
    expect(JSON.parse(localStorage.getItem("noteva-quick-note-draft")!)).toEqual({
      v: 1,
      title: "标题",
      body: "正文",
      updatedAt: now,
    });
    expect(await ipc.getQuickNoteDraft()).toEqual({
      v: 1,
      title: "标题",
      body: "正文",
      updatedAt: now,
    });
    now += 1000;
    await ipc.clearQuickNoteDraft();
    expect(await ipc.getQuickNoteDraft()).toBeNull();
    expect(localStorage.getItem("noteva-quick-note-draft")).toBeNull();

    localStorage.setItem("noteva-quick-note-draft", "{bad");
    expect(await ipc.getQuickNoteDraft()).toBeNull();
    localStorage.setItem(
      "noteva-quick-note-draft",
      JSON.stringify({ v: 2, title: "a", body: "b" }),
    );
    expect(await ipc.getQuickNoteDraft()).toBeNull();
    localStorage.setItem(
      "noteva-quick-note-draft",
      JSON.stringify({ v: 1, title: "a" }),
    );
    expect(await ipc.getQuickNoteDraft()).toBeNull();
  });

  it("rejects desktop-only operations with the preview error", async () => {
    localStorage.clear();
    const calls = [
      () => ipc.pickQuickNoteFolder(),
      () => ipc.useOpenFolderQuickNotes("F:/Notes"),
      () => ipc.saveQuickNote("标题", "正文"),
      () => ipc.showQuickNoteWindow(),
      () => ipc.hideQuickNoteWindow(),
      () => ipc.beginQuickNoteDrag(),
    ];
    for (const call of calls) {
      await expect(call()).rejects.toThrow("速记与全局快捷键仅在桌面版可用");
    }
    expect(ipc.isDesktopRuntime).toBe(false);
  });

  it("returns no-op unsubscribes for all quick-note events", async () => {
    for (const subscribe of [
      () => ipc.onQuickNoteSettingsChanged(() => {}),
      () => ipc.onQuickNoteRuntimeStatusChanged(() => {}),
      () => ipc.onQuickNoteSaved(() => {}),
      () => ipc.onQuickNoteShow(() => {}),
    ]) {
      const unlisten = await subscribe();
      expect(typeof unlisten).toBe("function");
      expect(() => unlisten()).not.toThrow();
    }
  });
});

describe("browser mock open presentation", () => {
  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("defaults to otherScreen and persists valid values under the preview key", async () => {
    localStorage.clear();
    expect(await ipc.getOpenPresentation()).toBe("otherScreen");
    expect(await ipc.setOpenPresentation("currentScreen")).toBe(
      "currentScreen",
    );
    expect(localStorage.getItem("noteva-open-presentation")).toBe(
      "currentScreen",
    );
    expect(await ipc.getOpenPresentation()).toBe("currentScreen");

    expect(await ipc.setOpenPresentation("backgroundOnly")).toBe(
      "backgroundOnly",
    );
    expect(localStorage.getItem("noteva-open-presentation")).toBe(
      "backgroundOnly",
    );

    localStorage.setItem("noteva-open-presentation", "bogus");
    expect(await ipc.getOpenPresentation()).toBe("otherScreen");
  });

  it("falls back to otherScreen when localStorage reads throw", async () => {
    const getItem = vi
      .spyOn(Storage.prototype, "getItem")
      .mockImplementation(() => {
        throw new Error("storage unavailable");
      });
    expect(await ipc.getOpenPresentation()).toBe("otherScreen");
    getItem.mockRestore();
  });

  it("rejects invalid values and returns an inert listener", async () => {
    localStorage.clear();
    await expect(
      ipc.setOpenPresentation("bogus" as unknown as OpenPresentation),
    ).rejects.toThrow("无效的窗口打开方式");
    expect(localStorage.getItem("noteva-open-presentation")).toBeNull();

    const listener = vi.fn();
    const unlisten = await ipc.listenOpenPresentation(listener);
    expect(typeof unlisten).toBe("function");
    expect(() => unlisten()).not.toThrow();
    expect(listener).not.toHaveBeenCalled();
  });
});

describe("browser mock tray settings", () => {
  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("defaults without writing to localStorage and returns trayAvailable false", async () => {
    localStorage.clear();
    expect(await ipc.getTraySettings()).toEqual({
      enabled: true,
      firstHintShown: false,
      trayAvailable: false,
    });
    expect(localStorage.getItem("noteva-tray-settings")).toBeNull();
  });

  it("merges patches, persists under the preview key and reads them back", async () => {
    localStorage.clear();
    expect(await ipc.setTraySettings({ enabled: false })).toEqual({
      enabled: false,
      firstHintShown: false,
      trayAvailable: false,
    });
    expect(localStorage.getItem("noteva-tray-settings")).toBe(
      '{"v":1,"enabled":false,"firstHintShown":false}',
    );
    expect(await ipc.setTraySettings({ firstHintShown: true })).toEqual({
      enabled: false,
      firstHintShown: true,
      trayAvailable: false,
    });
    expect(localStorage.getItem("noteva-tray-settings")).toBe(
      '{"v":1,"enabled":false,"firstHintShown":true}',
    );
    expect(await ipc.getTraySettings()).toEqual({
      enabled: false,
      firstHintShown: true,
      trayAvailable: false,
    });
  });

  it("falls back to defaults when localStorage reads or writes throw", async () => {
    localStorage.clear();
    const getItem = vi
      .spyOn(Storage.prototype, "getItem")
      .mockImplementation(() => {
        throw new Error("storage unavailable");
      });
    expect(await ipc.getTraySettings()).toEqual({
      enabled: true,
      firstHintShown: false,
      trayAvailable: false,
    });
    getItem.mockRestore();

    const setItem = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new Error("storage unavailable");
      });
    expect(await ipc.setTraySettings({ enabled: false })).toEqual({
      enabled: false,
      firstHintShown: false,
      trayAvailable: false,
    });
    setItem.mockRestore();
  });

  it("rejects invalid patches without touching storage", async () => {
    localStorage.clear();
    await expect(
      ipc.setTraySettings({
        enabled: "yes",
      } as unknown as TraySettingsPatch),
    ).rejects.toThrow("设置无效");
    await expect(
      ipc.setTraySettings({} as unknown as TraySettingsPatch),
    ).rejects.toThrow("设置无效");
    await expect(
      ipc.setTraySettings({ unknown: true } as unknown as TraySettingsPatch),
    ).rejects.toThrow("设置无效");
    expect(localStorage.getItem("noteva-tray-settings")).toBeNull();
  });

  it("returns inert unsubscribes for tray events", async () => {
    for (const subscribe of [
      () => ipc.listenTraySettingsChanged(() => {}),
      () => ipc.listenTrayNewDocument(() => {}),
      () => ipc.listenQuitRequested(() => {}),
      () => ipc.listenQuitCancelled(() => {}),
    ]) {
      const unlisten = await subscribe();
      expect(typeof unlisten).toBe("function");
      expect(() => unlisten()).not.toThrow();
    }
  });

  it("resolves no-op tray commands in browser preview", async () => {
    await expect(ipc.hideWindowToTray()).resolves.toBeUndefined();
    await expect(ipc.takePendingCloseAction()).resolves.toBeNull();
    await expect(ipc.closeFlowReady()).resolves.toBeUndefined();
    await expect(ipc.quitApp()).resolves.toBeUndefined();
    await expect(ipc.beginQuit()).resolves.toBeUndefined();
    await expect(ipc.confirmQuit()).resolves.toBeUndefined();
    await expect(ipc.finishCloseQuit()).resolves.toBeUndefined();
    await expect(ipc.cancelQuit()).resolves.toBeUndefined();
  });
});

describe("browser mock keybinding overrides", () => {
  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("returns null with no mirror, persists canonical settings and reads them back", async () => {
    localStorage.clear();
    expect(await ipc.getKeybindingsOverrides()).toBeNull();

    const saved = await ipc.setKeybindingsOverrides({
      v: 1,
      overrides: { "file.save": "Mod+Alt+S" },
    });
    expect(saved).toEqual({ v: 1, overrides: { "file.save": "Mod+Alt+S" } });
    expect(localStorage.getItem("noteva-keybindings")).toBe(
      '{"v":1,"overrides":{"file.save":"Mod+Alt+S"}}',
    );
    expect(await ipc.getKeybindingsOverrides()).toEqual({
      v: 1,
      overrides: { "file.save": "Mod+Alt+S" },
    });
    expect(await ipc.setKeybindingsOverrides({ v: 1, overrides: {} })).toEqual({
      v: 1,
      overrides: {},
    });
  });

  it("writes multi-key overrides as canonical alphabetical JSON and drops invalid entries", async () => {
    localStorage.clear();
    const settings = {
      v: 1 as const,
      overrides: {
        "view.quickOpen": "Mod+Alt+Q",
        "file.save": "Mod+Alt+S",
        "view.fullTextSearch": "Mod+Alt+F",
      },
    };
    const saved = await ipc.setKeybindingsOverrides(settings);
    const raw = localStorage.getItem("noteva-keybindings");
    expect(raw).toBe(serializeOverrides(settings.overrides));
    expect(raw).toBe(
      '{"v":1,"overrides":{"file.save":"Mod+Alt+S","view.fullTextSearch":"Mod+Alt+F","view.quickOpen":"Mod+Alt+Q"}}',
    );
    const parsed = JSON.parse(raw!) as {
      v: number;
      overrides: Record<string, string | null>;
    };
    expect(Object.keys(parsed.overrides)).toEqual([
      "file.save",
      "view.fullTextSearch",
      "view.quickOpen",
    ]);
    expect(saved).toEqual(parsed);
    expect(await ipc.getKeybindingsOverrides()).toEqual(saved);

    const filtered = await ipc.setKeybindingsOverrides({
      v: 1,
      overrides: {
        "view.quickOpen": "Mod+Alt+Q",
        nope: "Mod+Alt+Z",
        "file.open": "Mod+O",
        "file.saveAs": "Nope+X",
      },
    });
    expect(filtered).toEqual({
      v: 1,
      overrides: { "view.quickOpen": "Mod+Alt+Q" },
    });
    expect(localStorage.getItem("noteva-keybindings")).toBe(
      serializeOverrides({ "view.quickOpen": "Mod+Alt+Q" }),
    );
    expect(await ipc.getKeybindingsOverrides()).toEqual(filtered);
  });

  it("drops invalid entries and falls back to null for malformed JSON", async () => {
    localStorage.setItem("noteva-keybindings", "{bad");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await ipc.getKeybindingsOverrides()).toBeNull();
    expect(warn).toHaveBeenCalled();

    localStorage.setItem(
      "noteva-keybindings",
      JSON.stringify({
        v: 1,
        overrides: {
          nope: "Mod+Q",
          "file.save": "Mod+C",
          "tabs.close": null,
        },
      }),
    );
    expect(await ipc.getKeybindingsOverrides()).toEqual({
      v: 1,
      overrides: { "tabs.close": null },
    });
  });

  it("returns a no-op unsubscribe and rejects set when storage throws", async () => {
    const unlisten = await ipc.onKeybindingsChanged(() => {
      throw new Error("browser preview must not emit keybinding broadcasts");
    });
    expect(typeof unlisten).toBe("function");
    expect(() => unlisten()).not.toThrow();

    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota exceeded");
    });
    await expect(
      ipc.setKeybindingsOverrides({ v: 1, overrides: { "file.save": "Mod+Alt+S" } }),
    ).rejects.toThrow("快捷键保存失败");
  });
});

describe("desktop quick note IPC client", () => {
  it("maps every quick-note command to its snake_case invoke name and object params", async () => {
    tauriMocks.invoke.mockReset();
    tauriMocks.invoke.mockResolvedValue(undefined);
    window.__TAURI_INTERNALS__ = {};
    vi.resetModules();
    try {
      const mod = await import("./bridge");
      const desktop = mod.ipc;
      expect(desktop.isDesktopRuntime).toBe(true);

      await desktop.getQuickNoteSettings();
      expect(tauriMocks.invoke).toHaveBeenLastCalledWith(
        "get_quick_note_settings",
      );

      const settings = {
        v: 1 as const,
        enabled: true,
        shortcut: "Mod+Alt+N",
        targetDir: "F:/Notes",
        saveMode: "newFile" as const,
      };
      await desktop.setQuickNoteSettings(settings);
      expect(tauriMocks.invoke).toHaveBeenLastCalledWith(
        "set_quick_note_settings",
        { settings },
      );

      await desktop.getQuickNoteRuntimeStatus();
      expect(tauriMocks.invoke).toHaveBeenLastCalledWith(
        "get_quick_note_runtime_status",
      );

      await desktop.pickQuickNoteFolder();
      expect(tauriMocks.invoke).toHaveBeenLastCalledWith(
        "pick_quick_note_folder",
      );

      await desktop.useOpenFolderQuickNotes("F:/Notes");
      expect(tauriMocks.invoke).toHaveBeenLastCalledWith(
        "use_open_folder_quick_notes",
        { folderPath: "F:/Notes" },
      );

      await desktop.saveQuickNote("标题", "正文");
      expect(tauriMocks.invoke).toHaveBeenLastCalledWith("save_quick_note", {
        title: "标题",
        body: "正文",
      });

      await desktop.getQuickNoteDraft();
      expect(tauriMocks.invoke).toHaveBeenLastCalledWith(
        "get_quick_note_draft",
      );

      await desktop.saveQuickNoteDraft("草稿标题", "草稿正文");
      expect(tauriMocks.invoke).toHaveBeenLastCalledWith(
        "save_quick_note_draft",
        { title: "草稿标题", body: "草稿正文" },
      );

      await desktop.clearQuickNoteDraft();
      expect(tauriMocks.invoke).toHaveBeenLastCalledWith(
        "clear_quick_note_draft",
      );

      await desktop.showQuickNoteWindow();
      expect(tauriMocks.invoke).toHaveBeenLastCalledWith(
        "show_quick_note_window",
      );

      await desktop.hideQuickNoteWindow();
      expect(tauriMocks.invoke).toHaveBeenLastCalledWith(
        "hide_quick_note_window",
      );

      await desktop.beginQuickNoteDrag();
      expect(tauriMocks.invoke).toHaveBeenLastCalledWith(
        "begin_quick_note_drag",
      );
    } finally {
      delete window.__TAURI_INTERNALS__;
      vi.resetModules();
    }
  }, 15_000);

  it("subscribes with the four contract event names and forwards payloads", async () => {
    tauriMocks.listen.mockReset();
    const unlisten = vi.fn();
    tauriMocks.listen.mockResolvedValue(unlisten);
    window.__TAURI_INTERNALS__ = {};
    vi.resetModules();
    try {
      const mod = await import("./bridge");
      const desktop = mod.ipc;
      const calls: Array<[string, (event: { payload: unknown }) => void]> = [];
      tauriMocks.listen.mockImplementation(
        async (eventName: string, handler: (event: { payload: unknown }) => void) => {
          calls.push([eventName, handler]);
          return unlisten;
        },
      );

      const settingsListener = vi.fn();
      const statusListener = vi.fn();
      const savedListener = vi.fn();
      const showListener = vi.fn();
      const unSettings = await desktop.onQuickNoteSettingsChanged(settingsListener);
      const unStatus = await desktop.onQuickNoteRuntimeStatusChanged(statusListener);
      const unSaved = await desktop.onQuickNoteSaved(savedListener);
      const unShow = await desktop.onQuickNoteShow(showListener);

      expect(calls.map(([name]) => name)).toEqual([
        "app:quick-note-settings-changed",
        "app:quick-note-status-changed",
        "app:quick-note-saved",
        "app:quick-note-show",
      ]);

      const settings = {
        v: 1,
        enabled: true,
        shortcut: "Mod+Alt+N",
        targetDir: "F:/Notes",
        saveMode: "append",
      };
      const status = { hotkeyActive: true, lastError: null };
      const saved = {
        path: "F:/Notes/2026-12-28-143205.md",
        fileName: "2026-12-28-143205.md",
        targetDir: "F:/Notes",
        mode: "newFile",
        created: true,
      };
      calls[0][1]({ payload: settings });
      calls[1][1]({ payload: status });
      calls[2][1]({ payload: saved });
      calls[3][1]({ payload: null });
      expect(settingsListener).toHaveBeenCalledWith(settings);
      expect(statusListener).toHaveBeenCalledWith(status);
      expect(savedListener).toHaveBeenCalledWith(saved);
      expect(showListener).toHaveBeenCalledWith();

      unSettings();
      unStatus();
      unSaved();
      unShow();
      expect(unlisten).toHaveBeenCalledTimes(4);
    } finally {
      delete window.__TAURI_INTERNALS__;
      vi.resetModules();
    }
  }, 15_000);
});

describe("desktop open presentation IPC client", () => {
  it("maps commands to snake_case invoke names and forwards event payloads", async () => {
    tauriMocks.invoke.mockReset();
    tauriMocks.listen.mockReset();
    tauriMocks.invoke.mockResolvedValue(undefined);
    const unlisten = vi.fn();
    tauriMocks.listen.mockResolvedValue(unlisten);
    window.__TAURI_INTERNALS__ = {};
    vi.resetModules();
    try {
      const mod = await import("./bridge");
      const desktop = mod.ipc;

      await desktop.getOpenPresentation();
      expect(tauriMocks.invoke).toHaveBeenLastCalledWith(
        "get_open_presentation",
      );

      await desktop.setOpenPresentation("backgroundOnly");
      expect(tauriMocks.invoke).toHaveBeenLastCalledWith(
        "set_open_presentation",
        { value: "backgroundOnly" },
      );

      const listener = vi.fn();
      const stop = await desktop.listenOpenPresentation(listener);
      expect(tauriMocks.listen).toHaveBeenCalledWith(
        "app:open-presentation-changed",
        expect.any(Function),
      );
      const handler = tauriMocks.listen.mock.calls[0][1];
      handler({ payload: "currentScreen" });
      expect(listener).toHaveBeenCalledWith("currentScreen");
      stop();
      expect(unlisten).toHaveBeenCalledTimes(1);
    } finally {
      delete window.__TAURI_INTERNALS__;
      vi.resetModules();
    }
  }, 15_000);

  it("keeps an existing app:open-paths listener independent from open presentation broadcasts", async () => {
    tauriMocks.listen.mockReset();
    window.__TAURI_INTERNALS__ = {};
    vi.resetModules();
    const listeners = new Map<
      string,
      Set<(event: { payload: unknown }) => void>
    >();
    const unlisteners: Array<ReturnType<typeof vi.fn>> = [];
    tauriMocks.listen.mockImplementation(
      async (
        eventName: string,
        handler: (event: { payload: unknown }) => void,
      ) => {
        const handlers = listeners.get(eventName) ?? new Set();
        handlers.add(handler);
        listeners.set(eventName, handlers);
        const stop = vi.fn(() => handlers.delete(handler));
        unlisteners.push(stop);
        return stop;
      },
    );
    try {
      const mod = await import("./bridge");
      const desktop = mod.ipc;
      const openPaths = vi.fn();
      const stopOpenPaths = await tauriMocks.listen(
        "app:open-paths",
        (event: { payload: unknown }) => openPaths(event.payload),
      );
      const presentation = vi.fn();
      const stopPresentation =
        await desktop.listenOpenPresentation(presentation);

      expect(Array.from(listeners.keys())).toEqual([
        "app:open-paths",
        "app:open-presentation-changed",
      ]);
      const paths = ["F:/Notes/a.md"];
      Array.from(listeners.get("app:open-paths") ?? []).forEach((handler) =>
        handler({ payload: paths }),
      );
      expect(openPaths).toHaveBeenCalledTimes(1);
      expect(openPaths).toHaveBeenCalledWith(paths);
      expect(presentation).not.toHaveBeenCalled();

      Array.from(
        listeners.get("app:open-presentation-changed") ?? [],
      ).forEach((handler) => handler({ payload: "backgroundOnly" }));
      expect(presentation).toHaveBeenCalledWith("backgroundOnly");
      expect(openPaths).toHaveBeenCalledTimes(1);

      stopPresentation();
      expect(unlisteners[1]).toHaveBeenCalledTimes(1);
      Array.from(listeners.get("app:open-paths") ?? []).forEach((handler) =>
        handler({ payload: ["F:/Notes/b.md"] }),
      );
      expect(openPaths).toHaveBeenLastCalledWith(["F:/Notes/b.md"]);
      stopOpenPaths();
      expect(unlisteners[0]).toHaveBeenCalledTimes(1);
    } finally {
      delete window.__TAURI_INTERNALS__;
      vi.resetModules();
    }
  }, 15_000);
});

describe("desktop tray IPC client", () => {
  it("maps tray commands and events to snake_case invoke names and event names", async () => {
    tauriMocks.invoke.mockReset();
    tauriMocks.listen.mockReset();
    tauriMocks.invoke.mockResolvedValue(undefined);
    const unlisten = vi.fn();
    tauriMocks.listen.mockResolvedValue(unlisten);
    window.__TAURI_INTERNALS__ = {};
    vi.resetModules();
    try {
      const mod = await import("./bridge");
      const desktop = mod.ipc;

      await desktop.getTraySettings();
      expect(tauriMocks.invoke).toHaveBeenLastCalledWith("get_tray_settings");

      await desktop.setTraySettings({ enabled: false });
      expect(tauriMocks.invoke).toHaveBeenLastCalledWith("set_tray_settings", {
        patch: { enabled: false },
      });

      await desktop.hideWindowToTray();
      expect(tauriMocks.invoke).toHaveBeenLastCalledWith("hide_window_to_tray");

      await desktop.takePendingCloseAction();
      expect(tauriMocks.invoke).toHaveBeenLastCalledWith(
        "take_pending_close_action",
      );

      await desktop.closeFlowReady();
      expect(tauriMocks.invoke).toHaveBeenLastCalledWith("close_flow_ready");

      await desktop.quitApp();
      expect(tauriMocks.invoke).toHaveBeenLastCalledWith("quit_app");

      await desktop.beginQuit();
      expect(tauriMocks.invoke).toHaveBeenLastCalledWith("begin_quit");

      await desktop.confirmQuit();
      expect(tauriMocks.invoke).toHaveBeenLastCalledWith("confirm_quit");

      await desktop.finishCloseQuit();
      expect(tauriMocks.invoke).toHaveBeenLastCalledWith("finish_close_quit");

      await desktop.cancelQuit();
      expect(tauriMocks.invoke).toHaveBeenLastCalledWith("cancel_quit");

      const settingsListener = vi.fn();
      const stopSettings =
        await desktop.listenTraySettingsChanged(settingsListener);
      expect(tauriMocks.listen).toHaveBeenLastCalledWith(
        "app:tray-settings-changed",
        expect.any(Function),
      );
      tauriMocks.listen.mock.calls[0][1]({
        payload: { enabled: false, firstHintShown: true, trayAvailable: true },
      });
      expect(settingsListener).toHaveBeenCalledWith({
        enabled: false,
        firstHintShown: true,
        trayAvailable: true,
      });
      stopSettings();
      expect(unlisten).toHaveBeenCalledTimes(1);

      const newDocumentListener = vi.fn();
      const stopNewDocument =
        await desktop.listenTrayNewDocument(newDocumentListener);
      expect(tauriMocks.listen).toHaveBeenLastCalledWith(
        "app:tray-new-document",
        expect.any(Function),
      );
      tauriMocks.listen.mock.calls[1][1]({ payload: null });
      expect(newDocumentListener).toHaveBeenCalledWith();

      const quitRequestedListener = vi.fn();
      const stopQuitRequested =
        await desktop.listenQuitRequested(quitRequestedListener);
      expect(tauriMocks.listen).toHaveBeenLastCalledWith(
        "app:quit-requested",
        expect.any(Function),
      );
      tauriMocks.listen.mock.calls[2][1]({ payload: null });
      expect(quitRequestedListener).toHaveBeenCalledWith();

      const quitCancelledListener = vi.fn();
      const stopQuitCancelled =
        await desktop.listenQuitCancelled(quitCancelledListener);
      expect(tauriMocks.listen).toHaveBeenLastCalledWith(
        "app:quit-cancelled",
        expect.any(Function),
      );
      tauriMocks.listen.mock.calls[3][1]({ payload: null });
      expect(quitCancelledListener).toHaveBeenCalledWith();

      stopNewDocument();
      stopQuitRequested();
      stopQuitCancelled();
      expect(unlisten).toHaveBeenCalledTimes(4);
    } finally {
      delete window.__TAURI_INTERNALS__;
      vi.resetModules();
    }
  }, 15_000);
});

describe("browser preview multi-root mocks (#59)", () => {
  it("pickOpenFolder alternates demo roots and authorizePath recognizes authorized directories", async () => {
    const first = await ipc.pickOpenFolder();
    expect(first).toEqual({ path: "F:/Notes", isDir: true, name: "Notes" });
    const second = await ipc.pickOpenFolder();
    expect(second).toEqual({ path: "F:/Notes-work", isDir: true, name: "Work" });
    const third = await ipc.pickOpenFolder();
    expect(third).toEqual({ path: "F:/Notes", isDir: true, name: "Notes" });

    const authorized = await ipc.authorizePath("F:/Notes-work");
    expect(authorized).toEqual({
      path: "F:/Notes-work",
      isDir: true,
      name: "Work",
    });
    const authorizedWithSlash = await ipc.authorizePath("F:/Notes-work/");
    expect(authorizedWithSlash.isDir).toBe(true);
    expect(authorizedWithSlash.path).toBe("F:/Notes-work");

    const file = await ipc.readDocument("F:/Notes-work/项目/计划.md");
    expect(file.content).toContain("项目计划");
  });

  it("separates scanFolder and searchFolder results at the root path boundary", async () => {
    const notesTree = await ipc.scanFolder("F:/Notes");
    const notesNames = notesTree.map((node) => node.name);
    expect(notesNames).not.toContain("README.md");
    expect(notesNames).not.toContain("-work");

    const workTree = await ipc.scanFolder("F:/Notes-work");
    const workNames = workTree.map((node) => node.name);
    expect(workNames).toContain("README.md");
    expect(workNames).toContain("项目");
    expect(workNames).not.toContain("欢迎使用.md");

    const notesHits = await ipc.searchFolder("F:/Notes", "项目");
    expect(notesHits.some((hit) => hit.relPath === "项目/计划.md")).toBe(false);
    expect(notesHits.every((hit) => hit.rootPath === "F:/Notes")).toBe(true);

    const workHits = await ipc.searchFolder("F:/Notes-work", "项目");
    expect(
      workHits.some(
        (hit) =>
          hit.rootPath === "F:/Notes-work" && hit.relPath === "项目/计划.md",
      ),
    ).toBe(true);

    // Trailing slash on the root argument is tolerated.
    const workHitsSlash = await ipc.searchFolder("F:/Notes-work/", "项目");
    expect(workHitsSlash.some((hit) => hit.relPath === "项目/计划.md")).toBe(true);
  });

  it("revokeFolderRoot removes the root grant while keeping other roots usable", async () => {
    // 4th pick → Work, re-authorizing it after any earlier revoke.
    const work = await ipc.pickOpenFolder();
    expect(work?.path).toBe("F:/Notes-work");
    await expect(ipc.scanFolder("F:/Notes-work")).resolves.toBeDefined();

    await ipc.revokeFolderRoot("F:/Notes-work", ["F:/Notes"]);

    await expect(ipc.scanFolder("F:/Notes-work")).rejects.toMatchObject({
      code: "PATH_OUTSIDE_WORKSPACE",
    });
    await expect(
      ipc.searchFolder("F:/Notes-work", "项目"),
    ).rejects.toMatchObject({ code: "PATH_OUTSIDE_WORKSPACE" });
    await expect(ipc.scanFolder("F:/Notes")).resolves.toBeDefined();
    await expect(ipc.readDocument("F:/Notes-work/README.md")).resolves.toBeDefined();
    const reauthorized = await ipc.authorizePath("F:/Notes-work");
    expect(reauthorized.isDir).toBe(false);
  });

  it("round-trips multi-root session snapshots with searchScope", async () => {
    const snapshot: SessionSnapshot = {
      folder: "F:/Notes",
      roots: [
        { path: "F:/Notes", name: "Notes", collapsed: false, pinned: true },
        { path: "F:/Notes-work", name: "Work", collapsed: true, pinned: false },
      ],
      searchScope: "all",
      activeTab: "F:/Notes-work/README.md",
      sidebarOpen: false,
      tabs: [
        {
          path: "F:/Notes-work/README.md",
          fileName: "README.md",
          content: "# Work",
          encoding: "utf-8",
          eol: "lf",
          dirty: false,
        },
      ],
      split: null,
    };
    await ipc.saveSession(snapshot);
    const loaded = await ipc.loadSession();
    expect(loaded).toEqual(snapshot);
    loaded!.roots![0].pinned = false;
    const again = await ipc.loadSession();
    expect(again!.roots![0].pinned).toBe(true);
  });
});

describe("browser preview folder overview mocks (#60)", () => {
  it("returns folders, markdown summaries and non-markdown metadata without images", async () => {
    const payload = await ipc.readFolderOverview("F:/Notes", "", {
      includeSummaries: true,
    });
    expect(payload).toMatchObject({
      rootPath: "F:/Notes",
      relDir: "",
      recursive: false,
      truncated: false,
    });
    expect(payload.totalFolders).toBe(payload.folders.length);
    expect(payload.totalFiles).toBe(payload.files.length);
    const assets = await ipc.readFolderOverview("F:/Notes", "assets");
    expect(assets.files).toEqual([]);
    expect(assets.folders).toEqual([]);
    expect(assets.skippedFiles).toBeGreaterThan(0);

    const templateFolder = payload.folders.find(
      (folder) => folder.name === "模板",
    );
    expect(templateFolder).toMatchObject({
      relDir: "模板",
      noteCount: 2,
      noteCountTruncated: false,
    });
    expect(templateFolder!.modifiedMs).toBeGreaterThan(0);

    const welcome = payload.files.find((entry) => entry.name === "欢迎使用.md");
    expect(welcome).toMatchObject({
      relPath: "欢迎使用.md",
      fileType: "md",
      kind: "markdown",
      readable: true,
      summaryTruncated: false,
      wordCountTruncated: false,
    });
    expect(welcome!.summary).toContain("欢迎使用 Noteva");
    expect(welcome!.wordSample).toContain("欢迎使用 Noteva");
    expect(welcome!.sizeBytes).toBeGreaterThan(
      new TextEncoder().encode("欢迎使用 Noteva").length,
    );

    const notesTxt = payload.files.find((entry) => entry.name === "notes.txt");
    expect(notesTxt).toMatchObject({
      fileType: "txt",
      kind: "text",
      summary: null,
      wordSample: null,
    });
    expect(payload.files.some((entry) => entry.fileType === "png")).toBe(false);
    expect(payload.files.some((entry) => entry.fileType === "sql")).toBe(false);
  });

  it("reads a subdirectory with root-relative paths and respects includeSummaries", async () => {
    const payload = await ipc.readFolderOverview("F:/Notes", "scripts/", {
      includeSummaries: false,
    });
    expect(payload.relDir).toBe("scripts");
    const query = payload.files.find((entry) => entry.name === "query.sql");
    expect(query).toMatchObject({
      relPath: "scripts/query.sql",
      fileType: "sql",
      kind: "text",
      summary: null,
      wordSample: null,
    });
    const nested = await ipc.readFolderOverview("F:/Notes", "sub");
    expect(nested.folders.map((folder) => folder.name)).toContain("assets");
    expect(nested.files.map((entry) => entry.relPath)).toContain(
      "sub/子目录笔记.md",
    );
  });

  it("flattens recursive results, hides folders and applies the entry cap", async () => {
    const all = await ipc.readFolderOverview("F:/Notes", "", {
      recursive: true,
    });
    expect(all.recursive).toBe(true);
    expect(all.folders).toEqual([]);
    expect(all.totalFolders).toBe(0);
    expect(all.files.map((entry) => entry.relPath)).toContain(
      "模板/周报模板.md",
    );
    expect(all.files.map((entry) => entry.relPath)).toContain(
      "sub/子目录笔记.md",
    );
    expect(all.files.every((entry) => !entry.relPath.includes("\\"))).toBe(true);

    const capped = await ipc.readFolderOverview("F:/Notes", "", {
      recursive: true,
      maxEntries: 2,
    });
    expect(capped.truncated).toBe(true);
    expect(capped.files).toHaveLength(2);
    expect(capped.totalFiles).toBeGreaterThan(2);
  });

  it("rejects unsafe relative directories, unauthorized roots and missing directories", async () => {
    await expect(
      ipc.readFolderOverview("F:/Notes", "../outside"),
    ).rejects.toMatchObject({ code: "INVALID_PATH" });
    await expect(
      ipc.readFolderOverview("F:/Notes", "/absolute"),
    ).rejects.toMatchObject({ code: "INVALID_PATH" });
    await expect(
      ipc.readFolderOverview("F:/Notes", "C:/Windows"),
    ).rejects.toMatchObject({ code: "INVALID_PATH" });
    await expect(
      ipc.readFolderOverview("C:/Windows", ""),
    ).rejects.toMatchObject({ code: "PATH_OUTSIDE_WORKSPACE" });
    await expect(
      ipc.readFolderOverview("F:/Notes", "missing-directory"),
    ).rejects.toMatchObject({ code: "IO_ERROR" });
  });

  it("mirrors folder overview preferences in localStorage and defaults on bad JSON", async () => {
    const key = "noteva.preview.folderOverviewPrefs";
    localStorage.setItem(key, "{not-json");
    expect(await ipc.getFolderOverviewPrefs()).toEqual({
      version: 1,
      viewMode: "card",
      folderSorts: {},
    });
    localStorage.removeItem(key);
    expect(await ipc.getFolderOverviewPrefs()).toEqual({
      version: 1,
      viewMode: "card",
      folderSorts: {},
    });

    await ipc.setFolderOverviewPrefs({
      version: 1,
      viewMode: "list",
      folderSorts: {
        "F:\\Notes\\Docs": { key: "size", dir: "desc" },
        "F:/Notes/bad": { key: "name", dir: "nope" as "asc" },
      },
    });
    const stored = JSON.parse(localStorage.getItem(key) ?? "null") as unknown;
    expect(stored).toEqual({
      version: 1,
      viewMode: "list",
      folderSorts: { "f:/notes/docs": { key: "size", dir: "desc" } },
    });
    expect(await ipc.getFolderOverviewPrefs()).toEqual(stored);
    localStorage.removeItem(key);
  });
});

describe("browser preview editor preferences", () => {
  const key = "noteva.preview.editorPrefs";
  const defaults = {
    version: 1,
    spellcheck: false,
    codeBlockLineNumbers: false,
    codeBlockWrap: false,
    codeBlockIndent: "2",
    autoPair: false,
    smoothCaret: false,
    inlineEval: false,
    vimMode: false,
  };

  it("returns defaults when nothing is stored", async () => {
    localStorage.removeItem(key);
    expect(await ipc.getEditorPrefs()).toEqual(defaults);
  });

  it("falls back to defaults on malformed JSON and unreadable storage", async () => {
    localStorage.setItem(key, "{not-json");
    expect(await ipc.getEditorPrefs()).toEqual(defaults);
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("storage disabled");
    });
    expect(await ipc.getEditorPrefs()).toEqual(defaults);
    vi.restoreAllMocks();
    localStorage.removeItem(key);
  });

  it("round-trips normalized preferences through localStorage", async () => {
    localStorage.removeItem(key);
    const saved = await ipc.setEditorPrefs({
      ...defaults,
      spellcheck: true,
      codeBlockIndent: "tab",
      smoothCaret: true,
      vimMode: true,
    } as Parameters<typeof ipc.setEditorPrefs>[0]);
    const stored = JSON.parse(localStorage.getItem(key) ?? "null") as unknown;
    expect(stored).toEqual({
      ...defaults,
      spellcheck: true,
      codeBlockIndent: "tab",
      smoothCaret: true,
      vimMode: true,
    });
    expect(saved).toEqual(stored);
    expect(await ipc.getEditorPrefs()).toEqual(stored);
    localStorage.removeItem(key);
  });

  it("corrects bad fields on write and returns the normalized value", async () => {
    localStorage.removeItem(key);
    const saved = await ipc.setEditorPrefs({
      version: 1,
      spellcheck: "yes",
      codeBlockLineNumbers: true,
      codeBlockWrap: 1,
      codeBlockIndent: " 4 ",
      autoPair: false,
      smoothCaret: "no",
      inlineEval: true,
      extra: "dropped",
    } as unknown as Parameters<typeof ipc.setEditorPrefs>[0]);
    expect(saved).toEqual({
      ...defaults,
      codeBlockLineNumbers: true,
      inlineEval: true,
    });
    expect(JSON.parse(localStorage.getItem(key) ?? "null")).toEqual(saved);
    localStorage.removeItem(key);
  });

  it("fills vimMode with false for older stored payloads", async () => {
    localStorage.removeItem(key);
    localStorage.setItem(
      key,
      JSON.stringify({
        version: 1,
        spellcheck: true,
        codeBlockLineNumbers: false,
        codeBlockWrap: false,
        codeBlockIndent: "2",
        autoPair: true,
        smoothCaret: false,
        inlineEval: false,
      }),
    );
    expect(await ipc.getEditorPrefs()).toEqual({
      ...defaults,
      spellcheck: true,
      autoPair: true,
    });
    localStorage.removeItem(key);
  });

  it("stays silent and returns the normalized value when storage writes throw", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota exceeded");
    });
    const saved = await ipc.setEditorPrefs({
      ...defaults,
      autoPair: true,
    } as Parameters<typeof ipc.setEditorPrefs>[0]);
    expect(saved).toEqual({ ...defaults, autoPair: true });
    vi.restoreAllMocks();
  });
});

describe("desktop editor preferences IPC client", () => {
  it("invokes get_editor_prefs and set_editor_prefs with camelCase prefs", async () => {
    tauriMocks.invoke.mockReset();
    tauriMocks.invoke.mockResolvedValue({
      version: 1,
      spellcheck: true,
      codeBlockLineNumbers: false,
      codeBlockWrap: false,
      codeBlockIndent: "2",
      autoPair: false,
      smoothCaret: false,
      inlineEval: false,
      vimMode: false,
    });
    window.__TAURI_INTERNALS__ = {};
    vi.resetModules();
    try {
      const mod = await import("./bridge");
      const desktop = mod.ipc;
      await desktop.getEditorPrefs();
      expect(tauriMocks.invoke).toHaveBeenLastCalledWith("get_editor_prefs");
      const prefs = {
        version: 1 as const,
        spellcheck: true,
        codeBlockLineNumbers: false,
        codeBlockWrap: false,
        codeBlockIndent: "4" as const,
        autoPair: false,
        smoothCaret: false,
        inlineEval: false,
        vimMode: false,
      };
      await desktop.setEditorPrefs(prefs);
      expect(tauriMocks.invoke).toHaveBeenLastCalledWith("set_editor_prefs", {
        prefs,
      });
    } finally {
      delete window.__TAURI_INTERNALS__;
      vi.resetModules();
    }
  });
});
