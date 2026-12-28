import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildResolvedKeymap,
  DEFAULT_KEYMAP,
  sanitizeOverrides,
} from "../core/keybindings";
import {
  beginKeyRecording,
  endKeyRecording,
  resetKeyRecordingForTests,
} from "../core/keyRecording";
import type { FolderRoot } from "../types/workspace";
import type { DocumentSession } from "../types/document";
import { hasBlockingOverlay, useGlobalShortcuts } from "./useGlobalShortcuts";

const bridgeMocks = vi.hoisted(() => ({
  quitApp: vi.fn(),
}));

vi.mock("../ipc/bridge", () => ({ ipc: bridgeMocks }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("hasBlockingOverlay", () => {
  let root: HTMLElement;

  beforeEach(() => {
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    root.remove();
  });

  it("returns false for an empty document", () => {
    expect(hasBlockingOverlay(root)).toBe(false);
  });

  it("does not treat the comment margin layer or markers as blocking overlays", () => {
    const layer = document.createElement("div");
    layer.className = "comment-margin-layer";
    const marker = document.createElement("button");
    marker.className = "comment-margin-marker";
    layer.appendChild(marker);
    root.appendChild(layer);
    expect(hasBlockingOverlay(root)).toBe(false);
    expect(hasBlockingOverlay()).toBe(false);
  });

  it("treats the comment hover card as a blocking overlay", () => {
    const card = document.createElement("div");
    card.className = "comment-hover-card";
    root.appendChild(card);
    expect(hasBlockingOverlay(root)).toBe(true);
    expect(hasBlockingOverlay()).toBe(true);
  });

  it.each([
    "modal-backdrop",
    "slash-menu",
    "floating-toolbar",
    "status-menu",
    "editor-find-bar",
    "block-menu",
    "tab-menu",
  ])("treats existing overlay .%s as blocking", (className) => {
    const overlay = document.createElement("div");
    overlay.className = className;
    root.appendChild(overlay);
    expect(hasBlockingOverlay(root)).toBe(true);
  });
});

type Deps = Parameters<typeof useGlobalShortcuts>[0];

function makeDeps(keymap = DEFAULT_KEYMAP) {
  const activeSession = {
    key: "a",
    path: "F:/a.md",
    editorKind: "md",
  } as unknown as DocumentSession;
  const handleCloseTab = vi.fn();
  const deps = {
    keymap,
    setParagraphFocus: vi.fn(),
    focusMode: false,
    setFocusMode: vi.fn(),
    paneLayoutRef: {
      current: {
        left: { keys: ["a", "b", "c"], active: "a" },
        right: { keys: [], active: null },
        activePane: "left" as const,
        ratio: 0.5,
      },
    },
    tabsRef: {
      current: [{ key: "a" }, { key: "b" }, { key: "c" }] as DocumentSession[],
    },
    handleSelectPaneTab: vi.fn(),
    handleNavigateBack: vi.fn(),
    handleNavigateForward: vi.fn(),
    adjustEditorZoom: vi.fn(),
    resetEditorZoom: vi.fn(),
    activeSessionRef: { current: activeSession },
    saveAsSession: vi.fn(async () => null),
    flushActiveSave: vi.fn(async () => ({ status: "saved" as const })),
    showToast: vi.fn(),
    handleOpenFolderDialog: vi.fn(async () => {}),
    handleOpenFileDialog: vi.fn(async () => {}),
    handleNewUntitled: vi.fn(),
    rootsRef: {
      current: [
        { path: "F:/Notes", name: "Notes", collapsed: false, pinned: false },
      ] as FolderRoot[],
    },
    setSearchModal: vi.fn(),
    setCommandPaletteOpen: vi.fn(),
    handleCloseTabRef: { current: handleCloseTab },
    activeKeyRef: { current: "a" },
    cycleTab: vi.fn(),
    reopenClosedTab: vi.fn(),
    setMarkdownSourceMode: vi.fn(),
    readingMode: false,
    setReadingMode: vi.fn(),
    toggleVimMode: vi.fn(),
  };
  return deps;
}

type TestDeps = ReturnType<typeof makeDeps>;

let hookRoot: Root | null = null;
let hookContainer: HTMLDivElement | null = null;

async function mountShortcuts(
  keymap = DEFAULT_KEYMAP,
  overrides: Partial<TestDeps> = {},
): Promise<TestDeps> {
  const deps = { ...makeDeps(keymap), ...overrides };
  hookContainer = document.createElement("div");
  document.body.appendChild(hookContainer);
  hookRoot = createRoot(hookContainer);
  function Harness() {
    useGlobalShortcuts(deps as unknown as Deps);
    return null;
  }
  await act(async () => {
    hookRoot!.render(createElement(Harness));
  });
  return deps;
}

function unmountShortcuts(): void {
  act(() => hookRoot?.unmount());
  hookRoot = null;
  hookContainer?.remove();
  hookContainer = null;
}

function press(
  init: KeyboardEventInit & { keyCode?: number },
  target: EventTarget = window,
): KeyboardEvent {
  const { keyCode, ...rest } = init;
  const event = new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    ...rest,
  });
  if (keyCode !== undefined) {
    Object.defineProperty(event, "keyCode", { value: keyCode });
  }
  target.dispatchEvent(event);
  return event;
}

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

function clearMocks(deps: TestDeps): void {
  for (const value of Object.values(deps)) {
    if (typeof value === "function" && "mockClear" in value) {
      (value as ReturnType<typeof vi.fn>).mockClear();
    }
  }
  deps.handleCloseTabRef.current.mockClear();
  bridgeMocks.quitApp.mockClear();
}

describe("useGlobalShortcuts keybinding runtime", () => {
  beforeEach(() => {
    resetKeyRecordingForTests();
    bridgeMocks.quitApp.mockReset();
    bridgeMocks.quitApp.mockResolvedValue(undefined);
  });

  afterEach(() => {
    unmountShortcuts();
    resetKeyRecordingForTests();
    document.body.innerHTML = "";
  });

  it("dispatches all 19 default bubble actions and 2 navigation actions", async () => {
    const deps = await mountShortcuts();
    const activeSession = deps.activeSessionRef.current;
    const cases: Array<{
      name: string;
      init: KeyboardEventInit;
      verify: () => void;
    }> = [
      { name: "file.new", init: { key: "n", code: "KeyN", ctrlKey: true }, verify: () => expect(deps.handleNewUntitled).toHaveBeenCalledTimes(1) },
      { name: "file.open", init: { key: "o", code: "KeyO", ctrlKey: true }, verify: () => expect(deps.handleOpenFileDialog).toHaveBeenCalledTimes(1) },
      { name: "file.openFolder", init: { key: "o", code: "KeyO", ctrlKey: true, shiftKey: true }, verify: () => expect(deps.handleOpenFolderDialog).toHaveBeenCalledTimes(1) },
      { name: "file.save", init: { key: "s", code: "KeyS", ctrlKey: true }, verify: () => expect(deps.flushActiveSave).toHaveBeenCalledTimes(1) },
      { name: "file.saveAs", init: { key: "s", code: "KeyS", ctrlKey: true, shiftKey: true }, verify: () => expect(deps.saveAsSession).toHaveBeenCalledWith(activeSession) },
      { name: "app.quit", init: { key: "q", code: "KeyQ", ctrlKey: true }, verify: () => expect(bridgeMocks.quitApp).toHaveBeenCalledTimes(1) },
      { name: "tabs.close", init: { key: "w", code: "KeyW", ctrlKey: true }, verify: () => expect(deps.handleCloseTabRef.current).toHaveBeenCalledWith("a") },
      { name: "tabs.cycle", init: { key: "Tab", code: "Tab", ctrlKey: true }, verify: () => expect(deps.cycleTab).toHaveBeenCalledWith(1) },
      { name: "tabs.reopen", init: { key: "t", code: "KeyT", ctrlKey: true, shiftKey: true }, verify: () => expect(deps.reopenClosedTab).toHaveBeenCalledTimes(1) },
      { name: "view.commandPalette", init: { key: "p", code: "KeyP", ctrlKey: true, shiftKey: true }, verify: () => expect(deps.setCommandPaletteOpen).toHaveBeenCalledWith(true) },
      { name: "view.quickOpen", init: { key: "p", code: "KeyP", ctrlKey: true }, verify: () => expect(deps.setSearchModal).toHaveBeenCalledWith("files") },
      { name: "view.fullTextSearch", init: { key: "f", code: "KeyF", ctrlKey: true, shiftKey: true }, verify: () => expect(deps.setSearchModal).toHaveBeenCalledWith("content") },
      { name: "view.toggleSource", init: { key: "/", code: "Slash", ctrlKey: true }, verify: () => expect(deps.setMarkdownSourceMode).toHaveBeenCalledTimes(1) },
      { name: "view.toggleFocus", init: { key: "\\", code: "Backslash", ctrlKey: true }, verify: () => expect(deps.setFocusMode).toHaveBeenCalledTimes(1) },
      { name: "view.toggleReading", init: { key: "r", code: "KeyR", ctrlKey: true, shiftKey: true }, verify: () => expect(deps.setReadingMode).toHaveBeenCalledTimes(1) },
      { name: "view.paragraphFocus", init: { key: "F8", code: "F8" }, verify: () => expect(deps.setParagraphFocus).toHaveBeenCalledTimes(1) },
      { name: "view.zoomIn", init: { key: "=", code: "Equal", ctrlKey: true }, verify: () => expect(deps.adjustEditorZoom).toHaveBeenCalledWith(0.05) },
      { name: "view.zoomOut", init: { key: "-", code: "Minus", ctrlKey: true }, verify: () => expect(deps.adjustEditorZoom).toHaveBeenCalledWith(-0.05) },
      { name: "view.resetZoom", init: { key: "0", code: "Digit0", ctrlKey: true, altKey: true }, verify: () => expect(deps.resetEditorZoom).toHaveBeenCalledTimes(1) },
      { name: "nav.back", init: { key: "ArrowLeft", code: "ArrowLeft", altKey: true }, verify: () => expect(deps.handleNavigateBack).toHaveBeenCalledTimes(1) },
      { name: "nav.forward", init: { key: "ArrowRight", code: "ArrowRight", altKey: true }, verify: () => expect(deps.handleNavigateForward).toHaveBeenCalledTimes(1) },
    ];
    for (const entry of cases) {
      clearMocks(deps);
      const event = press(entry.init);
      await flushAsync();
      expect(event.defaultPrevented, entry.name).toBe(true);
      entry.verify();
    }
  });

  it("opens full-text search only when at least one folder root is open", async () => {
    const deps = await mountShortcuts(DEFAULT_KEYMAP, {
      rootsRef: { current: [] },
    });
    press({ key: "f", code: "KeyF", ctrlKey: true, shiftKey: true });
    expect(deps.setSearchModal).not.toHaveBeenCalled();
    clearMocks(deps);

    deps.rootsRef.current = [
      { path: "F:/Notes", name: "Notes", collapsed: false, pinned: false },
      { path: "F:/Work", name: "Work", collapsed: false, pinned: false },
    ];
    press({ key: "f", code: "KeyF", ctrlKey: true, shiftKey: true });
    expect(deps.setSearchModal).toHaveBeenCalledWith("content");
  });

  it("keeps fixed aliases working (cycle reverse, zoom shift, Mod+[ / Mod+])", async () => {
    const deps = await mountShortcuts();
    press({ key: "Tab", code: "Tab", ctrlKey: true, shiftKey: true });
    expect(deps.cycleTab).toHaveBeenCalledWith(-1);
    clearMocks(deps);
    press({ key: "+", code: "Equal", ctrlKey: true, shiftKey: true });
    expect(deps.adjustEditorZoom).toHaveBeenCalledWith(0.05);
    clearMocks(deps);
    press({ key: "_", code: "Minus", ctrlKey: true, shiftKey: true });
    expect(deps.adjustEditorZoom).toHaveBeenCalledWith(-0.05);
    clearMocks(deps);
    press({ key: "[", code: "BracketLeft", ctrlKey: true });
    expect(deps.handleNavigateBack).toHaveBeenCalledTimes(1);
    clearMocks(deps);
    press({ key: "]", code: "BracketRight", ctrlKey: true });
    expect(deps.handleNavigateForward).toHaveBeenCalledTimes(1);
  });

  it("rebinding file.save makes the old key ghost-blocked and the new key work, surviving remount", async () => {
    const keymap = buildResolvedKeymap({ "file.save": "Mod+Alt+S" });
    let deps = await mountShortcuts(keymap);
    let oldEvent = press({ key: "s", code: "KeyS", ctrlKey: true });
    await flushAsync();
    expect(oldEvent.defaultPrevented).toBe(true);
    expect(deps.flushActiveSave).not.toHaveBeenCalled();

    const newEvent = press({ key: "s", code: "KeyS", ctrlKey: true, altKey: true });
    await flushAsync();
    expect(newEvent.defaultPrevented).toBe(true);
    expect(deps.flushActiveSave).toHaveBeenCalledTimes(1);
    expect(deps.showToast).toHaveBeenCalledWith("已保存");

    const repeat = press({
      key: "s",
      code: "KeyS",
      ctrlKey: true,
      altKey: true,
      repeat: true,
    });
    await flushAsync();
    expect(repeat.defaultPrevented).toBe(true);
    expect(deps.flushActiveSave).toHaveBeenCalledTimes(1);

    unmountShortcuts();
    deps = await mountShortcuts(keymap);
    press({ key: "s", code: "KeyS", ctrlKey: true, altKey: true });
    await flushAsync();
    expect(deps.flushActiveSave).toHaveBeenCalledTimes(1);

    unmountShortcuts();
    deps = await mountShortcuts(DEFAULT_KEYMAP);
    press({ key: "s", code: "KeyS", ctrlKey: true });
    await flushAsync();
    expect(deps.flushActiveSave).toHaveBeenCalledTimes(1);
  });

  it("supports clear + reassignment and command-palette rebinding with ghost blocking", async () => {
    let deps = await mountShortcuts(buildResolvedKeymap({ "tabs.close": null }));
    let event = press({ key: "w", code: "KeyW", ctrlKey: true });
    expect(event.defaultPrevented).toBe(true);
    expect(deps.handleCloseTabRef.current).not.toHaveBeenCalled();
    unmountShortcuts();

    deps = await mountShortcuts(
      buildResolvedKeymap({
        "tabs.close": null,
        "view.toggleFocus": "Mod+W",
        "view.commandPalette": "Mod+Alt+P",
      }),
    );
    press({ key: "w", code: "KeyW", ctrlKey: true });
    expect(deps.setFocusMode).toHaveBeenCalledTimes(1);
    expect(deps.handleCloseTabRef.current).not.toHaveBeenCalled();

    press({ key: "p", code: "KeyP", ctrlKey: true, shiftKey: true });
    expect(deps.setCommandPaletteOpen).not.toHaveBeenCalled();
    press({ key: "p", code: "KeyP", ctrlKey: true, altKey: true });
    expect(deps.setCommandPaletteOpen).toHaveBeenCalledWith(true);
  });

  it("guards IME composition and defaultPrevented events", async () => {
    const deps = await mountShortcuts();
    const composing = press({
      key: "s",
      code: "KeyS",
      ctrlKey: true,
      isComposing: true,
    });
    await flushAsync();
    expect(composing.defaultPrevented).toBe(false);
    expect(deps.flushActiveSave).not.toHaveBeenCalled();

    const keyCode229 = press({
      key: "s",
      code: "KeyS",
      ctrlKey: true,
      keyCode: 229,
    });
    await flushAsync();
    expect(keyCode229.defaultPrevented).toBe(false);
    expect(deps.flushActiveSave).not.toHaveBeenCalled();

    const pre = new KeyboardEvent("keydown", {
      key: "s",
      code: "KeyS",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    pre.preventDefault();
    window.dispatchEvent(pre);
    await flushAsync();
    expect(deps.flushActiveSave).not.toHaveBeenCalled();
  });

  it("lets F8 pass in form fields while Mod chords still fire, and typing does nothing", async () => {
    const deps = await mountShortcuts();
    const input = document.createElement("input");
    document.body.appendChild(input);
    const tagInput = document.createElement("textarea");
    document.body.appendChild(tagInput);
    const select = document.createElement("select");
    document.body.appendChild(select);

    for (const field of [input, tagInput, select]) {
      clearMocks(deps);
      const f8 = press({ key: "F8", code: "F8" }, field);
      expect(f8.defaultPrevented).toBe(false);
      expect(deps.setParagraphFocus).not.toHaveBeenCalled();

      const save = press({ key: "s", code: "KeyS", ctrlKey: true }, field);
      await flushAsync();
      expect(save.defaultPrevented).toBe(true);
      expect(deps.flushActiveSave).toHaveBeenCalledTimes(1);

      clearMocks(deps);
      const find = press({ key: "f", code: "KeyF", ctrlKey: true }, field);
      expect(find.defaultPrevented).toBe(false);
      const plain = press({ key: "a", code: "KeyA" }, field);
      expect(plain.defaultPrevented).toBe(false);
    }
  });

  it("toggles paragraph focus on F8 inside a ProseMirror editor and its descendants", async () => {
    const deps = await mountShortcuts();
    const root = document.createElement("div");
    root.className = "ProseMirror";
    root.setAttribute("contenteditable", "true");
    const paragraph = document.createElement("p");
    const nested = document.createElement("span");
    paragraph.appendChild(nested);
    root.appendChild(paragraph);
    document.body.append(root);
    for (const target of [root, paragraph, nested]) {
      clearMocks(deps);
      const event = press({ key: "F8", code: "F8" }, target);
      await flushAsync();
      expect(event.defaultPrevented, target.tagName).toBe(true);
      expect(deps.setParagraphFocus, target.tagName).toHaveBeenCalledTimes(1);
    }
    root.remove();
  });

  it("pauses all listeners while recording and resumes afterwards", async () => {
    const deps = await mountShortcuts();
    beginKeyRecording();
    try {
      const events = [
        press({ key: "s", code: "KeyS", ctrlKey: true }),
        press({ key: "p", code: "KeyP", ctrlKey: true }),
        press({ key: "f", code: "KeyF", ctrlKey: true, shiftKey: true }),
        press({ key: "ArrowLeft", code: "ArrowLeft", altKey: true }),
        press({ key: "[", code: "BracketLeft", ctrlKey: true }),
        press({ key: "f", code: "KeyF", ctrlKey: true }),
        press({ key: "F8", code: "F8" }),
      ];
      await flushAsync();
      for (const event of events) expect(event.defaultPrevented).toBe(false);
      expect(deps.flushActiveSave).not.toHaveBeenCalled();
      expect(deps.setSearchModal).not.toHaveBeenCalled();
      expect(deps.handleNavigateBack).not.toHaveBeenCalled();
      expect(deps.setParagraphFocus).not.toHaveBeenCalled();
    } finally {
      endKeyRecording();
    }
    press({ key: "s", code: "KeyS", ctrlKey: true });
    await flushAsync();
    expect(deps.flushActiveSave).toHaveBeenCalledTimes(1);
  });

  it("handles Alt-only chords: tab jumping, swallowing misses, and mapped Alt actions", async () => {
    const deps = await mountShortcuts();
    let event = press({ key: "1", code: "Digit1", altKey: true });
    expect(event.defaultPrevented).toBe(true);
    expect(deps.handleSelectPaneTab).toHaveBeenCalledWith("left", "a");

    clearMocks(deps);
    event = press({ key: "5", code: "Digit5", altKey: true });
    expect(event.defaultPrevented).toBe(false);
    event = press({ key: "q", code: "KeyQ", altKey: true });
    expect(event.defaultPrevented).toBe(false);
    expect(deps.handleSelectPaneTab).not.toHaveBeenCalled();
    unmountShortcuts();

    const mapped = await mountShortcuts(buildResolvedKeymap({ "file.save": "Alt+Q" }));
    event = press({ key: "q", code: "KeyQ", altKey: true });
    await flushAsync();
    expect(event.defaultPrevented).toBe(true);
    expect(mapped.flushActiveSave).toHaveBeenCalledTimes(1);
  });

  it("keeps the fixed Escape branch for focus/reading and respects overlays and IME", async () => {
    const deps = await mountShortcuts(DEFAULT_KEYMAP, {
      focusMode: true,
      readingMode: true,
    });
    const escape = press({ key: "Escape", code: "Escape" });
    expect(escape.defaultPrevented).toBe(true);
    expect(deps.setFocusMode).toHaveBeenCalledWith(false);
    expect(deps.setReadingMode).toHaveBeenCalledWith(false);

    clearMocks(deps);
    const overlay = document.createElement("div");
    overlay.className = "modal-backdrop";
    document.body.appendChild(overlay);
    const blocked = press({ key: "Escape", code: "Escape" });
    expect(blocked.defaultPrevented).toBe(false);
    expect(deps.setFocusMode).not.toHaveBeenCalled();
    overlay.remove();

    clearMocks(deps);
    const composing = press({ key: "Escape", code: "Escape", isComposing: true });
    expect(composing.defaultPrevented).toBe(false);
    expect(deps.setFocusMode).not.toHaveBeenCalled();
  });

  it("yields capture navigation for overlays, editable table cells and Markdown chords", async () => {
    const deps = await mountShortcuts();
    const overlay = document.createElement("div");
    overlay.className = "modal-backdrop";
    document.body.appendChild(overlay);
    let event = press({ key: "ArrowLeft", code: "ArrowLeft", altKey: true });
    expect(event.defaultPrevented).toBe(false);
    expect(deps.handleNavigateBack).not.toHaveBeenCalled();
    overlay.remove();

    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    const table = document.createElement("table");
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    tr.appendChild(td);
    table.appendChild(tr);
    editable.appendChild(table);
    document.body.appendChild(editable);
    event = press({ key: "ArrowLeft", code: "ArrowLeft", altKey: true }, td);
    expect(event.defaultPrevented).toBe(false);
    expect(deps.handleNavigateBack).not.toHaveBeenCalled();
    event = press({ key: "[", code: "BracketLeft", ctrlKey: true }, td);
    expect(event.defaultPrevented).toBe(true);
    expect(deps.handleNavigateBack).toHaveBeenCalledTimes(1);
    unmountShortcuts();

    const md = await mountShortcuts(
      buildResolvedKeymap({ "md.blockquote": "Alt+ArrowLeft" }),
    );
    const prose = document.createElement("div");
    prose.className = "ProseMirror";
    const p = document.createElement("p");
    prose.appendChild(p);
    document.body.appendChild(prose);
    event = press({ key: "ArrowLeft", code: "ArrowLeft", altKey: true }, p);
    expect(event.defaultPrevented).toBe(false);
    expect(md.handleNavigateBack).not.toHaveBeenCalled();
    event = press({ key: "ArrowLeft", code: "ArrowLeft", altKey: true });
    expect(event.defaultPrevented).toBe(true);
    expect(md.handleNavigateBack).toHaveBeenCalledTimes(1);
  });

  it("ghost-blocks old navigation chords and skips ghost blocking inside .cm-editor", async () => {
    let deps = await mountShortcuts(
      buildResolvedKeymap({ "nav.back": "Mod+Alt+B" }),
    );
    let event = press({ key: "ArrowLeft", code: "ArrowLeft", altKey: true });
    expect(event.defaultPrevented).toBe(true);
    expect(deps.handleNavigateBack).not.toHaveBeenCalled();
    event = press({ key: "b", code: "KeyB", ctrlKey: true, altKey: true });
    expect(event.defaultPrevented).toBe(true);
    expect(deps.handleNavigateBack).toHaveBeenCalledTimes(1);
    unmountShortcuts();

    deps = await mountShortcuts(buildResolvedKeymap({ "file.save": "Mod+Alt+S" }));
    const cm = document.createElement("div");
    cm.className = "cm-editor";
    const child = document.createElement("span");
    cm.appendChild(child);
    document.body.appendChild(cm);
    event = press({ key: "s", code: "KeyS", ctrlKey: true }, child);
    expect(event.defaultPrevented).toBe(false);
    expect(deps.flushActiveSave).not.toHaveBeenCalled();
    event = press({ key: "s", code: "KeyS", ctrlKey: true });
    expect(event.defaultPrevented).toBe(true);
  });

  it("lets cleared find/replace ghost chords pass in form fields, find bar, .cm-editor and Markdown-owned ProseMirror targets", async () => {
    const keymap = buildResolvedKeymap({
      "edit.find": null,
      "edit.replace": null,
    });
    const deps = await mountShortcuts(keymap);
    const input = document.createElement("input");
    const textarea = document.createElement("textarea");
    const select = document.createElement("select");
    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    Object.defineProperty(editable, "isContentEditable", {
      value: true,
      configurable: true,
    });
    document.body.append(input, textarea, select, editable);
    const chords = [
      { key: "f", code: "KeyF", ctrlKey: true },
      { key: "h", code: "KeyH", ctrlKey: true },
    ];
    for (const target of [input, textarea, select, editable]) {
      for (const init of chords) {
        const event = press(init, target);
        expect(event.defaultPrevented).toBe(false);
      }
    }
    expect(deps.setSearchModal).not.toHaveBeenCalled();
    expect(deps.flushActiveSave).not.toHaveBeenCalled();

    const findBar = document.createElement("div");
    findBar.className = "editor-find-bar";
    const findInput = document.createElement("input");
    findBar.appendChild(findInput);
    document.body.appendChild(findBar);
    for (const init of chords) {
      const event = press(init, findInput);
      expect(event.defaultPrevented).toBe(false);
    }
    findBar.remove();

    const cm = document.createElement("div");
    cm.className = "cm-editor";
    const cmChild = document.createElement("span");
    cm.appendChild(cmChild);
    document.body.appendChild(cm);
    for (const init of chords) {
      const event = press(init, cmChild);
      expect(event.defaultPrevented).toBe(false);
    }

    const nonForm = document.createElement("div");
    document.body.appendChild(nonForm);
    for (const target of [document.body, nonForm]) {
      for (const init of chords) {
        const event = press(init, target);
        expect(event.defaultPrevented).toBe(true);
      }
    }
    expect(deps.setSearchModal).not.toHaveBeenCalled();
    unmountShortcuts();

    const md = await mountShortcuts(
      buildResolvedKeymap({
        "edit.find": null,
        "edit.replace": null,
        "md.link": "Mod+F",
      }),
    );
    const prose = document.createElement("div");
    prose.className = "ProseMirror";
    const p = document.createElement("p");
    prose.appendChild(p);
    document.body.appendChild(prose);
    const owned = press(
      { key: "f", code: "KeyF", ctrlKey: true },
      p,
    );
    expect(owned.defaultPrevented).toBe(false);
    expect(md.setSearchModal).not.toHaveBeenCalled();
  });

  it("yields md.link:Mod+P to the global quick-open action outside ProseMirror", async () => {
    const deps = await mountShortcuts(
      buildResolvedKeymap({ "md.link": "Mod+P" }),
    );
    const event = press(
      { key: "p", code: "KeyP", ctrlKey: true },
      document.body,
    );
    await flushAsync();
    expect(event.defaultPrevented).toBe(true);
    expect(deps.setSearchModal).toHaveBeenCalledTimes(1);
    expect(deps.setSearchModal).toHaveBeenCalledWith("files");
    expect(deps.setCommandPaletteOpen).not.toHaveBeenCalled();
    expect(deps.flushActiveSave).not.toHaveBeenCalled();
  });

  it("dispatches only file.save for the atomic file.save/file.saveAs override pair", async () => {
    const overrides = sanitizeOverrides({
      v: 1,
      overrides: { "file.save": "Mod+Shift+S", "file.saveAs": null },
    });
    const deps = await mountShortcuts(buildResolvedKeymap(overrides));
    const event = press(
      { key: "s", code: "KeyS", ctrlKey: true, shiftKey: true },
      document.body,
    );
    await flushAsync();
    expect(event.defaultPrevented).toBe(true);
    expect(deps.flushActiveSave).toHaveBeenCalledTimes(1);
    expect(deps.saveAsSession).not.toHaveBeenCalled();
  });

  it("quits via Ctrl+Q from form fields, pauses while recording, and supports rebinding", async () => {
    let deps = await mountShortcuts();
    const input = document.createElement("input");
    document.body.appendChild(input);
    const event = press({ key: "q", code: "KeyQ", ctrlKey: true }, input);
    await flushAsync();
    expect(event.defaultPrevented).toBe(true);
    expect(bridgeMocks.quitApp).toHaveBeenCalledTimes(1);
    input.remove();

    clearMocks(deps);
    beginKeyRecording();
    try {
      const paused = press({ key: "q", code: "KeyQ", ctrlKey: true });
      await flushAsync();
      expect(paused.defaultPrevented).toBe(false);
      expect(bridgeMocks.quitApp).not.toHaveBeenCalled();
    } finally {
      endKeyRecording();
    }

    clearMocks(deps);
    press({ key: "q", code: "KeyQ", ctrlKey: true });
    await flushAsync();
    expect(bridgeMocks.quitApp).toHaveBeenCalledTimes(1);
    unmountShortcuts();

    deps = await mountShortcuts(buildResolvedKeymap({ "app.quit": "Mod+Alt+Q" }));
    bridgeMocks.quitApp.mockClear();
    const oldKey = press({ key: "q", code: "KeyQ", ctrlKey: true });
    await flushAsync();
    expect(oldKey.defaultPrevented).toBe(true);
    expect(bridgeMocks.quitApp).not.toHaveBeenCalled();

    const newKey = press({
      key: "q",
      code: "KeyQ",
      ctrlKey: true,
      altKey: true,
    });
    await flushAsync();
    expect(newKey.defaultPrevented).toBe(true);
    expect(bridgeMocks.quitApp).toHaveBeenCalledTimes(1);
  });

  it("toasts the quit failure when ipc.quitApp rejects", async () => {
    const deps = await mountShortcuts();
    bridgeMocks.quitApp.mockRejectedValueOnce(new Error("backend busy"));
    const event = press({ key: "q", code: "KeyQ", ctrlKey: true });
    await flushAsync();
    expect(event.defaultPrevented).toBe(true);
    expect(deps.showToast).toHaveBeenCalledTimes(1);
    expect(deps.showToast).toHaveBeenCalledWith("退出失败：backend busy");
  });

  it("toggles Vim mode on Mod+Alt+V", async () => {
    const deps = await mountShortcuts();
    const event = press({ key: "v", code: "KeyV", ctrlKey: true, altKey: true });
    await flushAsync();
    expect(event.defaultPrevented).toBe(true);
    expect(deps.toggleVimMode).toHaveBeenCalledTimes(1);
  });

  it("ignores Mod+Alt+V in form fields and non-editor contenteditable", async () => {
    const deps = await mountShortcuts();
    const input = document.createElement("input");
    const textarea = document.createElement("textarea");
    const select = document.createElement("select");
    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    const nested = document.createElement("span");
    editable.appendChild(nested);
    const cmContent = document.createElement("div");
    cmContent.className = "cm-content";
    cmContent.setAttribute("contenteditable", "true");
    const cmNested = document.createElement("span");
    cmContent.appendChild(cmNested);
    document.body.append(input, textarea, select, editable, cmContent);
    for (const target of [input, textarea, select, nested, cmNested]) {
      clearMocks(deps);
      const event = press(
        { key: "v", code: "KeyV", ctrlKey: true, altKey: true },
        target,
      );
      await flushAsync();
      expect(event.defaultPrevented, target.tagName).toBe(false);
      expect(deps.toggleVimMode).not.toHaveBeenCalled();
    }
    editable.remove();
    cmContent.remove();
  });

  it("toggles Vim mode on Mod+Alt+V inside a ProseMirror editor", async () => {
    const deps = await mountShortcuts();
    const root = document.createElement("div");
    root.className = "ProseMirror";
    root.setAttribute("contenteditable", "true");
    const paragraph = document.createElement("p");
    const nested = document.createElement("span");
    paragraph.appendChild(nested);
    root.appendChild(paragraph);
    document.body.append(root);
    for (const target of [root, paragraph, nested]) {
      clearMocks(deps);
      const event = press(
        { key: "v", code: "KeyV", ctrlKey: true, altKey: true },
        target,
      );
      await flushAsync();
      expect(event.defaultPrevented, target.tagName).toBe(true);
      expect(deps.toggleVimMode).toHaveBeenCalledTimes(1);
    }
    root.remove();
  });

  it("ignores Mod+Alt+V on a .cm-content root", async () => {
    const deps = await mountShortcuts();
    const cmContent = document.createElement("div");
    cmContent.className = "cm-content";
    cmContent.setAttribute("contenteditable", "true");
    document.body.append(cmContent);
    const event = press(
      { key: "v", code: "KeyV", ctrlKey: true, altKey: true },
      cmContent,
    );
    await flushAsync();
    expect(event.defaultPrevented).toBe(false);
    expect(deps.toggleVimMode).not.toHaveBeenCalled();
    cmContent.remove();
  });

  it("keeps other global shortcuts working inside form fields", async () => {
    const deps = await mountShortcuts();
    const input = document.createElement("input");
    document.body.appendChild(input);
    press({ key: "s", code: "KeyS", ctrlKey: true }, input);
    await flushAsync();
    expect(deps.flushActiveSave).toHaveBeenCalledTimes(1);
  });

});
