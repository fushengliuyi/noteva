import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_EDITOR_PREFS,
  normalizeEditorPrefs,
  type EditorPrefs,
} from "./editorPrefs";
import {
  EditorPrefsStore,
  type EditorPrefsIo,
} from "./editorPrefsStore";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function createHarness(initialPrefs: EditorPrefs = normalizeEditorPrefs({})) {
  const writes: Array<Deferred<EditorPrefs>> = [];
  const reads: Array<Deferred<EditorPrefs>> = [];
  const changes: EditorPrefs[] = [];
  const io: EditorPrefsIo = {
    getPrefs: vi.fn(() => {
      const pending = deferred<EditorPrefs>();
      reads.push(pending);
      return pending.promise;
    }),
    setPrefs: vi.fn(() => {
      const pending = deferred<EditorPrefs>();
      writes.push(pending);
      return pending.promise;
    }),
  };
  const store = new EditorPrefsStore({
    initialPrefs,
    io,
    onChange: (prefs) => changes.push(prefs),
  });
  return { store, io, writes, reads, changes };
}

describe("EditorPrefsStore", () => {
  it("applies optimistic updates and confirms with the saved readback", async () => {
    const { store, writes, changes } = createHarness();
    const seen: EditorPrefs[] = [];
    const unsubscribe = store.subscribe((p) => seen.push(p));
    const p = store.update({ spellcheck: true });
    expect(store.getSnapshot().spellcheck).toBe(true);
    expect(changes.at(-1)?.spellcheck).toBe(true);
    expect(seen.at(-1)?.spellcheck).toBe(true);

    await flush();
    expect(writes).toHaveLength(1);
    const saved = normalizeEditorPrefs({ ...DEFAULT_EDITOR_PREFS, spellcheck: true });
    writes[0].resolve(saved);
    await p;
    expect(store.getSnapshot()).toEqual(saved);
    expect(changes.at(-1)).toEqual(saved);
    expect(seen.at(-1)).toEqual(saved);
    unsubscribe();
  });

  it("rolls back to the last confirmed state and warns when the latest write fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { store, writes, changes } = createHarness();
    const baseline = normalizeEditorPrefs({ ...DEFAULT_EDITOR_PREFS });
    store.initialize(baseline);
    const seen: EditorPrefs[] = [];
    store.subscribe((p) => seen.push(p));

    const p1 = store.update({ autoPair: true });
    expect(store.getSnapshot().autoPair).toBe(true);
    await flush();
    writes[0].reject(new Error("db locked"));
    await p1;
    expect(store.getSnapshot()).toEqual(baseline);
    expect(changes.at(-1)).toEqual(baseline);
    expect(seen.at(-1)).toEqual(baseline);
    expect(console.warn).toHaveBeenCalledWith(
      "[editor-prefs] 保存编辑偏好失败：",
      "db locked",
    );
    vi.restoreAllMocks();
  });

  it("keeps newer optimistic state when an older write fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { store, writes, changes } = createHarness();
    const p1 = store.update({ smoothCaret: true });
    const p2 = store.update({ inlineEval: true });
    expect(store.getSnapshot().smoothCaret).toBe(true);
    expect(store.getSnapshot().inlineEval).toBe(true);
    await flush();
    writes[0].reject(new Error("old failure"));
    await flush();
    expect(store.getSnapshot().smoothCaret).toBe(true);
    expect(store.getSnapshot().inlineEval).toBe(true);
    expect(console.warn).not.toHaveBeenCalled();
    expect(changes).toHaveLength(2);
    writes[1].resolve(
      normalizeEditorPrefs({ ...DEFAULT_EDITOR_PREFS, smoothCaret: true, inlineEval: true }),
    );
    await p2;
    void p1;
    vi.restoreAllMocks();
  });

  it("serializes rapid writes in submission order", async () => {
    const { store, writes, io } = createHarness();
    const p1 = store.update({ spellcheck: true });
    const p2 = store.update({ codeBlockWrap: true });
    const p3 = store.update({ codeBlockLineNumbers: true });
    await flush();
    expect(writes).toHaveLength(1);
    expect(io.setPrefs).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ spellcheck: true, codeBlockWrap: false }),
    );
    writes[0].resolve(store.getSnapshot());
    await flush();
    expect(writes).toHaveLength(2);
    expect(io.setPrefs).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ spellcheck: true, codeBlockWrap: true }),
    );
    writes[1].resolve(store.getSnapshot());
    await flush();
    expect(writes).toHaveLength(3);
    writes[2].resolve(store.getSnapshot());
    await Promise.all([p1, p2, p3]);
    expect(store.getSnapshot()).toEqual({
      ...DEFAULT_EDITOR_PREFS,
      spellcheck: true,
      codeBlockWrap: true,
      codeBlockLineNumbers: true,
    });
  });

  it("applies refresh only when no newer mutation exists", async () => {
    const initial = normalizeEditorPrefs({});
    const { store, reads, writes, changes } = createHarness(initial);
    store.initialize(initial);

    const refreshPromise = store.refresh();
    await flush();
    const refreshed = normalizeEditorPrefs({ ...DEFAULT_EDITOR_PREFS, autoPair: true });
    reads[0].resolve(refreshed);
    await refreshPromise;
    expect(store.getSnapshot()).toEqual(refreshed);
    expect(changes.at(-1)).toEqual(refreshed);

    const mutation = store.update({ inlineEval: true });
    await flush();
    writes[0].reject(new Error("write failed"));
    await mutation;
    expect(store.getSnapshot()).toEqual(refreshed);
  });

  it("does not let a stale refresh overwrite a pending mutation", async () => {
    const initial = normalizeEditorPrefs({});
    const { store, reads, writes } = createHarness(initial);
    const refreshPromise = store.refresh();
    await flush();
    const mutation = store.update({ smoothCaret: true });
    await flush();
    reads[0].resolve(normalizeEditorPrefs({ ...DEFAULT_EDITOR_PREFS, autoPair: true }));
    await refreshPromise;
    expect(store.getSnapshot().smoothCaret).toBe(true);
    writes[0].resolve(store.getSnapshot());
    await mutation;
    expect(store.getSnapshot().smoothCaret).toBe(true);
  });

  it("resetDefaults restores defaults, persists them and notifies listeners", async () => {
    const initial = normalizeEditorPrefs({
      spellcheck: true,
      codeBlockIndent: "4",
      smoothCaret: true,
    });
    const { store, writes, io, changes } = createHarness(initial);
    const seen: EditorPrefs[] = [];
    store.subscribe((p) => seen.push(p));
    const p = store.resetDefaults();
    expect(store.getSnapshot()).toEqual(DEFAULT_EDITOR_PREFS);
    expect(seen.at(-1)).toEqual(DEFAULT_EDITOR_PREFS);
    await flush();
    writes[0].resolve(normalizeEditorPrefs({}));
    await p;
    expect(io.setPrefs).toHaveBeenCalledWith(DEFAULT_EDITOR_PREFS);
    expect(store.getSnapshot()).toEqual(DEFAULT_EDITOR_PREFS);
    expect(changes.at(-1)).toEqual(DEFAULT_EDITOR_PREFS);
  });

  it("isolates throwing subscribers from other subscribers and persistence", async () => {
    const { store, writes } = createHarness();
    const good = vi.fn();
    store.subscribe(() => {
      throw new Error("broken listener");
    });
    store.subscribe(good);
    const p = store.update({ codeBlockWrap: true });
    expect(good).toHaveBeenCalled();
    await flush();
    writes[0].resolve(store.getSnapshot());
    await p;
    expect(good).toHaveBeenCalledTimes(2);
  });

  it("unsubscribes and normalizes initial and initialize values", async () => {
    const { store, changes } = createHarness({
      ...DEFAULT_EDITOR_PREFS,
      version: 9 as 1,
      spellcheck: "yes" as unknown as boolean,
      codeBlockIndent: "4",
    });
    expect(store.getSnapshot()).toEqual({
      ...DEFAULT_EDITOR_PREFS,
      codeBlockIndent: "4",
    });
    store.initialize(normalizeEditorPrefs({ ...DEFAULT_EDITOR_PREFS, autoPair: true }));
    expect(store.getSnapshot().autoPair).toBe(true);
    expect(changes.at(-1)?.autoPair).toBe(true);
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    unsubscribe();
    void store.refresh();
    expect(listener).not.toHaveBeenCalled();
  });

  it("persists vimMode toggles and resetDefaults clears it", async () => {
    const { store, writes, io } = createHarness();
    expect(store.getSnapshot().vimMode).toBe(false);
    const enable = store.update({ vimMode: true });
    expect(store.getSnapshot().vimMode).toBe(true);
    await flush();
    writes[0].resolve(
      normalizeEditorPrefs({ ...DEFAULT_EDITOR_PREFS, vimMode: true }),
    );
    await enable;
    expect(io.setPrefs).toHaveBeenLastCalledWith(
      normalizeEditorPrefs({ ...DEFAULT_EDITOR_PREFS, vimMode: true }),
    );

    const reset = store.resetDefaults();
    expect(store.getSnapshot()).toEqual(DEFAULT_EDITOR_PREFS);
    expect(store.getSnapshot().vimMode).toBe(false);
    await flush();
    writes[1].resolve(normalizeEditorPrefs({}));
    await reset;
    expect(io.setPrefs).toHaveBeenLastCalledWith(DEFAULT_EDITOR_PREFS);
    expect(store.getSnapshot().vimMode).toBe(false);
  });
});
