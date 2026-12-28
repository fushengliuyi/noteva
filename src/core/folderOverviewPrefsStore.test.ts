import { describe, expect, it, vi } from "vitest";
import type { FolderOverviewPrefs } from "../types/document";
import {
  defaultFolderOverviewPrefs,
  resolveOverviewSort,
} from "./folderOverview";
import {
  FolderOverviewPrefsStore,
  type FolderOverviewPrefsIo,
} from "./folderOverviewPrefsStore";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function createHarness(initialPrefs: FolderOverviewPrefs = defaultFolderOverviewPrefs()) {
  const writes: Deferred<void>[] = [];
  const reads: Deferred<FolderOverviewPrefs>[] = [];
  const changes: FolderOverviewPrefs[] = [];
  const io: FolderOverviewPrefsIo = {
    getPrefs: vi.fn(() => {
      const pending = deferred<FolderOverviewPrefs>();
      reads.push(pending);
      return pending.promise;
    }),
    setPrefs: vi.fn(() => {
      const pending = deferred<void>();
      writes.push(pending);
      return pending.promise;
    }),
  };
  const store = new FolderOverviewPrefsStore({
    initialPrefs,
    io,
    onChange: (prefs) => changes.push(prefs),
  });
  return { store, io, writes, reads, changes };
}

describe("FolderOverviewPrefsStore", () => {
  it("serializes preference writes and ignores stale readbacks", async () => {
    const { store, writes, reads, changes } = createHarness();
    const p1 = store.setViewMode("list");
    const p2 = store.setSort("F:/Notes/docs", { key: "size", dir: "desc" });
    expect(store.getSnapshot().viewMode).toBe("list");
    expect(resolveOverviewSort(store.getSnapshot(), "f:/notes/docs")).toEqual({
      key: "size",
      dir: "desc",
    });

    await flush();
    expect(writes).toHaveLength(1);
    writes[0].resolve();
    await flush();
    expect(reads).toHaveLength(1);
    expect(writes).toHaveLength(1);

    reads[0].resolve({
      version: 1,
      viewMode: "list",
      folderSorts: {},
    });
    await flush();
    expect(writes).toHaveLength(2);
    expect(store.getSnapshot().folderSorts["f:/notes/docs"]).toEqual({
      key: "size",
      dir: "desc",
    });

    writes[1].resolve();
    await flush();
    expect(reads).toHaveLength(2);
    const finalPrefs: FolderOverviewPrefs = {
      version: 1,
      viewMode: "list",
      folderSorts: { "f:/notes/docs": { key: "size", dir: "desc" } },
    };
    reads[1].resolve(finalPrefs);
    await p1;
    await p2;
    expect(store.getSnapshot()).toEqual(finalPrefs);
    expect(changes.at(-1)).toEqual(finalPrefs);
  });

  it("rolls back to the confirmed baseline silently when the latest write fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { store, writes, reads, changes } = createHarness();
    const baseline = defaultFolderOverviewPrefs();
    store.initialize(baseline);

    const p1 = store.setViewMode("list");
    await flush();
    writes[0].resolve();
    await flush();
    const persisted: FolderOverviewPrefs = { ...baseline, viewMode: "list" };
    reads[0].resolve(persisted);
    await p1;
    expect(store.getSnapshot()).toEqual(persisted);

    const p2 = store.setSort("F:/Notes", { key: "words", dir: "desc" });
    expect(store.getSnapshot().folderSorts["f:/notes"]).toEqual({
      key: "words",
      dir: "desc",
    });
    await flush();
    writes[1].reject(new Error("db locked"));
    await p2;
    expect(store.getSnapshot()).toEqual(persisted);
    expect(changes.at(-1)).toEqual(persisted);
    expect(console.warn).toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it("keeps newer optimistic state when an older write fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { store, writes, changes } = createHarness();
    const p1 = store.setViewMode("list");
    const p2 = store.setSort("F:/Notes", { key: "name", dir: "desc" });
    await flush();
    writes[0].reject(new Error("old failure"));
    await flush();
    expect(store.getSnapshot().viewMode).toBe("list");
    expect(store.getSnapshot().folderSorts["f:/notes"]).toEqual({
      key: "name",
      dir: "desc",
    });
    expect(console.warn).not.toHaveBeenCalled();
    expect(changes).toHaveLength(2);
    writes[1].resolve();
    await flush();
    void p1;
    void p2;
    vi.restoreAllMocks();
  });

  it("toggles per-directory sorting and persists the global view mode", async () => {
    const { store, io, writes, reads } = createHarness();
    const p = store.toggleSort("F:/Notes/Sub", "modified");
    expect(resolveOverviewSort(store.getSnapshot(), "f:/notes/sub")).toEqual({
      key: "modified",
      dir: "desc",
    });
    await flush();
    writes[0].resolve();
    await flush();
    reads[0].resolve(store.getSnapshot());
    await p;
    expect(store.getSnapshot().folderSorts["f:/notes/sub"]).toEqual({
      key: "modified",
      dir: "desc",
    });
    expect(io.setPrefs).toHaveBeenCalledWith(
      expect.objectContaining({
        folderSorts: {
          "f:/notes/sub": { key: "modified", dir: "desc" },
        },
      }),
    );
  });

  it("applies refresh only when no newer mutation exists", async () => {
    const initial = defaultFolderOverviewPrefs();
    const { store, writes, reads, changes } = createHarness(initial);
    store.initialize(initial);

    const refreshPromise = store.refresh();
    await flush();
    const refreshed: FolderOverviewPrefs = {
      version: 1,
      viewMode: "list",
      folderSorts: {},
    };
    reads[0].resolve(refreshed);
    await refreshPromise;
    expect(store.getSnapshot()).toEqual(refreshed);
    expect(changes.at(-1)).toEqual(refreshed);

    const mutation = store.setViewMode("card");
    await flush();
    writes[0].reject(new Error("write failed"));
    await mutation;
    expect(store.getSnapshot()).toEqual(refreshed);
  });
});
