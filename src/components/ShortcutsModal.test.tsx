// @vitest-environment jsdom
import {
  act,
  createElement,
  useMemo,
  useRef,
  useState,
} from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyOverride,
  buildResolvedKeymap,
  classifyStatic,
  findConflict,
  fixedBindingLabel,
  getAction,
  restoreAction,
  type Chord,
  type ResolvedKeymap,
} from "../core/keybindings";
import {
  isKeyRecording,
  resetKeyRecordingForTests,
} from "../core/keyRecording";
import { confirmAction } from "./ConfirmDialog";
import { ShortcutsModal, type ShortcutsModalProps } from "./ShortcutsModal";

vi.mock("./ConfirmDialog", () => ({ confirmAction: vi.fn() }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

type ResetActionResult =
  | { ok: true }
  | { ok: false; reason: "restore-conflict"; conflictWith: string };

interface HarnessOptions {
  overrides?: Record<string, Chord | null>;
  resetActionResult?: ResetActionResult;
  setChordResult?: boolean;
  saving?: boolean;
  deferSetChord?: boolean;
  deferClearConflictAndSet?: boolean;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

const flush = async () => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

function mountModal(options: HarnessOptions = {}) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const onClose = vi.fn();
  const setChordGate = options.deferSetChord ? createDeferred<boolean>() : null;
  const conflictGate = options.deferClearConflictAndSet
    ? createDeferred<boolean>()
    : null;
  const spies = {
    setChord: vi.fn(async (_id: string, _chord: Chord) => true),
    clear: vi.fn(async (_id: string) => true),
    clearConflictAndSet: vi.fn(
      async (_id: string, _chord: Chord, _otherId: string) => true,
    ),
    resetAction: vi.fn(async (_id: string): Promise<ResetActionResult> =>
      options.resetActionResult ?? { ok: true },
    ),
    resetAll: vi.fn(async () => true),
  };
  const stateRef: {
    overrides: Record<string, Chord | null>;
    keymap: ResolvedKeymap;
  } = {
    overrides: options.overrides ?? {},
    keymap: buildResolvedKeymap(options.overrides ?? {}),
  };

  function Harness() {
    const [overrides, setOverrides] = useState<Record<string, Chord | null>>(
      options.overrides ?? {},
    );
    const overridesRef = useRef(overrides);
    overridesRef.current = overrides;
    const keymap = useMemo(() => buildResolvedKeymap(overrides), [overrides]);
    stateRef.overrides = overrides;
    stateRef.keymap = keymap;

    spies.setChord.mockImplementation(async (id, chord) => {
      if (setChordGate) {
        const ok = await setChordGate.promise;
        if (!ok) return false;
      }
      if (options.setChordResult === false) return false;
      setOverrides(applyOverride(overridesRef.current, id, chord));
      return true;
    });
    spies.clear.mockImplementation(async (id) => {
      setOverrides(applyOverride(overridesRef.current, id, null));
      return true;
    });
    spies.clearConflictAndSet.mockImplementation(async (id, chord, otherId) => {
      if (conflictGate) {
        const ok = await conflictGate.promise;
        if (!ok) return false;
      }
      const cleared = applyOverride(overridesRef.current, otherId, null);
      setOverrides(applyOverride(cleared, id, chord));
      return true;
    });
    spies.resetAction.mockImplementation(async (id) => {
      const result = options.resetActionResult ?? { ok: true };
      if (result.ok) {
        setOverrides(restoreAction(overridesRef.current, id));
      }
      return result;
    });
    spies.resetAll.mockImplementation(async () => {
      setOverrides({});
      return true;
    });

    const keybindings: ShortcutsModalProps["keybindings"] = {
      keymap,
      saving: options.saving ?? false,
      setChord: spies.setChord,
      clear: spies.clear,
      clearConflictAndSet: spies.clearConflictAndSet,
      resetAction: spies.resetAction,
      resetAll: spies.resetAll,
    };
    return createElement(ShortcutsModal, { onClose, keybindings });
  }

  act(() => {
    root!.render(createElement(Harness));
  });

  return {
    spies,
    onClose,
    stateRef,
    gates: {
      setChord: setChordGate,
      clearConflictAndSet: conflictGate,
    },
    container: container!,
  };
}

async function unmountModal() {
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
}

beforeEach(() => {
  vi.mocked(confirmAction).mockReset();
  resetKeyRecordingForTests();
});

afterEach(async () => {
  vi.useRealTimers();
  await unmountModal();
  document.body.innerHTML = "";
  resetKeyRecordingForTests();
});

function modal(): HTMLElement {
  const el = document.querySelector<HTMLElement>(".shortcuts-modal");
  if (!el) throw new Error("shortcuts modal missing");
  return el;
}

function row(actionId: string): HTMLElement {
  const el = document.querySelector<HTMLElement>(
    `.shortcut-row[data-action-id="${actionId}"]`,
  );
  if (!el) throw new Error(`row missing: ${actionId}`);
  return el;
}

function searchInput(): HTMLInputElement {
  const input = document.querySelector<HTMLInputElement>(
    'input[aria-label="搜索快捷键"]',
  );
  if (!input) throw new Error("search input missing");
  return input;
}

function buttonByText(
  scope: ParentNode,
  text: string,
): HTMLButtonElement {
  const button = Array.from(
    scope.querySelectorAll<HTMLButtonElement>("button"),
  ).find((candidate) => candidate.textContent?.trim() === text);
  if (!button) throw new Error(`button missing: ${text}`);
  return button;
}

async function clickAsync(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await flush();
  });
}

function setQuery(value: string) {
  const input = searchInput();
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function makeKeyEvent(
  init: KeyboardEventInit & { keyCode?: number },
): KeyboardEvent {
  const { keyCode, ...rest } = init;
  const event = new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    ...rest,
  });
  if (keyCode !== undefined) {
    Object.defineProperty(event, "keyCode", { value: keyCode, configurable: true });
  }
  return event;
}

async function press(
  init: KeyboardEventInit & { keyCode?: number },
  target: EventTarget = window,
): Promise<KeyboardEvent> {
  const event = makeKeyEvent(init);
  await act(async () => {
    target.dispatchEvent(event);
    await flush();
  });
  return event;
}

async function advance(ms: number) {
  await act(async () => {
    vi.advanceTimersByTime(ms);
    await flush();
  });
}

async function startRecording(actionId: string) {
  await clickAsync(
    row(actionId).querySelector<HTMLButtonElement>(
      'button[aria-label^="修改「"]',
    )!,
  );
}

describe("ShortcutsModal rendering, portal and accessibility", () => {
  it("portals to document.body and renders 64 grouped rows with fixed rows and markers", async () => {
    const trigger = document.createElement("button");
    trigger.textContent = "trigger";
    document.body.appendChild(trigger);
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    const { container } = mountModal();
    const dialog = modal();
    expect(dialog.parentElement?.classList.contains("modal-backdrop")).toBe(true);
    expect(dialog.closest(".modal-backdrop")?.parentElement).toBe(document.body);
    expect(container.contains(dialog)).toBe(false);
    expect(dialog.getAttribute("role")).toBe("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.getAttribute("aria-labelledby")).toBe("shortcuts-title");
    expect(document.getElementById("shortcuts-title")?.textContent).toBe(
      "快捷键速查",
    );

    const titles = Array.from(
      document.querySelectorAll(".shortcut-group-title"),
    ).map((el) => el.textContent);
    expect(titles).toEqual([
      "文件",
      "标签页",
      "视图",
      "导航",
      "编辑",
      "写作",
      "固定键位",
    ]);
    expect(document.querySelectorAll(".shortcut-row")).toHaveLength(64);
    expect(document.querySelectorAll(".shortcut-row.is-fixed")).toHaveLength(17);
    expect(
      document.querySelectorAll(".shortcut-row:not(.is-fixed)"),
    ).toHaveLength(47);
    expect(dialog.querySelector(".shortcuts-footnote")?.textContent).toContain(
      "全局速记快捷键在「状态栏 ⋯ → 速记设置…」中单独配置。",
    );

    expect(row("file.save").querySelector("kbd")?.textContent).toBe("Ctrl+S");
    expect(row("md.highlight").querySelector("kbd")?.textContent).toBe(
      "Ctrl+Shift+H",
    );
    expect(
      Array.from(row("view.zoomIn").querySelectorAll("kbd")).map(
        (item) => item.textContent,
      ),
    ).toEqual(["Ctrl+=", "Ctrl+Shift+="]);
    expect(
      row("view.zoomIn").querySelector(".shortcut-extra")?.getAttribute("title"),
    ).toBe("固定别名，不可修改");

    const fixedRows = Array.from(
      document.querySelectorAll<HTMLElement>(".shortcut-row.is-fixed"),
    );
    for (const fixedRow of fixedRows) {
      expect(fixedRow.querySelectorAll("button")).toHaveLength(0);
      const lock = fixedRow.querySelector('[aria-label^="固定键位"]');
      expect(lock).toBeTruthy();
      expect(lock?.getAttribute("aria-label")).toContain("固定键位");
    }
    expect(row("file.save").querySelector(".shortcut-badge")).toBeNull();
    expect(document.querySelector(".shortcuts-count")?.textContent).toBe(
      "已自定义 0 项",
    );
    expect(
      buttonByText(modal(), "全部恢复默认").hasAttribute("disabled"),
    ).toBe(true);
    expect(document.querySelectorAll(".shortcuts-modal button")).not.toHaveLength(
      0,
    );

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    expect(document.activeElement).toBe(searchInput());

    await unmountModal();
    expect(document.activeElement).toBe(trigger);
  });

  it("shows WYSIWYG multi-cursor actions and platformizes source fixed rows on macOS", async () => {
    const platformDescriptor = Object.getOwnPropertyDescriptor(navigator, "platform");
    const uaDescriptor = Object.getOwnPropertyDescriptor(navigator, "userAgent");
    Object.defineProperty(navigator, "platform", {
      value: "MacIntel",
      configurable: true,
    });
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 (Macintosh)",
      configurable: true,
    });
    try {
      mountModal();
      const wywsiwygExpected: Array<[string, string]> = [
        ["md.selectNextOccurrence", "Cmd+D"],
        ["md.selectAllOccurrences", "Cmd+Shift+L"],
        ["md.addCursorAbove", "Cmd+Alt+↑"],
        ["md.addCursorBelow", "Cmd+Alt+↓"],
        ["md.splitLinesIntoCarets", "Alt+Shift+I"],
      ];
      for (const [id, display] of wywsiwygExpected) {
        const actionRow = row(id);
        expect(actionRow.querySelector("kbd")?.textContent).toBe(display);
        expect(actionRow.querySelector(".shortcut-scope-tag")?.textContent).toBe(
          "仅 Markdown 编辑区",
        );
      }

      const fixedExpected: Array<[string, string]> = [
        ["fixed.cmSearch", "Cmd+F / Cmd+H"],
        ["fixed.cmNextOccurrence", "Cmd+D"],
        ["fixed.cmSelectMatches", "Cmd+Shift+L"],
        ["fixed.cmAddCursor", "Cmd+Alt+↑ / Cmd+Alt+↓"],
        ["fixed.cmSplitLines", "Alt+Shift+I"],
        ["fixed.cmSimplify", "Esc"],
        ["fixed.cmAltClick", "Alt+点击增删光标 / Alt+拖动列选区（Shift 可加）"],
        ["fixed.cmDefaults", "CodeMirror 默认键位"],
      ];
      for (const [id, display] of fixedExpected) {
        const fixedRow = document.querySelector<HTMLElement>(
          `.shortcut-row[data-fixed-id="${id}"]`,
        );
        expect(fixedRow).toBeTruthy();
        expect(fixedRow!.querySelector("kbd")?.textContent).toBe(display);
        expect(
          fixedRow!.querySelector(".shortcut-scope-tag")?.textContent,
        ).toBe("仅源码 / 代码视图");
      }
      const cmAltClickRow = document.querySelector<HTMLElement>(
        '.shortcut-row[data-fixed-id="fixed.cmAltClick"]',
      );
      const cmAltClickLabel =
        cmAltClickRow?.querySelector(".shortcut-label")?.textContent ?? "";
      const cmAltClickKbd =
        cmAltClickRow?.querySelector("kbd")?.textContent ?? "";
      expect(cmAltClickLabel).toBe("增删光标 / 矩形列选区");
      expect(cmAltClickLabel).not.toBe(cmAltClickKbd);
      const cmAltClickText =
        "Alt+点击增删光标 / Alt+拖动列选区（Shift 可加）";
      expect(cmAltClickKbd).toBe(cmAltClickText);
      expect(
        (document.body.textContent ?? "").split(cmAltClickText).length - 1,
      ).toBe(1);
      expect(
        document.querySelector(".shortcuts-footnote")?.textContent,
      ).toContain(
        "多光标快捷键在正文 WYSIWYG 中作用于 Markdown 编辑区；源码 / 代码视图的多光标键位见『固定键位』",
      );
      await unmountModal();
    } finally {
      if (platformDescriptor) {
        Object.defineProperty(navigator, "platform", platformDescriptor);
      } else {
        delete (navigator as unknown as { platform?: string }).platform;
      }
      if (uaDescriptor) {
        Object.defineProperty(navigator, "userAgent", uaDescriptor);
      } else {
        delete (navigator as unknown as { userAgent?: string }).userAgent;
      }
    }
  });

  it("filters by label, display chord, aliases, group and keywords", async () => {
    mountModal();
    setQuery("保存");
    expect(row("file.save")).toBeTruthy();
    expect(row("file.saveAs")).toBeTruthy();
    expect(document.querySelectorAll(".shortcut-row").length).toBeLessThan(64);

    setQuery("ctrl+shift");
    expect(row("file.saveAs")).toBeTruthy();
    expect(row("view.commandPalette")).toBeTruthy();
    expect(row("tabs.cycle")).toBeTruthy();
    expect(row("view.zoomIn")).toBeTruthy();
    expect(document.querySelector('[data-action-id="file.save"]')).toBeNull();

    setQuery("save");
    expect(row("file.save")).toBeTruthy();
    expect(row("file.saveAs")).toBeTruthy();

    setQuery("baocun");
    expect(row("file.save")).toBeTruthy();
    expect(document.querySelector('[data-action-id="file.saveAs"]')).toBeNull();

    setQuery("写作");
    expect(document.querySelectorAll(".shortcut-row:not(.is-fixed)")).toHaveLength(
      23,
    );
    expect(document.querySelectorAll(".shortcut-row.is-fixed")).toHaveLength(0);

    setQuery("不存在的串");
    expect(document.querySelectorAll(".shortcut-row")).toHaveLength(0);
    expect(document.querySelector(".shortcuts-empty")?.textContent).toBe(
      "没有匹配的快捷键",
    );

    setQuery("");
    expect(document.querySelectorAll(".shortcut-row")).toHaveLength(64);
  });

  it("traps Tab, handles IME and layered Escape, and yields to confirm dialogs", async () => {
    const { onClose } = mountModal();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });

    const focusables = Array.from(
      modal().querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
      ),
    );
    expect(focusables.length).toBeGreaterThan(2);
    focusables[focusables.length - 1].focus();
    const tabForward = await press({ key: "Tab" });
    expect(tabForward.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(focusables[0]);
    const tabBack = await press({ key: "Tab", shiftKey: true });
    expect(tabBack.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(focusables[focusables.length - 1]);

    await press({ key: "Escape", isComposing: true });
    expect(onClose).not.toHaveBeenCalled();
    await press({ key: "Escape", keyCode: 229 });
    expect(onClose).not.toHaveBeenCalled();

    setQuery("保存");
    await press({ key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    expect(searchInput().value).toBe("");
    expect(document.querySelectorAll(".shortcut-row")).toHaveLength(64);
    expect(document.activeElement).toBe(searchInput());

    const confirm = document.createElement("div");
    confirm.className = "confirm-dialog";
    document.body.appendChild(confirm);
    await press({ key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    confirm.remove();

    await press({ key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("cancels recording on Escape without closing, on blur, and closes after cancelling on backdrop click", async () => {
    const { onClose } = mountModal();
    await startRecording("file.save");
    expect(row("file.save").classList.contains("is-recording")).toBe(true);
    expect(isKeyRecording()).toBe(true);
    expect(searchInput().disabled).toBe(true);

    await press({ key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    expect(row("file.save").classList.contains("is-recording")).toBe(false);
    expect(isKeyRecording()).toBe(false);
    expect(searchInput().disabled).toBe(false);

    await startRecording("file.save");
    await act(async () => {
      window.dispatchEvent(new Event("blur"));
      await flush();
    });
    expect(row("file.save").classList.contains("is-recording")).toBe(false);
    expect(isKeyRecording()).toBe(false);
    expect(onClose).not.toHaveBeenCalled();

    await startRecording("file.save");
    await startRecording("file.open");
    expect(row("file.open").classList.contains("is-recording")).toBe(true);
    expect(row("file.save").classList.contains("is-recording")).toBe(false);
    expect(isKeyRecording()).toBe(true);

    const backdrop = document.querySelector<HTMLElement>(".modal-backdrop")!;
    await clickAsync(backdrop);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(row("file.open").classList.contains("is-recording")).toBe(false);
    expect(isKeyRecording()).toBe(false);

    await startRecording("file.save");
    expect(isKeyRecording()).toBe(true);
    await unmountModal();
    expect(isKeyRecording()).toBe(false);
  });

  it("closes on backdrop click when not recording", async () => {
    const { onClose } = mountModal();
    const backdrop = document.querySelector<HTMLElement>(".modal-backdrop")!;
    await clickAsync(backdrop);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("ShortcutsModal recording state machine", () => {
  it("auto-confirms a valid chord after 600ms and supports Enter, Esc and candidate replacement", async () => {
    vi.useFakeTimers();
    const { spies } = mountModal();
    await advance(1);

    await startRecording("file.save");
    expect(row("file.save").classList.contains("is-recording")).toBe(true);
    expect(row("file.save").querySelector(".shortcut-record-hint")?.textContent).toContain(
      "请按下新的组合键",
    );
    expect(isKeyRecording()).toBe(true);
    expect(searchInput().disabled).toBe(true);

    await press({
      key: "s",
      code: "KeyS",
      ctrlKey: true,
      altKey: true,
    });
    expect(row("file.save").querySelector(".shortcut-preview")?.textContent).toBe(
      "Ctrl+Alt+S",
    );
    expect(row("file.save").textContent).toContain("自动确认中");
    expect(spies.setChord).not.toHaveBeenCalled();

    await advance(599);
    expect(spies.setChord).not.toHaveBeenCalled();
    await advance(1);
    expect(spies.setChord).toHaveBeenCalledTimes(1);
    expect(spies.setChord).toHaveBeenCalledWith("file.save", "Mod+Alt+S");
    expect(isKeyRecording()).toBe(false);
    expect(row("file.save").classList.contains("is-recording")).toBe(false);
    expect(row("file.save").querySelector("kbd")?.textContent).toBe("Ctrl+Alt+S");
    expect(row("file.save").querySelector(".shortcut-badge")?.textContent).toBe(
      "已修改",
    );
    expect(
      row("file.save").querySelector(".shortcut-badge")?.getAttribute("title"),
    ).toContain("Ctrl+S");
    expect(document.querySelector(".shortcuts-count")?.textContent).toBe(
      "已自定义 1 项",
    );

    await startRecording("file.open");
    await press({ key: "o", code: "KeyO", ctrlKey: true, altKey: true });
    expect(spies.setChord).toHaveBeenCalledTimes(1);
    await press({ key: "Enter" });
    expect(spies.setChord).toHaveBeenCalledTimes(2);
    expect(spies.setChord).toHaveBeenLastCalledWith("file.open", "Mod+Alt+O");
    await advance(1000);
    expect(spies.setChord).toHaveBeenCalledTimes(2);

    await startRecording("file.new");
    await press({ key: "n", code: "KeyN", ctrlKey: true, altKey: true });
    await press({ key: "Escape" });
    expect(spies.setChord).toHaveBeenCalledTimes(2);
    expect(isKeyRecording()).toBe(false);
    expect(row("file.new").classList.contains("is-recording")).toBe(false);

    await startRecording("file.saveAs");
    await press({ key: "s", code: "KeyS", ctrlKey: true, altKey: true });
    await advance(400);
    await press({ key: "s", code: "KeyS", ctrlKey: true, altKey: true, shiftKey: false });
    // Candidate replacement: Ctrl+Alt+T preview resets the timer.
    await press({ key: "t", code: "KeyT", ctrlKey: true, altKey: true });
    expect(
      row("file.saveAs").querySelector(".shortcut-preview")?.textContent,
    ).toBe("Ctrl+Alt+T");
    await advance(300);
    expect(spies.setChord).toHaveBeenCalledTimes(2);
    await advance(300);
    expect(spies.setChord).toHaveBeenCalledTimes(3);
    expect(spies.setChord).toHaveBeenLastCalledWith(
      "file.saveAs",
      "Mod+Alt+T",
    );
  });

  it("rejects system, weak and locked candidates with accessible reasons and no auto-confirm", async () => {
    vi.useFakeTimers();
    const { spies } = mountModal();
    await advance(1);
    await startRecording("file.save");

    await press({ key: "Escape", isComposing: true });
    await press({ key: "Escape", keyCode: 229 });
    await press({
      key: "s",
      code: "KeyS",
      ctrlKey: true,
      altKey: true,
      isComposing: true,
    });
    expect(row("file.save").classList.contains("is-recording")).toBe(true);
    expect(row("file.save").querySelector(".shortcut-preview")).toBeNull();

    // Enter is a fixed base editing key: locked precedes weak and the
    // rejection must carry the fixed reason rather than a weak-key hint.
    await press({ key: "Enter", code: "Enter" });
    let alert = row("file.save").querySelector('[role="alert"]');
    expect(alert?.textContent).toBe(
      "Enter 已被固定键位「新建段落；末尾代码块二次回车跳出」占用，不能修改",
    );
    expect(alert?.textContent).toContain("Enter");
    expect(alert?.textContent).toContain("固定键位");
    expect(alert?.textContent).toContain("新建段落");
    expect(alert?.textContent).toContain("不能修改");
    expect(spies.setChord).not.toHaveBeenCalled();
    expect(isKeyRecording()).toBe(true);

    await press({ key: "c", code: "KeyC", ctrlKey: true });
    alert = row("file.save").querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("Ctrl+C 是系统保留快捷键，不能占用");

    await press({ key: "s", code: "KeyS" });
    alert = row("file.save").querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("至少需要包含 Ctrl 或 Alt");
    expect(alert?.textContent).toContain("基础编辑键不能设为快捷键");

    await press({ key: "v", code: "KeyV", ctrlKey: true, shiftKey: true });
    alert = row("file.save").querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("Ctrl+Shift+V");
    expect(alert?.textContent).toContain("固定键位");
    expect(alert?.textContent).toContain("纯文本粘贴");

    // Fixed alias rejections use readable Chinese labels, never `alias.*` ids.
    await press({ key: "b", code: "KeyB", ctrlKey: true, shiftKey: true });
    alert = row("file.save").querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("Ctrl+Shift+B");
    expect(alert?.textContent).toContain("固定键位");
    expect(alert?.textContent).toContain("切换引用块");
    expect(alert?.textContent).toContain("固定别名");
    expect(alert?.textContent).toContain("不能修改");
    expect(alert?.textContent).not.toContain("alias.");
    expect(alert?.textContent).not.toContain("alias");
    expect(alert?.textContent).not.toContain("md.blockquote");
    expect(spies.setChord).not.toHaveBeenCalled();
    expect(isKeyRecording()).toBe(true);

    await press({ key: "Tab", code: "Tab", ctrlKey: true, shiftKey: true });
    alert = row("file.save").querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("Ctrl+Shift+Tab");
    expect(alert?.textContent).toContain("固定别名");
    expect(alert?.textContent).toContain("切换到下一个标签页");
    expect(alert?.textContent).not.toContain("alias.");
    expect(alert?.textContent).not.toContain("tabs.cycle");

    await advance(1000);
    expect(spies.setChord).not.toHaveBeenCalled();
    expect(row("file.save").classList.contains("is-recording")).toBe(true);
    expect(isKeyRecording()).toBe(true);
  });

  it("maps every fixed alias rejection id to a readable Chinese label", () => {
    const aliases: Array<{ actionId: string; chord: Chord }> = [
      { actionId: "tabs.cycle", chord: "Mod+Shift+Tab" },
      { actionId: "nav.back", chord: "Mod+[" },
      { actionId: "nav.forward", chord: "Mod+]" },
      { actionId: "view.zoomIn", chord: "Mod+Shift+=" },
      { actionId: "view.zoomOut", chord: "Mod+Shift+-" },
      { actionId: "md.blockquote", chord: "Mod+Shift+B" },
    ];
    for (const { actionId, chord } of aliases) {
      const rejection = classifyStatic("file.save", chord);
      expect(rejection?.code, actionId).toBe("locked");
      if (rejection?.code !== "locked") continue;
      expect(rejection.fixedId).toBe(`alias.${actionId}`);
      const label = fixedBindingLabel(rejection.fixedId);
      expect(label.length, actionId).toBeGreaterThan(0);
      expect(label, actionId).toMatch(/^[\u4e00-\u9fff]+$/);
      expect(label, actionId).toContain("固定别名");
      expect(label, actionId).toContain(getAction(actionId)!.label);
      expect(label, actionId).not.toContain("alias");
      expect(label, actionId).not.toContain(actionId);
    }
  });

  it("marks both rows on a same-scope conflict and applies atomically with one clearConflictAndSet call", async () => {
    vi.useFakeTimers();
    const { spies } = mountModal();
    await advance(1);
    await startRecording("file.save");
    await press({ key: "s", code: "KeyS", ctrlKey: true, shiftKey: true });

    expect(spies.setChord).not.toHaveBeenCalled();
    expect(row("file.save").classList.contains("is-conflict")).toBe(true);
    expect(row("file.saveAs").classList.contains("is-conflict")).toBe(true);
    const alert = row("file.save").querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("保存");
    expect(alert?.textContent).toContain("另存为…");
    expect(
      buttonByText(row("file.save"), "清除「另存为…」并应用"),
    ).toBeTruthy();

    await press({ key: "Enter" });
    await advance(1000);
    expect(spies.setChord).not.toHaveBeenCalled();
    expect(spies.clearConflictAndSet).not.toHaveBeenCalled();
    expect(row("file.save").classList.contains("is-conflict")).toBe(true);

    await clickAsync(buttonByText(row("file.save"), "清除「另存为…」并应用"));
    expect(spies.setChord).not.toHaveBeenCalled();
    expect(spies.clearConflictAndSet).toHaveBeenCalledTimes(1);
    expect(spies.clearConflictAndSet).toHaveBeenCalledWith(
      "file.save",
      "Mod+Shift+S",
      "file.saveAs",
    );
    expect(isKeyRecording()).toBe(false);
    expect(row("file.save").querySelector("kbd")?.textContent).toBe(
      "Ctrl+Shift+S",
    );
    expect(row("file.saveAs").querySelector(".shortcut-unset")?.textContent).toBe(
      "未设置",
    );
    expect(row("file.saveAs").classList.contains("is-conflict")).toBe(false);
    expect(row("file.saveAs").classList.contains("is-custom")).toBe(true);
  });

  it("warns on cross-scope reuse and still allows confirmation", async () => {
    vi.useFakeTimers();
    const { spies } = mountModal();
    await advance(1);
    await startRecording("md.link");
    await press({ key: "p", code: "KeyP", ctrlKey: true });

    const warn = row("md.link").querySelector('[role="status"]');
    expect(warn?.getAttribute("aria-live")).toBe("polite");
    expect(warn?.textContent).toContain("全局动作");
    expect(warn?.textContent).toContain("快速打开文件");
    expect(warn?.textContent).toContain("插入 / 编辑链接");
    expect(row("md.link").classList.contains("is-conflict")).toBe(false);

    await press({ key: "Enter" });
    expect(spies.setChord).toHaveBeenCalledTimes(1);
    expect(spies.setChord).toHaveBeenCalledWith("md.link", "Mod+P");
    expect(row("md.link").querySelector("kbd")?.textContent).toBe("Ctrl+P");
  });

  it("exits recording and keeps the old key when setChord fails", async () => {
    const { spies } = mountModal({ setChordResult: false });
    await startRecording("file.save");
    await press({ key: "s", code: "KeyS", ctrlKey: true, altKey: true });
    await press({ key: "Enter" });
    expect(spies.setChord).toHaveBeenCalledTimes(1);
    expect(isKeyRecording()).toBe(false);
    expect(row("file.save").classList.contains("is-recording")).toBe(false);
    expect(row("file.save").querySelector("kbd")?.textContent).toBe("Ctrl+S");
    expect(row("file.save").querySelector(".shortcut-badge")).toBeNull();
    expect(document.querySelector(".shortcuts-count")?.textContent).toBe(
      "已自定义 0 项",
    );
  });

  it("cancels an unchanged candidate without calling setChord", async () => {
    vi.useFakeTimers();
    const { spies } = mountModal({
      overrides: { "file.save": "Mod+Alt+S" },
    });
    await advance(1);
    await startRecording("file.save");
    await press({ key: "s", code: "KeyS", ctrlKey: true, altKey: true });
    expect(row("file.save").textContent).toContain("未改动");
    await press({ key: "Enter" });
    expect(spies.setChord).not.toHaveBeenCalled();
    expect(isKeyRecording()).toBe(false);
  });

  it("locks panel-level Escape, backdrop and close controls while a confirmed save is pending", async () => {
    vi.useFakeTimers();
    const { onClose, spies, gates } = mountModal({ deferSetChord: true });
    await advance(1);
    setQuery("保存");
    expect(searchInput().value).toBe("保存");
    await startRecording("file.save");
    await press({ key: "s", code: "KeyS", ctrlKey: true, altKey: true });
    expect(
      row("file.save").querySelector(".shortcut-preview")?.textContent,
    ).toBe("Ctrl+Alt+S");
    await advance(600);
    expect(spies.setChord).toHaveBeenCalledTimes(1);
    expect(spies.setChord).toHaveBeenCalledWith("file.save", "Mod+Alt+S");
    expect(isKeyRecording()).toBe(false);
    expect(modal().getAttribute("aria-busy")).toBe("true");
    const headerClose = modal().querySelector<HTMLButtonElement>(
      '.modal-header button[aria-label="关闭"]',
    )!;
    expect(headerClose.disabled).toBe(true);
    expect(buttonByText(modal(), "完成").disabled).toBe(true);

    const esc = await press({ key: "Escape", code: "Escape" });
    expect(esc.defaultPrevented).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    expect(searchInput().value).toBe("保存");
    expect(row("file.save").textContent).toContain("保存中");

    const backdrop = document.querySelector<HTMLElement>(".modal-backdrop")!;
    await clickAsync(backdrop);
    await clickAsync(headerClose);
    await clickAsync(buttonByText(modal(), "完成"));
    expect(onClose).not.toHaveBeenCalled();
    expect(isKeyRecording()).toBe(false);
    expect(searchInput().value).toBe("保存");
    expect(modal().getAttribute("aria-busy")).toBe("true");

    await act(async () => {
      gates.setChord!.resolve(true);
      await flush();
    });
    expect(row("file.save").querySelector("kbd")?.textContent).toBe(
      "Ctrl+Alt+S",
    );
    expect(onClose).not.toHaveBeenCalled();
    expect(modal().getAttribute("aria-busy")).toBeNull();
    expect(headerClose.disabled).toBe(false);
    expect(buttonByText(modal(), "完成").disabled).toBe(false);

    await press({ key: "Escape", code: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    expect(searchInput().value).toBe("");
    await press({ key: "Escape", code: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("locks panel-level Escape, backdrop and close controls while an atomic conflict save is pending", async () => {
    vi.useFakeTimers();
    const { onClose, spies, gates } = mountModal({
      deferClearConflictAndSet: true,
    });
    await advance(1);
    await startRecording("file.save");
    await press({ key: "s", code: "KeyS", ctrlKey: true, shiftKey: true });
    expect(row("file.save").classList.contains("is-conflict")).toBe(true);
    await clickAsync(buttonByText(row("file.save"), "清除「另存为…」并应用"));
    expect(spies.clearConflictAndSet).toHaveBeenCalledTimes(1);
    expect(isKeyRecording()).toBe(false);
    expect(modal().getAttribute("aria-busy")).toBe("true");
    const headerClose = modal().querySelector<HTMLButtonElement>(
      '.modal-header button[aria-label="关闭"]',
    )!;
    expect(headerClose.disabled).toBe(true);
    expect(buttonByText(modal(), "完成").disabled).toBe(true);

    await press({ key: "Escape", code: "Escape" });
    const backdrop = document.querySelector<HTMLElement>(".modal-backdrop")!;
    await clickAsync(backdrop);
    await clickAsync(headerClose);
    await clickAsync(buttonByText(modal(), "完成"));
    expect(onClose).not.toHaveBeenCalled();
    expect(isKeyRecording()).toBe(false);
    expect(modal().getAttribute("aria-busy")).toBe("true");

    await act(async () => {
      gates.clearConflictAndSet!.resolve(true);
      await flush();
    });
    expect(row("file.save").querySelector("kbd")?.textContent).toBe(
      "Ctrl+Shift+S",
    );
    expect(row("file.saveAs").querySelector(".shortcut-unset")?.textContent).toBe(
      "未设置",
    );
    expect(onClose).not.toHaveBeenCalled();
    expect(modal().getAttribute("aria-busy")).toBeNull();
    expect(headerClose.disabled).toBe(false);
    expect(buttonByText(modal(), "完成").disabled).toBe(false);

    await press({ key: "Escape", code: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("locks panel-level closing while the saving prop is true", async () => {
    const { onClose } = mountModal({ saving: true });
    setQuery("保存");
    const headerClose = modal().querySelector<HTMLButtonElement>(
      '.modal-header button[aria-label="关闭"]',
    )!;
    expect(headerClose.disabled).toBe(true);
    expect(buttonByText(modal(), "完成").disabled).toBe(true);
    expect(modal().getAttribute("aria-busy")).toBe("true");

    await press({ key: "Escape", code: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    expect(searchInput().value).toBe("保存");
    const backdrop = document.querySelector<HTMLElement>(".modal-backdrop")!;
    await clickAsync(backdrop);
    await clickAsync(headerClose);
    await clickAsync(buttonByText(modal(), "完成"));
    expect(onClose).not.toHaveBeenCalled();
    expect(searchInput().value).toBe("保存");
  });
});

describe("ShortcutsModal clear, restore and reset all", () => {
  it("clears a row, restores it and guards reset-all with confirmAction", async () => {
    const { spies, stateRef } = mountModal();
    await clickAsync(
      row("file.save").querySelector<HTMLButtonElement>(
        'button[aria-label^="清除「"]',
      )!,
    );
    expect(spies.clear).toHaveBeenCalledWith("file.save");
    expect(row("file.save").querySelector(".shortcut-unset")?.textContent).toBe(
      "未设置",
    );
    expect(row("file.save").classList.contains("is-custom")).toBe(true);
    expect(stateRef.overrides).toEqual({ "file.save": null });
    const clearButton = row("file.save").querySelector<HTMLButtonElement>(
      'button[aria-label^="清除「"]',
    )!;
    expect(clearButton.disabled).toBe(true);
    const resetButton = row("file.save").querySelector<HTMLButtonElement>(
      'button[aria-label^="恢复默认「"]',
    )!;
    expect(resetButton.disabled).toBe(false);
    expect(document.querySelector(".shortcuts-count")?.textContent).toBe(
      "已自定义 1 项",
    );
    expect(buttonByText(modal(), "全部恢复默认").disabled).toBe(false);

    await clickAsync(resetButton);
    expect(spies.resetAction).toHaveBeenCalledWith("file.save");
    expect(row("file.save").querySelector("kbd")?.textContent).toBe("Ctrl+S");
    expect(document.querySelector(".shortcuts-count")?.textContent).toBe(
      "已自定义 0 项",
    );

    await clickAsync(
      row("file.save").querySelector<HTMLButtonElement>(
        'button[aria-label^="清除「"]',
      )!,
    );
    vi.mocked(confirmAction).mockResolvedValueOnce(false);
    await clickAsync(buttonByText(modal(), "全部恢复默认"));
    expect(confirmAction).toHaveBeenCalledTimes(1);
    expect(vi.mocked(confirmAction).mock.calls[0][0].message).toContain("1 项");
    expect(spies.resetAll).not.toHaveBeenCalled();

    vi.mocked(confirmAction).mockResolvedValueOnce(true);
    await clickAsync(buttonByText(modal(), "全部恢复默认"));
    expect(spies.resetAll).toHaveBeenCalledTimes(1);
    expect(stateRef.overrides).toEqual({});
    expect(document.querySelector(".shortcuts-count")?.textContent).toBe(
      "已自定义 0 项",
    );
    expect(buttonByText(modal(), "全部恢复默认").disabled).toBe(true);
  });

  it("shows a restore-conflict notice when reset cannot reclaim the default chord", async () => {
    const conflict: ResetActionResult = {
      ok: false,
      reason: "restore-conflict",
      conflictWith: "view.toggleFocus",
    };
    const { spies } = mountModal({
      overrides: {
        "tabs.close": null,
        "view.toggleFocus": "Mod+W",
      },
      resetActionResult: conflict,
    });
    expect(
      getAction("tabs.close") &&
        findConflict(
          buildResolvedKeymap({
            "tabs.close": null,
            "view.toggleFocus": "Mod+W",
          }),
          "tabs.close",
          getAction("tabs.close")!.defaultChord,
        )?.kind,
    ).toBe("same-scope");

    const resetButton = row("tabs.close").querySelector<HTMLButtonElement>(
      'button[aria-label^="恢复默认「"]',
    )!;
    expect(resetButton.disabled).toBe(false);
    await clickAsync(resetButton);
    expect(spies.resetAction).toHaveBeenCalledWith("tabs.close");
    const note = row("tabs.close").querySelector('[role="alert"]');
    expect(note?.textContent).toBe(
      "无法恢复默认：Ctrl+W 已被「切换沉浸专注」占用，请先清除或修改对方",
    );
    expect(row("tabs.close").querySelector(".shortcut-unset")?.textContent).toBe(
      "未设置",
    );
  });
});
