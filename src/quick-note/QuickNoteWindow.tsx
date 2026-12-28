import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { chordFromEvent } from "../core/keybindings";
import {
  DEFAULT_QUICK_NOTE_SETTINGS,
  QUICK_NOTE_DRAFT_DEBOUNCE_MS,
  QUICK_NOTE_EMPTY_HINT_MS,
  QUICK_NOTE_TITLE_MAX_CHARS,
  formatQuickNoteError,
  formatTargetFolderName,
  isQuickNoteDraftEmpty,
  quickNoteInputError,
} from "../core/quickNote";
import type {
  QuickNoteDraft,
  QuickNoteSaveMode,
  QuickNoteSettings,
} from "../ipc/commands";
import { ipc } from "../ipc/bridge";

const SAVE_MODE_LABELS: Record<QuickNoteSaveMode, string> = {
  newFile: "新建速记文件",
  append: "追加到当日日志",
};

interface DraftFields {
  title: string;
  body: string;
}

function cloneDefaultSettings(): QuickNoteSettings {
  return { ...DEFAULT_QUICK_NOTE_SETTINGS };
}

export function QuickNoteWindow() {
  const [ready, setReady] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [settings, setSettings] = useState<QuickNoteSettings>(
    cloneDefaultSettings,
  );
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusHint, setStatusHint] = useState<string | null>(null);
  const [focusTick, setFocusTick] = useState(0);

  const settingsRef = useRef<QuickNoteSettings>(settings);
  settingsRef.current = settings;
  const titleRef = useRef(title);
  titleRef.current = title;
  const bodyRef = useRef(body);
  bodyRef.current = body;
  const savingRef = useRef(false);
  const loadFailedRef = useRef(false);
  loadFailedRef.current = loadFailed;
  const readyRef = useRef(false);
  readyRef.current = ready;
  const draftTimerRef = useRef<number | null>(null);
  const hintTimerRef = useRef<number | null>(null);
  const hideInFlightRef = useRef(false);
  const choosingTargetRef = useRef(false);

  const bodyInputRef = useRef<HTMLTextAreaElement | null>(null);
  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const chooseFolderButtonRef = useRef<HTMLButtonElement | null>(null);

  const saveRef = useRef<() => Promise<void>>(async () => {});
  const hideRef = useRef<() => Promise<void>>(async () => {});

  const clearDraftTimer = useCallback(() => {
    if (draftTimerRef.current !== null) {
      window.clearTimeout(draftTimerRef.current);
      draftTimerRef.current = null;
    }
  }, []);

  const clearHintTimer = useCallback(() => {
    if (hintTimerRef.current !== null) {
      window.clearTimeout(hintTimerRef.current);
      hintTimerRef.current = null;
    }
  }, []);

  const showStatusHint = useCallback(
    (message: string) => {
      clearHintTimer();
      setStatusHint(message);
      hintTimerRef.current = window.setTimeout(() => {
        hintTimerRef.current = null;
        setStatusHint(null);
      }, QUICK_NOTE_EMPTY_HINT_MS);
    },
    [clearHintTimer],
  );

  const persistDraftNow = useCallback(async (nextTitle: string, nextBody: string) => {
    try {
      if (isQuickNoteDraftEmpty(nextTitle, nextBody)) {
        await ipc.clearQuickNoteDraft();
      } else {
        await ipc.saveQuickNoteDraft(nextTitle, nextBody);
      }
    } catch {
      // Draft persistence is best-effort; never surface an error bar for it.
    }
  }, []);

  const scheduleDraftSave = useCallback(() => {
    clearDraftTimer();
    const latestTitle = titleRef.current;
    const latestBody = bodyRef.current;
    if (isQuickNoteDraftEmpty(latestTitle, latestBody)) {
      void persistDraftNow(latestTitle, latestBody);
      return;
    }
    draftTimerRef.current = window.setTimeout(() => {
      draftTimerRef.current = null;
      void persistDraftNow(titleRef.current, bodyRef.current);
    }, QUICK_NOTE_DRAFT_DEBOUNCE_MS);
  }, [clearDraftTimer, persistDraftNow]);

  const applySettings = useCallback(
    (next: QuickNoteSettings, focusEditor = false) => {
      const merged = next ?? cloneDefaultSettings();
      settingsRef.current = merged;
      setSettings(merged);
      if (focusEditor) setFocusTick((value) => value + 1);
    },
    [],
  );

  // Load settings + draft once, then subscribe to settings/save/show events.
  useEffect(() => {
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
        if (disposed) return;
        applySettings(next, true);
      }),
    );
    track(
      ipc.onQuickNoteShow(() => {
        if (disposed) return;
        setError(null);
        setStatusHint(null);
        clearHintTimer();
        setFocusTick((value) => value + 1);
      }),
    );

    Promise.all([ipc.getQuickNoteSettings(), ipc.getQuickNoteDraft()])
      .then(([loadedSettings, loadedDraft]) => {
        if (disposed) return;
        const nextSettings = loadedSettings ?? cloneDefaultSettings();
        settingsRef.current = nextSettings;
        setSettings(nextSettings);
        const draft: QuickNoteDraft | null = loadedDraft;
        const draftTitle = typeof draft?.title === "string" ? draft.title : "";
        const draftBody = typeof draft?.body === "string" ? draft.body : "";
        titleRef.current = draftTitle;
        bodyRef.current = draftBody;
        setTitle(draftTitle);
        setBody(draftBody);
        readyRef.current = true;
        setReady(true);
      })
      .catch(() => {
        if (disposed) return;
        loadFailedRef.current = true;
        setLoadFailed(true);
        readyRef.current = true;
        setReady(true);
      });

    return () => {
      disposed = true;
      for (const unlisten of unsubs) unlisten();
      clearDraftTimer();
      clearHintTimer();
    };
  }, [applySettings, clearDraftTimer, clearHintTimer]);

  // Focus policy: edit mode -> body, guide mode -> choose-folder button.
  useEffect(() => {
    if (!ready || loadFailed || saving) return;
    if (settings.targetDir === null) {
      chooseFolderButtonRef.current?.focus();
    } else {
      bodyInputRef.current?.focus();
    }
  }, [ready, loadFailed, saving, settings.targetDir, focusTick]);

  const updateFields = useCallback(
    (nextTitle: string, nextBody: string) => {
      titleRef.current = nextTitle;
      bodyRef.current = nextBody;
      setTitle(nextTitle);
      setBody(nextBody);
      if (savingRef.current) return;
      scheduleDraftSave();
    },
    [scheduleDraftSave],
  );

  const handleTitleChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      updateFields(event.target.value, bodyRef.current);
    },
    [updateFields],
  );

  const handleBodyChange = useCallback(
    (event: ChangeEvent<HTMLTextAreaElement>) => {
      updateFields(titleRef.current, event.target.value);
    },
    [updateFields],
  );

  const chooseTargetFolder = useCallback(async () => {
    if (
      choosingTargetRef.current ||
      savingRef.current ||
      loadFailedRef.current
    ) {
      return;
    }
    choosingTargetRef.current = true;
    try {
      const picked = await ipc.pickQuickNoteFolder();
      if (!picked) return;
      const next: QuickNoteSettings = {
        ...settingsRef.current,
        targetDir: picked.path,
      };
      const saved = await ipc.setQuickNoteSettings(next);
      applySettings(saved ?? next, true);
      setError(null);
    } catch (chooseError) {
      setError(formatQuickNoteError(chooseError));
    } finally {
      choosingTargetRef.current = false;
    }
  }, [applySettings]);

  const hideNow = useCallback(async () => {
    if (savingRef.current || hideInFlightRef.current || loadFailedRef.current) {
      return;
    }
    hideInFlightRef.current = true;
    try {
      clearDraftTimer();
      await persistDraftNow(titleRef.current, bodyRef.current);
      try {
        await ipc.hideQuickNoteWindow();
      } catch {
        // Hiding is best-effort; keep the window usable if IPC rejects.
      }
    } finally {
      hideInFlightRef.current = false;
    }
  }, [clearDraftTimer, persistDraftNow]);

  const saveNow = useCallback(async () => {
    if (!readyRef.current || loadFailedRef.current || savingRef.current) return;
    setError(null);
    const snapshot: DraftFields = {
      title: titleRef.current,
      body: bodyRef.current,
    };
    const validation = quickNoteInputError(
      snapshot.title,
      snapshot.body,
      settingsRef.current.saveMode,
    );
    if (validation) {
      if (validation.kind === "empty") {
        showStatusHint(validation.message);
      } else {
        setError(validation.message);
        bodyInputRef.current?.focus();
      }
      return;
    }
    if (!settingsRef.current.targetDir) {
      showStatusHint("请先选择保存文件夹");
      return;
    }

    clearDraftTimer();
    savingRef.current = true;
    setSaving(true);
    try {
      // Flush the pending draft before asking Rust to persist the note. On
      // success Rust clears the draft inside the same command; on failure the
      // flushed draft remains available for recovery.
      await persistDraftNow(snapshot.title, snapshot.body);
      await ipc.saveQuickNote(snapshot.title, snapshot.body);
      const current: DraftFields = {
        title: titleRef.current,
        body: bodyRef.current,
      };
      if (
        current.title === snapshot.title &&
        current.body === snapshot.body
      ) {
        titleRef.current = "";
        bodyRef.current = "";
        setTitle("");
        setBody("");
        savingRef.current = false;
        setSaving(false);
        setStatusHint(null);
        clearHintTimer();
        try {
          await ipc.hideQuickNoteWindow();
        } catch {
          // Saved successfully even if hiding failed.
        }
        return;
      }
      savingRef.current = false;
      setSaving(false);
      void persistDraftNow(current.title, current.body);
    } catch (saveError) {
      const current: DraftFields = {
        title: titleRef.current,
        body: bodyRef.current,
      };
      savingRef.current = false;
      setSaving(false);
      setError(formatQuickNoteError(saveError));
      bodyInputRef.current?.focus();
      if (
        current.title !== snapshot.title ||
        current.body !== snapshot.body
      ) {
        void persistDraftNow(current.title, current.body);
      }
    }
  }, [clearDraftTimer, clearHintTimer, persistDraftNow, showStatusHint]);

  saveRef.current = saveNow;
  hideRef.current = hideNow;

  // Window-level capture keyboard handling (IME is left to the input method).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (chordFromEvent(event) === "Mod+Enter") {
        event.preventDefault();
        event.stopPropagation();
        void saveRef.current();
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        void hideRef.current();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  const handleHeaderMouseDown = useCallback(
    (event: ReactMouseEvent<HTMLElement>) => {
      if (event.button !== 0) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("button")) return;
      void ipc.beginQuickNoteDrag().catch(() => {});
    },
    [],
  );

  const showGuide =
    ready && !loadFailed && settings.targetDir === null;
  const targetDir = settings.targetDir;
  const statusLeft = targetDir
    ? `保存到：${targetDir} · ${SAVE_MODE_LABELS[settings.saveMode]}`
    : "保存到：未选择保存位置";
  const inputsDisabled = !ready || loadFailed;
  const controlsDisabled = inputsDisabled || saving;

  return (
    <div className="quick-note-root">
      <header
        className="quick-note-header"
        onMouseDown={handleHeaderMouseDown}
      >
        <span className="quick-note-header-title">
          <svg
            className="quick-note-icon"
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M5 3h10l4 4v14H5z" />
            <path d="M15 3v4h4" />
            <path d="M8 12h8M8 16h6" />
          </svg>
          <span className="quick-note-title-text">速记</span>
          <span
            className="quick-note-folder-name"
            title={targetDir ?? undefined}
          >
            {targetDir ? formatTargetFolderName(targetDir) : "未选择保存位置"}
          </span>
        </span>
        <span className="quick-note-header-actions">
          <button
            type="button"
            className="quick-note-header-btn"
            aria-label="更改速记保存位置"
            disabled={controlsDisabled}
            onClick={() => void chooseTargetFolder()}
          >
            更改位置…
          </button>
          <button
            type="button"
            className="quick-note-header-btn quick-note-close-btn"
            aria-label="隐藏速记窗口"
            disabled={controlsDisabled}
            onClick={() => void hideNow()}
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              aria-hidden="true"
            >
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        </span>
      </header>

      <div className="quick-note-main">
        {loadFailed && (
          <p className="quick-note-fallback" role="alert">
            速记窗口仅在桌面版可用
          </p>
        )}

        {showGuide && (
          <section
            className="quick-note-guide"
            role="region"
            aria-label="选择保存位置"
          >
            <h2 className="quick-note-guide-title">先选一个保存位置</h2>
            <p className="quick-note-guide-desc">
              速记会保存到你选择的文件夹里（新建速记文件或追加到当日日志），Noteva
              不会在你的文件夹里写任何隐藏文件。
            </p>
            <div className="quick-note-guide-actions">
              <button
                ref={chooseFolderButtonRef}
                type="button"
                className="quick-note-primary-btn"
                onClick={() => void chooseTargetFolder()}
              >
                选择文件夹…
              </button>
              <button
                type="button"
                className="quick-note-secondary-btn"
                onClick={() => void hideNow()}
              >
                取消
              </button>
            </div>
          </section>
        )}

        <input
          ref={titleInputRef}
          type="text"
          className="quick-note-title-input"
          maxLength={QUICK_NOTE_TITLE_MAX_CHARS}
          placeholder="标题（可选）"
          aria-label="速记标题"
          value={title}
          disabled={inputsDisabled}
          onChange={handleTitleChange}
        />

        <textarea
          ref={bodyInputRef}
          className="quick-note-body-input"
          aria-label="速记正文"
          spellCheck={false}
          placeholder="记点什么…（Ctrl+Enter 保存，Esc 隐藏）"
          value={body}
          disabled={inputsDisabled}
          onChange={handleBodyChange}
        />
      </div>

      <footer className="quick-note-status" aria-busy={saving}>
        <span className="quick-note-status-left" role="status" aria-live="polite">
          {saving ? "保存中…" : statusHint ?? statusLeft}
        </span>
        <span className="quick-note-status-right">
          Ctrl+Enter 保存 · Esc 隐藏
        </span>
      </footer>

      {error && (
        <div className="quick-note-error" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}
