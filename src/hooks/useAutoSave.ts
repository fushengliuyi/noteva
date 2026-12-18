import { useCallback } from "react";
import type { MutableRefObject } from "react";
import { ipc } from "../ipc/bridge";
import type { CrashDraftRecord, DiskFingerprint, DocumentSession } from "../types/document";
import { AUTO_SAVE_DEBOUNCE_MS, CRASH_WAL_DEBOUNCE_MS, normalizePath } from "../app/appSupport";

interface AutoSaveDeps {
  recordDiskFingerprint: (path: string | null | undefined, fingerprint: DiskFingerprint) => void;
  updateTab: (key: string, updater: (t: DocumentSession) => DocumentSession) => void;
  setCrashDrafts: React.Dispatch<React.SetStateAction<CrashDraftRecord[]>>;
  tabsRef: MutableRefObject<DocumentSession[]>;
  activeSessionRef: MutableRefObject<DocumentSession | null>;
  savingPathsRef: MutableRefObject<Set<string>>;
  walTimersRef: MutableRefObject<Map<string, number>>;
  saveTimersRef: MutableRefObject<Map<string, number>>;
}

export function useAutoSave({
  recordDiskFingerprint,
  updateTab,
  setCrashDrafts,
  tabsRef,
  activeSessionRef,
  savingPathsRef,
  walTimersRef,
  saveTimersRef,
}: AutoSaveDeps) {
  const persistPathSession = useCallback(
    async (
      target: DocumentSession,
      options?: { forceOverwrite?: boolean },
    ) => {
      if (!target.path) return;
      if (!target.isDirty && !options?.forceOverwrite) {
        return;
      }
      const key = target.key;
      const pathKey = normalizePath(target.path);
      savingPathsRef.current.add(pathKey);
      updateTab(key, (t) => ({ ...t, saveState: "saving" }));
      try {
        const saved = await ipc.saveDocument({
          path: target.path,
          content: target.content,
          eol: target.eol,
          encoding: target.encoding,
          expectedDiskSha256: options?.forceOverwrite
            ? undefined
            : target.diskSha256 || undefined,
        });

        const now = Date.now();
        recordDiskFingerprint(target.path, {
          exists: true,
          modifiedMs: saved.modifiedMs,
          sizeBytes: saved.sizeBytes,
        });
        setCrashDrafts((prev) => prev.filter((d) => d.path !== target.path));
        updateTab(key, (t) => {
          const stillMatching = t.content === target.content;
          return {
            ...t,
            diskSha256: saved.sha256,
            sizeBytes: saved.sizeBytes,
            isDirty: !stillMatching,
            saveState: stillMatching ? "saved" : "dirty",
            lastSavedAt: now,
            errorMessage: undefined,
          };
        });
      } catch (err) {
        const raw = err as { code?: string; message?: string };
        const isConflict = raw?.code === "EXTERNAL_CONFLICT";
        updateTab(key, (t) => ({
          ...t,
          saveState: isConflict ? "external_conflict" : "error",
          errorMessage: raw?.message ?? "保存失败",
        }));
      } finally {
        savingPathsRef.current.delete(pathKey);
      }
    },
    [recordDiskFingerprint, updateTab],
  );

  const clearSaveTimer = useCallback((key: string) => {
    const save = saveTimersRef.current.get(key);
    if (save !== undefined) {
      window.clearTimeout(save);
      saveTimersRef.current.delete(key);
    }
  }, []);

  const clearTabTimers = useCallback(
    (key: string) => {
      const wal = walTimersRef.current.get(key);
      if (wal !== undefined) {
        window.clearTimeout(wal);
        walTimersRef.current.delete(key);
      }
      clearSaveTimer(key);
    },
    [clearSaveTimer],
  );

  const flushActiveSave = useCallback(async () => {
    const current = activeSessionRef.current;
    // Clear only the save timer: if this explicit save fails, the pending WAL
    // draft is still written and protects the unsaved edits.
    if (current) clearSaveTimer(current.key);
    if (
      current &&
      current.path &&
      current.isDirty &&
      current.saveState !== "external_conflict"
    ) {
      await persistPathSession(current);
    }
  }, [clearSaveTimer, persistPathSession]);

  const handleContentChange = (key: string, nextContent: string) => {
    const current = tabsRef.current.find((t) => t.key === key);
    if (!current || current.content === nextContent) return;

    updateTab(key, (t) => ({
      ...t,
      content: nextContent,
      isDirty: true,
      saveState:
        t.saveState === "external_conflict" ? "external_conflict" : "dirty",
    }));

    if (!current.path) return;

    const pendingWal = walTimersRef.current.get(key);
    if (pendingWal !== undefined) window.clearTimeout(pendingWal);
    walTimersRef.current.set(
      key,
      window.setTimeout(() => {
        walTimersRef.current.delete(key);
        const latest = tabsRef.current.find((t) => t.key === key);
        if (latest && latest.path && latest.isDirty) {
          void ipc.writeCrashDraft({
            path: latest.path,
            content: latest.content,
            baseDiskSha256: latest.diskSha256,
          });
        }
      }, CRASH_WAL_DEBOUNCE_MS),
    );

    if (current.saveState !== "external_conflict") {
      const pendingSave = saveTimersRef.current.get(key);
      if (pendingSave !== undefined) window.clearTimeout(pendingSave);
      saveTimersRef.current.set(
        key,
        window.setTimeout(() => {
          saveTimersRef.current.delete(key);
          const latest = tabsRef.current.find((t) => t.key === key);
          if (latest && latest.isDirty && latest.saveState !== "external_conflict") {
            void persistPathSession(latest);
          }
        }, AUTO_SAVE_DEBOUNCE_MS),
      );
    }
  };

  return {
    persistPathSession,
    clearSaveTimer,
    clearTabTimers,
    flushActiveSave,
    handleContentChange,
  };
}
