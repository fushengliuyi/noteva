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
