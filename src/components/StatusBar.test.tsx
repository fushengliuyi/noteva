// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StatusBar } from "./StatusBar";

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

function renderStatusBar(menuButtonRef?: { current: HTMLButtonElement | null }) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const noop = vi.fn();
  const onOpenTemplates = vi.fn();
  const onOpenImportWizard = vi.fn();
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
  return { onOpenTemplates, onOpenImportWizard };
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
