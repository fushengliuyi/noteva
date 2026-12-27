import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import {
  DEFAULT_KEYMAP,
  applyOverride,
  buildResolvedKeymap,
  findConflict,
  formatChord,
  getAction,
  restoreAction,
  sanitizeOverrides,
  serializeOverrides,
  type Chord,
  type KeybindingSettings,
  type ResolvedKeymap,
} from "../core/keybindings";
import { ipc } from "../ipc/bridge";

function keybindingErrorText(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error) return error;
  return "未知错误";
}

export interface KeybindingsController {
  overrides: Record<string, Chord | null>;
  ready: boolean;
  saving: boolean;
  keymap: ResolvedKeymap;
  keybindingsRef: MutableRefObject<ResolvedKeymap>;
  keymapRef: MutableRefObject<ResolvedKeymap>;
  commit(next: Record<string, Chord | null>): Promise<boolean>;
  setChord(actionId: string, chord: Chord): Promise<boolean>;
  clear(actionId: string): Promise<boolean>;
  clearConflictAndSet(
    actionId: string,
    chord: Chord,
    otherId: string,
  ): Promise<boolean>;
  resetAction(
    actionId: string,
  ): Promise<{ ok: true } | { ok: false; reason: "restore-conflict"; conflictWith: string }>;
  resetAll(): Promise<boolean>;
  getShortcutLabel(actionId: string): string | null;
}

export function useKeybindings(showToast: (message: string) => void): KeybindingsController {
  const [overrides, setOverrides] = useState<Record<string, Chord | null>>({});
  const [ready, setReady] = useState(false);
  const [saving, setSaving] = useState(false);
  const [version, setVersion] = useState(0);

  const overridesRef = useRef<Record<string, Chord | null>>({});
  const savingRef = useRef(false);
  const versionRef = useRef(0);

  const applyOverrides = useCallback((next: Record<string, Chord | null>) => {
    const previous = overridesRef.current;
    if (serializeOverrides(next) === serializeOverrides(previous)) return;
    overridesRef.current = next;
    setOverrides(next);
    versionRef.current += 1;
    setVersion(versionRef.current);
  }, []);

  const keymap = useMemo(
    () => buildResolvedKeymap(overrides, version),
    [overrides, version],
  );
  const keybindingsRef = useRef<ResolvedKeymap>(DEFAULT_KEYMAP);
  keybindingsRef.current = keymap;

  useEffect(() => {
    let cancelled = false;
    ipc
      .getKeybindingsOverrides()
      .then((settings) => {
        if (cancelled) return;
        if (settings) applyOverrides(sanitizeOverrides(settings));
        setReady(true);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        console.warn("[keybindings] failed to load overrides, using defaults", error);
        setReady(true);
      });
    return () => {
      cancelled = true;
    };
  }, [applyOverrides]);

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    ipc
      .onKeybindingsChanged((settings) => {
        if (cancelled) return;
        const next = sanitizeOverrides(settings);
        if (
          serializeOverrides(next) !== serializeOverrides(overridesRef.current)
        ) {
          applyOverrides(next);
        }
      })
      .then((stop) => {
        if (cancelled) stop();
        else unlisten = stop;
      })
      .catch((error: unknown) => {
        console.warn("[keybindings] failed to subscribe to changes", error);
      });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [applyOverrides]);

  const commit = useCallback(
    async (next: Record<string, Chord | null>): Promise<boolean> => {
      if (savingRef.current) return false;
      savingRef.current = true;
      setSaving(true);
      try {
        const settings: KeybindingSettings = { v: 1, overrides: next };
        const returned = await ipc.setKeybindingsOverrides(settings);
        const applied =
          returned && typeof returned === "object"
            ? sanitizeOverrides(returned)
            : sanitizeOverrides(settings);
        applyOverrides(applied);
        return true;
      } catch (error: unknown) {
        showToast(`快捷键保存失败：${keybindingErrorText(error)}`);
        return false;
      } finally {
        savingRef.current = false;
        setSaving(false);
      }
    },
    [applyOverrides, showToast],
  );

  const setChord = useCallback(
    async (actionId: string, chord: Chord | null): Promise<boolean> => {
      const next = applyOverride(overridesRef.current, actionId, chord);
      return commit(next as Record<string, Chord | null>);
    },
    [commit],
  );

  const clear = useCallback(
    (actionId: string): Promise<boolean> => setChord(actionId, null),
    [setChord],
  );

  const clearConflictAndSet = useCallback(
    async (actionId: string, chord: Chord, otherId: string): Promise<boolean> => {
      const next = sanitizeOverrides({
        v: 1,
        overrides: { ...overridesRef.current, [otherId]: null, [actionId]: chord },
      });
      return commit(next);
    },
    [commit],
  );

  const resetAction = useCallback(
    async (
      actionId: string,
    ): Promise<{ ok: true } | { ok: false; reason: "restore-conflict"; conflictWith: string }> => {
      const def = getAction(actionId);
      if (!def) return { ok: true };
      const conflict = findConflict(keybindingsRef.current, actionId, def.defaultChord);
      if (conflict?.kind === "same-scope") {
        return {
          ok: false,
          reason: "restore-conflict",
          conflictWith: conflict.otherId,
        };
      }
      const next = restoreAction(overridesRef.current, actionId);
      await commit(next as Record<string, Chord | null>);
      return { ok: true };
    },
    [commit],
  );

  const resetAll = useCallback(async (): Promise<boolean> => commit({}), [commit]);

  const getShortcutLabel = useCallback((actionId: string): string | null => {
    const effective = keybindingsRef.current.effective[actionId];
    return effective ? formatChord(effective) : null;
  }, []);

  return {
    overrides,
    ready,
    saving,
    keymap,
    keybindingsRef,
    keymapRef: keybindingsRef,
    commit,
    setChord,
    clear,
    clearConflictAndSet,
    resetAction,
    resetAll,
    getShortcutLabel,
  };
}
