import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { isKeyRecording, beginKeyRecording, endKeyRecording } from "../core/keyRecording";
import {
  DEFAULT_KEYMAP,
  chordFromEvent,
  type Chord,
  type ResolvedKeymap,
} from "../core/keybindings";
import {
  formatTargetFolderName,
  shortcutDisplayLabel,
  validateQuickNoteShortcut,
} from "../core/quickNote";
import {
  useQuickNoteSettings,
  type QuickNoteMutationResult,
  type QuickNoteSettingsController,
} from "../hooks/useQuickNoteSettings";
import type { QuickNoteSaveMode } from "../ipc/commands";
import { confirmAction } from "./ConfirmDialog";
import { RECORD_AUTO_CONFIRM_MS } from "./ShortcutsModal";

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])';

const BROWSER_PREVIEW_BANNER =
  "全局快捷键与速记窗口仅在桌面版可用，浏览器预览中的修改不会生效";

const SAVE_MODE_ITEMS: Array<{
  mode: QuickNoteSaveMode;
  label: string;
  description: string;
}> = [
  {
    mode: "newFile",
    label: "新建速记文件（推荐）",
    description: "每次保存生成一个新文件：YYYY-MM-DD-HHmmss.md，首行是标题",
  },
  {
    mode: "append",
    label: "追加到当日日志",
    description: "追加到当天的 YYYY-MM-DD.md 末尾，带时间小标题",
  },
];

const NOTES = [
  "全局快捷键只在启用时注册，默认关闭；可随时关闭或改键。",
  "目标文件夹只保存你选定的 Markdown 文件，Noteva 不会在其中写入任何隐藏文件。",
  "保存使用原子写；失败会保留你的输入并显示原因。",
];

export interface QuickNoteSettingsModalProps {
  onClose: () => void;
  returnFocusRef?: RefObject<HTMLElement | null>;
  openFolderPath?: string | null;
  openFolderName?: string | null;
  /** Current resolved app keymap; defaults to the built-in defaults. */
  keymap?: ResolvedKeymap;
  /** Existing controller from App; tests may omit it to use the IPC hook. */
  controller?: QuickNoteSettingsController;
}

interface RecordingState {
  phase: "waiting" | "valid" | "invalid";
  candidate: Chord | null;
  error: string | null;
}

type ModalBodyProps = QuickNoteSettingsModalProps & {
  controller: QuickNoteSettingsController;
};

function QuickNoteSettingsModalWithHook(props: QuickNoteSettingsModalProps) {
  const controller = useQuickNoteSettings(() => {}, null);
  return <QuickNoteSettingsModalBody {...props} controller={controller} />;
}

export function QuickNoteSettingsModal(props: QuickNoteSettingsModalProps) {
  if (props.controller) {
    return <QuickNoteSettingsModalBody {...props} controller={props.controller} />;
  }
  return <QuickNoteSettingsModalWithHook {...props} />;
}

function QuickNoteSettingsModalBody({
  onClose,
  returnFocusRef,
  openFolderPath = null,
  openFolderName = null,
  keymap = DEFAULT_KEYMAP,
  controller,
}: ModalBodyProps) {
  const {
    settings,
    runtime,
    ready,
    saving,
    isDesktop,
    update,
    pickTargetFolder,
    useOpenFolderSubfolder,
    clearTargetFolder,
    setSaveMode,
    clearShortcut,
    resetShortcut,
    retryEnable,
    openWindow,
  } = controller;

  const titleId = "quick-note-settings-title";
  const cardRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const modifyButtonRef = useRef<HTMLButtonElement | null>(null);
  const modeRefs = useRef<Record<QuickNoteSaveMode, HTMLButtonElement | null>>({
    newFile: null,
    append: null,
  });

  const [inlineError, setInlineError] = useState<string | null>(null);
  const [recording, setRecording] = useState<RecordingState | null>(null);
  const recordingRef = useRef<RecordingState | null>(null);
  const recordingLockRef = useRef(false);
  const autoConfirmTimerRef = useRef<number | null>(null);
  const keymapRef = useRef(keymap);
  keymapRef.current = keymap;
  const updateRef = useRef(update);
  updateRef.current = update;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const disabledForPreview = !isDesktop;
  const baseDisabled = disabledForPreview || saving || !ready;
  const shortcutDisabled = baseDisabled || recording !== null;
  const switchDisabled =
    baseDisabled || recording !== null || settings.shortcut === null;

  const clearAutoConfirmTimer = useCallback(() => {
    if (autoConfirmTimerRef.current !== null) {
      window.clearTimeout(autoConfirmTimerRef.current);
      autoConfirmTimerRef.current = null;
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

  const setRecordingState = useCallback((next: RecordingState | null) => {
    recordingRef.current = next;
    setRecording(next);
  }, []);

  const cancelRecording = useCallback(
    (restoreFocus: boolean) => {
      clearAutoConfirmTimer();
      setRecordingState(null);
      unlockRecording();
      if (restoreFocus) modifyButtonRef.current?.focus();
    },
    [clearAutoConfirmTimer, setRecordingState, unlockRecording],
  );

  const confirmRecordingRef = useRef<(chord: Chord) => Promise<void>>(
    async () => {},
  );

  const confirmRecording = useCallback(
    async (chord: Chord) => {
      const current = recordingRef.current;
      if (!current || current.phase !== "valid" || current.candidate !== chord) {
        return;
      }
      clearAutoConfirmTimer();
      setRecordingState(null);
      unlockRecording();
      setInlineError(null);
      const result: QuickNoteMutationResult = await updateRef.current({
        shortcut: chord,
      });
      if (!result.ok) setInlineError(result.error);
    },
    [clearAutoConfirmTimer, setRecordingState, unlockRecording],
  );
  confirmRecordingRef.current = confirmRecording;

  const startRecording = useCallback(() => {
    if (baseDisabled || recordingRef.current) return;
    setInlineError(null);
    lockRecording();
    setRecordingState({ phase: "waiting", candidate: null, error: null });
  }, [baseDisabled, lockRecording, setRecordingState]);

  const applyResult = useCallback(
    async (pending: Promise<QuickNoteMutationResult>): Promise<boolean> => {
      const result = await pending;
      if (!result.ok) setInlineError(result.error);
      return result.ok;
    },
    [],
  );

  // Initial focus + restore the opener (or overflow button fallback) on close.
  useEffect(() => {
    const active = document.activeElement;
    previousFocusRef.current =
      active instanceof HTMLElement &&
      active !== document.body &&
      active !== document.documentElement
        ? active
        : null;
    const timer = window.setTimeout(() => cardRef.current?.focus(), 0);
    return () => {
      window.clearTimeout(timer);
      const previous = previousFocusRef.current;
      if (previous && previous.isConnected) {
        previous.focus();
        return;
      }
      const fallback = returnFocusRef?.current;
      if (fallback && fallback.isConnected) fallback.focus();
    };
    // Mount-only: returnFocusRef is stable for a given open cycle.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Always release the key-recording lock on unmount.
  useEffect(
    () => () => {
      clearAutoConfirmTimer();
      unlockRecording();
    },
    [clearAutoConfirmTimer, unlockRecording],
  );

  // Recorder: owns the capture phase while recording.
  useEffect(() => {
    if (!recording) return;
    const onRecorderKeyDown = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.isComposing || event.keyCode === 229) return;
      if (event.repeat) return;
      const current = recordingRef.current;
      if (!current) return;
      if (event.key === "Escape") {
        cancelRecording(true);
        return;
      }
      if (event.key === "Enter") {
        if (current.phase === "valid" && current.candidate) {
          void confirmRecordingRef.current(current.candidate);
          return;
        }
        if (!event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
          return;
        }
      }
      const chord = chordFromEvent(event);
      if (!chord) return;
      const validation = validateQuickNoteShortcut(chord, keymapRef.current);
      if (!validation.ok) {
        clearAutoConfirmTimer();
        setRecordingState({
          phase: "invalid",
          candidate: chord,
          error: validation.label,
        });
        return;
      }
      setRecordingState({ phase: "valid", candidate: chord, error: null });
      clearAutoConfirmTimer();
      autoConfirmTimerRef.current = window.setTimeout(() => {
        autoConfirmTimerRef.current = null;
        void confirmRecordingRef.current(chord);
      }, RECORD_AUTO_CONFIRM_MS);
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
  }, [
    recording !== null,
    cancelRecording,
    clearAutoConfirmTimer,
    setRecordingState,
  ]);

  const handleClose = useCallback(() => {
    if (recordingRef.current) cancelRecording(false);
    onCloseRef.current();
  }, [cancelRecording]);

  // Panel-level keyboard: focus trap + Esc close (IME and recording guarded).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isKeyRecording()) return;
      if (event.isComposing || event.keyCode === 229) return;
      if (document.querySelector(".confirm-dialog")) return;
      if (event.key === "Tab") {
        const card = cardRef.current;
        if (!card) return;
        const focusables = Array.from(
          card.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
        ).filter((element) => !element.hasAttribute("disabled"));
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
        return;
      }
      if (event.key !== "Escape") return;
      if (event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      handleClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleClose]);

  const handleToggleEnabled = useCallback(async () => {
    if (baseDisabled || recordingRef.current) return;
    setInlineError(null);
    if (settings.enabled) {
      await applyResult(updateRef.current({ enabled: false }));
      return;
    }
    const shortcut = settings.shortcut;
    if (shortcut === null) return;
    const validation = validateQuickNoteShortcut(shortcut, keymapRef.current);
    if (!validation.ok) {
      setInlineError(validation.label);
      return;
    }
    await applyResult(updateRef.current({ enabled: true }));
  }, [applyResult, baseDisabled, settings.enabled, settings.shortcut]);

  const handleClearShortcut = useCallback(async () => {
    if (shortcutDisabled) return;
    setInlineError(null);
    await applyResult(clearShortcut());
  }, [applyResult, clearShortcut, shortcutDisabled]);

  const handleResetShortcut = useCallback(async () => {
    if (shortcutDisabled) return;
    setInlineError(null);
    const validation = validateQuickNoteShortcut("Mod+Alt+N", keymapRef.current);
    if (!validation.ok) {
      setInlineError(validation.label);
      return;
    }
    await applyResult(resetShortcut());
  }, [applyResult, resetShortcut, shortcutDisabled]);

  const handlePickTarget = useCallback(async () => {
    if (baseDisabled || recordingRef.current) return;
    setInlineError(null);
    await applyResult(pickTargetFolder());
  }, [applyResult, baseDisabled, pickTargetFolder]);

  const handleClearTarget = useCallback(async () => {
    if (baseDisabled || recordingRef.current) return;
    setInlineError(null);
    await applyResult(clearTargetFolder());
  }, [applyResult, baseDisabled, clearTargetFolder]);

  const handleUseOpenFolderSubfolder = useCallback(async () => {
    if (baseDisabled || recordingRef.current || !openFolderPath) return;
    setInlineError(null);
    const folderName =
      openFolderName?.trim() || formatTargetFolderName(openFolderPath);
    const confirmed = await confirmAction({
      title: "使用「速记」子目录",
      message: `在「${folderName}」下使用「速记」文件夹保存速记？若文件夹不存在将创建。`,
      confirmLabel: "使用",
    });
    if (!confirmed) return;
    await applyResult(useOpenFolderSubfolder(openFolderPath));
  }, [
    applyResult,
    baseDisabled,
    openFolderName,
    openFolderPath,
    useOpenFolderSubfolder,
  ]);

  const selectSaveMode = useCallback(
    async (mode: QuickNoteSaveMode) => {
      if (baseDisabled || recordingRef.current) return;
      setInlineError(null);
      await applyResult(setSaveMode(mode));
    },
    [applyResult, baseDisabled, setSaveMode],
  );

  const handleSaveModeKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLButtonElement>, mode: QuickNoteSaveMode) => {
      if (baseDisabled || recordingRef.current) return;
      const currentIndex = SAVE_MODE_ITEMS.findIndex((item) => item.mode === mode);
      let nextIndex: number | null = null;
      if (event.key === "ArrowRight" || event.key === "ArrowDown") {
        nextIndex = (currentIndex + 1) % SAVE_MODE_ITEMS.length;
      } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
        nextIndex =
          (currentIndex - 1 + SAVE_MODE_ITEMS.length) % SAVE_MODE_ITEMS.length;
      } else if (event.key === "Home") {
        nextIndex = 0;
      } else if (event.key === "End") {
        nextIndex = SAVE_MODE_ITEMS.length - 1;
      }
      if (nextIndex === null) return;
      event.preventDefault();
      const nextMode = SAVE_MODE_ITEMS[nextIndex].mode;
      void selectSaveMode(nextMode);
      modeRefs.current[nextMode]?.focus();
    },
    [baseDisabled, selectSaveMode],
  );

  const handleRetryEnable = useCallback(async () => {
    if (baseDisabled || recordingRef.current) return;
    setInlineError(null);
    await applyResult(retryEnable());
  }, [applyResult, baseDisabled, retryEnable]);

  const handleOpenWindow = useCallback(async () => {
    if (baseDisabled || recordingRef.current) return;
    setInlineError(null);
    await applyResult(openWindow());
  }, [applyResult, baseDisabled, openWindow]);

  const shortcutLabel =
    recording?.phase === "valid" && recording.candidate
      ? shortcutDisplayLabel(recording.candidate)
      : shortcutDisplayLabel(settings.shortcut);

  const runtimeActive = runtime.hotkeyActive;
  const runtimePending = settings.enabled && !runtime.hotkeyActive;
  const runtimeMessage = runtimePending
    ? runtime.lastError
      ? `未生效：${runtime.lastError}`
      : "未生效"
    : null;

  return createPortal(
    <div className="modal-backdrop" onClick={handleClose}>
      <div
        ref={cardRef}
        className="modal-card quick-note-settings-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="modal-header quick-note-settings-header">
          <div className="modal-title-row">
            <h3 id={titleId}>速记设置</h3>
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={handleClose}
            aria-label="关闭"
          >
            <X size={15} />
          </button>
        </div>

        <div className="quick-note-settings-body">
          {!isDesktop && (
            <p className="quick-note-settings-banner" role="note">
              {BROWSER_PREVIEW_BANNER}
            </p>
          )}

          {inlineError && (
            <p className="quick-note-settings-error" role="alert">
              {inlineError}
            </p>
          )}

          <section className="quick-note-settings-section">
            <div className="quick-note-settings-row">
              <div className="quick-note-settings-row-label">
                <span className="quick-note-settings-label">启用全局快捷键</span>
                {settings.shortcut === null && (
                  <span className="quick-note-settings-hint">请先录制快捷键</span>
                )}
              </div>
              <button
                type="button"
                className="quick-note-switch"
                role="switch"
                aria-checked={settings.enabled}
                aria-label="启用全局快捷键"
                aria-disabled={switchDisabled}
                disabled={switchDisabled}
                onClick={() => void handleToggleEnabled()}
              >
                <span className="quick-note-switch-thumb" aria-hidden="true" />
              </button>
            </div>

            <div className="quick-note-settings-row quick-note-settings-shortcut-row">
              <span className="quick-note-settings-label">全局快捷键</span>
              <div className="quick-note-settings-shortcut-controls">
                <kbd className="quick-note-kbd">{shortcutLabel}</kbd>
                <div className="quick-note-settings-inline-actions">
                  <button
                    ref={modifyButtonRef}
                    type="button"
                    className="quick-note-link-btn"
                    aria-disabled={baseDisabled}
                    disabled={baseDisabled}
                    onClick={startRecording}
                  >
                    {recording
                      ? "请按下新的组合键…（Esc 取消）"
                      : "修改"}
                  </button>
                  <button
                    type="button"
                    className="quick-note-link-btn"
                    aria-disabled={shortcutDisabled}
                    disabled={shortcutDisabled}
                    onClick={() => void handleClearShortcut()}
                  >
                    清除
                  </button>
                  <button
                    type="button"
                    className="quick-note-link-btn"
                    aria-disabled={shortcutDisabled}
                    disabled={shortcutDisabled}
                    onClick={() => void handleResetShortcut()}
                  >
                    恢复默认
                  </button>
                </div>
              </div>
              <div
                className="quick-note-settings-recorder-live"
                aria-live="polite"
              >
                {recording?.error && (
                  <p className="quick-note-settings-inline-error" role="alert">
                    {recording.error}
                  </p>
                )}
                {recording?.phase === "valid" &&
                  recording.candidate && (
                    <p className="quick-note-settings-recorder-ready">
                      已识别 {shortcutDisplayLabel(recording.candidate)}，按 Enter
                      确认
                    </p>
                  )}
              </div>
            </div>

            <div
              className="quick-note-settings-runtime"
              aria-live="polite"
            >
              {runtimeActive && <span>全局快捷键已生效</span>}
              {!runtimeActive && runtimePending && (
                <>
                  <span
                    className={
                      runtime.lastError
                        ? "quick-note-settings-runtime-error"
                        : "quick-note-settings-runtime-pending"
                    }
                  >
                    {runtimeMessage}
                  </span>
                  <button
                    type="button"
                    className="quick-note-link-btn"
                    aria-disabled={baseDisabled}
                    disabled={baseDisabled}
                    onClick={() => void handleRetryEnable()}
                  >
                    重试启用
                  </button>
                </>
              )}
            </div>
          </section>

          <section className="quick-note-settings-section">
            <div className="quick-note-settings-row-label">
              <span className="quick-note-settings-label">目标文件夹</span>
            </div>
            <div className="quick-note-settings-target">
              <p
                className={
                  settings.targetDir === null
                    ? "quick-note-settings-path quick-note-settings-path-empty"
                    : "quick-note-settings-path"
                }
                title={settings.targetDir ?? undefined}
              >
                {settings.targetDir ?? "未选择"}
              </p>
              <div className="quick-note-settings-target-actions">
                <button
                  type="button"
                  className="quick-note-settings-secondary-btn"
                  aria-disabled={baseDisabled}
                  disabled={baseDisabled}
                  onClick={() => void handlePickTarget()}
                >
                  {settings.targetDir === null ? "选择文件夹…" : "更改…"}
                </button>
                {settings.targetDir !== null && (
                  <button
                    type="button"
                    className="quick-note-link-btn"
                    aria-disabled={baseDisabled}
                    disabled={baseDisabled}
                    onClick={() => void handleClearTarget()}
                  >
                    清除
                  </button>
                )}
              </div>
              {openFolderPath && (
                <button
                  type="button"
                  className="quick-note-settings-secondary-btn quick-note-settings-subfolder-btn"
                  aria-disabled={baseDisabled}
                  disabled={baseDisabled}
                  onClick={() => void handleUseOpenFolderSubfolder()}
                >
                  使用当前文件夹的「速记」子目录
                </button>
              )}
            </div>
          </section>

          <section className="quick-note-settings-section">
            <div className="quick-note-settings-row-label">
              <span className="quick-note-settings-label">保存方式</span>
            </div>
            <div
              className="quick-note-settings-modes"
              role="radiogroup"
              aria-label="保存方式"
            >
              {SAVE_MODE_ITEMS.map((item) => {
                const checked = settings.saveMode === item.mode;
                const radioDisabled = baseDisabled || recording !== null;
                return (
                  <button
                    key={item.mode}
                    ref={(element) => {
                      modeRefs.current[item.mode] = element;
                    }}
                    type="button"
                    className="quick-note-settings-mode"
                    role="radio"
                    aria-checked={checked}
                    aria-disabled={radioDisabled}
                    disabled={radioDisabled}
                    tabIndex={checked ? 0 : -1}
                    onClick={() => void selectSaveMode(item.mode)}
                    onKeyDown={(event) =>
                      handleSaveModeKeyDown(event, item.mode)
                    }
                  >
                    <span className="quick-note-settings-mode-label">
                      {item.label}
                    </span>
                    <span className="quick-note-settings-mode-desc">
                      {item.description}
                    </span>
                  </button>
                );
              })}
            </div>
          </section>

          <div className="quick-note-settings-notes">
            {NOTES.map((note) => (
              <p key={note}>{note}</p>
            ))}
          </div>
        </div>

        <div className="quick-note-settings-footer">
          <button
            type="button"
            className="quick-note-settings-secondary-btn"
            aria-disabled={baseDisabled}
            disabled={baseDisabled}
            onClick={() => void handleOpenWindow()}
          >
            打开速记窗口
          </button>
          <button
            type="button"
            className="modal-primary"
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
