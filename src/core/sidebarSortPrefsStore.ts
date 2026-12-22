import {
  normalizeSortPrefs,
  normalizeTreePath,
  type FolderSortOverride,
  type SidebarSortMode,
  type SidebarSortPrefs,
} from "./fileTreeSort";

export interface SidebarSortPrefsIo {
  getPrefs(): Promise<SidebarSortPrefs>;
  setGlobalMode(mode: SidebarSortMode): Promise<void>;
  setFolderOverride(
    folderPath: string,
    mode: FolderSortOverride | null,
  ): Promise<void>;
  setManualOrder(parentPath: string, names: string[]): Promise<void>;
}

export interface SidebarSortPrefsStoreOptions {
  initialPrefs?: SidebarSortPrefs;
  io: SidebarSortPrefsIo;
  onChange: (prefs: SidebarSortPrefs) => void;
  onError: (message: string) => void;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Serialized optimistic persistence for sidebar sort preferences.
 *
 * Every mutation and refresh runs through one promise chain. Mutations carry a
 * sequence number so stale readbacks never overwrite newer optimistic state,
 * and stale failures never roll back or toast over a newer operation. The last
 * confirmed persisted snapshot is kept as the rollback baseline.
 */
export class SidebarSortPrefsStore {
  private current: SidebarSortPrefs;
  private confirmed: SidebarSortPrefs;
  private latestSeq = 0;
  private tail: Promise<void> = Promise.resolve();

  constructor(private readonly options: SidebarSortPrefsStoreOptions) {
    const initial = normalizeSortPrefs(options.initialPrefs);
    this.current = initial;
    this.confirmed = initial;
  }

  getSnapshot(): SidebarSortPrefs {
    return this.current;
  }

  /** Apply the initial load snapshot as both UI state and persisted baseline. */
  initialize(prefs: SidebarSortPrefs): void {
    const normalized = normalizeSortPrefs(prefs);
    this.confirmed = normalized;
    // Never let a slow initial read clobber a mutation already made by the UI.
    if (this.latestSeq === 0) {
      this.current = normalized;
      this.options.onChange(normalized);
    }
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const run = this.tail.then(task, task);
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private mutate(
    seq: number,
    next: SidebarSortPrefs,
    persist: () => Promise<void>,
    failurePrefix: string,
  ): Promise<void> {
    const optimistic = normalizeSortPrefs(next);
    this.current = optimistic;
    this.options.onChange(optimistic);
    return this.enqueue(async () => {
      try {
        await persist();
      } catch (err) {
        if (seq === this.latestSeq) {
          this.current = this.confirmed;
          this.options.onChange(this.confirmed);
          this.options.onError(
            `${failurePrefix}：${errorMessage(err)}`,
          );
        }
        return;
      }
      let readback: SidebarSortPrefs;
      try {
        readback = normalizeSortPrefs(await this.options.io.getPrefs());
      } catch {
        // Write succeeded; keep the optimistic view and trust it as baseline.
        this.confirmed = optimistic;
        return;
      }
      this.confirmed = readback;
      if (seq === this.latestSeq) {
        this.current = readback;
        this.options.onChange(readback);
      }
    });
  }

  async refresh(): Promise<void> {
    const recordedSeq = this.latestSeq;
    await this.enqueue(async () => {
      try {
        const fetched = normalizeSortPrefs(await this.options.io.getPrefs());
        this.confirmed = fetched;
        if (this.latestSeq === recordedSeq) {
          this.current = fetched;
          this.options.onChange(fetched);
        }
      } catch {
        // Sort prefs are an AppData convenience; keep the last known state.
      }
    });
  }

  setGlobalSortMode(mode: SidebarSortMode): Promise<void> {
    const seq = ++this.latestSeq;
    const next = normalizeSortPrefs({
      ...this.current,
      globalMode: mode,
    });
    return this.mutate(
      seq,
      next,
      () => this.options.io.setGlobalMode(mode),
      "保存侧栏排序失败",
    );
  }

  setFolderSortOverride(
    folderPath: string,
    mode: FolderSortOverride | null,
  ): Promise<void> {
    const seq = ++this.latestSeq;
    const key = normalizeTreePath(folderPath);
    const folderOverrides = { ...this.current.folderOverrides };
    if (mode === null) delete folderOverrides[key];
    else folderOverrides[key] = mode;
    const next = normalizeSortPrefs({
      ...this.current,
      folderOverrides,
    });
    return this.mutate(
      seq,
      next,
      () => this.options.io.setFolderOverride(folderPath, mode),
      "保存文件夹排序失败",
    );
  }

  setManualSortOrder(parentPath: string, names: string[]): Promise<void> {
    const seq = ++this.latestSeq;
    const key = normalizeTreePath(parentPath);
    const manualOrders = { ...this.current.manualOrders };
    if (names.length === 0) delete manualOrders[key];
    else manualOrders[key] = [...names];
    const next = normalizeSortPrefs({
      ...this.current,
      manualOrders,
    });
    return this.mutate(
      seq,
      next,
      () => this.options.io.setManualOrder(parentPath, names),
      "保存手动排序失败",
    );
  }
}
