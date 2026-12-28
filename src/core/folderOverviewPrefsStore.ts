import type {
  FolderOverviewPrefs,
  OverviewSort,
  OverviewSortKey,
} from "../types/document";
import {
  normalizeFolderOverviewPrefs,
  resolveOverviewSort,
  toggleOverviewSort,
  withOverviewSort,
  withViewMode,
} from "./folderOverview";

export interface FolderOverviewPrefsIo {
  getPrefs(): Promise<FolderOverviewPrefs>;
  setPrefs(prefs: FolderOverviewPrefs): Promise<void>;
}

export interface FolderOverviewPrefsStoreOptions {
  initialPrefs?: FolderOverviewPrefs;
  io: FolderOverviewPrefsIo;
  onChange: (prefs: FolderOverviewPrefs) => void;
}

/**
 * Serialized optimistic persistence for folder overview preferences.
 * Failures roll back to the last confirmed snapshot and are reported only to
 * the console: a lost preference must never interrupt reading.
 */
export class FolderOverviewPrefsStore {
  private current: FolderOverviewPrefs;
  private confirmed: FolderOverviewPrefs;
  private latestSeq = 0;
  private tail: Promise<void> = Promise.resolve();

  constructor(private readonly options: FolderOverviewPrefsStoreOptions) {
    const initial = normalizeFolderOverviewPrefs(options.initialPrefs);
    this.current = initial;
    this.confirmed = initial;
  }

  getSnapshot(): FolderOverviewPrefs {
    return this.current;
  }

  initialize(prefs: FolderOverviewPrefs): void {
    const normalized = normalizeFolderOverviewPrefs(prefs);
    this.confirmed = normalized;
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
    next: FolderOverviewPrefs,
    persist: () => Promise<void>,
  ): Promise<void> {
    const optimistic = normalizeFolderOverviewPrefs(next);
    this.current = optimistic;
    this.options.onChange(optimistic);
    return this.enqueue(async () => {
      try {
        await persist();
      } catch (err) {
        if (seq === this.latestSeq) {
          this.current = this.confirmed;
          this.options.onChange(this.confirmed);
          console.warn(
            "[folder-overview] 保存概览偏好失败：",
            err instanceof Error ? err.message : String(err),
          );
        }
        return;
      }
      let readback: FolderOverviewPrefs;
      try {
        readback = normalizeFolderOverviewPrefs(
          await this.options.io.getPrefs(),
        );
      } catch {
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
        const fetched = normalizeFolderOverviewPrefs(
          await this.options.io.getPrefs(),
        );
        this.confirmed = fetched;
        if (this.latestSeq === recordedSeq) {
          this.current = fetched;
          this.options.onChange(fetched);
        }
      } catch {
        // Preferences are a convenience; keep the last known state.
      }
    });
  }

  setViewMode(mode: FolderOverviewPrefs["viewMode"]): Promise<void> {
    const seq = ++this.latestSeq;
    const next = withViewMode(this.current, mode);
    return this.mutate(seq, next, () => this.options.io.setPrefs(next));
  }

  setSort(absDirKey: string, sort: OverviewSort): Promise<void> {
    const seq = ++this.latestSeq;
    const next = withOverviewSort(this.current, absDirKey, sort);
    return this.mutate(seq, next, () => this.options.io.setPrefs(next));
  }

  toggleSort(absDirKey: string, clickedKey: OverviewSortKey): Promise<void> {
    const current = resolveOverviewSort(this.current, absDirKey);
    return this.setSort(absDirKey, toggleOverviewSort(current, clickedKey));
  }
}
