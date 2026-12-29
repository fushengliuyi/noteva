/**
 * Shortcuts panel (#61): searchable registry-driven list of editable actions
 * plus the read-only fixed-key table. Rebind recording lives here and pauses
 * every application shortcut listener through `keyRecording`.
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  Check,
  Keyboard,
  Lock,
  Pencil,
  RotateCcw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import {
  ACTION_GROUPS,
  ACTIONS,
  FIXED_KEYBINDINGS,
  chordFromEvent,
  classifyStatic,
  countCustomizations,
  defaultPlatform,
  findConflict,
  fixedBindingLabel,
  formatChord,
  getAction,
  type CandidateRejection,
  type Chord,
  type ConflictInfo,
  type EditableScope,
  type FixedKeybinding,
  type KeyGroup,
  type KeybindingAction,
  type ResolvedKeymap,
} from "../core/keybindings";
import { beginKeyRecording, endKeyRecording } from "../core/keyRecording";
import { confirmAction } from "./ConfirmDialog";

export const RECORD_AUTO_CONFIRM_MS = 600;

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])';

export interface ShortcutsModalProps {
  onClose: () => void;
  keybindings: {
    keymap: ResolvedKeymap;
    saving: boolean;
    setChord(actionId: string, chord: Chord): Promise<boolean>;
    clear(actionId: string): Promise<boolean>;
    clearConflictAndSet(
      actionId: string,
      chord: Chord,
      otherId: string,
    ): Promise<boolean>;
    resetAction(
      actionId: string,
    ):
      | Promise<
          { ok: true } | { ok: false; reason: "restore-conflict"; conflictWith: string }
        >
      | { ok: true }
      | { ok: false; reason: "restore-conflict"; conflictWith: string };
    resetAll(): Promise<boolean>;
  };
}

type RecordPhase =
  | "waiting"
  | "valid"
  | "warn"
  | "revert"
  | "conflict"
  | "error";

interface RecordingState {
  actionId: string;
  phase: RecordPhase;
  candidate: Chord | null;
  conflict: ConflictInfo | null;
  rejection: CandidateRejection | null;
  /** revert preview that equals the current effective chord: nothing to save. */
  unchanged: boolean;
}

interface RowNotice {
  actionId: string;
  message: string;
}

interface SavingState {
  actionId: string;
  chord: Chord | null;
  all?: boolean;
}

const GROUP_LABELS: Record<KeyGroup, string> = ACTION_GROUPS.reduce(
  (acc, group) => {
    acc[group.id] = group.label;
    return acc;
  },
  {} as Record<KeyGroup, string>,
);

function otherScopeLabel(scope: EditableScope): string {
  return scope === "markdown" ? "Markdown 编辑区动作" : "全局动作";
}

function scopeTagFor(item: KeybindingAction | FixedKeybinding): string | null {
  if (item.scope === "editor") return "仅源码 / 代码视图";
  if (!("keywords" in item)) return null;
  const action = item;
  if (action.scope === "markdown") return "仅 Markdown 编辑区";
  if (action.id === "view.toggleSource" || action.id === "view.toggleReading") {
    return "仅 Markdown 文档";
  }
  if (action.id === "view.fullTextSearch") return "需已打开文件夹";
  return null;
}

function platformFixedDisplay(
  display: string,
  platform = defaultPlatform(),
): string {
  return platform === "macos" ? display.replace(/\bCtrl\b/g, "Cmd") : display;
}

function rejectionText(
  rejection: CandidateRejection,
  chord: Chord | null,
): string {
  switch (rejection.code) {
    case "invalid":
      return "无法识别这个按键组合";
    case "weak":
      return "至少需要包含 Ctrl 或 Alt，或单独使用 F1–F12；基础编辑键不能设为快捷键";
    case "system": {
      const display = chord ? formatChord(chord) : formatChord(rejection.chord);
      return `${display} 是系统保留快捷键，不能占用`;
    }
    case "locked": {
      const display = chord ? formatChord(chord) : formatChord(rejection.chord);
      const label = fixedBindingLabel(rejection.fixedId);
      return `${display} 已被固定键位「${label}」占用，不能修改`;
    }
  }
}

function restoreConflictText(actionId: string, otherId: string): string {
  const def = getAction(actionId);
  const other = getAction(otherId);
  const key = def ? formatChord(def.defaultChord) : "";
  const label = other?.label ?? otherId;
  return `无法恢复默认：${key} 已被「${label}」占用，请先清除或修改对方`;
}

export function ShortcutsModal({
  onClose,
  keybindings,
}: ShortcutsModalProps) {
  const [query, setQuery] = useState("");
  const [recording, setRecording] = useState<RecordingState | null>(null);
  const [saving, setSaving] = useState<SavingState | null>(null);
  const [notice, setNotice] = useState<RowNotice | null>(null);

  const keybindingsRef = useRef(keybindings);
  keybindingsRef.current = keybindings;
  const recordingRef = useRef<RecordingState | null>(null);
  const timerRef = useRef<number | null>(null);
  const savingRef = useRef(false);
  const recordingLockRef = useRef(false);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const rowRefs = useRef(new Map<string, HTMLDivElement>());
  const modifyBtnRefs = useRef(new Map<string, HTMLButtonElement>());
  const pendingFocusRef = useRef<{
    actionId: string;
    target: "row" | "modify";
  } | null>(null);

  const busy = saving !== null || keybindings.saving;

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const lockRecording = useCallback(() => {
    if (recordingLockRef.current) return;
    recordingLockRef.current = true;
    beginKeyRecording();
  }, []);

  const unlockRecording = useCallback(() => {
    if (!recordingLockRef.current) return;
    recordingLockRef.current = false;
    endKeyRecording();
  }, []);

  const updateRecording = useCallback((next: RecordingState | null) => {
    recordingRef.current = next;
    setRecording(next);
  }, []);

  const cancelRecording = useCallback(
    (focusBack = true) => {
      clearTimer();
      const current = recordingRef.current;
      if (!current) return null;
      const actionId = current.actionId;
      updateRecording(null);
      unlockRecording();
      if (focusBack) {
        pendingFocusRef.current = { actionId, target: "modify" };
      }
      return actionId;
    },
    [clearTimer, unlockRecording, updateRecording],
  );

  // Focus management: initial focus to the search field, restore on unmount.
  useEffect(() => {
    const active = document.activeElement;
    previousFocusRef.current =
      active instanceof HTMLElement &&
      active !== document.body &&
      active !== document.documentElement
        ? active
        : null;
    const timer = window.setTimeout(() => searchRef.current?.focus(), 0);
    return () => {
      clearTimer();
      unlockRecording();
      window.clearTimeout(timer);
      const previous = previousFocusRef.current;
      if (previous && previous.isConnected) previous.focus();
    };
    // Mount-only lifecycle.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Apply deferred row / modify-button focus after recording state commits.
  useEffect(() => {
    const pending = pendingFocusRef.current;
    if (!pending) return;
    pendingFocusRef.current = null;
    const target =
      pending.target === "row"
        ? rowRefs.current.get(pending.actionId)
        : modifyBtnRefs.current.get(pending.actionId);
    target?.focus();
  }, [recording?.actionId, recording?.phase, recording === null]);

  const confirmRef = useRef<() => Promise<void>>(async () => {});

  const scheduleAutoConfirm = useCallback(() => {
    clearTimer();
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      void confirmRef.current?.();
    }, RECORD_AUTO_CONFIRM_MS);
  }, [clearTimer]);

  const finishSaving = useCallback(
    async (
      actionId: string,
      chord: Chord | null,
      run: () => Promise<boolean>,
    ) => {
      savingRef.current = true;
      setSaving({ actionId, chord });
      try {
        return await run();
      } finally {
        savingRef.current = false;
        setSaving(null);
      }
    },
    [],
  );

  const confirmRecording = useCallback(async () => {
    const rec = recordingRef.current;
    if (!rec || savingRef.current) return;
    if (rec.phase !== "valid" && rec.phase !== "warn" && rec.phase !== "revert") {
      return;
    }
    const candidate = rec.candidate;
    if (!candidate) return;
    clearTimer();
    const actionId = rec.actionId;
    const def = getAction(actionId);
    if (rec.phase === "revert" && (rec.unchanged || candidate === def?.defaultChord)) {
      updateRecording(null);
      unlockRecording();
      pendingFocusRef.current = { actionId, target: "modify" };
      if (rec.unchanged || !def) return;
      setNotice(null);
      let result:
        | { ok: true }
        | { ok: false; reason: "restore-conflict"; conflictWith: string }
        | undefined;
      await finishSaving(actionId, def.defaultChord, async () => {
        result = await keybindingsRef.current.resetAction(actionId);
        return result?.ok ?? true;
      });
      if (result && !result.ok && result.reason === "restore-conflict") {
        setNotice({
          actionId,
          message: restoreConflictText(actionId, result.conflictWith),
        });
      }
      return;
    }
    updateRecording(null);
    unlockRecording();
    setNotice(null);
    await finishSaving(actionId, candidate, () =>
      keybindingsRef.current.setChord(actionId, candidate),
    );
  }, [clearTimer, finishSaving, unlockRecording, updateRecording]);

  confirmRef.current = confirmRecording;

  const applyCandidate = useCallback(
    (chord: Chord) => {
      const rec = recordingRef.current;
      if (!rec) return;
      const def = getAction(rec.actionId);
      if (!def) return;
      const kb = keybindingsRef.current;
      const keymap = kb.keymap;
      const rejection = classifyStatic(rec.actionId, chord);
      if (rejection) {
        clearTimer();
        updateRecording({
          actionId: rec.actionId,
          phase: "error",
          candidate: chord,
          conflict: null,
          rejection,
          unchanged: false,
        });
        return;
      }
      const effective = keymap.effective[rec.actionId];
      const conflict = findConflict(keymap, rec.actionId, chord);
      if (effective === chord) {
        updateRecording({
          actionId: rec.actionId,
          phase: "revert",
          candidate: chord,
          conflict: null,
          rejection: null,
          unchanged: true,
        });
        scheduleAutoConfirm();
        return;
      }
      if (chord === def.defaultChord) {
        updateRecording({
          actionId: rec.actionId,
          phase: "revert",
          candidate: chord,
          conflict: null,
          rejection: null,
          unchanged: false,
        });
        scheduleAutoConfirm();
        return;
      }
      if (conflict?.kind === "same-scope") {
        clearTimer();
        updateRecording({
          actionId: rec.actionId,
          phase: "conflict",
          candidate: chord,
          conflict,
          rejection: null,
          unchanged: false,
        });
        return;
      }
      if (conflict?.kind === "cross-scope") {
        updateRecording({
          actionId: rec.actionId,
          phase: "warn",
          candidate: chord,
          conflict,
          rejection: null,
          unchanged: false,
        });
        scheduleAutoConfirm();
        return;
      }
      updateRecording({
        actionId: rec.actionId,
        phase: "valid",
        candidate: chord,
        conflict: null,
        rejection: null,
        unchanged: false,
      });
      scheduleAutoConfirm();
    },
    [clearTimer, scheduleAutoConfirm, updateRecording],
  );

  const startRecording = useCallback(
    (actionId: string) => {
      if (savingRef.current) return;
      if (recordingRef.current) cancelRecording(false);
      setNotice(null);
      lockRecording();
      updateRecording({
        actionId,
        phase: "waiting",
        candidate: null,
        conflict: null,
        rejection: null,
        unchanged: false,
      });
      pendingFocusRef.current = { actionId, target: "row" };
    },
    [cancelRecording, lockRecording, updateRecording],
  );

  const clearConflictAndApply = useCallback(async () => {
    const rec = recordingRef.current;
    if (!rec || rec.phase !== "conflict" || savingRef.current) return;
    if (!rec.conflict || rec.conflict.kind !== "same-scope" || !rec.candidate) {
      return;
    }
    clearTimer();
    const actionId = rec.actionId;
    const otherId = rec.conflict.otherId;
    const candidate = rec.candidate;
    updateRecording(null);
    unlockRecording();
    setNotice(null);
    await finishSaving(actionId, candidate, () =>
      keybindingsRef.current.clearConflictAndSet(actionId, candidate, otherId),
    );
  }, [clearTimer, finishSaving, unlockRecording, updateRecording]);

  const onClear = useCallback(
    async (actionId: string) => {
      if (savingRef.current || recordingRef.current) return;
      setNotice(null);
      await finishSaving(actionId, null, () =>
        keybindingsRef.current.clear(actionId),
      );
    },
    [finishSaving],
  );

  const onResetAction = useCallback(
    async (actionId: string) => {
      if (savingRef.current || recordingRef.current) return;
      setNotice(null);
      let result:
        | { ok: true }
        | { ok: false; reason: "restore-conflict"; conflictWith: string }
        | undefined;
      await finishSaving(actionId, null, async () => {
        result = await keybindingsRef.current.resetAction(actionId);
        return result?.ok ?? true;
      });
      if (result && !result.ok && result.reason === "restore-conflict") {
        setNotice({
          actionId,
          message: restoreConflictText(actionId, result.conflictWith),
        });
      }
    },
    [finishSaving],
  );

  const onResetAll = useCallback(async () => {
    if (savingRef.current || recordingRef.current) return;
    const count = countCustomizations(keybindingsRef.current.keymap);
    if (count === 0) return;
    const confirmed = await confirmAction({
      title: "恢复默认快捷键？",
      message: `将清除 ${count} 项自定义快捷键并恢复默认。`,
      confirmLabel: "恢复默认",
    });
    if (!confirmed) return;
    setNotice(null);
    savingRef.current = true;
    setSaving({ actionId: "", chord: null, all: true });
    try {
      await keybindingsRef.current.resetAll();
    } finally {
      savingRef.current = false;
      setSaving(null);
    }
  }, []);

  // Recorder: owns the capture phase while a row is recording.
  useEffect(() => {
    if (!recording) return;
    const onRecorderKeyDown = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.isComposing || event.keyCode === 229) return;
      if (event.repeat) return;
      if (!recordingRef.current || savingRef.current) return;
      if (event.key === "Escape") {
        cancelRecording(true);
        return;
      }
      const rec = recordingRef.current;
      if (event.key === "Enter") {
        if (
          rec.phase === "valid" ||
          rec.phase === "warn" ||
          rec.phase === "revert"
        ) {
          void confirmRef.current();
          return;
        }
        // Keep a same-scope conflict actionable: only the explicit clear+apply
        // button or another chord may leave this state.
        if (rec.phase === "conflict") return;
      }
      const chord = chordFromEvent(event);
      if (!chord) return;
      applyCandidate(chord);
    };
    const onBlur = () => {
      if (recordingRef.current) cancelRecording(false);
    };
    window.addEventListener("keydown", onRecorderKeyDown, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onRecorderKeyDown, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [recording !== null, cancelRecording, applyCandidate]);

  // Panel-level keyboard: focus trap, search clear, Esc close (unless a
  // confirmation dialog is on top or recording owns the event).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (document.querySelector(".confirm-dialog")) return;
      if (recordingRef.current) return;
      const isBusy = savingRef.current || keybindingsRef.current.saving;
      if (event.key === "Escape") {
        if (isBusy) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        if (event.defaultPrevented) return;
        if (query.trim()) {
          setQuery("");
          event.preventDefault();
          event.stopPropagation();
          searchRef.current?.focus();
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }
      if (isBusy) return;
      if (event.key === "Tab") {
        const card = cardRef.current;
        if (!card) return;
        const focusables = Array.from(
          card.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
        ).filter((el) => !el.hasAttribute("disabled"));
        if (focusables.length === 0) {
          event.preventDefault();
          card.focus();
          return;
        }
        const active = document.activeElement as HTMLElement | null;
        const index = active ? focusables.indexOf(active) : -1;
        if (event.shiftKey) {
          if (index <= 0) {
            event.preventDefault();
            focusables[focusables.length - 1].focus();
          }
        } else if (index === -1 || index === focusables.length - 1) {
          event.preventDefault();
          focusables[0].focus();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, query]);

  const handleClose = () => {
    if (savingRef.current || keybindingsRef.current.saving) return;
    if (recordingRef.current) cancelRecording(false);
    onClose();
  };

  const queryText = query.trim().toLowerCase();
  const compactQuery = queryText.replace(/\s+/g, "");
  const matchesFields = (fields: string[]): boolean => {
    if (!queryText) return true;
    return fields.some((field) => {
      const lower = field.toLowerCase();
      if (lower.includes(queryText)) return true;
      return (
        compactQuery.length > 0 &&
        lower.replace(/\s+/g, "").includes(compactQuery)
      );
    });
  };

  const actionMatches = (action: KeybindingAction): boolean => {
    const effective = keybindings.keymap.effective[action.id] ?? null;
    const fields = [
      action.label,
      action.description ?? "",
      action.keywords.join(" "),
      action.id,
    ];
    if (effective) {
      fields.push(effective.toLowerCase(), formatChord(effective).toLowerCase());
    }
    const extras = keybindings.keymap.extras[action.id] ?? [];
    for (const extra of extras) {
      fields.push(extra.toLowerCase(), formatChord(extra).toLowerCase());
    }
    return matchesFields(fields);
  };

  const actionGroups = ACTION_GROUPS.map((group) => {
    const groupHit = matchesFields([group.label]);
    const rows = ACTIONS.filter(
      (action) =>
        action.group === group.id && (groupHit || actionMatches(action)),
    );
    return { id: group.id, label: group.label, actions: rows };
  }).filter((group) => group.actions.length > 0);

  const fixedGroupHit = matchesFields(["固定键位"]);
  const fixedRows = FIXED_KEYBINDINGS.filter((fixed) => {
    if (fixedGroupHit) return true;
    return matchesFields([
      fixed.label,
      fixed.description ?? "",
      fixed.display,
      platformFixedDisplay(fixed.display),
      fixed.reason,
      ...fixed.keys.map((key) => formatChord(key)),
    ]);
  });

  const overrideCount = countCustomizations(keybindings.keymap);
  const noResults = actionGroups.length === 0 && fixedRows.length === 0;
  const conflictOtherId =
    recording?.phase === "conflict" ? recording.conflict?.otherId ?? null : null;
  const savingId = saving?.actionId ?? null;

  const renderRecordingKeys = (rec: RecordingState) => {
    if (rec.phase === "waiting") {
      return (
        <span className="shortcut-record-hint">
          请按下新的组合键…（Esc 取消）
        </span>
      );
    }
    if (rec.phase === "error") {
      const effective = keybindings.keymap.effective[rec.actionId] ?? null;
      return effective ? (
        <kbd className="shortcut-preview">{formatChord(effective)}</kbd>
      ) : (
        <span className="shortcut-unset">未设置</span>
      );
    }
    const display = rec.candidate ? formatChord(rec.candidate) : "";
    return <kbd className="shortcut-preview">{display}</kbd>;
  };

  const renderRecordingNote = (rec: RecordingState) => {
    if (rec.phase === "waiting") return null;
    if (rec.phase === "error" && rec.rejection) {
      return (
        <p className="shortcut-note shortcut-error" role="alert">
          {rejectionText(rec.rejection, rec.candidate)}
        </p>
      );
    }
    if (rec.phase === "conflict" && rec.conflict?.kind === "same-scope") {
      const self = getAction(rec.actionId);
      const selfLabel = self?.label ?? rec.actionId;
      const other = getAction(rec.conflict.otherId);
      const otherLabel = other?.label ?? rec.conflict.otherId;
      const otherGroup = other ? GROUP_LABELS[other.group] : "";
      return (
        <div className="shortcut-note shortcut-error" role="alert">
          <span>{`「${selfLabel}」与「${otherLabel}」（${otherGroup}）冲突：请换一个组合，或清除对方的快捷键`}</span>
          <button
            type="button"
            className="shortcut-conflict-apply"
            onClick={() => void clearConflictAndApply()}
            disabled={busy}
          >
            {`清除「${otherLabel}」并应用`}
          </button>
        </div>
      );
    }
    if (rec.phase === "warn" && rec.conflict?.kind === "cross-scope") {
      const def = getAction(rec.actionId);
      const other = getAction(rec.conflict.otherId);
      const selfLabel = def?.label ?? rec.actionId;
      const otherLabel = other?.label ?? rec.conflict.otherId;
      const text =
        def?.scope === "markdown"
          ? `与${otherScopeLabel(rec.conflict.otherScope)}「${otherLabel}」同键：在 Markdown 编辑区内优先触发「${selfLabel}」，其他位置触发「${otherLabel}」`
          : `与 Markdown 编辑区动作「${otherLabel}」同键：焦点在编辑区内时优先触发「${otherLabel}」，其它位置触发本动作`;
      return (
        <p
          className="shortcut-note shortcut-warning"
          role="status"
          aria-live="polite"
        >
          {text}
        </p>
      );
    }
    if (rec.phase === "revert") {
      const def = getAction(rec.actionId);
      const displayDefault = def ? formatChord(def.defaultChord) : "";
      const text = rec.unchanged
        ? "未改动"
        : `将恢复默认（${displayDefault}）`;
      return (
        <p className="shortcut-note" aria-live="polite">
          {text}
        </p>
      );
    }
    if (rec.phase === "valid" || rec.phase === "warn") {
      const display = rec.candidate ? formatChord(rec.candidate) : "";
      return (
        <p className="shortcut-note" aria-live="polite">
          {`${display} · 自动确认中，Enter 立即确认，Esc 取消`}
        </p>
      );
    }
    return null;
  };

  const renderEditableRow = (action: KeybindingAction) => {
    const effective = keybindings.keymap.effective[action.id] ?? null;
    const extras = keybindings.keymap.extras[action.id] ?? [];
    const custom = Object.prototype.hasOwnProperty.call(
      keybindings.keymap.overrides,
      action.id,
    );
    const rec = recording?.actionId === action.id ? recording : null;
    const isConflict =
      (rec?.phase === "conflict") || conflictOtherId === action.id;
    const isRowSaving = savingId === action.id;
    const scopeTag = scopeTagFor(action);
    const defaultDisplay = formatChord(action.defaultChord);
    const label = action.label;
    const rowClass = `shortcut-row${custom ? " is-custom" : ""}${
      rec ? " is-recording" : ""
    }${isConflict ? " is-conflict" : ""}`;

    let keysContent;
    if (isRowSaving) {
      keysContent = (
        <>
          <kbd>
            {saving?.chord ? formatChord(saving.chord) : effective ? formatChord(effective) : "…"}
          </kbd>
          <span className="shortcut-record-hint">保存中…</span>
        </>
      );
    } else if (rec) {
      keysContent = renderRecordingKeys(rec);
    } else if (effective === null) {
      keysContent = <span className="shortcut-unset">未设置</span>;
    } else {
      keysContent = (
        <>
          <kbd>{formatChord(effective)}</kbd>
          {extras.map((extra) => (
            <kbd
              key={extra}
              className="shortcut-extra"
              title="固定别名，不可修改"
            >
              {formatChord(extra)}
            </kbd>
          ))}
        </>
      );
    }

    let actionsContent;
    if (isRowSaving) {
      actionsContent = null;
    } else if (rec) {
      if (
        rec.phase === "valid" ||
        rec.phase === "warn" ||
        rec.phase === "revert"
      ) {
        actionsContent = (
          <>
            <button
              type="button"
              onClick={() => void confirmRecording()}
              disabled={busy}
              aria-label={`确认「${label}」`}
            >
              <Check size={12} aria-hidden />
              确认
            </button>
            <button
              type="button"
              onClick={() => cancelRecording(true)}
              disabled={busy}
              aria-label={`取消「${label}」`}
            >
              <X size={12} aria-hidden />
              取消
            </button>
          </>
        );
      } else if (rec.phase === "conflict") {
        actionsContent = (
          <button
            type="button"
            onClick={() => cancelRecording(true)}
            disabled={busy}
            aria-label={`取消「${label}」`}
          >
            <X size={12} aria-hidden />
            取消
          </button>
        );
      } else {
        actionsContent = (
          <button
            type="button"
            onClick={() => cancelRecording(true)}
            disabled={busy}
            aria-label={`取消「${label}」`}
          >
            <X size={12} aria-hidden />
            取消
          </button>
        );
      }
    } else {
      actionsContent = (
        <>
          <button
            ref={(el) => {
              if (el) modifyBtnRefs.current.set(action.id, el);
              else modifyBtnRefs.current.delete(action.id);
            }}
            type="button"
            onClick={() => startRecording(action.id)}
            disabled={busy}
            aria-label={`修改「${label}」`}
          >
            <Pencil size={12} aria-hidden />
            修改
          </button>
          <button
            type="button"
            onClick={() => void onClear(action.id)}
            disabled={busy || recording !== null || effective === null}
            aria-label={`清除「${label}」`}
          >
            <Trash2 size={12} aria-hidden />
            清除
          </button>
          <button
            type="button"
            onClick={() => void onResetAction(action.id)}
            disabled={busy || recording !== null || !custom}
            aria-label={`恢复默认「${label}」`}
          >
            <RotateCcw size={12} aria-hidden />
            恢复默认
          </button>
        </>
      );
    }

    const recNote = rec ? renderRecordingNote(rec) : null;
    const noticeText = notice?.actionId === action.id ? notice.message : null;

    return (
      <div
        key={action.id}
        ref={(el) => {
          if (el) rowRefs.current.set(action.id, el);
          else rowRefs.current.delete(action.id);
        }}
        className={rowClass}
        data-action-id={action.id}
        tabIndex={rec ? -1 : undefined}
      >
        <span className="shortcut-desc">
          <span className="shortcut-label">{label}</span>
          {scopeTag && (
            <span className="shortcut-scope-tag">{scopeTag}</span>
          )}
          {custom && (
            <span
              className="shortcut-badge"
              title={`已修改，默认 ${defaultDisplay}`}
            >
              已修改
            </span>
          )}
        </span>
        <span className="shortcut-keys">{keysContent}</span>
        <span className="shortcut-actions">{actionsContent}</span>
        {recNote}
        {!recNote && noticeText && (
          <p className="shortcut-note shortcut-error" role="alert">
            {noticeText}
          </p>
        )}
      </div>
    );
  };

  const renderFixedRow = (fixed: (typeof FIXED_KEYBINDINGS)[number]) => {
    const scopeTag = scopeTagFor(fixed);
    return (
      <div
        key={fixed.id}
        className="shortcut-row is-fixed"
        data-fixed-id={fixed.id}
        title={fixed.reason}
      >
        <span className="shortcut-desc">
          <span className="shortcut-label">{fixed.label}</span>
          {scopeTag && <span className="shortcut-scope-tag">{scopeTag}</span>}
        </span>
        <span className="shortcut-keys">
          <kbd>{platformFixedDisplay(fixed.display)}</kbd>
        </span>
        <span className="shortcut-actions">
          <Lock
            size={12}
            aria-label={`固定键位，不可修改：${fixed.reason}`}
          />
        </span>
      </div>
    );
  };

  const showFixedGroup = fixedRows.length > 0;

  return createPortal(
    <div
      className="modal-backdrop"
      onClick={() => handleClose()}
    >
      <div
        ref={cardRef}
        className="modal-card shortcuts-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="shortcuts-title"
        tabIndex={-1}
        aria-busy={busy ? "true" : undefined}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="modal-header">
          <div className="modal-title-row">
            <Keyboard size={16} aria-hidden />
            <h3 id="shortcuts-title">快捷键速查</h3>
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label="关闭"
            title="关闭"
            disabled={busy}
            onClick={handleClose}
          >
            <X size={15} aria-hidden />
          </button>
        </div>

        <div className="shortcuts-toolbar">
          <label className="shortcuts-search">
            <Search size={14} aria-hidden />
            <input
              ref={searchRef}
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索动作或按键（如「保存」「Ctrl+Shift」）"
              aria-label="搜索快捷键"
              disabled={recording !== null}
              onClick={() => {
                if (recordingRef.current) cancelRecording(false);
              }}
            />
          </label>
          <span className="shortcuts-count" aria-live="polite">
            {`已自定义 ${overrideCount} 项`}
          </span>
        </div>

        <div className="shortcuts-scroll">
          {actionGroups.map((group) => (
            <section
              key={group.id}
              className="shortcut-group"
              aria-labelledby={`shortcut-group-${group.id}`}
            >
              <h4
                className="shortcut-group-title"
                id={`shortcut-group-${group.id}`}
              >
                {group.label}
              </h4>
              <div className="shortcut-list">
                {group.actions.map(renderEditableRow)}
              </div>
            </section>
          ))}
          {showFixedGroup && (
            <section
              className="shortcut-group"
              aria-labelledby="shortcut-group-fixed"
            >
              <h4
                className="shortcut-group-title"
                id="shortcut-group-fixed"
              >
                固定键位
              </h4>
              <div className="shortcut-list">
                {fixedRows.map(renderFixedRow)}
              </div>
            </section>
          )}
          {noResults && (
            <p className="shortcuts-empty">没有匹配的快捷键</p>
          )}
          <p className="shortcuts-footnote">
            基础编辑键（Ctrl+C/V/X/Z/A、Enter、Esc、Tab 等）与系统键始终保留，不会成为可自定义动作。全局速记快捷键在「状态栏 ⋯ → 速记设置…」中单独配置。多光标快捷键在正文 WYSIWYG 中作用于 Markdown 编辑区；源码 / 代码视图的多光标键位见『固定键位』。
          </p>
        </div>

        <div className="shortcuts-footer shortcut-footer">
          <span className="shortcuts-footer-hint shortcut-footer-hint">
            修改立即生效并保存在本机
          </span>
          <button
            type="button"
            className="shortcut-reset-all"
            disabled={overrideCount === 0 || busy || recording !== null}
            onClick={() => void onResetAll()}
          >
            全部恢复默认
          </button>
          <button
            type="button"
            className="modal-primary"
            disabled={busy}
            onClick={handleClose}
          >
            完成
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
