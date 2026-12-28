import {
  DEFAULT_EDITOR_PREFS,
  normalizeEditorPrefs,
  type EditorPrefs,
  type EditorPrefsSource,
} from "./editorPrefs";

export type { EditorPrefsSource };

export interface EditorPrefsIo {
  getPrefs(): Promise<EditorPrefs>;
  setPrefs(prefs: EditorPrefs): Promise<EditorPrefs>;
}

export interface EditorPrefsStoreOptions {
  initialPrefs?: EditorPrefs;
  io: EditorPrefsIo;
  onChange: (prefs: EditorPrefs) => void;
}

type EditorPrefsPatch = Partial<Omit<EditorPrefs, "version">>;

/**
 * Serialized optimistic persistence for editor preferences with a subscription
 * channel for non-React consumers (editor extensions and node views).
 * Failures roll back to the last confirmed snapshot and warn on the console.
 */
export class EditorPrefsStore implements EditorPrefsSource {
  private current: EditorPrefs;
  private confirmed: EditorPrefs;
  private latestSeq = 0;
  private tail: Promise<void> = Promise.resolve();
  private readonly listeners = new Set<(prefs: EditorPrefs) => void>();

  constructor(private readonly options: EditorPrefsStoreOptions) {
    const initial = normalizeEditorPrefs(options.initialPrefs);
    this.current = initial;
    this.confirmed = initial;
  }

  getSnapshot(): EditorPrefs {
    return this.current;
  }

  subscribe(listener: (prefs: EditorPrefs) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(prefs: EditorPrefs): void {
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(prefs);
      } catch {
        // A subscriber fault must not break persistence or other listeners.
      }
    }
  }

  private publish(prefs: EditorPrefs): void {
    this.current = prefs;
    this.options.onChange(prefs);
    this.notify(prefs);
  }

  initialize(prefs: EditorPrefs): void {
    const normalized = normalizeEditorPrefs(prefs);
    this.confirmed = normalized;
    if (this.latestSeq === 0) {
      this.publish(normalized);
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

  private mutate(seq: number, next: EditorPrefs): Promise<void> {
    const optimistic = normalizeEditorPrefs(next);
    this.publish(optimistic);
    return this.enqueue(async () => {
      let saved: EditorPrefs;
      try {
        saved = normalizeEditorPrefs(await this.options.io.setPrefs(optimistic));
      } catch (err) {
        if (seq === this.latestSeq) {
          this.publish(this.confirmed);
          console.warn(
            "[editor-prefs] 保存编辑偏好失败：",
            err instanceof Error ? err.message : String(err),
          );
        }
        return;
      }
      this.confirmed = saved;
      if (seq === this.latestSeq) {
        this.publish(saved);
      }
    });
  }

  async refresh(): Promise<void> {
    const recordedSeq = this.latestSeq;
    await this.enqueue(async () => {
      try {
        const fetched = normalizeEditorPrefs(await this.options.io.getPrefs());
        this.confirmed = fetched;
        if (this.latestSeq === recordedSeq) {
          this.publish(fetched);
        }
      } catch {
        // Preferences are a convenience; keep the last known state.
      }
    });
  }

  update(patch: EditorPrefsPatch): Promise<void> {
    const seq = ++this.latestSeq;
    const next = normalizeEditorPrefs({ ...this.current, ...patch });
    return this.mutate(seq, next);
  }

  resetDefaults(): Promise<void> {
    return this.update({
      spellcheck: DEFAULT_EDITOR_PREFS.spellcheck,
      codeBlockLineNumbers: DEFAULT_EDITOR_PREFS.codeBlockLineNumbers,
      codeBlockWrap: DEFAULT_EDITOR_PREFS.codeBlockWrap,
      codeBlockIndent: DEFAULT_EDITOR_PREFS.codeBlockIndent,
      vimMode: DEFAULT_EDITOR_PREFS.vimMode,
      autoPair: DEFAULT_EDITOR_PREFS.autoPair,
      smoothCaret: DEFAULT_EDITOR_PREFS.smoothCaret,
      inlineEval: DEFAULT_EDITOR_PREFS.inlineEval,
    });
  }
}
