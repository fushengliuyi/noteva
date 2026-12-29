// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StatusBar } from "./StatusBar";
import {
  resetVimStatusStoreForTests,
  setVimModeStatus,
} from "../core/vimStatusStore";
import {
  clearMultiCursorStatus,
  resetMultiCursorStatusStoreForTests,
  setMultiCursorCount,
} from "../core/multiCursorStatusStore";
import { quickNoteStatusSummary } from "../core/quickNote";
import type { FolderZipJobState } from "../core/folderZipExport";
import type { OpenPresentation, TraySettingsView } from "../ipc/commands";

let container: HTMLDivElement | null = null;
let root: Root | null = null;

beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("__APP_VERSION__", "0.0.0-test");
});

afterEach(() => {
  resetVimStatusStoreForTests();
  resetMultiCursorStatusStoreForTests();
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
  vi.unstubAllGlobals();
});

interface StatusBarOverrides {
  folderName?: string | null;
  exportingFolder?: boolean;
  folderZipJob?: FolderZipJobState | null;
  appearancePresetLabel?: string;
  appearanceResolved?: "light" | "dark";
  appearanceColorMode?: "light" | "dark" | "system";
  readingShortcut?: string | null;
  paragraphFocusShortcut?: string | null;
  focusShortcut?: string | null;
  quickNoteSummary?: string;
  openPresentation?: OpenPresentation;
  traySettings?: TraySettingsView;
  isDesktopRuntime?: boolean;
  onOpenEditorPrefs?: () => void;
  vimMode?: boolean;
  onDisableVimMode?: () => void;
}

function renderStatusBar(
  menuButtonRef?: { current: HTMLButtonElement | null },
  overrides: StatusBarOverrides = {},
) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const noop = vi.fn();
  const onOpenTemplates = vi.fn();
  const onOpenImportWizard = vi.fn();
  const onExportFolderZip = vi.fn();
  const onCancelFolderZip = vi.fn();
  const onOpenAppearance = vi.fn();
  const onSetColorScheme = vi.fn();
  const onOpenQuickNote = vi.fn();
  const onOpenEditorPrefs = overrides.onOpenEditorPrefs ?? vi.fn();
  const onSetOpenPresentation = vi.fn();
  const onSetTraySettings = vi.fn();
  const onDisableVimMode = overrides.onDisableVimMode ?? vi.fn();
  act(() => {
    root!.render(
      createElement(StatusBar, {
        menuButtonRef,
        session: null,
        markdownSourceMode: false,
        htmlPreviewMode: false,
        appearancePresetLabel: overrides.appearancePresetLabel ?? "宣纸白",
        appearanceResolved: overrides.appearanceResolved ?? "light",
        appearanceColorMode: overrides.appearanceColorMode ?? "light",
        focusMode: false,
        paragraphFocus: false,
        typewriterMode: false,
        docInfoRow: false,
        pageWidth: "standard",
        editorZoom: 100,
        readingMode: false,
        vimMode: overrides.vimMode ?? false,
        onDisableVimMode,
        commentsOnDemand: false,
        commentCreateDisabledReason: null,
        onCommentDocument: noop,
        onToggleCommentsOnDemand: noop,
        rootLabel: "未打开文件夹",
        checkingUpdates: false,
        autoCheckUpdates: false,
        availableUpdateVersion: null,
        onToggleMarkdownSourceMode: noop,
        onToggleHtmlPreview: noop,
        onToggleReadingMode: noop,
        readingShortcut: overrides.readingShortcut ?? null,
        paragraphFocusShortcut: overrides.paragraphFocusShortcut ?? null,
        focusShortcut: overrides.focusShortcut ?? null,
        onSaveAs: noop,
        onCycleEncoding: noop,
        onToggleEol: noop,
        onOpenAppearance,
        onSetColorScheme,
        onToggleFocusMode: noop,
        onToggleParagraphFocus: noop,
        onToggleTypewriterMode: noop,
        onToggleDocInfoRow: noop,
        onCyclePageWidth: noop,
        onResetEditorZoom: noop,
        onOpenShortcuts: noop,
        onOpenQuickNote,
        onOpenEditorPrefs: overrides.onOpenEditorPrefs,
        quickNoteSummary: overrides.quickNoteSummary,
        openPresentation: overrides.openPresentation,
        onSetOpenPresentation,
        traySettings: overrides.traySettings,
        onSetTraySettings: overrides.traySettings
          ? onSetTraySettings
          : undefined,
        isDesktopRuntime: overrides.isDesktopRuntime ?? false,
        onCopyRichText: noop,
        onExportHtml: noop,
        onExportMarkdown: noop,
        folderName: overrides.folderName ?? null,
        exportingFolder: overrides.exportingFolder ?? false,
        onExportFolderZip,
        folderZipJob: overrides.folderZipJob ?? null,
        onCancelFolderZip,
        onPrint: noop,
        onRevealInExplorer: noop,
        onCopyFilePath: noop,
        onCheckUpdates: noop,
        onToggleAutoCheckUpdates: noop,
        onOpenUpdate: noop,
        onOpenTrash: noop,
        onOpenTemplates,
        onOpenImportWizard,
      }),
    );
  });
  const vim = document.querySelector<HTMLButtonElement>(".status-vim-badge");
  void vim;
  return {
    onOpenTemplates,
    onOpenImportWizard,
    onExportFolderZip,
    onCancelFolderZip,
    onOpenAppearance,
    onSetColorScheme,
    onOpenQuickNote,
    onOpenEditorPrefs,
    onSetOpenPresentation,
    onSetTraySettings,
    onDisableVimMode,
  };
}

function openOverflowMenu() {
  const trigger = container!.querySelector<HTMLButtonElement>(
    'button[aria-haspopup="menu"]',
  );
  expect(trigger).toBeTruthy();
  act(() => {
    trigger!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  return document.body.querySelector<HTMLElement>('[role="menu"]');
}

function clickText(menu: HTMLElement, text: string) {
  const button = Array.from(menu.querySelectorAll<HTMLButtonElement>("button")).find(
    (candidate) => candidate.textContent?.includes(text),
  );
  expect(button).toBeTruthy();
  act(() => {
    button!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

describe("StatusBar import wizard entry", () => {
  it("lists the import entry after the template entry in the 新建 section", () => {
    renderStatusBar();
    const menu = openOverflowMenu();
    expect(menu).toBeTruthy();
    const newSection = Array.from(menu!.children).find(
      (child) => child.textContent?.trim() === "新建",
    );
    expect(newSection?.textContent).toContain("新建");
    const labels = Array.from(menu!.querySelectorAll("button")).map(
      (button) => button.textContent?.trim() ?? "",
    );
    const templateIndex = labels.findIndex((label) =>
      label.includes("从模板新建…"),
    );
    const importIndex = labels.findIndex((label) =>
      label.includes("从其他应用导入…"),
    );
    expect(templateIndex).toBeGreaterThanOrEqual(0);
    expect(importIndex).toBe(templateIndex + 1);
  });

  it("invokes onOpenImportWizard and closes the menu", () => {
    const { onOpenImportWizard, onOpenTemplates } = renderStatusBar();
    const menu = openOverflowMenu();
    clickText(menu!, "从其他应用导入…");
    expect(onOpenImportWizard).toHaveBeenCalledTimes(1);
    expect(onOpenTemplates).not.toHaveBeenCalled();
    expect(document.body.querySelector('[role="menu"]')).toBeNull();
  });

  it("exposes the overflow trigger through menuButtonRef for focus return", () => {
    const menuButtonRef: { current: HTMLButtonElement | null } = { current: null };
    renderStatusBar(menuButtonRef);
    const trigger = container!.querySelector<HTMLButtonElement>(
      'button[aria-haspopup="menu"]',
    );
    expect(menuButtonRef.current).toBe(trigger);
    openOverflowMenu();
    expect(menuButtonRef.current).toBe(trigger);
    expect(menuButtonRef.current?.isConnected).toBe(true);
  });
});

describe("StatusBar folder ZIP export entry", () => {
  it("hides the folder section when no folder is open", () => {
    renderStatusBar(undefined, { folderName: null });
    const menu = openOverflowMenu();
    expect(menu).toBeTruthy();
    expect(menu!.textContent).not.toContain("导出文件夹为 ZIP…");
    const sections = Array.from(
      menu!.querySelectorAll(".status-menu-section"),
    ).map((node) => node.textContent?.trim());
    expect(sections).not.toContain("文件夹");
  });

  it("renders the folder section and entry when a folder is open", () => {
    const { onExportFolderZip } = renderStatusBar(undefined, {
      folderName: "日志",
    });
    const menu = openOverflowMenu();
    const sections = Array.from(
      menu!.querySelectorAll(".status-menu-section"),
    );
    const folderSection = sections.find(
      (node) => node.textContent?.trim() === "文件夹",
    );
    expect(folderSection).toBeTruthy();
    expect(menu!.textContent).toContain("导出文件夹为 ZIP…");

    clickText(menu!, "导出文件夹为 ZIP…");
    expect(onExportFolderZip).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector('[role="menu"]')).toBeNull();
  });

  it("disables the entry and shows busy value while exporting", () => {
    renderStatusBar(undefined, { folderName: "日志", exportingFolder: true });
    const menu = openOverflowMenu();
    const button = Array.from(
      menu!.querySelectorAll<HTMLButtonElement>("button"),
    ).find((candidate) =>
      candidate.textContent?.includes("导出文件夹为 ZIP…"),
    );
    expect(button).toBeTruthy();
    expect(button!.disabled).toBe(true);
    expect(button!.textContent).toContain("正在导出…");
  });
});

describe("StatusBar folder ZIP progress", () => {
  const scanningJob: FolderZipJobState = {
    jobId: "zip-1",
    folderName: "日志",
    phase: "scanning",
    processed: 0,
    total: 0,
    currentRelPath: null,
    cancelRequested: false,
  };

  const writingJob: FolderZipJobState = {
    ...scanningJob,
    phase: "writing",
    processed: 1234,
    total: 5000,
    currentRelPath: "a.md",
  };

  it("renders no status job DOM at rest", () => {
    renderStatusBar();
    expect(container!.querySelector(".status-job")).toBeNull();
    expect(container!.querySelector('[role="status"]')).toBeNull();
    expect(container!.querySelector('[role="progressbar"]')).toBeNull();
  });

  it("renders a scanning status with valuetext only and a sibling cancel button", () => {
    const { onCancelFolderZip } = renderStatusBar(undefined, {
      folderZipJob: scanningJob,
    });
    const status = container!.querySelector<HTMLElement>('[role="status"]');
    expect(status).toBeTruthy();
    expect(status!.classList.contains("status-job")).toBe(true);
    expect(status!.getAttribute("aria-live")).toBe("polite");

    const progressbar = container!.querySelector<HTMLElement>(
      '[role="progressbar"]',
    );
    expect(progressbar).toBeTruthy();
    expect(progressbar!.classList.contains("status-job-track")).toBe(true);
    expect(progressbar!.getAttribute("aria-label")).toBe("正在导出文件夹");
    expect(progressbar!.getAttribute("aria-valuetext")).toBe("正在扫描…");
    expect(progressbar!.hasAttribute("aria-valuemin")).toBe(false);
    expect(progressbar!.hasAttribute("aria-valuemax")).toBe(false);
    expect(progressbar!.hasAttribute("aria-valuenow")).toBe(false);

    const text = progressbar!.querySelector<HTMLElement>(".status-job-text");
    expect(text?.textContent).toBe("正在扫描…");
    expect(status!.querySelector(".status-job-spinner")).toBeTruthy();

    const cancel = status!.querySelector<HTMLButtonElement>(
      "button.status-job-cancel",
    );
    expect(cancel).toBeTruthy();
    expect(cancel!.parentElement).toBe(progressbar!.parentElement);
    expect(cancel!.tagName).toBe("BUTTON");
    expect(cancel!.disabled).toBe(false);
    expect(cancel!.textContent).toBe("取消");
    act(() => {
      cancel!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onCancelFolderZip).toHaveBeenCalledTimes(1);
  });

  it("renders writing progress values on the track and a title on the text", () => {
    renderStatusBar(undefined, { folderZipJob: writingJob });
    const progressbar = container!.querySelector<HTMLElement>(
      '[role="progressbar"]',
    );
    expect(progressbar).toBeTruthy();
    expect(progressbar!.getAttribute("aria-valuemin")).toBe("0");
    expect(progressbar!.getAttribute("aria-valuemax")).toBe("5000");
    expect(progressbar!.getAttribute("aria-valuenow")).toBe("1234");
    expect(progressbar!.hasAttribute("aria-valuetext")).toBe(false);
    const text = progressbar!.querySelector<HTMLElement>(".status-job-text");
    expect(text?.textContent).toBe("正在导出「日志」 1,234/5,000");
    expect(text?.getAttribute("title")).toBe("正在导出「日志」 1,234/5,000");
  });

  it("disables the cancel button and changes its label once cancellation is requested", () => {
    renderStatusBar(undefined, {
      folderZipJob: { ...writingJob, cancelRequested: true },
    });
    const cancel = container!.querySelector<HTMLButtonElement>(
      "button.status-job-cancel",
    );
    expect(cancel).toBeTruthy();
    expect(cancel!.disabled).toBe(true);
    expect(cancel!.textContent).toBe("正在取消…");
  });
});

describe("StatusBar appearance entry", () => {
  it("renders the appearance button with preset label, title and aria-label", () => {
    const { onOpenAppearance } = renderStatusBar();
    const button = container!.querySelector<HTMLButtonElement>(
      'button[title="外观"]',
    );
    expect(button).toBeTruthy();
    expect(button!.getAttribute("aria-label")).toBe("外观设置");
    expect(button!.textContent).toContain("宣纸白");
    expect(button!.textContent).not.toContain("深色");
    act(() => {
      button!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onOpenAppearance).toHaveBeenCalledTimes(1);
  });

  it("appends the dark marker only for a resolved dark scheme", () => {
    renderStatusBar(undefined, {
      appearancePresetLabel: "雾灰青",
      appearanceResolved: "dark",
      appearanceColorMode: "system",
    });
    const button = container!.querySelector<HTMLButtonElement>(
      'button[title="外观"]',
    );
    expect(button!.textContent).toContain("雾灰青 · 深色");
  });

  it("lists the 外观 section between 界面 and 导航 with current-state badges", () => {
    renderStatusBar(undefined, {
      appearancePresetLabel: "纸感",
      appearanceResolved: "dark",
      appearanceColorMode: "dark",
    });
    const menu = openOverflowMenu();
    expect(menu).toBeTruthy();
    const sections = Array.from(
      menu!.querySelectorAll(".status-menu-section"),
    ).map((node) => node.textContent?.trim());
    const uiIndex = sections.indexOf("界面");
    const appearanceIndex = sections.indexOf("外观");
    const navIndex = sections.indexOf("导航");
    expect(uiIndex).toBeGreaterThanOrEqual(0);
    expect(sections[uiIndex + 1]).toBe("打开文件时窗口显示在");
    expect(appearanceIndex).toBe(uiIndex + 2);
    expect(navIndex).toBe(appearanceIndex + 1);

    const buttons = Array.from(menu!.querySelectorAll("button"));
    const appearanceRow = buttons.find((button) =>
      button.textContent?.includes("外观设置…"),
    );
    expect(appearanceRow?.textContent).toContain("纸感 · 深色");
    const darkRow = buttons.find((button) =>
      button.textContent?.trim().startsWith("深色"),
    );
    const lightRow = buttons.find((button) =>
      button.textContent?.trim().startsWith("浅色"),
    );
    const systemRow = buttons.find((button) =>
      button.textContent?.trim().startsWith("跟随系统"),
    );
    expect(darkRow?.textContent).toContain("当前");
    expect(lightRow?.textContent).not.toContain("当前");
    expect(systemRow?.textContent).not.toContain("当前");
  });

  it("opens the appearance modal and sets color schemes from the menu", () => {
    const { onOpenAppearance, onSetColorScheme } = renderStatusBar();
    const clickScheme = (menu: HTMLElement, label: string) => {
      const button = Array.from(
        menu.querySelectorAll<HTMLButtonElement>("button"),
      ).find((candidate) =>
        candidate.textContent?.trim().startsWith(label),
      );
      expect(button).toBeTruthy();
      act(() => {
        button!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
    };
    let menu = openOverflowMenu();
    clickText(menu!, "外观设置…");
    expect(onOpenAppearance).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector('[role="menu"]')).toBeNull();

    menu = openOverflowMenu();
    clickScheme(menu!, "浅色");
    expect(onSetColorScheme).toHaveBeenCalledWith("light");
    menu = openOverflowMenu();
    clickScheme(menu!, "深色");
    expect(onSetColorScheme).toHaveBeenCalledWith("dark");
    menu = openOverflowMenu();
    clickScheme(menu!, "跟随系统");
    expect(onSetColorScheme).toHaveBeenCalledWith("system");
    expect(onOpenAppearance).toHaveBeenCalledTimes(1);
  });
});

describe("StatusBar shortcut hints", () => {
  it("renders reading, paragraph focus and focus mode shortcuts from props", () => {
    renderStatusBar(undefined, {
      readingShortcut: "Ctrl+Alt+R",
      paragraphFocusShortcut: "F9",
      focusShortcut: null,
    });
    const menu = openOverflowMenu();
    const findButton = (label: string) =>
      Array.from(menu!.querySelectorAll<HTMLButtonElement>("button")).find(
        (button) => button.textContent?.trim().startsWith(label),
      );
    expect(
      findButton("阅读模式")?.querySelector(".status-menu-value")?.textContent,
    ).toBe("Ctrl+Alt+R");
    expect(
      findButton("段落专注")?.querySelector(".status-menu-value")?.textContent,
    ).toBe("F9");
    expect(
      findButton("专注模式")?.querySelector(".status-menu-value"),
    ).toBeNull();
  });

  it("omits all three values when shortcuts are null or absent", () => {
    renderStatusBar();
    const menu = openOverflowMenu();
    for (const label of ["阅读模式", "段落专注", "专注模式"]) {
      const button = Array.from(
        menu!.querySelectorAll<HTMLButtonElement>("button"),
      ).find((candidate) => candidate.textContent?.trim().startsWith(label));
      expect(button).toBeTruthy();
      expect(button!.querySelector(".status-menu-value")).toBeNull();
    }
  });
});

describe("StatusBar quick note entry", () => {
  it("lists 速记设置… right after 快捷键速查 in the 界面 section", () => {
    renderStatusBar();
    const menu = openOverflowMenu();
    const labels = Array.from(menu!.querySelectorAll("button")).map(
      (button) => button.textContent?.trim() ?? "",
    );
    const shortcutsIndex = labels.findIndex((label) =>
      label.startsWith("快捷键速查"),
    );
    const quickNoteIndex = labels.findIndex((label) =>
      label.startsWith("速记设置…"),
    );
    expect(shortcutsIndex).toBeGreaterThanOrEqual(0);
    expect(quickNoteIndex).toBe(shortcutsIndex + 1);
    expect(labels[quickNoteIndex]).toContain("未启用");

    const sections = Array.from(
      menu!.querySelectorAll(".status-menu-section"),
    ).map((node) => node.textContent?.trim());
    const uiIndex = sections.indexOf("界面");
    expect(uiIndex).toBeGreaterThanOrEqual(0);
    expect(sections[uiIndex + 1]).toBe("打开文件时窗口显示在");
    expect(sections[uiIndex + 2]).toBe("外观");
  });

  it("invokes onOpenQuickNote and closes the menu", () => {
    const { onOpenQuickNote } = renderStatusBar();
    const menu = openOverflowMenu();
    clickText(menu!, "速记设置…");
    expect(onOpenQuickNote).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector('[role="menu"]')).toBeNull();
  });

  it("renders the three quick-note summary states through status-menu-value", () => {
    const baseSettings = {
      v: 1 as const,
      enabled: false,
      shortcut: "Mod+Alt+N",
      targetDir: null,
      saveMode: "newFile" as const,
    };
    const states = [
      quickNoteStatusSummary(baseSettings, {
        hotkeyActive: false,
        lastError: null,
      }),
      quickNoteStatusSummary(
        { ...baseSettings, enabled: true },
        { hotkeyActive: true, lastError: null },
      ),
      quickNoteStatusSummary(
        { ...baseSettings, enabled: true },
        { hotkeyActive: false, lastError: "热键被占用" },
      ),
    ];
    expect(states).toEqual(["未启用", "已启用 · Ctrl+Alt+N", "未生效"]);
    for (const summary of states) {
      renderStatusBar(undefined, { quickNoteSummary: summary });
      const menu = openOverflowMenu();
      const row = Array.from(menu!.querySelectorAll("button")).find((button) =>
        button.textContent?.includes("速记设置…"),
      );
      expect(row?.querySelector(".status-menu-value")?.textContent).toBe(summary);
      act(() => {
        root?.unmount();
      });
      root = null;
      container?.remove();
      container = null;
      document.body.innerHTML = "";
    }
  });
});

describe("StatusBar editor prefs entry", () => {
  it("lists 编辑偏好… right after 速记设置… when the callback is provided", () => {
    renderStatusBar(undefined, { onOpenEditorPrefs: vi.fn() });
    const menu = openOverflowMenu();
    const buttons = Array.from(menu!.querySelectorAll("button"));
    const labels = buttons.map((button) => button.textContent?.trim() ?? "");
    const quickNoteIndex = labels.findIndex((label) =>
      label.startsWith("速记设置…"),
    );
    const editorPrefsIndex = labels.findIndex((label) =>
      label.startsWith("编辑偏好…"),
    );
    expect(quickNoteIndex).toBeGreaterThanOrEqual(0);
    expect(editorPrefsIndex).toBe(quickNoteIndex + 1);
    expect(labels[editorPrefsIndex]).toBe("编辑偏好…");
    expect(labels[editorPrefsIndex + 1]).toMatch(/^另一块屏幕/);
  });

  it("omits the entry when the callback is not provided", () => {
    renderStatusBar();
    const menu = openOverflowMenu();
    expect(menu!.textContent).not.toContain("编辑偏好…");
  });

  it("invokes onOpenEditorPrefs and closes the menu", () => {
    const onOpenEditorPrefs = vi.fn();
    const { onOpenQuickNote } = renderStatusBar(undefined, { onOpenEditorPrefs });
    const menu = openOverflowMenu();
    clickText(menu!, "编辑偏好…");
    expect(onOpenEditorPrefs).toHaveBeenCalledTimes(1);
    expect(onOpenQuickNote).not.toHaveBeenCalled();
    expect(document.body.querySelector('[role="menu"]')).toBeNull();
  });
});

describe("StatusBar open presentation entry", () => {
  const labels = ["另一块屏幕", "当前屏幕", "只在后台切换"] as const;

  function findRow(menu: HTMLElement, label: string): HTMLButtonElement {
    const button = Array.from(
      menu.querySelectorAll<HTMLButtonElement>("button"),
    ).find((candidate) => candidate.textContent?.trim().startsWith(label));
    expect(button).toBeTruthy();
    return button!;
  }

  function resetRendered() {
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
  }

  it("renders the section title and three choices after 速记设置… in the 界面 section", () => {
    renderStatusBar();
    const menu = openOverflowMenu();
    expect(menu).toBeTruthy();
    const sections = Array.from(
      menu!.querySelectorAll(".status-menu-section"),
    ).map((node) => node.textContent?.trim());
    const uiIndex = sections.indexOf("界面");
    expect(uiIndex).toBeGreaterThanOrEqual(0);
    expect(sections[uiIndex + 1]).toBe("打开文件时窗口显示在");

    const menuButtons = Array.from(menu!.querySelectorAll("button"));
    const quickNoteIndex = menuButtons.findIndex((button) =>
      button.textContent?.includes("速记设置…"),
    );
    const firstChoiceIndex = menuButtons.findIndex((button) =>
      button.textContent?.trim().startsWith(labels[0]),
    );
    expect(quickNoteIndex).toBeGreaterThanOrEqual(0);
    expect(firstChoiceIndex).toBe(quickNoteIndex + 1);
    labels.forEach((label, index) => {
      expect(menuButtons[firstChoiceIndex + index]?.textContent?.trim()).toMatch(
        new RegExp(`^${label}(当前)?$`),
      );
    });
  });

  it("marks 另一块屏幕 current by default and follows openPresentation", () => {
    renderStatusBar();
    let menu = openOverflowMenu();
    expect(
      findRow(menu!, "另一块屏幕")
        .querySelector(".status-menu-value")
        ?.textContent,
    ).toBe("当前");
    expect(
      findRow(menu!, "当前屏幕").querySelector(".status-menu-value"),
    ).toBeNull();
    expect(
      findRow(menu!, "只在后台切换").querySelector(".status-menu-value"),
    ).toBeNull();
    resetRendered();

    renderStatusBar(undefined, { openPresentation: "currentScreen" });
    menu = openOverflowMenu();
    expect(
      findRow(menu!, "当前屏幕").querySelector(".status-menu-value")?.textContent,
    ).toBe("当前");
    expect(
      findRow(menu!, "另一块屏幕").querySelector(".status-menu-value"),
    ).toBeNull();
    expect(
      findRow(menu!, "只在后台切换").querySelector(".status-menu-value"),
    ).toBeNull();
    resetRendered();

    renderStatusBar(undefined, { openPresentation: "backgroundOnly" });
    menu = openOverflowMenu();
    expect(
      findRow(menu!, "只在后台切换")
        .querySelector(".status-menu-value")?.textContent,
    ).toBe("当前");
    expect(
      findRow(menu!, "另一块屏幕").querySelector(".status-menu-value"),
    ).toBeNull();
    expect(
      findRow(menu!, "当前屏幕").querySelector(".status-menu-value"),
    ).toBeNull();
  });

  it("calls onSetOpenPresentation once with backgroundOnly and closes the menu", () => {
    const { onSetOpenPresentation, onOpenQuickNote } = renderStatusBar();
    const menu = openOverflowMenu();
    clickText(menu!, "只在后台切换");
    expect(onSetOpenPresentation).toHaveBeenCalledTimes(1);
    expect(onSetOpenPresentation).toHaveBeenCalledWith("backgroundOnly");
    expect(onOpenQuickNote).not.toHaveBeenCalled();
    expect(document.body.querySelector('[role="menu"]')).toBeNull();
  });
});

describe("StatusBar tray entry", () => {
  function findRow(menu: HTMLElement, label: string): HTMLButtonElement {
    const button = Array.from(
      menu.querySelectorAll<HTMLButtonElement>("button"),
    ).find((candidate) => candidate.textContent?.trim().startsWith(label));
    expect(button).toBeTruthy();
    return button!;
  }

  function resetRendered() {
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
  }

  it("omits the entry when tray props are not passed", () => {
    renderStatusBar();
    const menu = openOverflowMenu();
    expect(menu?.textContent).not.toContain("关闭窗口时最小化到托盘");
  });

  it("renders the label and on/off value and toggles through onSetTraySettings", () => {
    const { onSetTraySettings } = renderStatusBar(undefined, {
      traySettings: {
        enabled: true,
        firstHintShown: false,
        trayAvailable: true,
      },
    });
    let menu = openOverflowMenu();
    let row = findRow(menu!, "关闭窗口时最小化到托盘");
    expect(row.disabled).toBe(false);
    expect(row.querySelector(".status-menu-value")?.textContent).toBe("开");
    expect(row.getAttribute("title")).toBeNull();
    clickText(menu!, "关闭窗口时最小化到托盘");
    expect(onSetTraySettings).toHaveBeenCalledTimes(1);
    expect(onSetTraySettings).toHaveBeenCalledWith({ enabled: false });
    expect(document.body.querySelector('[role="menu"]')).toBeNull();
    resetRendered();

    const second = renderStatusBar(undefined, {
      traySettings: {
        enabled: false,
        firstHintShown: true,
        trayAvailable: true,
      },
    });
    menu = openOverflowMenu();
    row = findRow(menu!, "关闭窗口时最小化到托盘");
    expect(row.querySelector(".status-menu-value")?.textContent).toBe("关");
    clickText(menu!, "关闭窗口时最小化到托盘");
    expect(second.onSetTraySettings).toHaveBeenCalledTimes(1);
    expect(second.onSetTraySettings).toHaveBeenCalledWith({ enabled: true });
    expect(document.body.querySelector('[role="menu"]')).toBeNull();
  });

  it("disables the entry with 不可用 and a title on desktop when tray is unavailable", () => {
    const { onSetTraySettings } = renderStatusBar(undefined, {
      traySettings: {
        enabled: true,
        firstHintShown: false,
        trayAvailable: false,
      },
      isDesktopRuntime: true,
    });
    const menu = openOverflowMenu();
    const row = findRow(menu!, "关闭窗口时最小化到托盘");
    expect(row.disabled).toBe(true);
    expect(row.querySelector(".status-menu-value")?.textContent).toBe("不可用");
    expect(row.getAttribute("title")).toBe("当前系统无法创建托盘图标");
    act(() => {
      row.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onSetTraySettings).not.toHaveBeenCalled();
  });

  it("stays toggleable in browser preview even when trayAvailable is false", () => {
    const { onSetTraySettings } = renderStatusBar(undefined, {
      traySettings: {
        enabled: true,
        firstHintShown: false,
        trayAvailable: false,
      },
      isDesktopRuntime: false,
    });
    const menu = openOverflowMenu();
    const row = findRow(menu!, "关闭窗口时最小化到托盘");
    expect(row.disabled).toBe(false);
    expect(row.querySelector(".status-menu-value")?.textContent).toBe("开");
    expect(row.getAttribute("title")).toBeNull();
    clickText(menu!, "关闭窗口时最小化到托盘");
    expect(onSetTraySettings).toHaveBeenCalledTimes(1);
    expect(onSetTraySettings).toHaveBeenCalledWith({ enabled: false });
    expect(document.body.querySelector('[role="menu"]')).toBeNull();
  });

  it("does not render the Vim badge when vimMode preference is off", () => {
    setVimModeStatus("doc-1", "normal");
    renderStatusBar(undefined, { vimMode: false });
    expect(document.querySelector(".status-vim-badge")).toBeNull();
  });

  it("does not render the Vim badge when no editor owns the status", () => {
    renderStatusBar(undefined, { vimMode: true });
    expect(document.querySelector(".status-vim-badge")).toBeNull();
  });

  it("renders the four Vim mode labels, data attribute, aria label and title", () => {
    const cases = [
      ["normal", "NORMAL", "Vim 模式：Normal（点击关闭 Vim 模式）"],
      ["insert", "INSERT", "Vim 模式：Insert（点击关闭 Vim 模式）"],
      ["visual", "VISUAL", "Vim 模式：Visual（点击关闭 Vim 模式）"],
      ["visual-line", "V-LINE", "Vim 模式：Visual-Line（点击关闭 Vim 模式）"],
    ] as const;
    for (const [mode, text, label] of cases) {
      resetVimStatusStoreForTests();
      if (root) {
        act(() => root!.unmount());
        root = null;
      }
      if (container) {
        container.remove();
        container = null;
      }
      document.body.innerHTML = "";
      setVimModeStatus("doc-1", mode);
      renderStatusBar(undefined, { vimMode: true });
      const badge = document.querySelector<HTMLButtonElement>(".status-vim-badge");
      expect(badge).not.toBeNull();
      expect(badge?.textContent).toBe(text);
      expect(badge?.dataset.vimMode).toBe(mode);
      expect(badge?.getAttribute("aria-label")).toBe(label);
      expect(badge?.getAttribute("title")).toBe(label);
    }
  });

  it("places the badge before the appearance button and disables Vim on click without stealing focus", () => {
    setVimModeStatus("doc-1", "visual");
    const { onDisableVimMode } = renderStatusBar(undefined, { vimMode: true });
    const badge = document.querySelector<HTMLButtonElement>(".status-vim-badge")!;
    const appearance = document.querySelector<HTMLButtonElement>(
      'button[aria-label="外观设置"]',
    )!;
    expect(badge.compareDocumentPosition(appearance) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    badge.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    act(() => {
      badge.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onDisableVimMode).toHaveBeenCalledTimes(1);
  });

  it("updates the badge when the focused editor mode changes", () => {
    setVimModeStatus("doc-1", "normal");
    renderStatusBar(undefined, { vimMode: true });
    expect(document.querySelector(".status-vim-badge")?.textContent).toBe("NORMAL");
    act(() => {
      setVimModeStatus("doc-1", "insert");
    });
    expect(document.querySelector(".status-vim-badge")?.textContent).toBe("INSERT");
    expect(document.querySelector<HTMLElement>(".status-vim-badge")?.dataset.vimMode).toBe("insert");
  });

  it("hides the multi-cursor badge without an owner or below two selections", () => {
    renderStatusBar();
    expect(document.querySelector(".status-multicursor")).toBeNull();
    act(() => {
      setMultiCursorCount("doc-1", 1);
    });
    expect(document.querySelector(".status-multicursor")).toBeNull();
    act(() => {
      setMultiCursorCount("doc-1", 0);
    });
    expect(document.querySelector(".status-multicursor")).toBeNull();
  });

  it("renders the multi-cursor count as plain status text with an aria label", () => {
    setMultiCursorCount("doc-1", 3);
    renderStatusBar();
    const badge = document.querySelector<HTMLElement>(".status-multicursor");
    expect(badge).not.toBeNull();
    expect(badge?.tagName).toBe("SPAN");
    expect(badge?.classList.contains("status-item")).toBe(true);
    expect(badge?.textContent).toBe("多光标 3");
    expect(badge?.getAttribute("aria-label")).toBe("多光标：3 个选区");
    expect(badge?.querySelector("button, svg")).toBeNull();
    expect(badge?.parentElement?.classList.contains("status-group")).toBe(true);
  });

  it("updates and clears the multi-cursor count when the owner or count changes", () => {
    renderStatusBar();
    act(() => {
      setMultiCursorCount("doc-1", 2);
    });
    expect(document.querySelector(".status-multicursor")?.textContent).toBe(
      "多光标 2",
    );
    act(() => {
      setMultiCursorCount("doc-1", 5);
    });
    const badge = document.querySelector<HTMLElement>(".status-multicursor");
    expect(badge?.textContent).toBe("多光标 5");
    expect(badge?.getAttribute("aria-label")).toBe("多光标：5 个选区");
    act(() => {
      setMultiCursorCount("doc-2", 4);
    });
    expect(document.querySelector(".status-multicursor")?.textContent).toBe(
      "多光标 4",
    );
    act(() => {
      clearMultiCursorStatus("doc-1");
    });
    expect(document.querySelector(".status-multicursor")?.textContent).toBe(
      "多光标 4",
    );
    act(() => {
      clearMultiCursorStatus("doc-2");
    });
    expect(document.querySelector(".status-multicursor")).toBeNull();
  });

});
