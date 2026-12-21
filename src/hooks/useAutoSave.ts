import { useCallback, useRef } from "react";
import type { MutableRefObject } from "react";
import { ipc } from "../ipc/bridge";
import type { CrashDraftRecord, DiskFingerprint, DocumentSession } from "../types/document";
import { AUTO_SAVE_DEBOUNCE_MS, CRASH_WAL_DEBOUNCE_MS } from "../app/appSupport";
import {
  SaveCoordinator,
  snapshotForSave,
  type SaveCoordinatorDeps,
  type SaveOutcome,
} from "../core/saveQueue";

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
  const coordinatorDepsRef = useRef<SaveCoordinatorDeps | null>(null);
  coordinatorDepsRef.current = {
    execute: (request, expectedDiskSha256) =>
      ipc.saveDocument({
        path: request.path,
        content: request.content,
        eol: request.eol,
        encoding: request.encoding,
        expectedDiskSha256,
      }),
    onStart: (request) => {
      updateTab(request.key, (t) => ({
        ...t,
        saveState: "saving",
        errorMessage: undefined,
      }));
    },
    onSaved: (request, completion, hasPending) => {
      const now = Date.now();
      recordDiskFingerprint(request.path, {
        exists: true,
        modifiedMs: completion.modifiedMs,
        sizeBytes: completion.sizeBytes,
      });
      setCrashDrafts((prev) => prev.filter((d) => d.path !== request.path));
      updateTab(request.key, (t) => {
        const stillMatching =
          t.content === request.content &&
          t.encoding === request.encoding &&
          t.eol === request.eol;
        return {
          ...t,
          diskSha256: completion.sha256,
          sizeBytes: completion.sizeBytes,
          isDirty: !stillMatching,
          saveState: stillMatching && !hasPending ? "saved" : "dirty",
          lastSavedAt: now,
          errorMessage: undefined,
        };
      });
    },
    onFailed: (request, failure) => {
      updateTab(request.key, (t) => ({
        ...t,
        saveState:
          failure.status === "conflict" ? "external_conflict" : "error",
        errorMessage: failure.message,
      }));
    },
    onSavingChange: (pathKey, saving) => {
      if (saving) savingPathsRef.current.add(pathKey);
      else savingPathsRef.current.delete(pathKey);
    },
  };

  const coordinatorRef = useRef<SaveCoordinator | null>(null);
  if (!coordinatorRef.current) {
    coordinatorRef.current = new SaveCoordinator({
      execute: (request, expected) =>
        coordinatorDepsRef.current!.execute(request, expected),
      onStart: (request) => coordinatorDepsRef.current!.onStart(request),
      onSaved: (request, completion, hasPending) =>
        coordinatorDepsRef.current!.onSaved(request, completion, hasPending),
      onFailed: (request, failure, hasPending) =>
        coordinatorDepsRef.current!.onFailed(request, failure, hasPending),
      onSavingChange: (pathKey, saving) =>
        coordinatorDepsRef.current!.onSavingChange(pathKey, saving),
    });
  }

  const persistPathSession = useCallback(
    (
      target: DocumentSession,
      options?: { forceOverwrite?: boolean },
    ): Promise<SaveOutcome> =>
      coordinatorRef.current!.save(target, options),
    [],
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

  const flushActiveSave = useCallback(async (): Promise<SaveOutcome> => {
    const current = activeSessionRef.current;
    // Clear only the save timer: if this explicit save fails, the pending WAL
    // draft is still written and protects the unsaved edits.
    if (current) clearSaveTimer(current.key);
    if (!current) {
      return { status: "skipped", reason: "untitled", request: null };
    }
    if (!current.path) {
      return { status: "skipped", reason: "untitled", request: null };
    }
    if (!current.isDirty) {
      return { status: "skipped", reason: "clean", request: null };
    }
    if (current.saveState === "external_conflict") {
      return {
        status: "conflict",
        message: current.errorMessage ?? "文件已被外部程序修改",
        request: snapshotForSave(current),
      };
    }
    return persistPathSession(current);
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
