// @vitest-environment jsdom
import { act, createElement, type MutableRefObject } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildResolvedKeymap,
  type ResolvedKeymap,
} from "../../core/keybindings";
import {
  beginKeyRecording,
  endKeyRecording,
  resetKeyRecordingForTests,
} from "../../core/keyRecording";
import type { EditorInstance } from "./helpers";
import { useFindReplace, type FindReplaceApi } from "./useFindReplace";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let api: FindReplaceApi | null = null;

const flush = async () => {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
};

function mountDualSplit() {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const leftRef: MutableRefObject<EditorInstance | null> = { current: null };
  const rightRef: MutableRefObject<EditorInstance | null> = { current: null };
  let leftApi: FindReplaceApi | null = null;
  let rightApi: FindReplaceApi | null = null;
  function Harness() {
    leftApi = useFindReplace(leftRef, false);
    rightApi = useFindReplace(rightRef, false);
    return null;
  }
  act(() => {
    root!.render(createElement(Harness));
  });
  const leftPm = document.createElement("div");
  leftPm.className = "ProseMirror";
  const leftChild = document.createElement("span");
  leftPm.appendChild(leftChild);
  const rightPm = document.createElement("div");
  rightPm.className = "ProseMirror";
  const rightChild = document.createElement("span");
  rightPm.appendChild(rightChild);
  document.body.append(leftPm, rightPm);
  const leftFocus = { current: false };
  const rightFocus = { current: false };
  const fakeEditor = (
    pm: HTMLElement,
    focused: { current: boolean },
  ): EditorInstance => {
    const selection = { from: 1, to: 1, empty: true };
    const tr = { setMeta: () => tr };
    const state = {
      selection,
      tr,
      doc: { textBetween: () => "", descendants: () => {} },
    };
    const view = {
      dom: pm,
      hasFocus: () => focused.current,
      state,
      dispatch: () => {},
    };
    return {
      state,
      view,
      commands: { focus: () => {} },
    } as unknown as EditorInstance;
  };
  leftRef.current = fakeEditor(leftPm, leftFocus);
  rightRef.current = fakeEditor(rightPm, rightFocus);
  return {
    left: () => {
      if (!leftApi) throw new Error("left hook not mounted");
      return leftApi;
    },
    right: () => {
      if (!rightApi) throw new Error("right hook not mounted");
      return rightApi;
    },
    leftFocus,
    rightFocus,
    leftChild,
    rightChild,
  };
}

function mount(keymap?: ResolvedKeymap) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const editorRef: MutableRefObject<EditorInstance | null> = { current: null };
  const keybindingsRef: MutableRefObject<ResolvedKeymap> | undefined = keymap
    ? { current: keymap }
    : undefined;
  function Harness() {
    api = useFindReplace(editorRef, false, keybindingsRef);
    return null;
  }
  act(() => {
    root!.render(createElement(Harness));
  });
  return {
    api: () => {
      if (!api) throw new Error("hook not mounted");
      return api;
    },
    keybindingsRef,
  };
}

async function unmount() {
  if (root) {
    const current = root;
    await act(async () => {
      current.unmount();
      await flush();
    });
    root = null;
  }
  container?.remove();
  container = null;
  api = null;
}

async function closeFind(getApi: () => FindReplaceApi) {
  await act(async () => {
    getApi().closeFind();
    await flush();
  });
}

async function dispatchKey(
  target: EventTarget,
  init: KeyboardEventInit & { keyCode?: number },
): Promise<KeyboardEvent> {
  const { keyCode, ...rest } = init;
  const event = new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    ...rest,
  });
  if (keyCode !== undefined) {
    Object.defineProperty(event, "keyCode", { value: keyCode, configurable: true });
  }
  await act(async () => {
    target.dispatchEvent(event);
    await flush();
  });
  return event;
}

afterEach(async () => {
  resetKeyRecordingForTests();
  await unmount();
  document.body.innerHTML = "";
});

describe("useFindReplace window capture shortcuts", () => {
  it("opens and replaces with default chords without a desktop-runtime guard", async () => {
    const { api: getApi } = mount();
    const body = document.body;

    let event = await dispatchKey(body, {
      key: "f",
      code: "KeyF",
      ctrlKey: true,
    });
    expect(event.defaultPrevented).toBe(true);
    expect(getApi().findOpen).toBe(true);
    expect(getApi().findReplaceOpen).toBe(false);

    await closeFind(getApi);
    expect(getApi().findOpen).toBe(false);

    event = await dispatchKey(body, {
      key: "h",
      code: "KeyH",
      ctrlKey: true,
    });
    expect(event.defaultPrevented).toBe(true);
    expect(getApi().findOpen).toBe(true);
    expect(getApi().findReplaceOpen).toBe(true);
  });

  it("follows custom find/replace overrides and ignores the old chords", async () => {
    const keymap = buildResolvedKeymap({
      "edit.find": "Mod+Alt+F",
      "edit.replace": "Mod+Alt+H",
    });
    const { api: getApi } = mount(keymap);
    const body = document.body;

    let event = await dispatchKey(body, {
      key: "f",
      code: "KeyF",
      ctrlKey: true,
    });
    expect(event.defaultPrevented).toBe(false);
    expect(getApi().findOpen).toBe(false);

    event = await dispatchKey(body, {
      key: "f",
      code: "KeyF",
      ctrlKey: true,
      altKey: true,
    });
    expect(event.defaultPrevented).toBe(true);
    expect(getApi().findOpen).toBe(true);
    expect(getApi().findReplaceOpen).toBe(false);

    await closeFind(getApi);
    event = await dispatchKey(body, {
      key: "h",
      code: "KeyH",
      ctrlKey: true,
      altKey: true,
    });
    expect(event.defaultPrevented).toBe(true);
    expect(getApi().findReplaceOpen).toBe(true);
  });

  it("lets CodeMirror and Markdown-owned chords handle their own keys", async () => {
    const { api: getApi } = mount();
    const cm = document.createElement("div");
    cm.className = "cm-editor";
    const cmInner = document.createElement("div");
    cm.appendChild(cmInner);
    document.body.appendChild(cm);
    let event = await dispatchKey(cmInner, {
      key: "f",
      code: "KeyF",
      ctrlKey: true,
    });
    expect(event.defaultPrevented).toBe(false);
    expect(getApi().findOpen).toBe(false);

    const pm = document.createElement("div");
    pm.className = "ProseMirror";
    document.body.appendChild(pm);
    event = await dispatchKey(pm, {
      key: "f",
      code: "KeyF",
      ctrlKey: true,
    });
    expect(event.defaultPrevented).toBe(true);
    expect(getApi().findOpen).toBe(true);

    await closeFind(getApi);

    // Real TipTap surfaces are contenteditable; that must not short-circuit
    // the find shortcut (only foreign contenteditable fields are skipped).
    const realPm = document.createElement("div");
    realPm.className = "ProseMirror noteva-prose";
    realPm.setAttribute("contenteditable", "true");
    Object.defineProperty(realPm, "isContentEditable", {
      value: true,
      configurable: true,
    });
    document.body.appendChild(realPm);
    event = await dispatchKey(realPm, {
      key: "f",
      code: "KeyF",
      ctrlKey: true,
    });
    expect(event.defaultPrevented).toBe(true);
    expect(getApi().findOpen).toBe(true);

    await closeFind(getApi);
    await unmount();

    const collision = buildResolvedKeymap({ "md.link": "Mod+F" });
    const { api: getCollisionApi } = mount(collision);
    const pm2 = document.createElement("div");
    pm2.className = "ProseMirror";
    document.body.appendChild(pm2);
    event = await dispatchKey(pm2, {
      key: "f",
      code: "KeyF",
      ctrlKey: true,
    });
    expect(event.defaultPrevented).toBe(false);
    expect(getCollisionApi().findOpen).toBe(false);

    // Outside the editor surface the global action still wins.
    event = await dispatchKey(document.body, {
      key: "f",
      code: "KeyF",
      ctrlKey: true,
    });
    expect(event.defaultPrevented).toBe(true);
    expect(getCollisionApi().findOpen).toBe(true);
  });

  it("skips form controls outside the find bar but allows its own input", async () => {
    const { api: getApi } = mount();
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

    for (const target of [input, textarea, select, editable]) {
      const event = await dispatchKey(target, {
        key: "f",
        code: "KeyF",
        ctrlKey: true,
      });
      expect(event.defaultPrevented).toBe(false);
    }
    expect(getApi().findOpen).toBe(false);

    const findBar = document.createElement("div");
    findBar.className = "editor-find-bar";
    const findInput = document.createElement("input");
    findBar.appendChild(findInput);
    document.body.appendChild(findBar);
    const event = await dispatchKey(findInput, {
      key: "h",
      code: "KeyH",
      ctrlKey: true,
    });
    expect(event.defaultPrevented).toBe(true);
    expect(getApi().findOpen).toBe(true);
    expect(getApi().findReplaceOpen).toBe(true);
  });

  it("pauses while recording and ignores IME composition, repeats and unrelated chords", async () => {
    const { api: getApi } = mount();
    const body = document.body;

    beginKeyRecording();
    let event = await dispatchKey(body, {
      key: "f",
      code: "KeyF",
      ctrlKey: true,
    });
    expect(event.defaultPrevented).toBe(false);
    expect(getApi().findOpen).toBe(false);
    endKeyRecording();

    event = await dispatchKey(body, {
      key: "f",
      code: "KeyF",
      ctrlKey: true,
    });
    expect(event.defaultPrevented).toBe(true);
    expect(getApi().findOpen).toBe(true);
    await closeFind(getApi);

    for (const init of [
      { key: "f", code: "KeyF", ctrlKey: true, isComposing: true },
      { key: "f", code: "KeyF", ctrlKey: true, keyCode: 229 },
      { key: "s", code: "KeyS", ctrlKey: true },
      { key: "f", code: "KeyF" },
    ]) {
      event = await dispatchKey(body, init);
      expect(event.defaultPrevented).toBe(false);
    }
    expect(getApi().findOpen).toBe(false);
  });

  it("opens the find bar only for the focused split pane without fan-out", async () => {
    const split = mountDualSplit();

    // Right pane focused and event originates inside its ProseMirror.
    split.rightFocus.current = true;
    let event = await dispatchKey(split.rightChild, {
      key: "f",
      code: "KeyF",
      ctrlKey: true,
    });
    expect(event.defaultPrevented).toBe(true);
    expect(split.right().findOpen).toBe(true);
    expect(split.left().findOpen).toBe(false);
    await closeFind(split.right);
    expect(split.right().findOpen).toBe(false);

    // Reverse: left pane focused.
    split.rightFocus.current = false;
    split.leftFocus.current = true;
    event = await dispatchKey(split.leftChild, {
      key: "f",
      code: "KeyF",
      ctrlKey: true,
    });
    expect(event.defaultPrevented).toBe(true);
    expect(split.left().findOpen).toBe(true);
    expect(split.right().findOpen).toBe(false);
    await closeFind(split.left);
    expect(split.left().findOpen).toBe(false);

    // Surface outside any ProseMirror (body/tab bar): only the focused pane.
    split.leftFocus.current = false;
    split.rightFocus.current = true;
    event = await dispatchKey(document.body, {
      key: "f",
      code: "KeyF",
      ctrlKey: true,
    });
    expect(event.defaultPrevented).toBe(true);
    expect(split.right().findOpen).toBe(true);
    expect(split.left().findOpen).toBe(false);
    await closeFind(split.right);
  });
});
