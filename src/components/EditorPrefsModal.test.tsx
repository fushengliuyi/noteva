// @vitest-environment jsdom
import { act, createElement, type RefObject } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { EditorPrefsModal } from "./EditorPrefsModal";
import {
  DEFAULT_EDITOR_PREFS,
  type EditorPrefs,
} from "../core/editorPrefs";
import { EditorPrefsStore } from "../core/editorPrefsStore";

beforeAll(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root) {
    const current = root;
    act(() => current.unmount());
    root = null;
  }
  container?.remove();
  container = null;
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

function makeStore(
  initial: Partial<EditorPrefs> = {},
  setPrefsImpl?: (prefs: EditorPrefs) => Promise<EditorPrefs>,
) {
  const initialPrefs: EditorPrefs = { ...DEFAULT_EDITOR_PREFS, ...initial };
  const setPrefs = vi.fn(
    setPrefsImpl ?? (async (prefs: EditorPrefs) => prefs),
  );
  const store = new EditorPrefsStore({
    initialPrefs,
    io: {
      getPrefs: vi.fn(async () => initialPrefs),
      setPrefs,
    },
    onChange: vi.fn(),
  });
  return { store, setPrefs };
}

function mount(props: {
  store: EditorPrefsStore;
  onClose?: () => void;
  returnFocusRef?: RefObject<HTMLElement | null>;
  onOpened?: () => void;
}) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      createElement(EditorPrefsModal, {
        store: props.store,
        onClose: props.onClose ?? (() => {}),
        ...(props.returnFocusRef ? { returnFocusRef: props.returnFocusRef } : {}),
        ...(props.onOpened ? { onOpened: props.onOpened } : {}),
      }),
    );
  });
}

function switchFor(label: string): HTMLButtonElement {
  const button = Array.from(
    document.querySelectorAll<HTMLButtonElement>('[role="switch"]'),
  ).find((candidate) => candidate.getAttribute("aria-label") === label);
  if (!button) throw new Error(`switch not found: ${label}`);
  return button;
}

function segmentFor(label: string): HTMLButtonElement {
  const button = Array.from(
    document.querySelectorAll<HTMLButtonElement>(".editor-prefs-segment"),
  ).find((candidate) => candidate.textContent === label);
  if (!button) throw new Error(`segment not found: ${label}`);
  return button;
}

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("EditorPrefsModal", () => {
  it("renders all eight preferences with exact labels and scope note", () => {
    const { store } = makeStore();
    mount({ store });

    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute("aria-modal")).toBe("true");
    expect(dialog?.getAttribute("aria-labelledby")).toBe("editor-prefs-title");
    expect(document.getElementById("editor-prefs-title")?.textContent).toBe(
      "编辑偏好",
    );
    expect(dialog?.parentElement?.parentElement).toBe(document.body);

    const switches = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="switch"]'),
    );
    expect(switches.map((button) => button.getAttribute("aria-label"))).toEqual([
      "拼写检查",
      "行内算式求值",
      "自动配对括号与引号",
      "Vim 模式",
      "显示行号",
      "自动换行",
      "平滑光标",
    ]);
    expect(switches.every((button) => button.getAttribute("aria-checked") === "false")).toBe(
      true,
    );

    expect(document.body.textContent).toContain(
      "用系统拼写检查在正文标出疑似错误（代码与行内代码不检查）",
    );
    expect(document.body.textContent).toContain(
      "在段落末尾输入「算式=」时自动补上结果，例如 3.14*2.5+144^0.5=",
    );
    expect(document.body.textContent).toContain(
      "输入 ( [ { \" ' 自动补全右半边；有选中文字时包裹选区",
    );
    expect(document.body.textContent).toContain(
      "正文编辑使用 Vim 按键：Normal / Insert / Visual，移动、操作符、文本对象、计数与 . 重复；默认关闭，关闭时键位与现状一致",
    );
    expect(document.body.textContent).toContain(
      "方向键、点击与输入时光标平滑移动；系统开启「减弱动态效果」时自动停用",
    );
    expect(document.body.textContent).toContain(
      "以下偏好作用于正文编辑模式（源码视图不受影响）",
    );

    const radios = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="radio"]'),
    );
    expect(radios.map((radio) => radio.textContent)).toEqual([
      "2 空格",
      "4 空格",
      "Tab",
    ]);
    expect(radios.map((radio) => radio.getAttribute("aria-checked"))).toEqual([
      "true",
      "false",
      "false",
    ]);

    const reset = Array.from(
      document.querySelectorAll<HTMLButtonElement>("button"),
    ).find((button) => button.textContent === "全部恢复默认");
    expect(reset?.disabled).toBe(true);
  });

  it("updates switches optimistically through the store", async () => {
    const { store, setPrefs } = makeStore();
    mount({ store });
    const spellcheck = switchFor("拼写检查");
    await act(async () => {
      spellcheck.click();
      await flush();
    });
    expect(spellcheck.getAttribute("aria-checked")).toBe("true");
    expect(store.getSnapshot().spellcheck).toBe(true);
    expect(setPrefs).toHaveBeenCalledWith(
      expect.objectContaining({ spellcheck: true }),
    );

    const smooth = switchFor("平滑光标");
    await act(async () => {
      smooth.click();
      await flush();
    });
    expect(smooth.getAttribute("aria-checked")).toBe("true");
    expect(setPrefs).toHaveBeenLastCalledWith(
      expect.objectContaining({ spellcheck: true, smoothCaret: true }),
    );
  });

  it("places the keyboard group between prose and code block with the Vim switch", () => {
    const { store } = makeStore();
    mount({ store });
    const titles = Array.from(
      document.querySelectorAll(".editor-prefs-section-title"),
    ).map((el) => el.textContent);
    expect(titles).toEqual(["正文", "键盘", "代码块", "光标"]);
    const keyboard = document.querySelector(
      '.editor-prefs-section[aria-label="键盘"]',
    );
    expect(keyboard?.textContent).toContain("Vim 模式");
    expect(keyboard?.querySelector('[role="switch"][aria-label="Vim 模式"]')).not.toBeNull();
  });

  it("toggles vimMode optimistically through the store", async () => {
    const { store, setPrefs } = makeStore({ vimMode: true });
    mount({ store });
    const vim = switchFor("Vim 模式");
    expect(vim.getAttribute("aria-checked")).toBe("true");
    await act(async () => {
      vim.click();
      await flush();
    });
    expect(vim.getAttribute("aria-checked")).toBe("false");
    expect(store.getSnapshot().vimMode).toBe(false);
    expect(setPrefs).toHaveBeenLastCalledWith(
      expect.objectContaining({ vimMode: false }),
    );
    await act(async () => {
      vim.click();
      await flush();
    });
    expect(store.getSnapshot().vimMode).toBe(true);
  });

  it("updates code block toggles and the indent radio group", async () => {
    const { store, setPrefs } = makeStore();
    mount({ store });

    await act(async () => {
      switchFor("显示行号").click();
      await flush();
    });
    expect(switchFor("显示行号").getAttribute("aria-checked")).toBe("true");
    expect(store.getSnapshot().codeBlockLineNumbers).toBe(true);

    await act(async () => {
      switchFor("自动换行").click();
      await flush();
    });
    expect(store.getSnapshot().codeBlockWrap).toBe(true);

    await act(async () => {
      segmentFor("4 空格").click();
      await flush();
    });
    expect(segmentFor("2 空格").getAttribute("aria-checked")).toBe("false");
    expect(segmentFor("4 空格").getAttribute("aria-checked")).toBe("true");
    expect(store.getSnapshot().codeBlockIndent).toBe("4");

    await act(async () => {
      segmentFor("Tab").click();
      await flush();
    });
    expect(segmentFor("Tab").getAttribute("aria-checked")).toBe("true");
    expect(store.getSnapshot().codeBlockIndent).toBe("tab");
    expect(setPrefs).toHaveBeenLastCalledWith(
      expect.objectContaining({
        codeBlockLineNumbers: true,
        codeBlockWrap: true,
        codeBlockIndent: "tab",
      }),
    );
  });

  it("enables and executes reset-all-defaults without confirmation", async () => {
    const { store, setPrefs } = makeStore({
      spellcheck: true,
      codeBlockIndent: "4",
      smoothCaret: true,
      vimMode: true,
    });
    mount({ store });
    const reset = Array.from(
      document.querySelectorAll<HTMLButtonElement>("button"),
    ).find((button) => button.textContent === "全部恢复默认")!;
    expect(reset.disabled).toBe(false);

    await act(async () => {
      reset.click();
      await flush();
    });
    expect(store.getSnapshot()).toEqual(DEFAULT_EDITOR_PREFS);
    expect(switchFor("拼写检查").getAttribute("aria-checked")).toBe("false");
    expect(switchFor("平滑光标").getAttribute("aria-checked")).toBe("false");
    expect(switchFor("Vim 模式").getAttribute("aria-checked")).toBe("false");
    expect(segmentFor("2 空格").getAttribute("aria-checked")).toBe("true");
    expect(reset.disabled).toBe(true);
    expect(setPrefs).toHaveBeenLastCalledWith(DEFAULT_EDITOR_PREFS);
  });

  it("rolls the UI back when persistence fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { store } = makeStore({}, async () => {
      throw new Error("disk full");
    });
    mount({ store });
    const autoPair = switchFor("自动配对括号与引号");
    await act(async () => {
      autoPair.click();
      await flush();
      await flush();
    });
    expect(autoPair.getAttribute("aria-checked")).toBe("false");
    expect(store.getSnapshot().autoPair).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      "[editor-prefs] 保存编辑偏好失败：",
      "disk full",
    );
  });

  it("reflects external store changes while open", async () => {
    const { store } = makeStore();
    mount({ store });
    await act(async () => {
      void store.update({ inlineEval: true });
      await flush();
    });
    expect(switchFor("行内算式求值").getAttribute("aria-checked")).toBe("true");
  });

  it("closes on Escape, backdrop click and the close buttons", () => {
    const onClose = vi.fn();
    const { store } = makeStore();
    mount({ store, onClose });

    const escape = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      window.dispatchEvent(escape);
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    const card = document.querySelector<HTMLElement>(".editor-prefs-modal")!;
    act(() => {
      card.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    act(() => {
      document
        .querySelector<HTMLElement>(".modal-backdrop")!
        .dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(2);

    const headerClose = document.querySelector<HTMLButtonElement>(
      '.editor-prefs-header button[aria-label="关闭"]',
    )!;
    act(() => {
      headerClose.click();
    });
    expect(onClose).toHaveBeenCalledTimes(3);

    const footerClose = Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        ".editor-prefs-footer button",
      ),
    ).find((button) => button.textContent === "关闭")!;
    act(() => {
      footerClose.click();
    });
    expect(onClose).toHaveBeenCalledTimes(4);
  });

  it("traps Tab focus inside the dialog card", async () => {
    const { store } = makeStore();
    mount({ store });
    const card = document.querySelector<HTMLDivElement>(".editor-prefs-modal")!;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    expect(document.activeElement).toBe(card);

    const focusables = Array.from(
      card.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    );
    const first = focusables[0];
    const last = focusables[focusables.length - 1];

    last.focus();
    const forward = new KeyboardEvent("keydown", {
      key: "Tab",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      window.dispatchEvent(forward);
    });
    expect(forward.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(first);

    first.focus();
    const backward = new KeyboardEvent("keydown", {
      key: "Tab",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      window.dispatchEvent(backward);
    });
    expect(backward.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(last);
  });

  it("focuses the card on open, calls onOpened and restores focus on close", async () => {
    const opener = document.createElement("button");
    document.body.appendChild(opener);
    opener.focus();
    const onOpened = vi.fn();
    const { store } = makeStore();
    mount({ store, onOpened });
    expect(onOpened).toHaveBeenCalledTimes(1);
    const card = document.querySelector<HTMLDivElement>(".editor-prefs-modal")!;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    expect(document.activeElement).toBe(card);

    act(() => root?.unmount());
    root = null;
    expect(document.activeElement).toBe(opener);
  });

  it("falls back to returnFocusRef when the opener is gone", () => {
    const fallback = document.createElement("button");
    document.body.appendChild(fallback);
    const ref = { current: fallback } as RefObject<HTMLElement | null>;
    const { store } = makeStore();
    mount({ store, returnFocusRef: ref });
    act(() => root?.unmount());
    root = null;
    expect(document.activeElement).toBe(fallback);
  });
});
