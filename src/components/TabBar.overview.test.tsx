// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createOverviewSession,
  overviewTabKey,
} from "../core/folderOverview";
import type { DocumentSession } from "../types/document";
import { TabBar, sameTabDisplay } from "./TabBar";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

function documentTab(name: string, path: string): DocumentSession {
  return {
    key: path,
    path,
    fileName: name,
    extension: "md",
    editorKind: "md",
    content: "",
    diskSha256: "",
    encoding: "utf-8",
    eol: "lf",
    sizeBytes: 0,
    isLargeFile: false,
    isDirty: false,
    pinned: false,
    reloadVersion: 0,
    saveState: "clean",
    lastSavedAt: null,
  };
}

function mount(tabs: DocumentSession[], props: Record<string, unknown> = {}) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  const callbacks = {
    onSelectTab: vi.fn(),
    onCloseTab: vi.fn(),
    onTogglePin: vi.fn(),
    onOpenInSplit: vi.fn(),
    onCloseOthers: vi.fn(),
    onCloseRight: vi.fn(),
    onRevealTab: vi.fn(),
    onCopyTabPath: vi.fn(),
  };
  const render = (nextTabs: DocumentSession[]) => {
    act(() => {
      root.render(
        createElement(TabBar, {
          tabs: nextTabs,
          activeKey: nextTabs[0]?.key ?? null,
          forceStrip: true,
          ...callbacks,
          ...props,
        }),
      );
    });
  };
  render(tabs);
  return { callbacks, render };
}

afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("TabBar overview tabs", () => {
  it("renders overview icon, title and close/pin callbacks", () => {
    const overview = createOverviewSession("F:/Notes", "Notes", "Archive");
    const { callbacks } = mount([overview]);
    const tab = document.querySelector('[role="tab"]') as HTMLElement;
    expect(tab.querySelector(".icon-overview")).not.toBeNull();
    expect(tab.querySelector(".icon-md")).toBeNull();
    expect(tab.textContent).toContain("概览 · Archive");
    expect(tab.getAttribute("title")).toBe("概览 · Archive");
    expect(tab.textContent).not.toContain("未保存");

    const close = tab.querySelector(".tab-close-btn") as HTMLButtonElement;
    expect(close.getAttribute("aria-label")).toBe("关闭 概览 · Archive");
    act(() => {
      close.click();
    });
    expect(callbacks.onCloseTab).toHaveBeenCalledWith(overview.key);
    expect(callbacks.onSelectTab).not.toHaveBeenCalled();
  });

  it("disambiguates same-name overview tabs with their root names", () => {
    const a = createOverviewSession("F:/Notes", "Notes", "Archive");
    const b = createOverviewSession("F:/Work", "Work", "Archive");
    expect(a.fileName).toBe(b.fileName);
    mount([a, b]);
    const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
    expect(tabs.length).toBe(2);
    expect(tabs[0].querySelector(".tab-root-tag")?.textContent).toBe("Notes");
    expect(tabs[1].querySelector(".tab-root-tag")?.textContent).toBe("Work");
    expect(tabs[0].querySelector(".icon-overview")).not.toBeNull();
    expect(tabs[0].textContent).not.toContain("未保存");
  });

  it("keeps a pinned overview tab clickable and marks it pinned", () => {
    const overview = createOverviewSession("F:/Notes", "Notes", "", {
      pinned: true,
    });
    const { callbacks } = mount([overview]);
    const tab = document.querySelector('[role="tab"]') as HTMLElement;
    expect(tab.classList.contains("pinned")).toBe(true);
    const mark = tab.querySelector(".tab-pin-mark") as HTMLButtonElement;
    expect(mark.getAttribute("aria-label")).toBe("取消固定");
    act(() => {
      mark.click();
    });
    expect(callbacks.onTogglePin).toHaveBeenCalledWith(overview.key);
  });

  it("treats overview relDir/rootPath changes under the same key as display changes", () => {
    const overview = createOverviewSession("F:/Notes", "Notes", "Archive");
    const same: DocumentSession = {
      ...overview,
      overview: { rootPath: "F:/Notes", relDir: "Archive" },
    };
    const moved: DocumentSession = {
      ...overview,
      overview: { rootPath: "F:/Notes", relDir: "Other" },
    };
    const reRooted: DocumentSession = {
      ...overview,
      overview: { rootPath: "F:/Work", relDir: "Archive" },
    };
    // Keep keys identical on purpose: the display comparator must detect
    // overview target changes instead of skipping the re-render.
    expect(sameTabDisplay(overview, same)).toBe(true);
    expect(sameTabDisplay(overview, moved)).toBe(false);
    expect(sameTabDisplay(overview, reRooted)).toBe(false);
    expect(overviewTabKey("F:/Notes", "Other")).not.toBe(overview.key);
  });

  it("offers split/pin but disables path actions for an overview tab", () => {
    const overview = createOverviewSession("F:/Notes", "Notes", "Archive");
    const doc = documentTab("same.md", "F:/Notes/Archive/same.md");
    const { callbacks } = mount([overview, doc]);
    const tab = document.querySelector('[role="tab"]') as HTMLElement;
    act(() => {
      tab.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          clientX: 20,
          clientY: 30,
        }),
      );
    });
    const menu = document.querySelector(".tab-menu");
    expect(menu).not.toBeNull();
    const items = Array.from(
      menu!.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    );
    const split = items.find((b) => b.textContent?.includes("向右分屏打开"));
    const pin = items.find((b) => b.textContent?.includes("固定标签页"));
    const reveal = items.find((b) =>
      b.textContent?.includes("在资源管理器中显示"),
    );
    const copy = items.find((b) => b.textContent?.includes("复制文件路径"));
    expect(split?.disabled).toBe(false);
    expect(pin?.disabled).toBe(false);
    expect(reveal?.disabled).toBe(true);
    expect(copy?.disabled).toBe(true);
    act(() => {
      split?.click();
    });
    expect(callbacks.onOpenInSplit).toHaveBeenCalledWith(overview.key);
  });
});
