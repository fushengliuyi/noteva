// @vitest-environment jsdom
import {
  act,
  createElement,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CrashDraftRecord,
  DiskFingerprint,
  DocumentSession,
  WriteDocumentPayload,
} from "../types/document";

const mocks = vi.hoisted(() => ({
  saveDocument: vi.fn(),
  writeCrashDraft: vi.fn(),
  clearCrashDraft: vi.fn(),
}));

vi.mock("../ipc/bridge", () => ({
  ipc: {
    saveDocument: (...args: unknown[]) => mocks.saveDocument(...args),
    writeCrashDraft: (...args: unknown[]) => mocks.writeCrashDraft(...args),
    clearCrashDraft: (...args: unknown[]) => mocks.clearCrashDraft(...args),
  },
}));

import {
  CONTENT_STATE_SYNC_MS,
  FLUSH_EDITORS_EVENT,
  useAutoSave,
} from "./useAutoSave";
import { resolveActiveSessionLive } from "./useNotevaApp";

interface SaveRequest {
  path: string;
  content: string;
  eol: string;
  encoding: string;
  expectedDiskSha256?: string;
}

function session(overrides: Partial<DocumentSession> = {}): DocumentSession {
  const path = overrides.path === undefined ? "C:/notes/a.md" : overrides.path;
  return {
    key: overrides.key ?? path ?? "untitled:1",
    path,
    fileName: "a.md",
    extension: "md",
    editorKind: "md",
    content: "",
    diskSha256: "base-sha",
    encoding: "utf-8",
    eol: "lf",
    sizeBytes: 0,
    isLargeFile: false,
    isDirty: false,
    pinned: false,
    reloadVersion: 0,
    saveState: "clean",
    lastSavedAt: null,
    ...overrides,
  };
}

function mountHarness(initialTabs: DocumentSession[]) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
    true;
  const snapshot = {
    api: null as unknown as ReturnType<typeof useAutoSave>,
    tabs: initialTabs,
    crashDrafts: [] as CrashDraftRecord[],
    live: [] as Array<{ key: string; content: string }>,
  };
  function Harness() {
    const [tabs, setTabs] = useState<DocumentSession[]>(initialTabs);
    const [crashDrafts, setCrashDrafts] = useState<CrashDraftRecord[]>([]);
    const tabsRef = useRef(tabs);
    tabsRef.current = tabs;
    const activeSessionRef = useRef<DocumentSession | null>(tabs[0] ?? null);
    activeSessionRef.current = tabs[0] ?? null;
    const savingPathsRef = useRef(new Set<string>());
    const walTimersRef = useRef(new Map<string, number>());
    const saveTimersRef = useRef(new Map<string, number>());
    const updateTab = useCallback(
      (key: string, updater: (t: DocumentSession) => DocumentSession) => {
        setTabs((prev) =>
          prev.map((item) => (item.key === key ? updater(item) : item)),
        );
      },
      [],
    );
    const recordDiskFingerprint = useCallback(
      (_path: string | null | undefined, _fp: DiskFingerprint) => {},
      [],
    );
    const onContentLive = useCallback((key: string, content: string) => {
      snapshot.live.push({ key, content });
    }, []);
    const api = useAutoSave({
      recordDiskFingerprint,
      updateTab,
      setCrashDrafts,
      tabsRef,
      activeSessionRef,
      savingPathsRef,
      walTimersRef,
      saveTimersRef,
      onContentLive,
    });
    snapshot.api = api;
    snapshot.tabs = tabs;
    snapshot.crashDrafts = crashDrafts;
    // Mirrors useNotevaApp's window-blur effect.
    useEffect(() => {
      const onBlur = () => {
        void api.flushActiveSave();
      };
      window.addEventListener("blur", onBlur);
      return () => window.removeEventListener("blur", onBlur);
    }, [api.flushActiveSave]);
    return null;
  }
  const container = document.createElement("div");
  const root: Root = createRoot(container);
  act(() => {
    root.render(createElement(Harness));
  });
  return { snapshot, root };
}

describe("useAutoSave strong flush boundaries", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.saveDocument.mockReset();
    mocks.writeCrashDraft.mockReset();
    mocks.clearCrashDraft.mockReset();
    mocks.saveDocument.mockImplementation(
      async (params: SaveRequest): Promise<WriteDocumentPayload> => ({
        sha256: `sha-${params.content}`,
        sizeBytes: params.content.length,
        modifiedMs: 1000 + params.content.length,
        createdMs: 900,
      }),
    );
    mocks.writeCrashDraft.mockResolvedValue(undefined);
    mocks.clearCrashDraft.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    window.dispatchEvent(new Event(FLUSH_EDITORS_EVENT));
    delete document.documentElement.dataset.notevaOutline;
  });

  it("defers tabs state sync during typing and feeds live content immediately", async () => {
    const key = "C:/notes/a.md";
    const { snapshot, root } = mountHarness([
      session({ key, content: "start", isDirty: false, saveState: "clean" }),
    ]);

    act(() => {
      snapshot.api.handleContentChange(key, "start1");
      snapshot.api.handleContentChange(key, "start12");
    });

    // Live feed is immediate for outline; top-level state stays untouched.
    expect(snapshot.live.at(-1)).toEqual({ key, content: "start12" });
    expect(snapshot.tabs[0].content).toBe("start");
    expect(mocks.saveDocument).not.toHaveBeenCalled();

    // Before the state-sync debounce elapses, still deferred.
    act(() => {
      vi.advanceTimersByTime(CONTENT_STATE_SYNC_MS - 10);
    });
    expect(snapshot.tabs[0].content).toBe("start");

    await act(async () => {
      vi.advanceTimersByTime(20);
    });
    expect(snapshot.tabs[0].content).toBe("start12");
    expect(snapshot.tabs[0].isDirty).toBe(true);
    // No auto-save/WAL yet at this point.
    expect(mocks.saveDocument).not.toHaveBeenCalled();
    expect(mocks.writeCrashDraft).not.toHaveBeenCalled();

    act(() => {
      root.unmount();
    });
  });

  it("returns the active session with the latest characters immediately after typing", () => {
    const key = "C:/notes/a.md";
    const otherKey = "C:/notes/b.md";
    const { snapshot, root } = mountHarness([
      session({ key, content: "hello", isDirty: false, saveState: "clean" }),
      session({
        key: otherKey,
        path: otherKey,
        fileName: "b.md",
        content: "other",
      }),
    ]);

    // Deferred emit analogous to MarkdownEditor's 120 ms debounce: the text is
    // only handed to useAutoSave when the live getter dispatches the flush.
    const onFlush = () => {
      snapshot.api.handleContentChange(key, "hello + latest char");
    };
    window.addEventListener(FLUSH_EDITORS_EVENT, onFlush);

    act(() => {
      const live = resolveActiveSessionLive(
        snapshot.api.flushPendingContent,
        key,
      );
      expect(live?.key).toBe(key);
      expect(live?.content).toBe("hello + latest char");
      expect(live?.isDirty).toBe(true);
      // Before React renders, the render snapshot still holds the old text.
      expect(snapshot.tabs[0].content).toBe("hello");
    });
    // The state snapshot catches up with the flushed content too.
    expect(snapshot.tabs[0].content).toBe("hello + latest char");
    expect(snapshot.tabs[0].isDirty).toBe(true);

    window.removeEventListener(FLUSH_EDITORS_EVENT, onFlush);
    act(() => {
      root.unmount();
    });
  });

  it("flushes the editor's deferred emit synchronously on Ctrl+S and saves latest content", async () => {
    const key = "C:/notes/a.md";
    const { snapshot, root } = mountHarness([
      session({ key, content: "saved", isDirty: false, saveState: "saved" }),
    ]);

    let editorText = "saved + latest char";
    const onFlush = () => {
      // Simulates MarkdownEditor's deferred emit listener answering the event.
      snapshot.api.handleContentChange(key, editorText);
    };
    window.addEventListener(FLUSH_EDITORS_EVENT, onFlush);

    let outcomeStatus: string | null = null;
    await act(async () => {
      const outcome = await snapshot.api.flushActiveSave();
      outcomeStatus = outcome.status;
      await Promise.resolve();
    });
    // The pending emit was flushed into the save request before it was sent.
    expect(mocks.saveDocument).toHaveBeenCalledTimes(1);
    expect(mocks.saveDocument.mock.calls[0][0]).toMatchObject({
      path: key,
      content: "saved + latest char",
      expectedDiskSha256: "base-sha",
    });
    expect(outcomeStatus).toBe("saved");

    await act(async () => {
      await Promise.resolve();
    });
    expect(snapshot.tabs[0].content).toBe("saved + latest char");
    expect(snapshot.tabs[0].isDirty).toBe(false);
    expect(snapshot.tabs[0].saveState).toBe("saved");
    expect(snapshot.tabs[0].diskSha256).toBe("sha-saved + latest char");

    // A subsequent edit while clean schedules a save against the new disk sha,
    // never a false conflict.
    editorText = "saved + latest char + 2";
    await act(async () => {
      const outcome = await snapshot.api.flushActiveSave();
      outcomeStatus = outcome.status;
      await Promise.resolve();
    });
    expect(mocks.saveDocument).toHaveBeenCalledTimes(2);
    expect(mocks.saveDocument.mock.calls[1][0]).toMatchObject({
      content: "saved + latest char + 2",
      expectedDiskSha256: "sha-saved + latest char",
    });
    expect(outcomeStatus).toBe("saved");

    window.removeEventListener(FLUSH_EDITORS_EVENT, onFlush);
    act(() => {
      root.unmount();
    });
  });

  it("flushes deferred editor content on window blur, tab-switch/close sync, and writes latest WAL draft", async () => {
    const key = "C:/notes/a.md";
    const { snapshot, root } = mountHarness([
      session({ key, content: "old", isDirty: true, saveState: "dirty" }),
    ]);

    let editorText = "blurred latest";
    const onFlush = () => {
      snapshot.api.handleContentChange(key, editorText);
    };
    window.addEventListener(FLUSH_EDITORS_EVENT, onFlush);

    // Window blur triggers flushActiveSave -> FLUSH event -> save.
    await act(async () => {
      window.dispatchEvent(new Event("blur"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mocks.saveDocument).toHaveBeenCalledTimes(1);
    expect(mocks.saveDocument.mock.calls[0][0].content).toBe("blurred latest");

    window.removeEventListener(FLUSH_EDITORS_EVENT, onFlush);

    // Tab-switch / close boundary: pending content is mirrored synchronously
    // into tabsRef + state before the caller switches or runs the close guard.
    let synced: DocumentSession[] = [];
    act(() => {
      snapshot.api.handleContentChange(key, "pending for switch");
      synced = snapshot.api.flushPendingContent();
    });
    expect(synced.find((t) => t.key === key)?.content).toBe(
      "pending for switch",
    );
    expect(snapshot.tabs[0].content).toBe("pending for switch");

    // Rapid edits collapse into one WAL write containing the latest text.
    act(() => {
      snapshot.api.handleContentChange(key, "draft-1");
      snapshot.api.handleContentChange(key, "draft-2");
      snapshot.api.handleContentChange(key, "draft final 全文");
    });
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    expect(mocks.writeCrashDraft).toHaveBeenCalledTimes(1);
    expect(mocks.writeCrashDraft.mock.calls[0][0]).toMatchObject({
      path: key,
      content: "draft final 全文",
      baseDiskSha256: "sha-blurred latest",
    });

    act(() => {
      root.unmount();
    });
  });

  it("auto-save timer writes the latest full content after a typing burst", async () => {
    const key = "C:/notes/a.md";
    const { snapshot, root } = mountHarness([
      session({ key, content: "v0", isDirty: true, saveState: "dirty" }),
    ]);

    act(() => {
      for (let i = 1; i <= 20; i += 1) {
        snapshot.api.handleContentChange(key, `v${"x".repeat(i)}`);
        vi.advanceTimersByTime(20);
      }
    });
    expect(mocks.saveDocument).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(1500);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mocks.saveDocument).toHaveBeenCalledTimes(1);
    expect(mocks.saveDocument.mock.calls[0][0].content).toBe("v" + "x".repeat(20));
    expect(snapshot.tabs[0].isDirty).toBe(false);
    expect(snapshot.tabs[0].saveState).toBe("saved");

    act(() => {
      root.unmount();
    });
  });

  it("keeps the tab dirty when newer content arrives while a save is in flight and avoids false conflict", async () => {
    const key = "C:/notes/a.md";
    let resolveFirst: ((payload: WriteDocumentPayload) => void) | null = null;
    mocks.saveDocument.mockImplementationOnce(
      (params: SaveRequest) =>
        new Promise<WriteDocumentPayload>((resolve) => {
          resolveFirst = resolve;
          void params;
        }),
    );
    const { snapshot, root } = mountHarness([
      session({ key, content: "base", isDirty: true, saveState: "dirty" }),
    ]);

    let firstPromise: ReturnType<typeof snapshot.api.flushActiveSave> | null =
      null;
    await act(async () => {
      snapshot.api.handleContentChange(key, "first");
      firstPromise = snapshot.api.flushActiveSave();
      await Promise.resolve();
    });
    expect(mocks.saveDocument).toHaveBeenCalledTimes(1);
    expect(mocks.saveDocument.mock.calls[0][0].content).toBe("first");

    // User types while the first save is still in flight.
    act(() => {
      snapshot.api.handleContentChange(key, "second");
    });

    await act(async () => {
      resolveFirst?.({
        sha256: "sha-first",
        sizeBytes: 5,
        modifiedMs: 2000,
        createdMs: 1500,
      });
      await firstPromise;
      await Promise.resolve();
    });
    // Let the deferred state-sync timer mirror the newer pending edit.
    await act(async () => {
      vi.advanceTimersByTime(CONTENT_STATE_SYNC_MS);
    });
    // Newer pending edit must not be marked saved.
    expect(snapshot.tabs[0].content).toBe("second");
    expect(snapshot.tabs[0].isDirty).toBe(true);
    expect(snapshot.tabs[0].saveState).toBe("dirty");

    let secondStatus: string | null = null;
    await act(async () => {
      const outcome = await snapshot.api.flushActiveSave();
      secondStatus = outcome.status;
      await Promise.resolve();
    });
    expect(mocks.saveDocument).toHaveBeenCalledTimes(2);
    expect(mocks.saveDocument.mock.calls[1][0]).toMatchObject({
      content: "second",
      expectedDiskSha256: "sha-first",
    });
    expect(secondStatus).toBe("saved");
    expect(snapshot.tabs[0].isDirty).toBe(false);

    act(() => {
      root.unmount();
    });
  });
});
