// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StatusBar } from "./StatusBar";
import type { FolderZipJobState } from "../core/folderZipExport";

let container: HTMLDivElement | null = null;
let root: Root | null = null;

beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("__APP_VERSION__", "0.0.0-test");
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
  vi.unstubAllGlobals();
});

interface StatusBarOverrides {
  folderName?: string | null;
  exportingFolder?: boolean;
  folderZipJob?: FolderZipJobState | null;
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
  act(() => {
    root!.render(
      createElement(StatusBar, {
        menuButtonRef,
        session: null,
        markdownSourceMode: false,
        htmlPreviewMode: false,
        theme: "paper",
        focusMode: false,
        paragraphFocus: false,
        typewriterMode: false,
        docInfoRow: false,
        pageWidth: "standard",
        editorZoom: 100,
        readingMode: false,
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
        onSaveAs: noop,
        onCycleEncoding: noop,
        onToggleEol: noop,
        onCycleTheme: noop,
        onToggleFocusMode: noop,
        onToggleParagraphFocus: noop,
        onToggleTypewriterMode: noop,
        onToggleDocInfoRow: noop,
        onCyclePageWidth: noop,
        onResetEditorZoom: noop,
        onOpenShortcuts: noop,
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
  return { onOpenTemplates, onOpenImportWizard, onExportFolderZip, onCancelFolderZip };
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
