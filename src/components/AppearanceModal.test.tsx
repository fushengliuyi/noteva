// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SaveThemeResult } from "../hooks/useAppearance";
import {
  formatThemeIssue,
  parseThemeCss,
  type CustomThemeFileInfo,
  type CustomThemeSource,
  type ThemeParseResult,
} from "../core/theme";
import { AppearanceModal, type AppearanceModalProps } from "./AppearanceModal";
import { THEME_TEMPLATE_CSS } from "./ThemeEditorModal";

const mocks = vi.hoisted(() => ({
  confirmAction: vi.fn(),
}));

vi.mock("./ConfirmDialog", () => ({ confirmAction: mocks.confirmAction }));

let container: HTMLDivElement | null = null;
let root: Root | null = null;

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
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

function dialogs(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"]'));
}

function buttonByText(scope: ParentNode, label: string): HTMLButtonElement {
  const buttons = Array.from(scope.querySelectorAll("button"));
  const found = buttons.find((button) => button.textContent?.trim() === label);
  if (!found) throw new Error(`button not found: ${label}`);
  return found;
}

async function click(element: HTMLElement): Promise<void> {
  await act(async () => {
    element.click();
    await flush();
  });
}

function fileInfo(
  id: string,
  sizeBytes = 1024,
  extra: Partial<CustomThemeFileInfo> = {},
): CustomThemeFileInfo {
  return {
    id,
    fileName: `${id}.css`,
    sizeBytes,
    modifiedMs: 10,
    sha256: `sha-${id}`,
    ...extra,
  };
}

function baseProps(
  overrides: Partial<AppearanceModalProps> = {},
): AppearanceModalProps {
  return {
    settings: { preset: "paper", colorScheme: "light" },
    effectivePreset: "paper",
    resolved: "light",
    customThemes: [],
    ignored: [],
    parsed: new Map<string, ThemeParseResult>(),
    activeIssues: [],
    activeIssueTotal: 0,
    fallbackReason: null,
    isDesktop: true,
    themeDisplayName: vi.fn((id: string) => id),
    onClose: vi.fn(),
    onSelectPreset: vi.fn(),
    onSelectColorMode: vi.fn(),
    onResetAppearance: vi.fn(),
    onReloadThemes: vi.fn(),
    onImportTheme: vi.fn(),
    onOpenThemesDir: vi.fn(),
    onDeleteTheme: vi.fn(),
    onReadThemeSource: vi.fn(async (): Promise<CustomThemeSource | null> => null),
    onSaveTheme: vi.fn(async (): Promise<SaveThemeResult> => ({ ok: true })),
    ...overrides,
  };
}

async function renderModal(
  overrides: Partial<AppearanceModalProps> = {},
): Promise<AppearanceModalProps> {
  const props = baseProps(overrides);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(createElement(AppearanceModal, props));
    await flush();
  });
  return props;
}

function rowFor(id: string): HTMLElement {
  const rows = Array.from(
    document.querySelectorAll<HTMLElement>(".appearance-theme-row"),
  );
  const row = rows.find((candidate) =>
    candidate.querySelector(".appearance-theme-sub")?.textContent?.startsWith(`${id} ·`),
  );
  if (!row) throw new Error(`row not found: ${id}`);
  return row;
}

function cardFor(preset: string): HTMLButtonElement {
  const card = document.querySelector<HTMLButtonElement>(
    `.appearance-card[data-theme="${preset}"]`,
  );
  if (!card) throw new Error(`card not found: ${preset}`);
  return card;
}

beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  mocks.confirmAction.mockReset().mockResolvedValue(true);
});

afterEach(async () => {
  if (root) {
    const mounted = root;
    root = null;
    await act(async () => {
      mounted.unmount();
      await flush();
    });
  }
  container?.remove();
  container = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("AppearanceModal shell and footer", () => {
  it("renders a portal dialog with title, close actions, reset and footer note", async () => {
    const props = await renderModal();
    expect(container?.childNodes.length).toBe(0);
    const card = dialog();
    expect(card.parentElement?.parentElement).toBe(document.body);
    expect(card.getAttribute("aria-modal")).toBe("true");
    const heading = card.querySelector("h3");
    expect(heading?.textContent).toBe("外观");
    expect(card.getAttribute("aria-labelledby")).toBe(heading?.id);

    const closeButton = card.querySelector<HTMLButtonElement>('button[aria-label="关闭"]');
    expect(closeButton).not.toBeNull();
    await click(closeButton as HTMLButtonElement);
    expect(props.onClose).toHaveBeenCalledTimes(1);

    await click(buttonByText(card, "恢复默认外观"));
    expect(props.onResetAppearance).toHaveBeenCalledTimes(1);
    await click(buttonByText(card, "完成"));
    expect(props.onClose).toHaveBeenCalledTimes(2);

    expect(card.querySelector(".appearance-footer-note")?.textContent).toBe(
      "不会删除自定义主题文件",
    );

    // Clicking inside stops propagation; clicking the backdrop closes.
    await click(card);
    expect(props.onClose).toHaveBeenCalledTimes(2);
    await click(card.parentElement as HTMLElement);
    expect(props.onClose).toHaveBeenCalledTimes(3);
  });

  it("focuses the card on mount and restores the previous focus on unmount", async () => {
    const trigger = document.createElement("button");
    trigger.textContent = "trigger";
    document.body.appendChild(trigger);
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    await renderModal();
    await advance(0);
    expect(document.activeElement).toBe(dialog());

    const mounted = root as Root;
    root = null;
    await act(async () => {
      mounted.unmount();
      await flush();
    });
    expect(document.activeElement).toBe(trigger);
  });

  it("calls onOpened once on mount for an immediate theme refresh", async () => {
    const onOpened = vi.fn();
    await renderModal({ onOpened });
    expect(onOpened).toHaveBeenCalledTimes(1);
    expect(dialog()).not.toBeNull();
  });

  it("falls back to returnFocusRef when the opener is unmounted before mount", async () => {
    const opener = document.createElement("button");
    opener.textContent = "overflow menu item";
    document.body.appendChild(opener);
    opener.focus();
    opener.remove();
    expect(document.activeElement).toBe(document.body);

    const fallback = document.createElement("button");
    fallback.textContent = "overflow button";
    document.body.appendChild(fallback);

    await renderModal({ returnFocusRef: { current: fallback } });
    await advance(0);
    expect(document.activeElement).toBe(dialog());

    const mounted = root as Root;
    root = null;
    await act(async () => {
      mounted.unmount();
      await flush();
    });
    expect(document.activeElement).toBe(fallback);
  });

  it("prefers the still-connected previous element over returnFocusRef", async () => {
    const trigger = document.createElement("button");
    trigger.textContent = "status appearance";
    document.body.appendChild(trigger);
    trigger.focus();
    const fallback = document.createElement("button");
    fallback.textContent = "overflow button";
    document.body.appendChild(fallback);

    await renderModal({ returnFocusRef: { current: fallback } });
    await advance(0);
    expect(document.activeElement).toBe(dialog());

    const mounted = root as Root;
    root = null;
    await act(async () => {
      mounted.unmount();
      await flush();
    });
    expect(document.activeElement).toBe(trigger);
  });

  it("shows the fallback banner only when a fallback reason exists", async () => {
    await renderModal({ fallbackReason: "主题文件无法加载" });
    const banner = dialog().querySelector('[role="alert"]');
    expect(banner?.textContent).toBe("当前主题已回退为宣纸白：主题文件无法加载");
    expect(banner?.classList.contains("appearance-banner")).toBe(true);
  });
});

describe("AppearanceModal color mode", () => {
  it("renders a radiogroup with checked state, clicks and keyboard navigation", async () => {
    const props = await renderModal({
      settings: { preset: "paper", colorScheme: "system" },
      resolved: "dark",
      effectivePreset: "paper",
    });
    const group = dialog().querySelector('[role="radiogroup"]');
    expect(group?.getAttribute("aria-label")).toBe("颜色模式");
    const radios = Array.from(group?.querySelectorAll<HTMLButtonElement>('[role="radio"]') ?? []);
    expect(radios.map((radio) => radio.textContent?.trim())).toEqual([
      "浅色",
      "深色",
      "跟随系统",
    ]);
    expect(radios.map((radio) => radio.getAttribute("aria-checked"))).toEqual([
      "false",
      "false",
      "true",
    ]);
    expect(radios.map((radio) => radio.tabIndex)).toEqual([-1, -1, 0]);
    expect(dialog().querySelector(".appearance-mode-note")?.textContent).toBe(
      "跟随系统：当前为深色",
    );

    await click(radios[0]);
    expect(props.onSelectColorMode).toHaveBeenCalledWith("light");

    // Arrow keys move to the next/previous mode and focus its button.
    await click(radios[2]);
    expect(props.onSelectColorMode).toHaveBeenLastCalledWith("system");
    const fromSystem = radios[2];
    await act(async () => {
      fromSystem.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }),
      );
      await flush();
    });
    expect(props.onSelectColorMode).toHaveBeenLastCalledWith("light");
    expect(document.activeElement).toBe(radios[0]);

    await act(async () => {
      radios[0].dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }),
      );
      await flush();
    });
    expect(props.onSelectColorMode).toHaveBeenLastCalledWith("system");
    expect(document.activeElement).toBe(radios[2]);

    await act(async () => {
      radios[0].dispatchEvent(
        new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }),
      );
      await flush();
    });
    expect(props.onSelectColorMode).toHaveBeenLastCalledWith("system");
    await act(async () => {
      radios[2].dispatchEvent(
        new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }),
      );
      await flush();
    });
    expect(props.onSelectColorMode).toHaveBeenLastCalledWith("light");
    expect(document.activeElement).toBe(radios[0]);
  });

  it("shows the light system note and omits the note for explicit modes", async () => {
    await renderModal({
      settings: { preset: "paper", colorScheme: "system" },
      resolved: "light",
    });
    expect(dialog().querySelector(".appearance-mode-note")?.textContent).toBe(
      "跟随系统：当前为浅色",
    );

    const props = baseProps();
    // Re-render with explicit dark mode by remounting is unnecessary: build a
    // second modal in a fresh body.
    const mounted = root as Root;
    root = null;
    await act(async () => {
      mounted.unmount();
      await flush();
    });
    document.body.innerHTML = "";
    container?.remove();
    container = null;
    await renderModal({
      ...props,
      settings: { preset: "paper", colorScheme: "dark" },
      resolved: "dark",
    });
    expect(dialog().querySelector(".appearance-mode-note")).toBeNull();
    const radios = Array.from(
      dialog().querySelectorAll<HTMLButtonElement>('[role="radio"]'),
    );
    expect(radios[1].getAttribute("aria-checked")).toBe("true");
  });
});

describe("AppearanceModal builtin preset cards", () => {
  it("renders 2x2 cards with theme/scheme data and pressed current state", async () => {
    const props = await renderModal({
      effectivePreset: "mist",
      resolved: "dark",
      settings: { preset: "mist", colorScheme: "dark" },
    });
    const cards = Array.from(
      dialog().querySelectorAll<HTMLButtonElement>(".appearance-card"),
    );
    expect(cards.map((card) => card.dataset.theme)).toEqual([
      "paper",
      "mist",
      "craft",
      "plain",
    ]);
    expect(cards.map((card) => card.dataset.colorScheme)).toEqual([
      "dark",
      "dark",
      "dark",
      "dark",
    ]);
    expect(cards.map((card) => card.querySelector(".appearance-card-name")?.textContent)).toEqual([
      "宣纸白",
      "雾灰青",
      "纸感",
      "素简",
    ]);
    expect(cards.map((card) => card.getAttribute("aria-pressed"))).toEqual([
      "false",
      "true",
      "false",
      "false",
    ]);
    expect(
      cards.map((card) => card.querySelector(".appearance-badge")?.textContent ?? null),
    ).toEqual([null, "当前", null, null]);

    await click(cards[2]);
    expect(props.onSelectPreset).toHaveBeenCalledWith("craft");
  });

  it("shows override and invalid-override badges from parsed map", async () => {
    const parsed = new Map<string, ThemeParseResult>();
    const paper = parseThemeCss("h1 { color: red; }", "paper");
    const craft = parseThemeCss("h1 { background: url(x); }", "craft");
    expect(paper.ok).toBe(true);
    expect(craft.ok).toBe(false);
    parsed.set("paper", paper);
    parsed.set("craft", craft);

    await renderModal({ parsed, effectivePreset: "paper" });
    expect(
      Array.from(cardFor("paper").querySelectorAll(".appearance-badge")).map(
        (badge) => badge.textContent,
      ),
    ).toEqual(["当前", "自定义覆盖"]);
    expect(
      Array.from(cardFor("craft").querySelectorAll(".appearance-badge")).map(
        (badge) => badge.textContent,
      ),
    ).toEqual(["自定义覆盖", "覆盖文件无效，使用内置"]);
    expect(
      cardFor("craft").querySelectorAll(".appearance-badge.is-warn"),
    ).toHaveLength(1);
    expect(cardFor("mist").querySelectorAll(".appearance-badge")).toHaveLength(0);
  });
});

describe("AppearanceModal custom theme toolbar", () => {
  it("enables desktop actions and shows the empty state", async () => {
    const props = await renderModal();
    const buttons = [
      "导入 CSS…",
      "新建主题…",
      "重新加载",
      "打开主题文件夹",
    ];
    for (const label of buttons) {
      expect(buttonByText(dialog(), label).disabled, label).toBe(false);
    }
    expect(dialog().querySelector(".appearance-empty")?.textContent).toBe(
      "还没有自定义主题。点击「导入 CSS…」选择本地 .css 文件，或「新建主题…」从模板开始。",
    );
    expect(dialog().querySelector(".appearance-browser-note")).toBeNull();

    await click(buttonByText(dialog(), "导入 CSS…"));
    expect(props.onImportTheme).toHaveBeenCalledTimes(1);
    await click(buttonByText(dialog(), "重新加载"));
    expect(props.onReloadThemes).toHaveBeenCalledTimes(1);
    await click(buttonByText(dialog(), "打开主题文件夹"));
    expect(props.onOpenThemesDir).toHaveBeenCalledTimes(1);
  });

  it("shows the desktop-only note and disables all actions in browser preview", async () => {
    const props = await renderModal({
      isDesktop: false,
      customThemes: [fileInfo("my-theme")],
      ignored: [{ fileName: "a.txt", reason: "不是 .css 文件" }],
    });
    for (const label of ["导入 CSS…", "新建主题…", "重新加载", "打开主题文件夹"]) {
      expect(buttonByText(dialog(), label).disabled, label).toBe(true);
    }
    expect(dialog().querySelector(".appearance-browser-note")?.textContent).toBe(
      "自定义 CSS 主题仅在桌面版可用",
    );
    expect(dialog().querySelector(".appearance-empty")).toBeNull();
    expect(dialog().querySelector(".appearance-theme-list")).toBeNull();
    expect(dialog().querySelector(".appearance-ignored")).toBeNull();

    await click(buttonByText(dialog(), "导入 CSS…"));
    expect(props.onImportTheme).not.toHaveBeenCalled();
  });
});

describe("AppearanceModal custom theme rows", () => {
  it("renders names, sizes, statuses, dots, disabled states and row actions", async () => {
    const validCss =
      "/* noteva-theme name: 我的主题 */\n:root { --bg-canvas: #fafafa; --text-primary: #111111; --accent: #2563eb; }\nh1 { color: var(--text-primary); }";
    const parsed = new Map<string, ThemeParseResult>();
    const valid = parseThemeCss(validCss, "my-theme");
    const okOther = parseThemeCss("h1 { color: red; }", "other-theme");
    const withIssues = parseThemeCss("h1 { color: red; position: fixed; }", "issue-theme");
    const forbidden = parseThemeCss("h1 { background: url(x); }", "forbidden-theme");
    const override = parseThemeCss("h1 { color: blue; }", "paper");
    parsed.set("my-theme", valid);
    parsed.set("other-theme", okOther);
    parsed.set("issue-theme", withIssues);
    parsed.set("forbidden-theme", forbidden);
    parsed.set("big-theme", {
      ok: false,
      reason: "too-large",
      message: "主题文件超过 64 KiB 上限，请精简后再试",
    });
    parsed.set("enc-theme", {
      ok: false,
      reason: "invalid-encoding",
      message: "主题文件无法读取（不是有效的文本）",
    });
    parsed.set("invalid-theme", {
      ok: false,
      reason: "invalid",
      message: "主题标识无效（仅允许小写字母、数字与连字符，且不能是保留名）",
    });
    parsed.set("paper", override);

    const themeDisplayName = vi.fn((id: string) =>
      id === "unloaded-theme" ? "回退显示名" : id,
    );
    const props = await renderModal({
      settings: { preset: "my-theme", colorScheme: "dark" },
      effectivePreset: "my-theme",
      resolved: "dark",
      parsed,
      themeDisplayName,
      customThemes: [
        fileInfo("my-theme", 2048),
        fileInfo("other-theme", 1024),
        fileInfo("issue-theme", 1024),
        fileInfo("forbidden-theme", 1024),
        fileInfo("big-theme", 1024),
        fileInfo("enc-theme", 1024),
        fileInfo("invalid-theme", 1024),
        fileInfo("unloaded-theme", 1024),
        fileInfo("paper", 1024),
      ],
      onReadThemeSource: vi.fn(async () => null),
    });

    expect(valid.ok).toBe(true);
    if (!valid.ok) return;

    const myRow = rowFor("my-theme");
    expect(myRow.classList.contains("is-active")).toBe(true);
    expect(myRow.querySelector(".appearance-theme-name")?.textContent).toBe("我的主题");
    expect(myRow.querySelector(".appearance-theme-sub")?.textContent).toBe(
      "my-theme · 2.0 KB",
    );
    expect(myRow.querySelector(".appearance-theme-status")?.textContent).toBe("生效中");
    expect(myRow.querySelector(".appearance-theme-status")?.classList.contains("is-active")).toBe(
      true,
    );
    const dots = Array.from(myRow.querySelectorAll<HTMLElement>(".appearance-dot"));
    expect(dots).toHaveLength(3);
    for (const dot of dots) expect(dot.style.backgroundColor).not.toBe("");
    await click(myRow.querySelector(".appearance-theme-main") as HTMLElement);
    expect(props.onSelectPreset).toHaveBeenCalledWith("my-theme");
    expect(buttonByText(myRow, "编辑")).toBeTruthy();
    expect(buttonByText(myRow, "删除")).toBeTruthy();
    expect(() => buttonByText(myRow, "恢复默认")).toThrow();
    await click(buttonByText(myRow, "编辑"));
    expect(props.onReadThemeSource).toHaveBeenCalledWith("my-theme");
    await click(buttonByText(myRow, "删除"));
    expect(props.onDeleteTheme).toHaveBeenCalledWith("my-theme");

    const otherRow = rowFor("other-theme");
    expect(otherRow.querySelector(".appearance-theme-status")?.textContent).toBe("可用");
    expect(otherRow.querySelector(".appearance-theme-name")?.textContent).toBe("other-theme");
    expect(otherRow.querySelector(".appearance-theme-dots")).toBeNull();

    const issueRow = rowFor("issue-theme");
    expect(issueRow.querySelector(".appearance-theme-status")?.textContent).toBe(
      "可用 · 1 项未生效",
    );
    expect(issueRow.querySelector(".appearance-theme-status")?.getAttribute("title")).toBe(
      "1 项未生效",
    );

    const forbiddenMessage =
      "自定义主题不允许 url() 资源引用（第 1 行）；图片请使用文档自身资源，主题只改样式";
    const forbiddenRow = rowFor("forbidden-theme");
    expect(forbiddenRow.querySelector(".appearance-theme-status")?.textContent).toBe(
      `被禁止：${forbiddenMessage}`,
    );
    expect(forbiddenRow.querySelector(".appearance-theme-status")?.classList.contains("is-error")).toBe(
      true,
    );
    const forbiddenMain = forbiddenRow.querySelector(
      ".appearance-theme-main",
    ) as HTMLButtonElement;
    expect(forbiddenMain.disabled).toBe(true);
    expect(forbiddenMain.getAttribute("title")).toBe(forbiddenMessage);
    await click(forbiddenMain);
    expect(props.onSelectPreset).toHaveBeenCalledTimes(1);

    expect(rowFor("big-theme").querySelector(".appearance-theme-status")?.textContent).toBe(
      "未加载：文件超过 64 KiB",
    );
    expect((rowFor("big-theme").querySelector(".appearance-theme-main") as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(rowFor("enc-theme").querySelector(".appearance-theme-status")?.textContent).toBe(
      "未加载：编码不是 UTF-8",
    );
    expect(rowFor("invalid-theme").querySelector(".appearance-theme-status")?.textContent).toBe(
      "未加载：主题标识无效（仅允许小写字母、数字与连字符，且不能是保留名）",
    );

    const unloadedRow = rowFor("unloaded-theme");
    expect(unloadedRow.querySelector(".appearance-theme-name")?.textContent).toBe(
      "回退显示名",
    );
    expect(unloadedRow.querySelector(".appearance-theme-status")?.textContent).toBe(
      "未加载：尚未读取",
    );
    expect(unloadedRow.querySelector(".appearance-theme-status")?.classList.contains("is-error")).toBe(
      true,
    );
    expect(themeDisplayName).toHaveBeenCalledWith("unloaded-theme");

    const paperRow = rowFor("paper");
    expect(paperRow.querySelector(".appearance-theme-status")?.textContent).toBe("可用");
    await click(buttonByText(paperRow, "恢复默认"));
    expect(props.onDeleteTheme).toHaveBeenCalledWith("paper");
    expect(props.onDeleteTheme).toHaveBeenCalledTimes(2);
  });

  it("opens the editor for edit and new flows and guards missing sources", async () => {
    const parsed = new Map<string, ThemeParseResult>();
    parsed.set("my-theme", parseThemeCss("h1 { color: red; }", "my-theme"));
    const onReadThemeSource = vi.fn(async (id: string): Promise<CustomThemeSource | null> =>
      id === "my-theme"
        ? {
            id,
            css: "h1 { color: red; }",
            sha256: "sha-1",
            sizeBytes: 19,
            modifiedMs: 10,
          }
        : null,
    );
    const onSaveTheme = vi.fn(async (): Promise<SaveThemeResult> => ({ ok: true }));
    const props = await renderModal({
      parsed,
      customThemes: [fileInfo("my-theme")],
      onReadThemeSource,
      onSaveTheme,
    });

    // Missing source → editor does not open.
    onReadThemeSource.mockResolvedValueOnce(null);
    await act(async () => {
      buttonByText(rowFor("my-theme"), "编辑").click();
      await flush();
    });
    await advance(0);
    expect(dialogs()).toHaveLength(1);

    await act(async () => {
      buttonByText(rowFor("my-theme"), "编辑").click();
      await flush();
    });
    await advance(0);
    expect(onReadThemeSource).toHaveBeenCalledWith("my-theme");
    expect(dialogs()).toHaveLength(2);
    const editor = dialogs()[1];
    expect(editor.querySelector("h3")?.textContent).toBe("编辑 CSS 主题");
    const input = editor.querySelector<HTMLInputElement>('input[type="text"]');
    expect(input?.value).toBe("my-theme");
    expect(input?.disabled).toBe(true);
    const editArea = editor.querySelector("textarea") as HTMLTextAreaElement;
    expect(editArea.value).toBe("h1 { color: red; }");

    // While the editor is on top, Esc must not close the appearance modal.
    const areaSetter = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )?.set;
    await act(async () => {
      areaSetter?.call(editArea, "h1 { color: blue; }");
      editArea.dispatchEvent(new Event("input", { bubbles: true }));
      await flush();
    });
    mocks.confirmAction.mockResolvedValueOnce(false);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await act(async () => {
      await flush();
    });
    expect(mocks.confirmAction).toHaveBeenCalledWith({
      title: "放弃未保存的修改？",
      destructive: true,
    });
    expect(dialogs()).toHaveLength(2);
    expect(props.onClose).not.toHaveBeenCalled();

    // Confirming cancel closes only the editor.
    mocks.confirmAction.mockResolvedValueOnce(true);
    await click(buttonByText(editor, "取消"));
    expect(dialogs()).toHaveLength(1);
    expect(props.onClose).not.toHaveBeenCalled();

    // New theme flow opens the template editor and forwards save options.
    await click(buttonByText(dialog(), "新建主题…"));
    expect(dialogs()).toHaveLength(2);
    const newEditor = dialogs()[1];
    expect(newEditor.querySelector("h3")?.textContent).toBe("新建 CSS 主题");
    expect(newEditor.querySelector("textarea")?.value).toBe(THEME_TEMPLATE_CSS);
    await click(buttonByText(newEditor, "取消"));
    expect(dialogs()).toHaveLength(1);

    // Saving through the editor forwards onSaveTheme with apply=true.
    await click(buttonByText(dialog(), "新建主题…"));
    const saveEditor = dialogs()[1];
    const idField = saveEditor.querySelector<HTMLInputElement>('input[type="text"]');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(idField, "new-theme");
      idField?.dispatchEvent(new Event("input", { bubbles: true }));
      await flush();
    });
    await advance(200);
    await click(buttonByText(saveEditor, "保存"));
    expect(onSaveTheme).toHaveBeenCalledWith("new-theme", THEME_TEMPLATE_CSS, {
      apply: true,
    });
    expect(dialogs()).toHaveLength(1);
  });
});

describe("AppearanceModal disclosure panels", () => {
  it("shows the ignored files details", async () => {
    await renderModal({
      customThemes: [fileInfo("my-theme")],
      ignored: [
        { fileName: "notes.txt", reason: "不是 .css 文件" },
        { fileName: "night.css", reason: "与保留名冲突" },
      ],
      parsed: new Map([["my-theme", parseThemeCss("h1 { color: red; }", "my-theme")]]),
    });
    const details = dialog().querySelector<HTMLDetailsElement>(".appearance-ignored");
    expect(details?.querySelector("summary")?.textContent).toBe(
      "文件夹中另有 2 个文件被忽略",
    );
    const items = Array.from(details?.querySelectorAll("li") ?? []).map(
      (item) => item.textContent,
    );
    expect(items).toEqual([
      "notes.txt — 不是 .css 文件",
      "night.css — 与保留名冲突",
    ]);
  });

  it("shows active issues with formatting and the remaining-count row", async () => {
    const issues = [
      {
        line: 3,
        kind: "unsupported-property" as const,
        property: "position",
        message: "属性不在允许列表",
      },
      {
        line: 4,
        kind: "unsupported-selector" as const,
        selector: "body",
        message: "选择器不在允许列表",
      },
    ];
    await renderModal({ activeIssues: issues, activeIssueTotal: 5 });
    const details = dialog().querySelector<HTMLDetailsElement>(".appearance-issues");
    expect(details?.querySelector("summary")?.textContent).toBe("未生效项（5）");
    const items = Array.from(details?.querySelectorAll("li") ?? []).map(
      (item) => item.textContent,
    );
    expect(items).toEqual([
      formatThemeIssue(issues[0]),
      formatThemeIssue(issues[1]),
      "另有 3 项未列出",
    ]);
    expect(formatThemeIssue(issues[0])).toBe("第 3 行 · position：属性不在允许列表");
    expect(formatThemeIssue(issues[1])).toBe("第 4 行 · body：选择器不在允许列表");
  });

  it("omits the remaining row when all issues are shown and hides panel when empty", async () => {
    const issues = [
      {
        line: 1,
        kind: "unsupported-at-rule" as const,
        message: "@media 不支持",
      },
    ];
    await renderModal({ activeIssues: issues, activeIssueTotal: 1 });
    const details = dialog().querySelector(".appearance-issues");
    expect(details?.querySelectorAll("li")).toHaveLength(1);
    expect(details?.textContent).not.toContain("另有");

    const mounted = root as Root;
    root = null;
    await act(async () => {
      mounted.unmount();
      await flush();
    });
    document.body.innerHTML = "";
    container?.remove();
    container = null;
    await renderModal();
    expect(dialog().querySelector(".appearance-issues")).toBeNull();
  });
});

describe("AppearanceModal keyboard and focus trap", () => {
  it("closes on Esc, ignores IME composition and confirm dialogs", async () => {
    const props = await renderModal();
    const composing = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(composing, "isComposing", { value: true });
    window.dispatchEvent(composing);
    const keyCode229 = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(keyCode229, "keyCode", { value: 229 });
    window.dispatchEvent(keyCode229);
    await act(async () => {
      await flush();
    });
    expect(props.onClose).not.toHaveBeenCalled();

    const confirm = document.createElement("div");
    confirm.className = "confirm-dialog";
    document.body.appendChild(confirm);
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    await act(async () => {
      await flush();
    });
    expect(props.onClose).not.toHaveBeenCalled();
    confirm.remove();

    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    await act(async () => {
      await flush();
    });
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("traps Tab and Shift+Tab inside the dialog", async () => {
    await renderModal();
    await advance(0);
    const card = dialog();
    const focusables = Array.from(
      card.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    );
    expect(focusables.length).toBeGreaterThan(2);
    const first = focusables[0];
    const last = focusables[focusables.length - 1];

    last.focus();
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }),
    );
    expect(document.activeElement).toBe(first);

    first.focus();
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Tab",
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(document.activeElement).toBe(last);
  });
});
