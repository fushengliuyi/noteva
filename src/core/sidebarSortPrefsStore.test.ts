import { describe, expect, it, vi } from "vitest";
import {
  defaultSidebarSortPrefs,
  normalizeTreePath,
  type FolderSortOverride,
  type SidebarSortMode,
  type SidebarSortPrefs,
} from "./fileTreeSort";
import {
  SidebarSortPrefsStore,
  type SidebarSortPrefsIo,
} from "./sidebarSortPrefsStore";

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

type WriteCall =
  | { kind: "global"; mode: SidebarSortMode; pending: Deferred<void> }
  | {
      kind: "folder";
      folderPath: string;
      mode: FolderSortOverride | null;
      pending: Deferred<void>;
    }
  | {
      kind: "manual";
      parentPath: string;
      names: string[];
      pending: Deferred<void>;
    };

function createHarness(initialPrefs: SidebarSortPrefs = defaultSidebarSortPrefs()) {
  const writes: WriteCall[] = [];
  const reads: Deferred<SidebarSortPrefs>[] = [];
  const changes: SidebarSortPrefs[] = [];
  const errors: string[] = [];
  const io: SidebarSortPrefsIo = {
    getPrefs: vi.fn(() => {
      const pending = deferred<SidebarSortPrefs>();
      reads.push(pending);
      return pending.promise;
    }),
    setGlobalMode: vi.fn((mode: SidebarSortMode) => {
      const pending = deferred<void>();
      writes.push({ kind: "global", mode, pending });
      return pending.promise;
    }),
    setFolderOverride: vi.fn(
      (folderPath: string, mode: FolderSortOverride | null) => {
        const pending = deferred<void>();
        writes.push({ kind: "folder", folderPath, mode, pending });
        return pending.promise;
      },
    ),
    setManualOrder: vi.fn((parentPath: string, names: string[]) => {
      const pending = deferred<void>();
      writes.push({ kind: "manual", parentPath, names, pending });
      return pending.promise;
    }),
  };
  const store = new SidebarSortPrefsStore({
    initialPrefs,
    io,
    onChange: (prefs) => changes.push(prefs),
    onError: (message) => errors.push(message),
  });
  return { store, io, writes, reads, changes, errors };
}

describe("SidebarSortPrefsStore", () => {
  it("serializes writes by call order and ignores stale readbacks", async () => {
    const { store, writes, reads, changes, errors } = createHarness();
    const docsKey = normalizeTreePath("F:/Notes/docs");

    const p1 = store.setGlobalSortMode("modified");
    const p2 = store.setFolderSortOverride("F:/Notes/docs", "modified");
    expect(store.getSnapshot().globalMode).toBe("modified");
    expect(store.getSnapshot().folderOverrides[docsKey]).toBe("modified");

    await flush();
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ kind: "global", mode: "modified" });
    expect(reads).toHaveLength(0);

    writes[0].pending.resolve();
    await flush();
    expect(reads).toHaveLength(1);
    expect(reads).toHaveLength(1);
    expect(writes).toHaveLength(1);

    // First write's readback arrives while a newer mutation is already queued.
    reads[0].resolve({
      globalMode: "modified",
      manualOrders: {},
      folderOverrides: {},
    });
    await flush();
    expect(store.getSnapshot().folderOverrides[docsKey]).toBe("modified");
    expect(changes.at(-1)?.folderOverrides[docsKey]).toBe("modified");
    expect(writes).toHaveLength(2);
    expect(writes[1]).toMatchObject({
      kind: "folder",
      folderPath: "F:/Notes/docs",
      mode: "modified",
    });

    writes[1].pending.resolve();
    await flush();
    expect(reads).toHaveLength(2);
    const finalPrefs: SidebarSortPrefs = {
      globalMode: "modified",
      manualOrders: {},
      folderOverrides: { [docsKey]: "modified" },
    };
    reads[1].resolve(finalPrefs);
    await p1;
    await p2;
    expect(store.getSnapshot()).toEqual(finalPrefs);
    expect(changes.at(-1)).toEqual(finalPrefs);
    expect(errors).toEqual([]);
  });

  it("keeps newer optimistic state when an older write fails", async () => {
    const { store, writes, reads, changes, errors } = createHarness();
    const docsKey = normalizeTreePath("F:/Notes/docs");

    const p1 = store.setGlobalSortMode("modified");
    const p2 = store.setFolderSortOverride("F:/Notes/docs", "modified");
    await flush();
    expect(writes).toHaveLength(1);

    writes[0].pending.reject(new Error("old write failed"));
    await flush();
    expect(store.getSnapshot().globalMode).toBe("modified");
    expect(store.getSnapshot().folderOverrides[docsKey]).toBe("modified");
    expect(errors).toEqual([]);
    expect(changes).toHaveLength(2);
    expect(writes).toHaveLength(2);

    writes[1].pending.resolve();
    await flush();
    expect(reads).toHaveLength(1);
    const finalPrefs: SidebarSortPrefs = {
      globalMode: "modified",
      manualOrders: {},
      folderOverrides: { [docsKey]: "modified" },
    };
    reads[0].resolve(finalPrefs);
    await p1;
    await p2;
    expect(store.getSnapshot()).toEqual(finalPrefs);
    expect(errors).toEqual([]);
  });

  it("rolls back to the confirmed baseline and toasts when the latest write fails", async () => {
    const { store, writes, reads, changes, errors } = createHarness();
    const docsKey = normalizeTreePath("F:/Notes/docs");
    const baseline: SidebarSortPrefs = {
      globalMode: "name",
      manualOrders: { [normalizeTreePath("F:/Notes")]: ["docs"] },
      folderOverrides: {},
    };
    store.initialize(baseline);

    const p1 = store.setGlobalSortMode("modified");
    await flush();
    writes[0].pending.resolve();
    await flush();
    const persisted: SidebarSortPrefs = {
      ...baseline,
      globalMode: "modified",
    };
    reads[0].resolve(persisted);
    await p1;
    expect(store.getSnapshot()).toEqual(persisted);

    const p2 = store.setFolderSortOverride("F:/Notes/docs", "modified");
    expect(store.getSnapshot().folderOverrides[docsKey]).toBe("modified");
    await flush();
    writes[1].pending.reject(new Error("db locked"));
    await p2;

    expect(store.getSnapshot()).toEqual(persisted);
    expect(changes.at(-1)).toEqual(persisted);
    expect(errors).toEqual(["保存文件夹排序失败：db locked"]);
  });

  it("keeps the optimistic state when a successful write's readback fails", async () => {
    const { store, writes, reads, changes, errors } = createHarness();
    const docsKey = normalizeTreePath("F:/Notes/docs");
    const baseline = defaultSidebarSortPrefs();
    store.initialize(baseline);

    const p1 = store.setGlobalSortMode("modified");
    await flush();
    writes[0].pending.resolve();
    await flush();
    reads[0].reject(new Error("readback failed"));
    await p1;
    const optimistic: SidebarSortPrefs = {
      ...baseline,
      globalMode: "modified",
    };
    expect(store.getSnapshot()).toEqual(optimistic);
    expect(changes.at(-1)).toEqual(optimistic);
    expect(errors).toEqual([]);

    // The readback failure still established the optimistic state as baseline.
    const p2 = store.setFolderSortOverride("F:/Notes/docs", "modified");
    expect(store.getSnapshot().folderOverrides[docsKey]).toBe("modified");
    await flush();
    writes[1].pending.reject(new Error("second write failed"));
    await p2;
    expect(store.getSnapshot()).toEqual(optimistic);
    expect(changes.at(-1)).toEqual(optimistic);
    expect(errors).toEqual(["保存文件夹排序失败：second write failed"]);
  });

  it("lets a stale rename/trash refresh update baseline without overwriting a newer sort switch", async () => {
    const initial: SidebarSortPrefs = {
      ...defaultSidebarSortPrefs(),
      globalMode: "manual",
    };
    const { store, writes, reads, changes, errors } = createHarness(initial);
    store.initialize(initial);

    const refreshPromise = store.refresh();
    await flush();
    expect(reads).toHaveLength(1);

    const switchPromise = store.setGlobalSortMode("modified");
    expect(store.getSnapshot().globalMode).toBe("modified");
    const changesAfterSwitch = changes.length;

    // The rename/trash refresh fetches the old persisted manual prefs while the
    // newer optimistic modified switch is pending.
    reads[0].resolve(initial);
    await refreshPromise;
    expect(store.getSnapshot().globalMode).toBe("modified");
    expect(changes).toHaveLength(changesAfterSwitch);
    expect(changes.at(-1)?.globalMode).toBe("modified");

    await flush();
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ kind: "global", mode: "modified" });
    writes[0].pending.resolve();
    await flush();
    expect(reads).toHaveLength(2);
    const finalPrefs: SidebarSortPrefs = { ...initial, globalMode: "modified" };
    reads[1].resolve(finalPrefs);
    await switchPromise;
    expect(store.getSnapshot()).toEqual(finalPrefs);
    expect(errors).toEqual([]);
  });

  it("applies a successful refresh when no newer mutation exists and uses it as baseline", async () => {
    const initial = defaultSidebarSortPrefs();
    const { store, writes, reads, changes, errors } = createHarness(initial);
    store.initialize(initial);

    const refreshPromise = store.refresh();
    await flush();
    const refreshed: SidebarSortPrefs = {
      globalMode: "manual",
      manualOrders: { [normalizeTreePath("F:/Notes")]: ["docs"] },
      folderOverrides: { [normalizeTreePath("F:/Notes/docs")]: "modified" },
    };
    reads[0].resolve(refreshed);
    await refreshPromise;
    expect(store.getSnapshot()).toEqual(refreshed);
    expect(changes.at(-1)).toEqual(refreshed);

    const mutation = store.setGlobalSortMode("name");
    await flush();
    writes[0].pending.reject(new Error("write failed"));
    await mutation;
    expect(store.getSnapshot()).toEqual(refreshed);
    expect(errors).toEqual(["保存侧栏排序失败：write failed"]);
  });
});
