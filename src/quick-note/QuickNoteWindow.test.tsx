// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QuickNoteSettings } from "../ipc/commands";
import { QuickNoteWindow } from "./QuickNoteWindow";

const mocks = vi.hoisted(() => ({
  ipc: {
    getQuickNoteSettings: vi.fn(),
    getQuickNoteDraft: vi.fn(),
    saveQuickNoteDraft: vi.fn(),
    clearQuickNoteDraft: vi.fn(),
    pickQuickNoteFolder: vi.fn(),
    setQuickNoteSettings: vi.fn(),
    saveQuickNote: vi.fn(),
    showQuickNoteWindow: vi.fn(),
    hideQuickNoteWindow: vi.fn(),
    beginQuickNoteDrag: vi.fn(),
    onQuickNoteSettingsChanged: vi.fn(),
    onQuickNoteShow: vi.fn(),
  },
  showListener: null as (() => void) | null,
  settingsListener: null as ((settings: QuickNoteSettings) => void) | null,
  emitShow() {
    mocks.showListener?.();
  },
  emitSettings(next: QuickNoteSettings) {
    mocks.settingsListener?.(next);
  },
}));

vi.mock("../ipc/bridge", () => ({ ipc: mocks.ipc }));

const baseSettings: QuickNoteSettings = {
  v: 1,
  enabled: true,
  shortcut: "Mod+Alt+N",
  targetDir: "F:/Notes",
  saveMode: "newFile",
};

let container: HTMLDivElement | null = null;
let root: Root | null = null;

async function flush(): Promise<void> {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    vi.advanceTimersByTime(ms);
    await flush();
  });
}

function renderWindow() {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(createElement(QuickNoteWindow));
  });
}

async function mount(settings: QuickNoteSettings = baseSettings) {
  mocks.ipc.getQuickNoteSettings.mockResolvedValue(settings);
  mocks.ipc.getQuickNoteDraft.mockResolvedValue(null);
  renderWindow();
  await act(async () => {
    await flush();
  });
}

function titleInput(): HTMLInputElement {
  return document.querySelector<HTMLInputElement>('input[aria-label="速记标题"]')!;
}

function bodyInput(): HTMLTextAreaElement {
  return document.querySelector<HTMLTextAreaElement>('textarea[aria-label="速记正文"]')!;
}

function buttonByLabel(label: string): HTMLButtonElement {
  const element = document.querySelector<HTMLButtonElement>(
    `button[aria-label="${label}"]`,
  );
  if (!element) throw new Error(`button not found: ${label}`);
  return element;
}

function buttonByText(label: string): HTMLButtonElement {
  const found = Array.from(document.querySelectorAll("button")).find(
    (button) => button.textContent?.trim() === label,
  );
  if (!found) throw new Error(`button not found: ${label}`);
  return found;
}

function setNativeValue(
  element: HTMLInputElement | HTMLTextAreaElement,
  value: string,
) {
  const prototype =
    element instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, "value")!.set!;
  setter.call(element, value);
}

async function typeInto(
  element: HTMLInputElement | HTMLTextAreaElement,
  value: string,
) {
  await act(async () => {
    setNativeValue(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();
  });
}

interface KeyOptions {
  key: string;
  code?: string;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  repeat?: boolean;
}

async function press(options: KeyOptions): Promise<KeyboardEvent> {
  const event = new KeyboardEvent("keydown", {
    key: options.key,
    code: options.code,
    ctrlKey: options.ctrlKey ?? false,
    shiftKey: options.shiftKey ?? false,
    altKey: options.altKey ?? false,
    metaKey: options.metaKey ?? false,
    bubbles: true,
    cancelable: true,
  });
  if (options.isComposing !== undefined) {
    Object.defineProperty(event, "isComposing", {
      value: options.isComposing,
    });
  }
  if (options.keyCode !== undefined) {
    Object.defineProperty(event, "keyCode", { value: options.keyCode });
  }
  if (options.repeat !== undefined) {
    Object.defineProperty(event, "repeat", { value: options.repeat });
  }
  await act(async () => {
    window.dispatchEvent(event);
    await flush();
  });
  return event;
}

async function click(element: HTMLElement) {
  await act(async () => {
    element.click();
    await flush();
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  for (const fn of Object.values(mocks.ipc)) {
    (fn as ReturnType<typeof vi.fn>).mockReset();
  }
  mocks.ipc.saveQuickNoteDraft.mockResolvedValue(undefined);
  mocks.ipc.clearQuickNoteDraft.mockResolvedValue(undefined);
  mocks.ipc.hideQuickNoteWindow.mockResolvedValue(undefined);
  mocks.ipc.beginQuickNoteDrag.mockResolvedValue(undefined);
  mocks.ipc.getQuickNoteSettings.mockResolvedValue(baseSettings);
  mocks.ipc.getQuickNoteDraft.mockResolvedValue(null);
  mocks.showListener = null;
  mocks.settingsListener = null;
  mocks.ipc.onQuickNoteSettingsChanged.mockImplementation(
    async (listener: (settings: QuickNoteSettings) => void) => {
      mocks.settingsListener = listener;
      return () => {};
    },
  );
  mocks.ipc.onQuickNoteShow.mockImplementation(async (listener: () => void) => {
    mocks.showListener = listener;
    return () => {};
  });
});

afterEach(() => {
  if (root) {
    const current = root;
    act(() => current.unmount());
    root = null;
  }
  if (container) {
    container.remove();
    container = null;
  }
  document.body.innerHTML = "";
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("QuickNoteWindow mounting and loading", () => {
  it("prefills the saved draft without writing it back", async () => {
    mocks.ipc.getQuickNoteDraft.mockResolvedValue({
      v: 1,
      title: "草稿标题",
      body: "草稿正文",
      updatedAt: 100,
    });
    renderWindow();
    await act(async () => {
      await flush();
    });

    expect(mocks.ipc.getQuickNoteSettings).toHaveBeenCalledTimes(1);
    expect(mocks.ipc.getQuickNoteDraft).toHaveBeenCalledTimes(1);
    expect(titleInput().value).toBe("草稿标题");
    expect(bodyInput().value).toBe("草稿正文");
    expect(document.activeElement).toBe(bodyInput());
    expect(mocks.ipc.saveQuickNoteDraft).not.toHaveBeenCalled();
    expect(mocks.ipc.clearQuickNoteDraft).not.toHaveBeenCalled();
  });

  it("leaves the inputs empty without a draft", async () => {
    await mount();
    expect(titleInput().value).toBe("");
    expect(bodyInput().value).toBe("");
    expect(mocks.ipc.saveQuickNoteDraft).not.toHaveBeenCalled();
  });

  it("shows the desktop-only fallback and disables controls when loading fails", async () => {
    mocks.ipc.getQuickNoteSettings.mockRejectedValue(new Error("no ipc"));
    renderWindow();
    await act(async () => {
      await flush();
    });

    const fallback = document.querySelector('[role="alert"]');
    expect(fallback?.textContent).toBe("速记窗口仅在桌面版可用");
    expect(titleInput().disabled).toBe(true);
    expect(bodyInput().disabled).toBe(true);
    expect(buttonByLabel("更改速记保存位置").disabled).toBe(true);
    expect(buttonByLabel("隐藏速记窗口").disabled).toBe(true);

    await press({ key: "Enter", code: "Enter", ctrlKey: true });
    expect(mocks.ipc.saveQuickNote).not.toHaveBeenCalled();
    await press({ key: "Escape", code: "Escape" });
    expect(mocks.ipc.hideQuickNoteWindow).not.toHaveBeenCalled();
  });
});

describe("QuickNoteWindow guide state", () => {
  it("shows the guide, blocks saving until a folder is chosen, and focuses the picker", async () => {
    await mount({ ...baseSettings, targetDir: null });
    expect(titleInput().value).toBe("");
    const guide = document.querySelector('[role="region"]');
    expect(guide).not.toBeNull();
    expect(guide?.getAttribute("aria-label")).toBe("选择保存位置");
    expect(guide?.textContent).toContain("先选一个保存位置");
    expect(guide?.textContent).toContain("Noteva 不会在你的文件夹里写任何隐藏文件");
    const choose = buttonByText("选择文件夹…");
    expect(document.activeElement).toBe(choose);
    expect(buttonByText("取消")).toBeTruthy();
    expect(titleInput().disabled).toBe(false);
    expect(bodyInput().disabled).toBe(false);

    await typeInto(bodyInput(), "先写一点");
    await press({ key: "Enter", code: "Enter", ctrlKey: true });
    expect(mocks.ipc.saveQuickNote).not.toHaveBeenCalled();
    expect(document.querySelector('[role="status"]')?.textContent).toBe(
      "请先选择保存文件夹",
    );
    await advance(1500);
    expect(document.querySelector('[role="status"]')?.textContent).toBe(
      "保存到：未选择保存位置",
    );

    mocks.ipc.pickQuickNoteFolder.mockResolvedValue({
      path: "F:/Notes",
      name: "Notes",
      isDir: true,
    });
    mocks.ipc.setQuickNoteSettings.mockImplementation(async (next) => next);
    await click(choose);
    expect(mocks.ipc.setQuickNoteSettings).toHaveBeenCalledWith({
      ...baseSettings,
      targetDir: "F:/Notes",
    });
    expect(document.querySelector('[role="region"]')).toBeNull();
    expect(document.querySelector(".quick-note-folder-name")?.textContent).toBe(
      "Notes",
    );
    expect(document.activeElement).toBe(bodyInput());
  });

  it("keeps the guide unchanged when the folder picker is cancelled", async () => {
    await mount({ ...baseSettings, targetDir: null });
    mocks.ipc.pickQuickNoteFolder.mockResolvedValue(null);
    await click(buttonByText("选择文件夹…"));
    expect(mocks.ipc.setQuickNoteSettings).not.toHaveBeenCalled();
    expect(document.querySelector('[role="region"]')).not.toBeNull();
  });

  it("hides the window from the guide cancel button", async () => {
    await mount({ ...baseSettings, targetDir: null });
    await click(buttonByText("取消"));
    expect(mocks.ipc.clearQuickNoteDraft).toHaveBeenCalledTimes(1);
    expect(mocks.ipc.hideQuickNoteWindow).toHaveBeenCalledTimes(1);
  });
});

describe("QuickNoteWindow draft persistence", () => {
  it("debounces draft writes over 400ms and only sends the latest content", async () => {
    await mount();
    await typeInto(bodyInput(), "a");
    await advance(200);
    await typeInto(bodyInput(), "ab");
    await advance(100);
    await typeInto(bodyInput(), "abc");
    expect(mocks.ipc.saveQuickNoteDraft).not.toHaveBeenCalled();
    await advance(399);
    expect(mocks.ipc.saveQuickNoteDraft).not.toHaveBeenCalled();
    await advance(1);
    expect(mocks.ipc.saveQuickNoteDraft).toHaveBeenCalledTimes(1);
    expect(mocks.ipc.saveQuickNoteDraft).toHaveBeenCalledWith("", "abc");
  });

  it("clears the draft immediately when the content becomes empty", async () => {
    await mount();
    await typeInto(titleInput(), "标题");
    expect(mocks.ipc.saveQuickNoteDraft).not.toHaveBeenCalled();
    await typeInto(bodyInput(), "正文");
    await typeInto(bodyInput(), "   ");
    await typeInto(titleInput(), "  ");
    expect(mocks.ipc.clearQuickNoteDraft).toHaveBeenCalledTimes(1);
    await advance(500);
    expect(mocks.ipc.saveQuickNoteDraft).not.toHaveBeenCalled();
  });

  it("flushes the pending draft before saving on Ctrl+Enter", async () => {
    await mount();
    const order: string[] = [];
    mocks.ipc.saveQuickNoteDraft.mockImplementation(async () => {
      order.push("draft");
    });
    mocks.ipc.saveQuickNote.mockImplementation(async () => {
      order.push("save");
      return {
        path: "F:/Notes/2026-12-28-143205.md",
        fileName: "2026-12-28-143205.md",
        targetDir: "F:/Notes",
        mode: "newFile",
        created: true,
      };
    });
    await typeInto(titleInput(), "标题");
    await typeInto(bodyInput(), "正文");
    await press({ key: "Enter", code: "Enter", ctrlKey: true });
    expect(order).toEqual(["draft", "save"]);
    expect(mocks.ipc.saveQuickNoteDraft).toHaveBeenCalledWith("标题", "正文");
    expect(mocks.ipc.saveQuickNote).toHaveBeenCalledWith("标题", "正文");
    await advance(500);
    expect(mocks.ipc.saveQuickNoteDraft).toHaveBeenCalledTimes(1);
  });

  it("flushes the current draft immediately when hiding with Esc", async () => {
    await mount();
    await typeInto(bodyInput(), "半截草稿");
    expect(mocks.ipc.saveQuickNoteDraft).not.toHaveBeenCalled();
    await press({ key: "Escape", code: "Escape" });
    expect(mocks.ipc.saveQuickNoteDraft).toHaveBeenCalledTimes(1);
    expect(mocks.ipc.saveQuickNoteDraft).toHaveBeenCalledWith("", "半截草稿");
    expect(mocks.ipc.hideQuickNoteWindow).toHaveBeenCalledTimes(1);
    await advance(500);
    expect(mocks.ipc.saveQuickNoteDraft).toHaveBeenCalledTimes(1);
  });
});

describe("QuickNoteWindow saving", () => {
  function configureSaveSuccess() {
    mocks.ipc.saveQuickNote.mockResolvedValue({
      path: "F:/Notes/2026-12-28-143205.md",
      fileName: "2026-12-28-143205.md",
      targetDir: "F:/Notes",
      mode: "newFile",
      created: true,
    });
  }

  it("saves with Ctrl+Enter, clears the inputs and hides", async () => {
    configureSaveSuccess();
    await mount();
    await typeInto(titleInput(), "测试 一");
    await typeInto(bodyInput(), "第一行\n- 列表项");
    await press({ key: "Enter", code: "Enter", ctrlKey: true });

    expect(mocks.ipc.saveQuickNote).toHaveBeenCalledTimes(1);
    expect(mocks.ipc.saveQuickNote).toHaveBeenCalledWith(
      "测试 一",
      "第一行\n- 列表项",
    );
    expect(titleInput().value).toBe("");
    expect(bodyInput().value).toBe("");
    expect(mocks.ipc.hideQuickNoteWindow).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".quick-note-status")?.getAttribute("aria-busy")).toBe(
      "false",
    );
  });

  it("treats NumpadEnter as Mod+Enter", async () => {
    configureSaveSuccess();
    await mount();
    await typeInto(bodyInput(), "小键盘");
    await press({ key: "Enter", code: "NumpadEnter", ctrlKey: true });
    expect(mocks.ipc.saveQuickNote).toHaveBeenCalledTimes(1);
    expect(mocks.ipc.saveQuickNote).toHaveBeenCalledWith("", "小键盘");
    expect(mocks.ipc.hideQuickNoteWindow).toHaveBeenCalledTimes(1);
  });

  it("shows a hint instead of saving empty content", async () => {
    await mount();
    await typeInto(titleInput(), "   ");
    await typeInto(bodyInput(), "\n\t");
    await press({ key: "Enter", code: "Enter", ctrlKey: true });
    expect(mocks.ipc.saveQuickNote).not.toHaveBeenCalled();
    expect(document.querySelector('[role="status"]')?.textContent).toBe(
      "没有可保存的内容",
    );
    await advance(1500);
    expect(document.querySelector('[role="status"]')?.textContent).toBe(
      "保存到：F:/Notes · 新建速记文件",
    );
  });

  it("keeps the input and shows an alert when saving fails", async () => {
    mocks.ipc.saveQuickNote.mockRejectedValue({
      code: "QUICK_NOTE_PERMISSION_DENIED",
      message: "没有写入权限，请检查文件夹权限",
    });
    await mount();
    await typeInto(titleInput(), "标题");
    await typeInto(bodyInput(), "正文");
    await press({ key: "Enter", code: "Enter", ctrlKey: true });

    expect(mocks.ipc.hideQuickNoteWindow).not.toHaveBeenCalled();
    const alert = document.querySelector('[role="alert"]');
    expect(alert?.textContent).toBe("没有写入权限，请检查文件夹权限");
    expect(titleInput().value).toBe("标题");
    expect(bodyInput().value).toBe("正文");
    expect(document.activeElement).toBe(bodyInput());
    expect(document.querySelector(".quick-note-status")?.getAttribute("aria-busy")).toBe(
      "false",
    );
    expect(document.querySelector('[role="status"]')?.textContent).toBe(
      "保存到：F:/Notes · 新建速记文件",
    );
    // Draft flushed before the save attempt remains available for retry.
    expect(mocks.ipc.saveQuickNoteDraft).toHaveBeenCalledWith("标题", "正文");
    // The content did not change during the failed save, so no extra draft
    // write is needed.
    expect(mocks.ipc.saveQuickNoteDraft).toHaveBeenCalledTimes(1);

    // A later successful attempt clears the error bar.
    configureSaveSuccess();
    await press({ key: "Enter", code: "Enter", ctrlKey: true });
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(mocks.ipc.hideQuickNoteWindow).toHaveBeenCalledTimes(1);
  });

  it("persists new input typed during a failed save, keeping the window and input", async () => {
    const pending = deferred<{
      path: string;
      fileName: string;
      targetDir: string;
      mode: "newFile";
      created: boolean;
    }>();
    mocks.ipc.saveQuickNote.mockReturnValue(pending.promise);
    await mount();
    await typeInto(titleInput(), "原标题");
    await typeInto(bodyInput(), "第一条");
    await press({ key: "Enter", code: "Enter", ctrlKey: true });
    expect(mocks.ipc.saveQuickNote).toHaveBeenCalledWith("原标题", "第一条");
    expect(mocks.ipc.saveQuickNoteDraft).toHaveBeenCalledTimes(1);
    expect(mocks.ipc.saveQuickNoteDraft).toHaveBeenLastCalledWith(
      "原标题",
      "第一条",
    );

    await typeInto(bodyInput(), "第二条");
    expect(mocks.ipc.saveQuickNoteDraft).toHaveBeenCalledTimes(1);

    await act(async () => {
      pending.reject({
        code: "QUICK_NOTE_PERMISSION_DENIED",
        message: "没有写入权限，请检查文件夹权限",
      });
      await flush();
    });
    expect(mocks.ipc.saveQuickNoteDraft).toHaveBeenCalledTimes(2);
    expect(mocks.ipc.saveQuickNoteDraft).toHaveBeenLastCalledWith(
      "原标题",
      "第二条",
    );
    expect(titleInput().value).toBe("原标题");
    expect(bodyInput().value).toBe("第二条");
    expect(mocks.ipc.hideQuickNoteWindow).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(
      "没有写入权限，请检查文件夹权限",
    );
    expect(document.querySelector(".quick-note-status")?.getAttribute("aria-busy")).toBe(
      "false",
    );
  });

  it("ignores IME composition for Esc and Ctrl+Enter", async () => {
    await mount();
    await typeInto(bodyInput(), "中文");
    await press({ key: "Escape", code: "Escape", isComposing: true });
    await press({ key: "Escape", code: "Escape", keyCode: 229 });
    await press({
      key: "Enter",
      code: "Enter",
      ctrlKey: true,
      isComposing: true,
    });
    await press({ key: "Enter", code: "Enter", ctrlKey: true, keyCode: 229 });
    expect(mocks.ipc.saveQuickNote).not.toHaveBeenCalled();
    expect(mocks.ipc.hideQuickNoteWindow).not.toHaveBeenCalled();
  });

  it("ignores Esc and repeat saves while a save is pending", async () => {
    const pending = deferred<{
      path: string;
      fileName: string;
      targetDir: string;
      mode: "newFile";
      created: boolean;
    }>();
    mocks.ipc.saveQuickNote.mockReturnValue(pending.promise);
    await mount();
    await typeInto(bodyInput(), "第一条");
    await press({ key: "Enter", code: "Enter", ctrlKey: true });
    expect(mocks.ipc.saveQuickNote).toHaveBeenCalledTimes(1);
    const status = document.querySelector(".quick-note-status")!;
    expect(status.getAttribute("aria-busy")).toBe("true");
    expect(document.querySelector('[role="status"]')?.textContent).toBe("保存中…");

    await press({ key: "Escape", code: "Escape" });
    await press({ key: "Enter", code: "Enter", ctrlKey: true });
    expect(mocks.ipc.hideQuickNoteWindow).not.toHaveBeenCalled();
    expect(mocks.ipc.saveQuickNote).toHaveBeenCalledTimes(1);

    await act(async () => {
      pending.resolve({
        path: "F:/Notes/2026-12-28-143205.md",
        fileName: "2026-12-28-143205.md",
        targetDir: "F:/Notes",
        mode: "newFile",
        created: true,
      });
      await flush();
    });
    expect(mocks.ipc.hideQuickNoteWindow).toHaveBeenCalledTimes(1);
  });

  it("keeps new input typed during save, does not hide, and writes the new draft", async () => {
    const pending = deferred<{
      path: string;
      fileName: string;
      targetDir: string;
      mode: "newFile";
      created: boolean;
    }>();
    mocks.ipc.saveQuickNote.mockReturnValue(pending.promise);
    await mount();
    await typeInto(bodyInput(), "第一条");
    await press({ key: "Enter", code: "Enter", ctrlKey: true });
    expect(mocks.ipc.saveQuickNote).toHaveBeenCalledWith("", "第一条");

    await typeInto(bodyInput(), "第二条");
    expect(mocks.ipc.saveQuickNoteDraft).toHaveBeenCalledTimes(1);

    await act(async () => {
      pending.resolve({
        path: "F:/Notes/2026-12-28-143205.md",
        fileName: "2026-12-28-143205.md",
        targetDir: "F:/Notes",
        mode: "newFile",
        created: true,
      });
      await flush();
    });
    expect(mocks.ipc.hideQuickNoteWindow).not.toHaveBeenCalled();
    expect(mocks.ipc.saveQuickNote).toHaveBeenCalledTimes(1);
    expect(bodyInput().value).toBe("第二条");
    expect(mocks.ipc.saveQuickNoteDraft).toHaveBeenLastCalledWith("", "第二条");
    expect(mocks.ipc.clearQuickNoteDraft).not.toHaveBeenCalled();
    expect(document.querySelector(".quick-note-status")?.getAttribute("aria-busy")).toBe(
      "false",
    );
  });
});

describe("QuickNoteWindow focus, header and events", () => {
  it("focuses the body on app:quick-note-show in edit mode", async () => {
    await mount();
    titleInput().focus();
    expect(document.activeElement).toBe(titleInput());
    await act(async () => {
      mocks.emitShow();
      await flush();
    });
    expect(document.activeElement).toBe(bodyInput());

    // Local IPC mocked in this test file has no stateful listener registry;
    // the listener was captured by the hoisted helper below.
  });

  it("focuses the folder picker on app:quick-note-show in guide mode", async () => {
    await mount({ ...baseSettings, targetDir: null });
    titleInput().focus();
    await act(async () => {
      mocks.emitShow();
      await flush();
    });
    expect(document.activeElement).toBe(buttonByText("选择文件夹…"));
  });

  it("updates settings and refocuses the body when settings change", async () => {
    await mount();
    titleInput().focus();
    const next = { ...baseSettings, targetDir: "F:/Notes/速记" };
    await act(async () => {
      mocks.emitSettings(next);
      await flush();
    });
    expect(document.querySelector(".quick-note-folder-name")?.textContent).toBe(
      "速记",
    );
    expect(document.querySelector(".quick-note-folder-name")?.getAttribute("title")).toBe(
      "F:/Notes/速记",
    );
    expect(document.activeElement).toBe(bodyInput());
  });

  it("hides from the close button and changes location from the header", async () => {
    await mount({
      ...baseSettings,
      targetDir: "F:/Work/Old",
      saveMode: "append",
    });
    const folderName = document.querySelector(".quick-note-folder-name");
    expect(folderName?.textContent).toBe("Old");
    expect(folderName?.getAttribute("title")).toBe("F:/Work/Old");
    expect(document.querySelector('[role="status"]')?.textContent).toBe(
      "保存到：F:/Work/Old · 追加到当日日志",
    );

    mocks.ipc.pickQuickNoteFolder.mockResolvedValue({
      path: "F:/Notes/新位置",
      name: "新位置",
      isDir: true,
    });
    mocks.ipc.setQuickNoteSettings.mockImplementation(async (next) => next);
    await click(buttonByLabel("更改速记保存位置"));
    expect(mocks.ipc.setQuickNoteSettings).toHaveBeenCalledWith({
      ...baseSettings,
      targetDir: "F:/Notes/新位置",
      saveMode: "append",
    });
    expect(document.querySelector(".quick-note-folder-name")?.textContent).toBe(
      "新位置",
    );

    await click(buttonByLabel("隐藏速记窗口"));
    expect(mocks.ipc.hideQuickNoteWindow).toHaveBeenCalledTimes(1);
  });

  it("starts dragging on header mousedown outside buttons and ignores rejections", async () => {
    mocks.ipc.beginQuickNoteDrag.mockRejectedValue(new Error("preview"));
    await mount();
    const header = document.querySelector(".quick-note-header")!;
    await act(async () => {
      header.dispatchEvent(
        new MouseEvent("mousedown", { bubbles: true, button: 0 }),
      );
      await flush();
    });
    expect(mocks.ipc.beginQuickNoteDrag).toHaveBeenCalledTimes(1);

    await act(async () => {
      buttonByLabel("隐藏速记窗口").dispatchEvent(
        new MouseEvent("mousedown", { bubbles: true, button: 0 }),
      );
      await flush();
    });
    expect(mocks.ipc.beginQuickNoteDrag).toHaveBeenCalledTimes(1);
  });

  it("renders no rich-text editor or source editor DOM", async () => {
    await mount();
    expect(document.querySelector(".ProseMirror")).toBeNull();
    expect(document.querySelector(".cm-editor")).toBeNull();
    expect(document.querySelector(".tiptap")).toBeNull();
    expect(container?.textContent).not.toContain("ProseMirror");
  });
});
