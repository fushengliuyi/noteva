// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isKeyRecording,
  resetKeyRecordingForTests,
} from "../core/keyRecording";
import type {
  QuickNoteRuntimeStatus,
  QuickNoteSaved,
  QuickNoteSettings,
} from "../ipc/commands";
import { QuickNoteSettingsModal } from "./QuickNoteSettingsModal";

const mocks = vi.hoisted(() => ({
  ipc: {
    isDesktopRuntime: true,
    getQuickNoteSettings: vi.fn(),
    setQuickNoteSettings: vi.fn(),
    getQuickNoteRuntimeStatus: vi.fn(),
    pickQuickNoteFolder: vi.fn(),
    useOpenFolderQuickNotes: vi.fn(),
    saveQuickNote: vi.fn(),
    getQuickNoteDraft: vi.fn(),
    saveQuickNoteDraft: vi.fn(),
    clearQuickNoteDraft: vi.fn(),
    showQuickNoteWindow: vi.fn(),
    hideQuickNoteWindow: vi.fn(),
    beginQuickNoteDrag: vi.fn(),
    onQuickNoteSettingsChanged: vi.fn(),
    onQuickNoteRuntimeStatusChanged: vi.fn(),
    onQuickNoteSaved: vi.fn(),
    onQuickNoteShow: vi.fn(),
  },
  settingsListener: null as ((settings: QuickNoteSettings) => void) | null,
  statusListener: null as ((status: QuickNoteRuntimeStatus) => void) | null,
  savedListener: null as ((saved: QuickNoteSaved) => void) | null,
}));

vi.mock("../ipc/bridge", () => ({ ipc: mocks.ipc }));

const baseSettings: QuickNoteSettings = {
  v: 1,
  enabled: false,
  shortcut: "Mod+Alt+N",
  targetDir: "F:/Notes",
  saveMode: "newFile",
};

let container: HTMLDivElement | null = null;
let root: Root | null = null;

async function flush(): Promise<void> {
  for (let i = 0; i < 14; i += 1) await Promise.resolve();
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    vi.advanceTimersByTime(ms);
    await flush();
  });
}

function dialog(): HTMLElement {
  const element = document.querySelector('[role="dialog"]');
  if (!(element instanceof HTMLElement)) throw new Error("dialog not mounted");
  return element;
}

function buttonByText(scope: ParentNode, label: string): HTMLButtonElement {
  const found = Array.from(scope.querySelectorAll("button")).find(
    (button) => button.textContent?.trim() === label,
  );
  if (!found) throw new Error(`button not found: ${label}`);
  return found;
}

function kbd(): HTMLElement {
  return document.querySelector<HTMLElement>(".quick-note-kbd")!;
}

function switchButton(): HTMLButtonElement {
  return document.querySelector<HTMLButtonElement>('[role="switch"]')!;
}

function radios(): HTMLButtonElement[] {
  return Array.from(
    document.querySelectorAll<HTMLButtonElement>('[role="radio"]'),
  );
}

function shortcutControls(): HTMLElement {
  const row = document.querySelector(".quick-note-settings-shortcut-row");
  if (!(row instanceof HTMLElement)) throw new Error("shortcut row missing");
  return row;
}

function targetSection(): HTMLElement {
  const target = document.querySelector(".quick-note-settings-target");
  if (!(target instanceof HTMLElement)) throw new Error("target missing");
  return target;
}

interface MountOptions {
  settings?: QuickNoteSettings;
  settingsPromise?: Promise<QuickNoteSettings>;
  runtime?: QuickNoteRuntimeStatus;
  openFolderPath?: string | null;
  openFolderName?: string | null;
  returnFocusRef?: { current: HTMLElement | null };
  onClose?: () => void;
}

async function mount(options: MountOptions = {}) {
  if (options.settingsPromise) {
    mocks.ipc.getQuickNoteSettings.mockReturnValue(options.settingsPromise);
  } else {
    mocks.ipc.getQuickNoteSettings.mockResolvedValue(
      options.settings ?? baseSettings,
    );
  }
  mocks.ipc.getQuickNoteRuntimeStatus.mockResolvedValue(
    options.runtime ?? { hotkeyActive: false, lastError: null },
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const onClose = options.onClose ?? vi.fn();
  await act(async () => {
    root!.render(
      createElement(QuickNoteSettingsModal, {
        onClose,
        openFolderPath: options.openFolderPath ?? null,
        openFolderName: options.openFolderName ?? null,
        returnFocusRef: options.returnFocusRef,
      }),
    );
    await flush();
  });
  return onClose;
}

async function click(element: HTMLElement) {
  await act(async () => {
    element.click();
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

async function startRecording() {
  await click(buttonByText(shortcutControls(), "修改"));
  expect(isKeyRecording()).toBe(true);
  expect(buttonByText(shortcutControls(), "请按下新的组合键…（Esc 取消）")).toBeTruthy();
}

beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  resetKeyRecordingForTests();
  for (const value of Object.values(mocks.ipc)) {
    if (typeof value === "function" && "mockReset" in value) {
      (value as ReturnType<typeof vi.fn>).mockReset();
    }
  }
  mocks.ipc.isDesktopRuntime = true;
  mocks.settingsListener = null;
  mocks.statusListener = null;
  mocks.savedListener = null;
  mocks.ipc.getQuickNoteSettings.mockResolvedValue(baseSettings);
  mocks.ipc.getQuickNoteRuntimeStatus.mockResolvedValue({
    hotkeyActive: false,
    lastError: null,
  });
  mocks.ipc.setQuickNoteSettings.mockImplementation(async (next) => next);
  mocks.ipc.pickQuickNoteFolder.mockResolvedValue(null);
  mocks.ipc.showQuickNoteWindow.mockResolvedValue(undefined);
  mocks.ipc.onQuickNoteSettingsChanged.mockImplementation(
    async (listener: (settings: QuickNoteSettings) => void) => {
      mocks.settingsListener = listener;
      return () => {};
    },
  );
  mocks.ipc.onQuickNoteRuntimeStatusChanged.mockImplementation(
    async (listener: (status: QuickNoteRuntimeStatus) => void) => {
      mocks.statusListener = listener;
      return () => {};
    },
  );
  mocks.ipc.onQuickNoteSaved.mockImplementation(
    async (listener: (saved: QuickNoteSaved) => void) => {
      mocks.savedListener = listener;
      return () => {};
    },
  );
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
  resetKeyRecordingForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("QuickNoteSettingsModal rendering", () => {
  it("renders every field, explanatory text and accessible dialog attributes", async () => {
    await mount({ openFolderPath: "F:/Notes/MyFolder", openFolderName: "MyFolder" });
    const card = dialog();
    expect(card.getAttribute("aria-modal")).toBe("true");
    expect(card.getAttribute("aria-labelledby")).toBe("quick-note-settings-title");
    expect(card.getAttribute("tabindex")).toBe("-1");
    const heading = document.getElementById("quick-note-settings-title");
    expect(heading?.tagName).toBe("H3");
    expect(heading?.textContent).toBe("速记设置");
    expect(card.textContent).toContain("启用全局快捷键");
    expect(card.textContent).toContain("全局快捷键");
    expect(card.textContent).toContain("目标文件夹");
    expect(card.textContent).toContain("保存方式");
    expect(card.textContent).toContain(
      "全局快捷键只在启用时注册，默认关闭；可随时关闭或改键。",
    );
    expect(card.textContent).toContain(
      "目标文件夹只保存你选定的 Markdown 文件，Noteva 不会在其中写入任何隐藏文件。",
    );
    expect(card.textContent).toContain(
      "保存使用原子写；失败会保留你的输入并显示原因。",
    );
    expect(card.textContent).not.toContain("仅在桌面版可用，浏览器预览");

    const toggle = switchButton();
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(toggle.getAttribute("aria-label")).toBe("启用全局快捷键");
    expect(toggle.disabled).toBe(false);
    expect(kbd().textContent).toBe("Ctrl+Alt+N");
    expect(buttonByText(shortcutControls(), "修改")).toBeTruthy();
    expect(buttonByText(shortcutControls(), "清除")).toBeTruthy();
    expect(buttonByText(shortcutControls(), "恢复默认")).toBeTruthy();

    expect(targetSection().textContent).toContain("F:/Notes");
    expect(buttonByText(targetSection(), "更改…")).toBeTruthy();
    expect(buttonByText(targetSection(), "清除")).toBeTruthy();
    expect(
      buttonByText(targetSection(), "使用当前文件夹的「速记」子目录"),
    ).toBeTruthy();

    const group = document.querySelector('[role="radiogroup"]');
    expect(group?.getAttribute("aria-label")).toBe("保存方式");
    const modeButtons = radios();
    expect(modeButtons).toHaveLength(2);
    expect(modeButtons[0].getAttribute("aria-checked")).toBe("true");
    expect(modeButtons[1].getAttribute("aria-checked")).toBe("false");
    expect(modeButtons[0].textContent).toContain("新建速记文件（推荐）");
    expect(modeButtons[0].textContent).toContain(
      "每次保存生成一个新文件：YYYY-MM-DD-HHmmss.md，首行是标题",
    );
    expect(modeButtons[1].textContent).toContain("追加到当日日志");
    expect(modeButtons[1].textContent).toContain(
      "追加到当天的 YYYY-MM-DD.md 末尾，带时间小标题",
    );
    expect(modeButtons[0].tabIndex).toBe(0);
    expect(modeButtons[1].tabIndex).toBe(-1);

    expect(buttonByText(card, "打开速记窗口")).toBeTruthy();
    expect(buttonByText(card, "完成")).toBeTruthy();
  });

  it("focuses the dialog card on mount and restores focus to the returnFocusRef", async () => {
    const opener = document.createElement("button");
    opener.textContent = "opener";
    document.body.appendChild(opener);

    await mount({ returnFocusRef: { current: opener } });
    await advance(0);
    expect(document.activeElement).toBe(dialog());

    await act(async () => {
      root!.unmount();
      await flush();
    });
    root = null;
    expect(document.activeElement).toBe(opener);
  });
});

describe("QuickNoteSettingsModal enable switch", () => {
  it("enables the shortcut and submits the full settings object", async () => {
    await mount();
    await click(switchButton());
    expect(mocks.ipc.setQuickNoteSettings).toHaveBeenCalledTimes(1);
    expect(mocks.ipc.setQuickNoteSettings).toHaveBeenCalledWith({
      ...baseSettings,
      enabled: true,
    });
    expect(switchButton().getAttribute("aria-checked")).toBe("true");
  });

  it("rolls back to off and shows an inline alert when enabling fails", async () => {
    await mount();
    mocks.ipc.setQuickNoteSettings.mockRejectedValueOnce({
      code: "QUICK_NOTE_SHORTCUT_TAKEN",
      message: "该快捷键已被其他应用占用，请换一个组合键",
    });
    await click(switchButton());
    expect(switchButton().getAttribute("aria-checked")).toBe("false");
    const alert = dialog().querySelector('[role="alert"]');
    expect(alert?.textContent).toBe("该快捷键已被其他应用占用，请换一个组合键");
    expect(alert?.className).toContain("quick-note-settings-error");
  });

  it("disables the switch and asks for a shortcut when shortcut is null", async () => {
    await mount({ settings: { ...baseSettings, shortcut: null } });
    expect(kbd().textContent).toBe("未设置");
    expect(dialog().textContent).toContain("请先录制快捷键");
    const toggle = switchButton();
    expect(toggle.disabled).toBe(true);
    expect(toggle.getAttribute("aria-disabled")).toBe("true");
    expect(toggle.getAttribute("aria-checked")).toBe("false");
  });
});

describe("QuickNoteSettingsModal shortcut recording", () => {
  it("auto-confirms a valid candidate after 600ms", async () => {
    await mount();
    await startRecording();
    // Ctrl+Shift+K is already bound to md.codeBlock in the default keymap, so
    // use another free Ctrl+Shift chord for the happy path.
    await press({ key: "U", code: "KeyU", ctrlKey: true, shiftKey: true });
    expect(kbd().textContent).toBe("Ctrl+Shift+U");
    const live = document.querySelector(".quick-note-settings-recorder-live");
    expect(live?.textContent).toContain("已识别 Ctrl+Shift+U，按 Enter 确认");
    expect(live?.getAttribute("aria-live")).toBe("polite");

    await advance(599);
    expect(mocks.ipc.setQuickNoteSettings).not.toHaveBeenCalled();
    await advance(1);
    expect(mocks.ipc.setQuickNoteSettings).toHaveBeenCalledTimes(1);
    expect(mocks.ipc.setQuickNoteSettings).toHaveBeenCalledWith({
      ...baseSettings,
      shortcut: "Mod+Shift+U",
    });
    expect(isKeyRecording()).toBe(false);
    expect(kbd().textContent).toBe("Ctrl+Shift+U");
  });

  it("rejects Ctrl+Shift+K because it conflicts with the existing code-block action", async () => {
    await mount();
    await startRecording();
    await press({ key: "K", code: "KeyK", ctrlKey: true, shiftKey: true });
    const alert = document.querySelector(
      ".quick-note-settings-recorder-live [role=\"alert\"]",
    );
    expect(alert?.textContent).toContain("该快捷键已被「切换代码块」使用");
    expect(isKeyRecording()).toBe(true);
    await advance(1000);
    expect(mocks.ipc.setQuickNoteSettings).not.toHaveBeenCalled();
  });

  it("confirms immediately with Enter while keeping enabled unchanged", async () => {
    await mount({ settings: { ...baseSettings, enabled: true } });
    await startRecording();
    await press({ key: "k", code: "KeyK", ctrlKey: true, altKey: true });
    expect(mocks.ipc.setQuickNoteSettings).not.toHaveBeenCalled();
    await press({ key: "Enter", code: "Enter" });
    expect(mocks.ipc.setQuickNoteSettings).toHaveBeenCalledWith({
      ...baseSettings,
      enabled: true,
      shortcut: "Mod+Alt+K",
    });
    expect(isKeyRecording()).toBe(false);
    await advance(700);
    expect(mocks.ipc.setQuickNoteSettings).toHaveBeenCalledTimes(1);
  });

  it("cancels recording with Escape without closing the panel", async () => {
    const onClose = await mount();
    await startRecording();
    await press({ key: "Escape", code: "Escape" });
    expect(isKeyRecording()).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
    expect(dialog().isConnected).toBe(true);
    expect(buttonByText(shortcutControls(), "修改")).toBeTruthy();
    expect(mocks.ipc.setQuickNoteSettings).not.toHaveBeenCalled();
  });

  it("shows an action-conflict error for Mod+S and stays in recording without confirming", async () => {
    await mount();
    await startRecording();
    await press({ key: "s", code: "KeyS", ctrlKey: true });
    const live = document.querySelector(".quick-note-settings-recorder-live");
    const alert = live?.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("该快捷键已被「保存」使用");
    expect(alert?.textContent).toContain("请先修改或清除那个动作");
    expect(kbd().textContent).toBe("Ctrl+Alt+N");
    expect(isKeyRecording()).toBe(true);
    await advance(1000);
    expect(mocks.ipc.setQuickNoteSettings).not.toHaveBeenCalled();
  });

  it("shows static validation errors such as system-reserved chords", async () => {
    await mount();
    await startRecording();
    await press({ key: "F4", code: "F4", altKey: true });
    const alert = document.querySelector(
      ".quick-note-settings-recorder-live [role=\"alert\"]",
    );
    expect(alert?.textContent).toBe("「Alt+F4」是系统保留快捷键，不能占用");
    expect(isKeyRecording()).toBe(true);
  });

  it("ignores bare modifiers, modifier-only keys, repeat events and IME composition", async () => {
    await mount();
    await startRecording();
    await press({ key: "Control", code: "ControlLeft", ctrlKey: true });
    await press({ key: "Shift", code: "ShiftLeft", shiftKey: true });
    await press({ key: "K", code: "KeyK", ctrlKey: true, repeat: true });
    await press({
      key: "K",
      code: "KeyK",
      ctrlKey: true,
      shiftKey: true,
      isComposing: true,
    });
    await press({
      key: "K",
      code: "KeyK",
      ctrlKey: true,
      shiftKey: true,
      keyCode: 229,
    });
    expect(kbd().textContent).toBe("Ctrl+Alt+N");
    expect(
      document.querySelector(".quick-note-settings-recorder-live")?.querySelector(
        '[role="alert"]',
      ),
    ).toBeNull();
    await advance(700);
    expect(mocks.ipc.setQuickNoteSettings).not.toHaveBeenCalled();
    expect(isKeyRecording()).toBe(true);
  });

  it("releases the recording lock when the panel closes or unmounts mid-recording", async () => {
    const onClose = await mount();
    await startRecording();
    await click(buttonByText(dialog(), "完成"));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(isKeyRecording()).toBe(false);

    await act(async () => {
      root!.unmount();
      await flush();
    });
    root = null;

    await mount();
    await startRecording();
    expect(isKeyRecording()).toBe(true);
    await act(async () => {
      root!.unmount();
      await flush();
    });
    root = null;
    expect(isKeyRecording()).toBe(false);
  });

  it("cancels recording on window blur", async () => {
    await mount();
    await startRecording();
    await act(async () => {
      window.dispatchEvent(new Event("blur"));
      await flush();
    });
    expect(isKeyRecording()).toBe(false);
    expect(mocks.ipc.setQuickNoteSettings).not.toHaveBeenCalled();
  });
});

describe("QuickNoteSettingsModal shortcut actions", () => {
  it("clears the shortcut and disables enabling until one is recorded", async () => {
    await mount({ settings: { ...baseSettings, enabled: true } });
    await click(buttonByText(shortcutControls(), "清除"));
    expect(mocks.ipc.setQuickNoteSettings).toHaveBeenCalledWith({
      ...baseSettings,
      enabled: false,
      shortcut: null,
    });
    expect(kbd().textContent).toBe("未设置");
    expect(switchButton().disabled).toBe(true);
    expect(dialog().textContent).toContain("请先录制快捷键");
  });

  it("restores the default shortcut while enabled", async () => {
    await mount({
      settings: { ...baseSettings, enabled: true, shortcut: "Mod+Alt+K" },
    });
    await click(buttonByText(shortcutControls(), "恢复默认"));
    expect(mocks.ipc.setQuickNoteSettings).toHaveBeenCalledWith({
      ...baseSettings,
      enabled: true,
      shortcut: "Mod+Alt+N",
    });
    expect(kbd().textContent).toBe("Ctrl+Alt+N");
    expect(switchButton().getAttribute("aria-checked")).toBe("true");
  });

  it("rolls back and shows an error when restoring the default fails while enabled", async () => {
    await mount({
      settings: { ...baseSettings, enabled: true, shortcut: "Mod+Alt+K" },
    });
    mocks.ipc.setQuickNoteSettings.mockRejectedValueOnce({
      code: "QUICK_NOTE_SHORTCUT_TAKEN",
      message: "该快捷键已被其他应用占用，请换一个组合键",
    });
    await click(buttonByText(shortcutControls(), "恢复默认"));
    expect(kbd().textContent).toBe("Ctrl+Alt+K");
    expect(switchButton().getAttribute("aria-checked")).toBe("true");
    expect(dialog().querySelector('[role="alert"]')?.textContent).toBe(
      "该快捷键已被其他应用占用，请换一个组合键",
    );
  });
});

describe("QuickNoteSettingsModal target folder and save mode", () => {
  it("picks, clears and keeps the target folder across cancel/failure paths", async () => {
    await mount({ settings: { ...baseSettings, targetDir: null } });
    expect(targetSection().textContent).toContain("未选择");
    expect(buttonByText(targetSection(), "选择文件夹…")).toBeTruthy();

    mocks.ipc.pickQuickNoteFolder.mockResolvedValueOnce(null);
    await click(buttonByText(targetSection(), "选择文件夹…"));
    expect(mocks.ipc.setQuickNoteSettings).not.toHaveBeenCalled();
    expect(targetSection().textContent).toContain("未选择");

    mocks.ipc.pickQuickNoteFolder.mockResolvedValueOnce({
      path: "F:/New",
      name: "New",
      isDir: true,
    });
    await click(buttonByText(targetSection(), "选择文件夹…"));
    expect(mocks.ipc.setQuickNoteSettings).toHaveBeenCalledWith({
      ...baseSettings,
      targetDir: "F:/New",
    });
    expect(targetSection().textContent).toContain("F:/New");
    expect(buttonByText(targetSection(), "更改…")).toBeTruthy();

    await click(buttonByText(targetSection(), "清除"));
    expect(mocks.ipc.setQuickNoteSettings).toHaveBeenLastCalledWith({
      ...baseSettings,
      targetDir: null,
    });
    expect(targetSection().textContent).toContain("未选择");
    expect(buttonByText(targetSection(), "选择文件夹…")).toBeTruthy();
  });

  it("uses the open-folder 速记 subfolder only after confirmation", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await mount({
      openFolderPath: "F:/Notes/MyFolder",
      openFolderName: "MyFolder",
    });
    mocks.ipc.useOpenFolderQuickNotes.mockResolvedValue({
      path: "F:/Notes/MyFolder/速记",
      name: "速记",
      isDir: true,
    });
    const subfolderButton = buttonByText(
      targetSection(),
      "使用当前文件夹的「速记」子目录",
    );
    await click(subfolderButton);
    expect(confirm).toHaveBeenCalledWith(
      "使用「速记」子目录\n\n在「MyFolder」下使用「速记」文件夹保存速记？若文件夹不存在将创建。",
    );
    expect(mocks.ipc.useOpenFolderQuickNotes).not.toHaveBeenCalled();
    expect(mocks.ipc.setQuickNoteSettings).not.toHaveBeenCalled();

    confirm.mockReturnValue(true);
    await click(subfolderButton);
    expect(mocks.ipc.useOpenFolderQuickNotes).toHaveBeenCalledWith(
      "F:/Notes/MyFolder",
    );
    expect(mocks.ipc.setQuickNoteSettings).toHaveBeenCalledWith({
      ...baseSettings,
      targetDir: "F:/Notes/MyFolder/速记",
    });
    expect(targetSection().textContent).toContain("F:/Notes/MyFolder/速记");
  });

  it("falls back to the folder basename in the subfolder confirm when no name is given", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await mount({ openFolderPath: "F:/Notes/MyFolder", openFolderName: null });
    await click(
      buttonByText(targetSection(), "使用当前文件夹的「速记」子目录"),
    );
    expect(confirm.mock.calls[0][0]).toContain("「MyFolder」下使用「速记」");
  });

  it("selects the append mode immediately and supports arrow-key roving", async () => {
    await mount();
    const append = radios()[1];
    await click(append);
    expect(mocks.ipc.setQuickNoteSettings).toHaveBeenCalledWith({
      ...baseSettings,
      saveMode: "append",
    });
    expect(radios()[1].getAttribute("aria-checked")).toBe("true");
    expect(radios()[0].getAttribute("aria-checked")).toBe("false");

    const currentAppend = radios()[1];
    currentAppend.focus();
    await act(async () => {
      currentAppend.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "ArrowLeft",
          bubbles: true,
          cancelable: true,
        }),
      );
      await flush();
    });
    expect(mocks.ipc.setQuickNoteSettings).toHaveBeenLastCalledWith({
      ...baseSettings,
      saveMode: "newFile",
    });
    expect(radios()[0].getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(radios()[0]);
    expect(radios()[0].tabIndex).toBe(0);
    expect(radios()[1].tabIndex).toBe(-1);
  });
});

describe("QuickNoteSettingsModal runtime status and actions", () => {
  it("shows active, pending with error, and plain pending states and retries enable", async () => {
    await mount({
      settings: { ...baseSettings, enabled: true },
      runtime: { hotkeyActive: false, lastError: "热键被占用" },
    });
    const runtime = document.querySelector(".quick-note-settings-runtime");
    expect(runtime?.getAttribute("aria-live")).toBe("polite");
    expect(runtime?.textContent).toContain("未生效：热键被占用");
    expect(
      runtime?.querySelector(".quick-note-settings-runtime-error"),
    ).not.toBeNull();
    const retry = buttonByText(runtime as HTMLElement, "重试启用");
    await click(retry);
    expect(mocks.ipc.setQuickNoteSettings).toHaveBeenCalledWith({
      ...baseSettings,
      enabled: true,
    });

    await act(async () => {
      mocks.statusListener?.({ hotkeyActive: true, lastError: null });
      await flush();
    });
    expect(runtime?.textContent).toBe("全局快捷键已生效");
    expect(
      Array.from((runtime as HTMLElement).querySelectorAll("button")).some(
        (button) => button.textContent?.trim() === "重试启用",
      ),
    ).toBe(false);

    await act(async () => {
      mocks.statusListener?.({ hotkeyActive: false, lastError: null });
      await flush();
    });
    expect(runtime?.textContent).toContain("未生效");
    expect(
      runtime?.querySelector(".quick-note-settings-runtime-pending"),
    ).not.toBeNull();
  });

  it("opens the quick-note window from the footer button", async () => {
    await mount();
    await click(buttonByText(dialog(), "打开速记窗口"));
    expect(mocks.ipc.showQuickNoteWindow).toHaveBeenCalledTimes(1);
    expect(mocks.ipc.setQuickNoteSettings).not.toHaveBeenCalled();
  });

  it("closes through 完成, Escape and backdrop without extra settings writes", async () => {
    let onClose = await mount();
    await click(buttonByText(dialog(), "完成"));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mocks.ipc.setQuickNoteSettings).not.toHaveBeenCalled();
    await act(async () => {
      root!.unmount();
      await flush();
    });
    root = null;

    onClose = await mount();
    await press({ key: "Escape", code: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    await act(async () => {
      root!.unmount();
      await flush();
    });
    root = null;

    onClose = await mount();
    const backdrop = document.querySelector<HTMLElement>(".modal-backdrop")!;
    await click(backdrop);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mocks.ipc.setQuickNoteSettings).not.toHaveBeenCalled();
  });

  it("ignores IME Escape and does not close when clicking inside the card", async () => {
    const onClose = await mount();
    await press({ key: "Escape", code: "Escape", isComposing: true });
    await press({ key: "Escape", code: "Escape", keyCode: 229 });
    expect(onClose).not.toHaveBeenCalled();
    await click(dialog());
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("QuickNoteSettingsModal ready gating", () => {
  it("keeps setting controls disabled until the controller is ready", async () => {
    let resolveSettings!: (settings: QuickNoteSettings) => void;
    const pendingSettings = new Promise<QuickNoteSettings>((resolve) => {
      resolveSettings = resolve;
    });
    await mount({
      settingsPromise: pendingSettings,
      openFolderPath: "F:/Notes/MyFolder",
      openFolderName: "MyFolder",
    });

    const initialControls = [
      switchButton(),
      buttonByText(shortcutControls(), "修改"),
      buttonByText(shortcutControls(), "清除"),
      buttonByText(shortcutControls(), "恢复默认"),
      buttonByText(targetSection(), "选择文件夹…"),
      buttonByText(targetSection(), "使用当前文件夹的「速记」子目录"),
      ...radios(),
      buttonByText(dialog(), "打开速记窗口"),
    ];
    for (const control of initialControls) {
      expect(control.disabled).toBe(true);
      expect(control.getAttribute("aria-disabled")).toBe("true");
    }
    expect(buttonByText(dialog(), "完成").disabled).toBe(false);

    await click(switchButton());
    await click(buttonByText(targetSection(), "使用当前文件夹的「速记」子目录"));
    await click(buttonByText(dialog(), "打开速记窗口"));
    expect(mocks.ipc.setQuickNoteSettings).not.toHaveBeenCalled();
    expect(mocks.ipc.useOpenFolderQuickNotes).not.toHaveBeenCalled();
    expect(mocks.ipc.showQuickNoteWindow).not.toHaveBeenCalled();

    await act(async () => {
      resolveSettings(baseSettings);
      await flush();
    });

    const readyControls = [
      switchButton(),
      buttonByText(shortcutControls(), "修改"),
      buttonByText(shortcutControls(), "清除"),
      buttonByText(shortcutControls(), "恢复默认"),
      buttonByText(targetSection(), "更改…"),
      buttonByText(targetSection(), "清除"),
      buttonByText(targetSection(), "使用当前文件夹的「速记」子目录"),
      ...radios(),
      buttonByText(dialog(), "打开速记窗口"),
    ];
    for (const control of readyControls) {
      expect(control.disabled).toBe(false);
      expect(control.getAttribute("aria-disabled")).toBe("false");
    }
    await click(switchButton());
    expect(mocks.ipc.setQuickNoteSettings).toHaveBeenCalledTimes(1);
    expect(mocks.ipc.setQuickNoteSettings).toHaveBeenCalledWith({
      ...baseSettings,
      enabled: true,
    });
  });
});

describe("QuickNoteSettingsModal browser preview", () => {
  it("shows the preview banner and disables all setting controls", async () => {
    mocks.ipc.isDesktopRuntime = false;
    await mount({ openFolderPath: "F:/Notes/MyFolder" });
    const banner = dialog().querySelector('[role="note"]');
    expect(banner?.textContent).toBe(
      "全局快捷键与速记窗口仅在桌面版可用，浏览器预览中的修改不会生效",
    );

    const settingControls = [
      switchButton(),
      buttonByText(shortcutControls(), "修改"),
      buttonByText(shortcutControls(), "清除"),
      buttonByText(shortcutControls(), "恢复默认"),
      buttonByText(targetSection(), "更改…"),
      buttonByText(targetSection(), "清除"),
      buttonByText(targetSection(), "使用当前文件夹的「速记」子目录"),
      ...radios(),
      buttonByText(dialog(), "打开速记窗口"),
    ];
    for (const control of settingControls) {
      expect(control.disabled).toBe(true);
      expect(control.getAttribute("aria-disabled")).toBe("true");
    }
    expect(buttonByText(dialog(), "完成").disabled).toBe(false);

    await click(switchButton());
    await click(buttonByText(dialog(), "打开速记窗口"));
    expect(mocks.ipc.setQuickNoteSettings).not.toHaveBeenCalled();
    expect(mocks.ipc.showQuickNoteWindow).not.toHaveBeenCalled();
  });
});
