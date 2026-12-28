import { useCallback, useEffect, useRef } from "react";
import { ipc } from "../ipc/bridge";
import type { DiskFingerprint, DocumentSession } from "../types/document";
import type { FolderRoot } from "../types/workspace";
import { normalizePath } from "../app/appSupport";
import type { MutableRefObject } from "react";

interface ExternalSyncDeps {
  rootsRef: MutableRefObject<FolderRoot[]>;
  refreshFolder: (rootPath: string) => Promise<void>;
  tabsRef: MutableRefObject<DocumentSession[]>;
  updateTab: (key: string, updater: (t: DocumentSession) => DocumentSession) => void;
  showToast: (msg: string, action?: { label: string; onClick: () => void } | null) => void;
  diskFingerprintsRef: MutableRefObject<Map<string, DiskFingerprint>>;
  savingPathsRef: MutableRefObject<Set<string>>;
}

export function useExternalSync({
  rootsRef,
  refreshFolder,
  tabsRef,
  updateTab,
  showToast,
  diskFingerprintsRef,
  savingPathsRef,
}: ExternalSyncDeps) {
  const recordDiskFingerprint = useCallback(
    (path: string | null | undefined, fingerprint: DiskFingerprint) => {
      if (!path) return;
      diskFingerprintsRef.current.set(normalizePath(path), { ...fingerprint });
    },
    [diskFingerprintsRef],
  );
  /**
   * External-change awareness without a filesystem watcher: when the window
   * regains focus, refresh the open folder tree and compare every tab's
   * mtime/size fingerprint with the disk. Clean tabs hot-reload silently,
   * dirty tabs are protected by switching to `external_conflict`, and a file
   * deleted outside Noteva keeps its buffer with a gentle toast. Our own
   * writes record the new fingerprint immediately, so they never echo back as
   * external changes.
   */
  const syncExternalChanges = useCallback(async () => {
    // Refresh every open root independently so one failed scan never blocks
    // the others (each refresh handles its own error state).
    for (const root of [...rootsRef.current]) {
      try {
        void Promise.resolve(refreshFolder(root.path)).catch(() => {});
      } catch {
        // Refresh failures are isolated per root.
      }
    }

    // A pending auto-save timer is fine to check: nothing has been written
    // yet, and the write itself is excluded through `savingPathsRef` below.
    const candidates = tabsRef.current.filter(
      (t) =>
        t.path !== null &&
        t.saveState !== "saving" &&
        t.saveState !== "external_conflict" &&
        !savingPathsRef.current.has(normalizePath(t.path)),
    );
    for (const tab of candidates) {
      if (!tab.path) continue;
      let fingerprint: DiskFingerprint;
      try {
        fingerprint = await ipc.diskFingerprint(tab.path);
      } catch {
        continue;
      }
      const key = normalizePath(tab.path);
      const known = diskFingerprintsRef.current.get(key);

      if (!known) {
        // First observation (e.g. a tab opened before its first save).
        diskFingerprintsRef.current.set(key, fingerprint);
        continue;
      }
      if (known.exists && !fingerprint.exists) {
        diskFingerprintsRef.current.set(key, fingerprint);
        showToast(`「${tab.fileName}」已从磁盘删除，当前内容仍保留在标签页`);
        continue;
      }
      if (
        fingerprint.exists &&
        known.exists &&
        known.modifiedMs === fingerprint.modifiedMs &&
        known.sizeBytes === fingerprint.sizeBytes
      ) {
        continue;
      }

      const latest = tabsRef.current.find((t) => t.key === tab.key);
      if (!latest?.path) continue;

      if (latest.isDirty) {
        diskFingerprintsRef.current.set(key, fingerprint);
        updateTab(latest.key, (t) =>
          t.saveState === "external_conflict"
            ? t
            : { ...t, saveState: "external_conflict" },
        );
        showToast(`「${latest.fileName}」已在外部修改，已暂停自动保存`);
        continue;
      }

      try {
        const fresh = await ipc.readDocument(latest.path);
        const after = tabsRef.current.find((t) => t.key === latest.key);
        if (!after?.path) continue;
        // The user typed while we were reading: keep their buffer and let the
        // next focus pass (or the save conflict check) handle the disk state.
        if (after.isDirty) continue;
        updateTab(latest.key, (t) => {
          if (t.isDirty || t.diskSha256 !== after.diskSha256) return t;
          return {
            ...t,
            content: fresh.content,
            diskSha256: fresh.sha256,
            encoding: fresh.encoding,
            eol: fresh.eol,
            sizeBytes: fresh.sizeBytes,
            modifiedMs: fresh.modifiedMs,
            createdMs: fresh.createdMs,
            isLargeFile: fresh.isLargeFile,
            isDirty: false,
            reloadVersion: t.reloadVersion + 1,
            saveState: "clean",
            errorMessage: undefined,
          };
        });
        diskFingerprintsRef.current.set(key, {
          exists: true,
          modifiedMs: fresh.modifiedMs,
          sizeBytes: fresh.sizeBytes,
        });
        if (fresh.sha256 !== after.diskSha256) {
          showToast(`「${after.fileName}」已从磁盘同步更新`);
        }
      } catch {
        // The file may have vanished or turned binary mid-check; the next
        // focus pass retries with the same fingerprint comparison.
      }
    }
  }, [rootsRef, refreshFolder, showToast, updateTab]);
  const syncExternalChangesRef = useRef(syncExternalChanges);
  syncExternalChangesRef.current = syncExternalChanges;
  const lastFocusSyncRef = useRef(0);

  // External edits are picked up when the user comes back to the window:
  // event-driven, throttled, and silent unless the disk actually changed.
  useEffect(() => {
    if (!ipc.isDesktopRuntime) return;
    const onFocus = () => {
      const now = Date.now();
      if (now - lastFocusSyncRef.current < 500) return;
      lastFocusSyncRef.current = now;
      void syncExternalChangesRef.current();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);
  return { recordDiskFingerprint };
}
