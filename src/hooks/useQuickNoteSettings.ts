import { useCallback, useEffect, useRef, useState } from "react";
import { pathIsUnder } from "../app/appSupport";
import {
  DEFAULT_QUICK_NOTE_RUNTIME_STATUS,
  DEFAULT_QUICK_NOTE_SETTINGS,
  formatQuickNoteError,
} from "../core/quickNote";
import type {
  QuickNoteRuntimeStatus,
  QuickNoteSaved,
  QuickNoteSaveMode,
  QuickNoteSettings,
} from "../ipc/commands";
import { ipc } from "../ipc/bridge";

export type QuickNoteMutationResult =
  | { ok: true }
  | { ok: false; error: string };

export interface QuickNoteRefreshDeps {
  refreshRecents: () => void | Promise<void>;
  refreshFolder: (folderPath: string) => void | Promise<void>;
}

export interface QuickNoteSettingsController {
  settings: QuickNoteSettings;
  runtime: QuickNoteRuntimeStatus;
  ready: boolean;
  saving: boolean;
  isDesktop: boolean;
  update(patch: Partial<QuickNoteSettings>): Promise<QuickNoteMutationResult>;
  pickTargetFolder(): Promise<QuickNoteMutationResult>;
  useOpenFolderSubfolder(folderPath: string): Promise<QuickNoteMutationResult>;
  clearTargetFolder(): Promise<QuickNoteMutationResult>;
  setSaveMode(mode: QuickNoteSaveMode): Promise<QuickNoteMutationResult>;
  clearShortcut(): Promise<QuickNoteMutationResult>;
  resetShortcut(): Promise<QuickNoteMutationResult>;
  retryEnable(): Promise<QuickNoteMutationResult>;
  openWindow(): Promise<QuickNoteMutationResult>;
}

function cloneDefaultSettings(): QuickNoteSettings {
  return { ...DEFAULT_QUICK_NOTE_SETTINGS };
}

function mergeSettings(
  before: QuickNoteSettings,
  patch: Partial<QuickNoteSettings>,
): QuickNoteSettings {
  const hasShortcut = Object.prototype.hasOwnProperty.call(patch, "shortcut");
  const shortcut = hasShortcut
    ? patch.shortcut ?? null
    : before.shortcut;
  const hasEnabled = Object.prototype.hasOwnProperty.call(patch, "enabled");
  const wantedEnabled = hasEnabled ? patch.enabled === true : before.enabled;
  const enabled = wantedEnabled && shortcut !== null;
  const hasTargetDir = Object.prototype.hasOwnProperty.call(patch, "targetDir");
  const targetDir = hasTargetDir
    ? patch.targetDir ?? null
    : before.targetDir;
  const saveMode = patch.saveMode ?? before.saveMode;
  return { v: 1, enabled, shortcut, targetDir, saveMode };
}

export function useQuickNoteSettings(
  showToast: (message: string) => void,
  folder: { path: string } | null,
  refresh?: QuickNoteRefreshDeps,
): QuickNoteSettingsController {
  const [settings, setSettings] = useState<QuickNoteSettings>(
    cloneDefaultSettings,
  );
  const [runtime, setRuntime] = useState<QuickNoteRuntimeStatus>(() => ({
    ...DEFAULT_QUICK_NOTE_RUNTIME_STATUS,
  }));
  const [ready, setReady] = useState(false);
  const [saving, setSaving] = useState(false);

  const settingsRef = useRef<QuickNoteSettings>(settings);
  const folderRef = useRef(folder);
  folderRef.current = folder;
  const showToastRef = useRef(showToast);
  showToastRef.current = showToast;
  const refreshRef = useRef<QuickNoteRefreshDeps | undefined>(refresh);
  refreshRef.current = refresh;

  const inFlightRef = useRef(0);
  const queueRef = useRef<Promise<void>>(Promise.resolve());
  const disposedRef = useRef(false);

  const applySettings = useCallback((next: QuickNoteSettings) => {
    settingsRef.current = next;
    setSettings(next);
  }, []);

  const setSavingFlag = useCallback((delta: number) => {
    inFlightRef.current = Math.max(0, inFlightRef.current + delta);
    setSaving(inFlightRef.current > 0);
  }, []);

  const enqueue = useCallback(
    <T,>(task: () => Promise<T>): Promise<T> => {
      const run = queueRef.current.then(task, task);
      queueRef.current = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
    [],
  );

  // Initial load + subscriptions. Each IPC call fails independently to its
  // default so a preview/backend hiccup never blocks opening the panel.
  useEffect(() => {
    disposedRef.current = false;
    let disposed = false;
    const unsubs: Array<() => void> = [];
    const track = (subscription: Promise<() => void>) => {
      subscription
        .then((unlisten) => {
          if (disposed) unlisten();
          else unsubs.push(unlisten);
        })
        .catch(() => {});
    };

    track(
      ipc.onQuickNoteSettingsChanged((next) => {
        if (disposed || !next) return;
        applySettings(next);
      }),
    );
    track(
      ipc.onQuickNoteRuntimeStatusChanged((next) => {
        if (disposed || !next) return;
        setRuntime(next);
      }),
    );
    track(
      ipc.onQuickNoteSaved((saved: QuickNoteSaved) => {
        if (disposed) return;
        const deps = refreshRef.current;
        try {
          void Promise.resolve(deps?.refreshRecents()).catch(() => {});
        } catch {
          // Refresh failures must not block the saved notification.
        }
        const currentFolder = folderRef.current;
        if (currentFolder && pathIsUnder(saved.path, currentFolder.path)) {
          try {
            void Promise.resolve(
              deps?.refreshFolder(currentFolder.path),
            ).catch(() => {});
          } catch {
            // Refresh failures must not block the saved notification.
          }
        }
        showToastRef.current(`已保存速记：${saved.fileName}`);
      }),
    );

    Promise.all([
      ipc.getQuickNoteSettings().catch(() => null),
      ipc.getQuickNoteRuntimeStatus().catch(() => null),
    ]).then(([loadedSettings, loadedRuntime]) => {
      if (disposed) return;
      applySettings(loadedSettings ?? cloneDefaultSettings());
      setRuntime(
        loadedRuntime
          ? { ...loadedRuntime }
          : { ...DEFAULT_QUICK_NOTE_RUNTIME_STATUS },
      );
      setReady(true);
    });

    return () => {
      disposed = true;
      disposedRef.current = true;
      for (const unlisten of unsubs) unlisten();
    };
  }, [applySettings]);

  const update = useCallback(
    (patch: Partial<QuickNoteSettings>): Promise<QuickNoteMutationResult> =>
      enqueue(async () => {
        const before = settingsRef.current;
        const next = mergeSettings(before, patch);
        applySettings(next);
        setSavingFlag(1);
        try {
          const saved = await ipc.setQuickNoteSettings(next);
          applySettings(saved ?? next);
          return { ok: true };
        } catch (updateError) {
          applySettings(before);
          return {
            ok: false,
            error: formatQuickNoteError(updateError),
          };
        } finally {
          setSavingFlag(-1);
        }
      }),
    [applySettings, enqueue, setSavingFlag],
  );

  const updateRef = useRef(update);
  updateRef.current = update;

  const pickTargetFolder = useCallback(async (): Promise<QuickNoteMutationResult> => {
    try {
      const picked = await ipc.pickQuickNoteFolder();
      if (!picked) return { ok: true };
      return await updateRef.current({ targetDir: picked.path });
    } catch (pickError) {
      return { ok: false, error: formatQuickNoteError(pickError) };
    }
  }, []);

  const useOpenFolderSubfolder = useCallback(
    async (folderPath: string): Promise<QuickNoteMutationResult> => {
      try {
        const authorized = await ipc.useOpenFolderQuickNotes(folderPath);
        return await updateRef.current({ targetDir: authorized.path });
      } catch (subfolderError) {
        return { ok: false, error: formatQuickNoteError(subfolderError) };
      }
    },
    [],
  );

  const clearTargetFolder = useCallback(
    () => updateRef.current({ targetDir: null }),
    [],
  );

  const setSaveMode = useCallback(
    (mode: QuickNoteSaveMode) => updateRef.current({ saveMode: mode }),
    [],
  );

  const clearShortcut = useCallback(
    () => updateRef.current({ shortcut: null, enabled: false }),
    [],
  );

  const resetShortcut = useCallback(
    () => updateRef.current({ shortcut: "Mod+Alt+N" }),
    [],
  );

  const retryEnable = useCallback(() => updateRef.current({}), []);

  const openWindow = useCallback(async (): Promise<QuickNoteMutationResult> => {
    try {
      await ipc.showQuickNoteWindow();
      return { ok: true };
    } catch (openError) {
      const message = formatQuickNoteError(openError);
      showToastRef.current(message);
      return { ok: false, error: message };
    }
  }, []);

  return {
    settings,
    runtime,
    ready,
    saving,
    isDesktop: ipc.isDesktopRuntime,
    update,
    pickTargetFolder,
    useOpenFolderSubfolder,
    clearTargetFolder,
    setSaveMode,
    clearShortcut,
    resetShortcut,
    retryEnable,
    openWindow,
  };
}
