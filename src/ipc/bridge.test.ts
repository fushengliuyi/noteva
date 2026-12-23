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
