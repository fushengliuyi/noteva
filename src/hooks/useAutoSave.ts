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

/**
 * Fired synchronously at every save/close boundary so rich/code editors can
 * flush their deferred markdown emit into `handleContentChange` before the
 * pending content is mirrored to tabs state and persisted.
 */
export const FLUSH_EDITORS_EVENT = "noteva:flush-editors";

/**
 * Trailing debounce for mirroring unsynced editor content into the top-level
 * `tabs` React state. Long enough that a continuous burst of typing never
 * re-renders the app shell between keystrokes, short enough that state-based
 * views (status bar, hot exit) catch up right after the user pauses.
 */
export const CONTENT_STATE_SYNC_MS = 250;

interface AutoSaveDeps {
  recordDiskFingerprint: (path: string | null | undefined, fingerprint: DiskFingerprint) => void;
  updateTab: (key: string, updater: (t: DocumentSession) => DocumentSession) => void;
  setCrashDrafts: React.Dispatch<React.SetStateAction<CrashDraftRecord[]>>;
  tabsRef: MutableRefObject<DocumentSession[]>;
  activeSessionRef: MutableRefObject<DocumentSession | null>;
  savingPathsRef: MutableRefObject<Set<string>>;
  walTimersRef: MutableRefObject<Map<string, number>>;
  saveTimersRef: MutableRefObject<Map<string, number>>;
  /** Live content feed for derived views (outline) that must not wait for state sync. */
  onContentLive?: (key: string, content: string) => void;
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
  onContentLive,
}: AutoSaveDeps) {
  // Latest editor markdown per tab that has not been mirrored into the `tabs`
  // React state yet. High-frequency typing only touches this map + timers.
  const pendingContentRef = useRef<Map<string, string>>(new Map());
  const contentSyncTimersRef = useRef<Map<string, number>>(new Map());
  const onContentLiveRef = useRef(onContentLive);
  onContentLiveRef.current = onContentLive;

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
      // A newer edit may have arrived while the save was in flight: keep the
      // tab dirty so the pending content is never reported as saved.
      const pendingNow = pendingContentRef.current.get(request.key);
      const hasUnsyncedEdit =
        pendingNow !== undefined && pendingNow !== request.content;
      updateTab(request.key, (t) => {
        const stillMatching =
          !hasUnsyncedEdit &&
          t.content === request.content &&
          t.encoding === request.encoding &&
          t.eol === request.eol;
        return {
          ...t,
          diskSha256: completion.sha256,
          sizeBytes: completion.sizeBytes,
          modifiedMs: completion.modifiedMs,
          createdMs: completion.createdMs,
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
  }, [saveTimersRef]);

  const clearTabTimers = useCallback(
    (key: string) => {
      const wal = walTimersRef.current.get(key);
      if (wal !== undefined) {
        window.clearTimeout(wal);
        walTimersRef.current.delete(key);
      }
      const sync = contentSyncTimersRef.current.get(key);
      if (sync !== undefined) {
        window.clearTimeout(sync);
        contentSyncTimersRef.current.delete(key);
      }
      // Defense in depth: once a tab is closed its unsynced buffer must not
      // survive to tag along with a later reopen or a stale save.
      pendingContentRef.current.delete(key);
      clearSaveTimer(key);
    },
    [clearSaveTimer, walTimersRef],
  );

  /** Session view of a tab with its pending (unsynced) content overlaid. */
  const sessionWithPending = useCallback(
    (key: string): DocumentSession | null => {
      const base = tabsRef.current.find((t) => t.key === key) ?? null;
      if (!base) return null;
      const pending = pendingContentRef.current.get(key);
      if (pending === undefined || pending === base.content) return base;
      return {
        ...base,
        content: pending,
        isDirty: true,
        saveState:
          base.saveState === "external_conflict" ? "external_conflict" : "dirty",
      };
    },
    [tabsRef],
  );

  /**
   * Mirror one tab's pending content into `tabsRef` (synchronously, so close
   * and save handlers see it before React renders) and queue the same update
   * for the `tabs` React state.
   */
  const syncPendingToState = useCallback(
    (key: string): DocumentSession | null => {
      const base = tabsRef.current.find((t) => t.key === key) ?? null;
      const pending = pendingContentRef.current.get(key);
      if (!base) {
        pendingContentRef.current.delete(key);
        return null;
      }
      if (pending === undefined) return base;
      if (pending === base.content) {
        pendingContentRef.current.delete(key);
        return base;
      }
      pendingContentRef.current.delete(key);
      const updated: DocumentSession = {
        ...base,
        content: pending,
        isDirty: true,
        saveState:
          base.saveState === "external_conflict" ? "external_conflict" : "dirty",
      };
      tabsRef.current = tabsRef.current.map((t) => (t.key === key ? updated : t));
      updateTab(key, (t) => ({
        ...t,
        content: pending,
        isDirty: true,
        saveState:
          t.saveState === "external_conflict" ? "external_conflict" : "dirty",
      }));
      return updated;
    },
    [tabsRef, updateTab],
  );

  /** Ask mounted editors to emit any deferred markdown synchronously. */
  const flushPendingEditors = useCallback(() => {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event(FLUSH_EDITORS_EVENT));
    }
  }, []);

  /** Drop unsynced content for a tab whose buffer was replaced from disk. */
  const discardPendingContent = useCallback((key: string) => {
    pendingContentRef.current.delete(key);
    const timer = contentSyncTimersRef.current.get(key);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      contentSyncTimersRef.current.delete(key);
    }
  }, []);

  /**
   * Strong flush boundary (Ctrl+S, blur, tab switch/close, window close, mode
   * switch): flush deferred editor emits and mirror every pending content entry
   * (or just `onlyKey`) into `tabsRef` + state before the caller persists.
   * Returns the refreshed `tabsRef` snapshot.
   */
  const flushPendingContent = useCallback(
    (onlyKey?: string): DocumentSession[] => {
      flushPendingEditors();
      if (onlyKey !== undefined) {
        const timer = contentSyncTimersRef.current.get(onlyKey);
        if (timer !== undefined) {
          window.clearTimeout(timer);
          contentSyncTimersRef.current.delete(onlyKey);
        }
        syncPendingToState(onlyKey);
      } else {
        contentSyncTimersRef.current.forEach((id) => window.clearTimeout(id));
        contentSyncTimersRef.current.clear();
        for (const key of Array.from(pendingContentRef.current.keys())) {
          syncPendingToState(key);
        }
      }
      return tabsRef.current;
    },
    [flushPendingEditors, syncPendingToState, tabsRef],
  );

  const flushActiveSave = useCallback(async (): Promise<SaveOutcome> => {
    // Includes the active editor's deferred markdown in the pending map.
    flushPendingEditors();
    const raw = activeSessionRef.current;
    // Clear only the save timer: if this explicit save fails, the pending WAL
    // draft is still written and protects the unsaved edits.
    if (raw) {
      clearSaveTimer(raw.key);
      const syncTimer = contentSyncTimersRef.current.get(raw.key);
      if (syncTimer !== undefined) {
        window.clearTimeout(syncTimer);
        contentSyncTimersRef.current.delete(raw.key);
      }
      syncPendingToState(raw.key);
    }
    const current = raw
      ? (tabsRef.current.find((t) => t.key === raw.key) ?? raw)
      : null;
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
  }, [
    clearSaveTimer,
    flushPendingEditors,
    persistPathSession,
    syncPendingToState,
    activeSessionRef,
    tabsRef,
  ]);

  const handleContentChange = useCallback(
    (key: string, nextContent: string) => {
      const current = tabsRef.current.find((t) => t.key === key);
      if (!current) return;
      const pending = pendingContentRef.current.get(key);
      const latest = pending !== undefined ? pending : current.content;
      if (latest === nextContent) return;

      pendingContentRef.current.set(key, nextContent);
      onContentLiveRef.current?.(key, nextContent);

      // Defer mirroring to tabs React state: a typing burst only updates this
      // map and resets one trailing timer, so the app shell stays idle.
      const pendingSync = contentSyncTimersRef.current.get(key);
      if (pendingSync !== undefined) window.clearTimeout(pendingSync);
      contentSyncTimersRef.current.set(
        key,
        window.setTimeout(() => {
          contentSyncTimersRef.current.delete(key);
          syncPendingToState(key);
        }, CONTENT_STATE_SYNC_MS),
      );

      if (!current.path) return;

      const pendingWal = walTimersRef.current.get(key);
      if (pendingWal !== undefined) window.clearTimeout(pendingWal);
      walTimersRef.current.set(
        key,
        window.setTimeout(() => {
          walTimersRef.current.delete(key);
          const latestSession = sessionWithPending(key);
          if (latestSession && latestSession.path && latestSession.isDirty) {
            void ipc.writeCrashDraft({
              path: latestSession.path,
              content: latestSession.content,
              baseDiskSha256: latestSession.diskSha256,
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
            const latestSession = sessionWithPending(key);
            if (
              latestSession &&
              latestSession.isDirty &&
              latestSession.saveState !== "external_conflict"
            ) {
              syncPendingToState(key);
              const refreshed = tabsRef.current.find((t) => t.key === key);
              if (refreshed) void persistPathSession(refreshed);
            }
          }, AUTO_SAVE_DEBOUNCE_MS),
        );
      }
    },
    [
      persistPathSession,
      sessionWithPending,
      syncPendingToState,
      tabsRef,
      walTimersRef,
      saveTimersRef,
    ],
  );

  return {
    persistPathSession,
    clearSaveTimer,
    clearTabTimers,
    flushActiveSave,
    flushPendingContent,
    flushPendingEditors,
    discardPendingContent,
    handleContentChange,
  };
}
