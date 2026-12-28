// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultSidebarSortPrefs } from "../core/fileTreeSort";
import { rootKeyOf } from "../core/folderRoots";
import { compactPath } from "../core/paths";
import type { FileNode } from "../types/workspace";
import {
  Sidebar,
  type SidebarProps,
  type SidebarRootView,
} from "./Sidebar";

function node(
  name: string,
  relPath: string,
  isDir: boolean,
  children: FileNode[] | null = null,
): FileNode {
  return {
    name,
    relPath,
    isDir,
    fileType: isDir ? null : "md",
    modifiedMs: 0,
    children,
  };
}

function makeView(
  path: string,
  name: string,
  tree: FileNode[],
  options: {
    collapsed?: boolean;
    pinned?: boolean;
    loading?: boolean;
    error?: string | null;
  } = {},
): SidebarRootView {
  return {
    root: {
      path,
      name,
      collapsed: options.collapsed ?? false,
      pinned: options.pinned ?? false,
    },
    tree,
    loading: options.loading ?? false,
    error: options.error ?? null,
  };
}

const calls = {
  onOpenFile: vi.fn(),
  onAddFolder: vi.fn(),
  onSelectFile: vi.fn(),
  onOpenRecent: vi.fn(),
  onRemoveRecent: vi.fn(),
  onRenamePath: vi.fn(),
  onTrashPath: vi.fn(),
  onCreateEntry: vi.fn(),
  onSetGlobalSortMode: vi.fn(),
  onSetFolderSortOverride: vi.fn(),
  onSetManualSortOrder: vi.fn(),
  onTogglePinned: vi.fn(),
  onMovePath: vi.fn(),
  onRefreshFolder: vi.fn(),
  onToggleRootPinned: vi.fn(),
  onToggleRootCollapsed: vi.fn(),
  onRemoveRoot: vi.fn(),
  onRevealRoot: vi.fn(),
  onExportRootZip: vi.fn(),
  onCleanupUnusedAssets: vi.fn(),
  onShowFolderComments: vi.fn(),
  onOpenOverview: vi.fn(),
  onToggleRootActive: vi.fn(),
};

function makeProps(
  roots: SidebarRootView[],
  overrides: Partial<SidebarProps> = {},
): SidebarProps {
  return {
    roots,
    activeRootKey: roots.length > 0 ? rootKeyOf(roots[0].root.path) : null,
    recentFiles: [],
    activePath: null,
    width: 260,
    openFileShortcut: "Ctrl+O",
    openFolderShortcut: "Ctrl+Shift+O",
    pinnedPaths: [],
    sortPrefs: defaultSidebarSortPrefs(),
    externalDropTarget: null,
    externalDropActive: false,
    dragImportJob: null,
    expandDirRequest: null,
    ...calls,
    ...overrides,
  };
}

interface MatchMediaController {
  setMatches: (next: boolean) => void;
}

function installMatchMedia(initial: boolean): MatchMediaController {
  const listeners: Array<(event: { matches: boolean }) => void> = [];
  const mql = {
    matches: initial,
    media: "(max-width: 820px)",
    onchange: null,
    addEventListener: (
      _type: string,
      cb: (event: { matches: boolean }) => void,
    ) => {
      listeners.push(cb);
    },
    removeEventListener: (
      _type: string,
      cb: (event: { matches: boolean }) => void,
    ) => {
      const idx = listeners.indexOf(cb);
      if (idx >= 0) listeners.splice(idx, 1);
    },
    addListener: (cb: (event: { matches: boolean }) => void) => {
      listeners.push(cb);
    },
    removeListener: (cb: (event: { matches: boolean }) => void) => {
      const idx = listeners.indexOf(cb);
      if (idx >= 0) listeners.splice(idx, 1);
    },
    dispatchEvent: () => true,
  };
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: vi.fn(() => mql as unknown as MediaQueryList),
  });
  return {
    setMatches(next: boolean) {
      mql.matches = next;
      act(() => {
        for (const cb of [...listeners]) cb({ matches: next });
      });
    },
  };
}

const originalMatchMedia = window.matchMedia;

function makeDataTransfer() {
  const data = new Map<string, string>();
  return {
    effectAllowed: "",
    dropEffect: "",
    setData(type: string, value: string) {
      data.set(type, value);
    },
    getData(type: string) {
      return data.get(type) ?? "";
    },
  };
}

function fireDragEvent(
  target: Element,
  type: "dragstart" | "dragover" | "drop" | "dragend",
  options: {
    clientY?: number;
    dataTransfer?: ReturnType<typeof makeDataTransfer>;
  } = {},
) {
  const event =
    type === "dragstart" || type === "dragend"
      ? new Event(type, { bubbles: true, cancelable: true })
      : new MouseEvent(type, {
          bubbles: true,
          cancelable: true,
          clientY: options.clientY ?? 0,
        });
  Object.defineProperty(event, "dataTransfer", {
    value: options.dataTransfer ?? makeDataTransfer(),
  });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

function pressKey(target: Element, key: string) {
  act(() => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
    );
  });
}

function typeInto(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )?.set;
  if (!setter) throw new Error("input value setter missing");
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function mockRect(el: Element, top: number, height: number) {
  el.getBoundingClientRect = () =>
    ({
      top,
      bottom: top + height,
      height,
      left: 0,
      right: 200,
      width: 200,
      x: 0,
      y: top,
      toJSON() {},
    }) as DOMRect;
}

describe("Sidebar multi-root workspace (#59)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    for (const mock of Object.values(calls)) mock.mockClear();
    installMatchMedia(false);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    document.body
      .querySelectorAll(".sort-menu, .root-menu")
      .forEach((el) => el.remove());
    if (originalMatchMedia === undefined) {
      delete (window as unknown as { matchMedia?: unknown }).matchMedia;
    } else {
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        writable: true,
        value: originalMatchMedia,
      });
    }
  });

  function render(props: SidebarProps) {
    act(() => {
      root.render(createElement(Sidebar, props));
    });
  }

  function group(key: string): HTMLElement {
    const el = container.querySelector<HTMLElement>(
      `.root-group[data-root-key="${key}"]`,
    );
    if (!el) throw new Error(`root group not found: ${key}`);
    return el;
  }

  function groups(): HTMLElement[] {
    return Array.from(container.querySelectorAll<HTMLElement>(".root-group"));
  }

  function menuItems(): HTMLButtonElement[] {
    return Array.from(
      document.body.querySelectorAll<HTMLButtonElement>(
        '.root-menu button[role="menuitem"]',
      ),
    );
  }

  function menuItem(label: string): HTMLButtonElement {
    const btn = menuItems().find(
      (item) => (item.textContent ?? "").trim() === label,
    );
    if (!btn) throw new Error(`root menu item not found: ${label}`);
    return btn;
  }

  function triggerFor(key: string): HTMLButtonElement {
    const btn = group(key).querySelector<HTMLButtonElement>(
      ".root-group-menu-btn",
    );
    if (!btn) throw new Error(`root menu trigger not found: ${key}`);
    return btn;
  }

  function openRootMenu(key: string) {
    act(() => triggerFor(key).click());
  }

  function clickItem(label: string) {
    act(() => menuItem(label).click());
  }

  it("renders multi-root groups pinned-first, stable, with active marker and summary header", () => {
    const alpha = makeView("F:/Alpha", "Alpha", [
      node("a.md", "a.md", false),
    ]);
    const beta = makeView(
      "F:/Beta",
      "Beta",
      [node("b.md", "b.md", false)],
      { pinned: true },
    );
    const gamma = makeView("F:/Gamma", "Gamma", [
      node("g.md", "g.md", false),
    ]);
    const keyAlpha = rootKeyOf(alpha.root.path);
    const keyBeta = rootKeyOf(beta.root.path);
    const keyGamma = rootKeyOf(gamma.root.path);
    render(makeProps([alpha, beta, gamma], { activeRootKey: keyAlpha }));

    expect(groups().map((el) => el.dataset.rootKey)).toEqual([
      keyBeta,
      keyAlpha,
      keyGamma,
    ]);
    expect(
      groups().map(
        (el) =>
          el.querySelector(".root-group-name")?.textContent ?? "",
      ),
    ).toEqual(["Beta", "Alpha", "Gamma"]);
    expect(group(keyAlpha).dataset.activeRoot).toBe("true");
    expect(group(keyBeta).dataset.activeRoot).toBe("false");
    expect(group(keyGamma).dataset.activeRoot).toBe("false");

    expect(
      container.querySelector(".sidebar-head-name")?.textContent,
    ).toBe("3 个文件夹");
    const headButtons = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        ".sidebar-head-actions .icon-btn",
      ),
    );
    expect(headButtons).toHaveLength(2);
    const titles = headButtons.map((btn) => btn.title);
    expect(titles.some((title) => title.includes("打开文件"))).toBe(true);
    expect(titles.some((title) => title.includes("添加文件夹"))).toBe(true);
    expect(
      container.querySelector('.sidebar-tools [aria-label="清理未使用图片"]'),
    ).toBeNull();
    expect(container.textContent).toContain("a.md");
    expect(container.textContent).toContain("b.md");
  });

  it("toggles root collapse via the header and reflects aria-expanded", () => {
    const alpha = makeView(
      "F:/Alpha",
      "Alpha",
      [node("a.md", "a.md", false)],
      { collapsed: true },
    );
    const beta = makeView("F:/Beta", "Beta", [
      node("b.md", "b.md", false),
    ]);
    const keyAlpha = rootKeyOf(alpha.root.path);
    const keyBeta = rootKeyOf(beta.root.path);
    render(makeProps([alpha, beta], { activeRootKey: keyAlpha }));

    const headA = group(keyAlpha).querySelector<HTMLButtonElement>(
      ".root-group-head",
    )!;
    const headB = group(keyBeta).querySelector<HTMLButtonElement>(
      ".root-group-head",
    )!;
    expect(headA.getAttribute("aria-expanded")).toBe("false");
    expect(headB.getAttribute("aria-expanded")).toBe("true");
    expect(group(keyAlpha).querySelector(".root-group-body")).toBeNull();
    expect(group(keyBeta).querySelector(".root-group-body")).not.toBeNull();
    expect(group(keyAlpha).classList.contains("root-group-segment")).toBe(
      false,
    );

    act(() => headA.click());
    expect(calls.onToggleRootActive).toHaveBeenCalledWith(keyAlpha);
    expect(calls.onToggleRootCollapsed).toHaveBeenCalledWith(keyAlpha, false);

    act(() => headB.click());
    expect(calls.onToggleRootCollapsed).toHaveBeenCalledWith(keyBeta, true);
  });

  it("exposes root pin state via aria-pressed and toggles without collapsing", () => {
    const alpha = makeView("F:/Alpha", "Alpha", [
      node("a.md", "a.md", false),
    ]);
    const beta = makeView("F:/Beta", "Beta", [node("b.md", "b.md", false)], {
      pinned: true,
    });
    const keyAlpha = rootKeyOf(alpha.root.path);
    const keyBeta = rootKeyOf(beta.root.path);
    render(makeProps([alpha, beta]));

    const pinA = group(keyAlpha).querySelector<HTMLButtonElement>(
      ".root-group-pin-btn",
    )!;
    const pinB = group(keyBeta).querySelector<HTMLButtonElement>(
      ".root-group-pin-btn",
    )!;
    expect(pinA.getAttribute("aria-pressed")).toBe("false");
    expect(pinA.title).toBe("固定到顶部");
    expect(pinB.getAttribute("aria-pressed")).toBe("true");
    expect(pinB.title).toBe("取消固定");
    expect(group(keyBeta).querySelector(".root-group-pin")).not.toBeNull();
    expect(group(keyAlpha).querySelector(".root-group-pin")).toBeNull();

    act(() => pinA.click());
    expect(calls.onToggleRootPinned).toHaveBeenCalledWith(keyAlpha, true);
    expect(calls.onToggleRootCollapsed).not.toHaveBeenCalled();
    expect(calls.onToggleRootActive).not.toHaveBeenCalled();

    openRootMenu(keyBeta);
    expect((menuItems()[0].textContent ?? "").trim()).toBe("取消固定");
    clickItem("取消固定");
    expect(calls.onToggleRootPinned).toHaveBeenCalledWith(keyBeta, false);
  });

  it("opens the root menu with focus management, keyboard navigation and Escape", () => {
    const alpha = makeView("F:/Alpha", "Alpha", [
      node("a.md", "a.md", false),
    ]);
    const beta = makeView("F:/Beta", "Beta", [
      node("b.md", "b.md", false),
    ]);
    const keyAlpha = rootKeyOf(alpha.root.path);
    render(makeProps([alpha, beta]));

    const trigger = triggerFor(keyAlpha);
    openRootMenu(keyAlpha);
    expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    const menu = document.body.querySelector<HTMLDivElement>(
      '.root-menu[role="menu"]',
    );
    expect(menu).not.toBeNull();
    expect(menu!.getAttribute("aria-label")).toBe("文件夹操作");
    const items = menuItems();
    expect(items.map((item) => (item.textContent ?? "").trim())).toEqual([
      "固定到顶部",
      "新建文档",
      "新建文件夹",
      "刷新",
      "打开文件夹概览",
      "在资源管理器中显示",
      "导出文件夹为 ZIP…",
      "清理未使用图片…",
      "查看此文件夹的评论",
      "移除文件夹…",
    ]);
    expect(document.activeElement).toBe(items[0]);

    pressKey(menu!, "ArrowDown");
    expect(document.activeElement).toBe(items[1]);
    pressKey(menu!, "End");
    expect(document.activeElement).toBe(items[items.length - 1]);
    pressKey(menu!, "Home");
    expect(document.activeElement).toBe(items[0]);
    pressKey(menu!, "ArrowUp");
    expect(document.activeElement).toBe(items[items.length - 1]);

    pressKey(menu!, "Escape");
    expect(document.body.querySelector(".root-menu")).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
  });

  it("runs root-scoped actions from the root menu", () => {
    const alpha = makeView("F:/Alpha", "Alpha", [
      node("a.md", "a.md", false),
    ]);
    const beta = makeView("F:/Beta", "Beta", [
      node("b.md", "b.md", false),
    ]);
    const keyAlpha = rootKeyOf(alpha.root.path);
    render(makeProps([alpha, beta], { activeRootKey: keyAlpha }));

    openRootMenu(keyAlpha);
    clickItem("刷新");
    expect(calls.onRefreshFolder).toHaveBeenCalledWith(keyAlpha);
    expect(document.body.querySelector(".root-menu")).toBeNull();

    openRootMenu(keyAlpha);
    clickItem("打开文件夹概览");
    expect(calls.onOpenOverview).toHaveBeenCalledWith(keyAlpha, "");

    openRootMenu(keyAlpha);
    clickItem("新建文档");
    const input = group(keyAlpha).querySelector<HTMLInputElement>(
      ".tree-create-row input",
    );
    expect(input).not.toBeNull();
    expect(input!.placeholder).toBe("新建文档…");
    typeInto(input!, "fresh.md");
    pressKey(input!, "Enter");
    expect(calls.onCreateEntry).toHaveBeenCalledWith(
      keyAlpha,
      "",
      "fresh.md",
      "file",
    );

    openRootMenu(keyAlpha);
    clickItem("新建文件夹");
    const folderInput = group(keyAlpha).querySelector<HTMLInputElement>(
      ".tree-create-row input",
    );
    expect(folderInput?.placeholder).toBe("新建文件夹…");

    openRootMenu(keyAlpha);
    clickItem("清理未使用图片…");
    expect(calls.onCleanupUnusedAssets).toHaveBeenCalledWith(keyAlpha);

    openRootMenu(keyAlpha);
    clickItem("查看此文件夹的评论");
    expect(calls.onShowFolderComments).toHaveBeenCalledWith("F:/Alpha");

    openRootMenu(keyAlpha);
    clickItem("导出文件夹为 ZIP…");
    expect(calls.onExportRootZip).toHaveBeenCalledWith(keyAlpha);

    openRootMenu(keyAlpha);
    clickItem("在资源管理器中显示");
    expect(calls.onRevealRoot).toHaveBeenCalledWith(keyAlpha);

    openRootMenu(keyAlpha);
    clickItem("移除文件夹…");
    expect(calls.onRemoveRoot).toHaveBeenCalledWith(keyAlpha);

    openRootMenu(keyAlpha);
    clickItem("固定到顶部");
    expect(calls.onToggleRootPinned).toHaveBeenCalledWith(keyAlpha, true);
  });

  it("shows compact path hints only for duplicate root names", () => {
    const pathA = "C:/Users/someone/Documents/Projects/Notes";
    const pathB = "C:/Users/someone/Documents/Archive/Notes";
    const pathC = "C:/Users/someone/Documents/Solo";
    const alpha = makeView(pathA, "Notes", [node("a.md", "a.md", false)]);
    const beta = makeView(pathB, "Notes", [node("b.md", "b.md", false)]);
    const gamma = makeView(pathC, "Solo", [node("g.md", "g.md", false)]);
    const keyA = rootKeyOf(pathA);
    const keyB = rootKeyOf(pathB);
    const keyC = rootKeyOf(pathC);
    render(makeProps([alpha, beta, gamma]));

    for (const [key, path] of [
      [keyA, pathA],
      [keyB, pathB],
    ] as const) {
      const hint = group(key).querySelector<HTMLSpanElement>(
        ".root-group-path",
      );
      expect(hint).not.toBeNull();
      expect(hint!.textContent).toBe(compactPath(path));
      expect(hint!.title).toBe(path);
      expect(
        group(key).querySelector(".root-group-name")?.getAttribute("title"),
      ).toBe(path);
    }
    expect(group(keyC).querySelector(".root-group-path")).toBeNull();
  });

  it("keeps expanded directories isolated per root", () => {
    const alpha = makeView("F:/Alpha", "Alpha", [
      node("docs", "docs", true, [
        node("a-inside.md", "docs/a-inside.md", false),
      ]),
    ]);
    const beta = makeView("F:/Beta", "Beta", [
      node("docs", "docs", true, [
        node("b-inside.md", "docs/b-inside.md", false),
      ]),
    ]);
    const keyAlpha = rootKeyOf(alpha.root.path);
    const keyBeta = rootKeyOf(beta.root.path);
    render(makeProps([alpha, beta]));

    expect(container.textContent).not.toContain("a-inside.md");
    expect(container.textContent).not.toContain("b-inside.md");

    act(() =>
      group(keyAlpha)
        .querySelector<HTMLButtonElement>(".tree-row.dir")!
        .click(),
    );
    expect(group(keyAlpha).textContent).toContain("a-inside.md");
    expect(group(keyBeta).textContent).not.toContain("b-inside.md");

    act(() =>
      group(keyBeta)
        .querySelector<HTMLButtonElement>(".tree-row.dir")!
        .click(),
    );
    expect(group(keyAlpha).textContent).toContain("a-inside.md");
    expect(group(keyBeta).textContent).toContain("b-inside.md");
  });

  it("renders loading, error and empty-filter states per root", () => {
    const alpha = makeView("F:/Alpha", "Alpha", [], {
      error: "permission denied",
    });
    const beta = makeView("F:/Beta", "Beta", [], { loading: true });
    const gamma = makeView("F:/Gamma", "Gamma", [
      node("zeta.md", "zeta.md", false),
    ]);
    const keyAlpha = rootKeyOf(alpha.root.path);
    const keyBeta = rootKeyOf(beta.root.path);
    const keyGamma = rootKeyOf(gamma.root.path);
    render(makeProps([alpha, beta, gamma]));

    const errorBox = group(keyAlpha).querySelector(".root-error");
    expect(errorBox).not.toBeNull();
    expect(errorBox!.textContent).toContain(
      "无法读取此文件夹：permission denied",
    );
    expect(group(keyAlpha).querySelectorAll(".tree-empty")).toHaveLength(1);
    expect(group(keyBeta).querySelector(".tree-empty")?.textContent).toContain(
      "正在读取文件夹…",
    );
    expect(group(keyGamma).textContent).toContain("zeta.md");

    const filterInput = container.querySelector<HTMLInputElement>(
      ".sidebar-tools input",
    );
    expect(filterInput).not.toBeNull();
    typeInto(filterInput!, "zzz");

    expect(groups()).toHaveLength(3);
    expect(group(keyGamma).querySelector(".tree-empty")?.textContent).toContain(
      "没有匹配的文件",
    );
    expect(group(keyAlpha).textContent).toContain(
      "无法读取此文件夹：permission denied",
    );
    expect(group(keyBeta).textContent).toContain("正在读取文件夹…");
  });

  it("renders the legacy single-root structure without root groups", () => {
    const alpha = makeView("F:/Notes", "Notes", [
      node("root.md", "root.md", false),
    ]);
    const keyAlpha = rootKeyOf(alpha.root.path);
    render(makeProps([alpha], { activeRootKey: keyAlpha }));

    expect(container.querySelector(".root-group")).toBeNull();
    expect(container.querySelector(".root-group-body")).toBeNull();
    const aside = container.querySelector<HTMLElement>(".sidebar")!;
    expect(aside.dataset.rootKey).toBe(keyAlpha);
    expect(
      container.querySelector(".sidebar-head-name")?.textContent,
    ).toBe("Notes");
    const headButtons = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        ".sidebar-head-actions .icon-btn",
      ),
    );
    expect(headButtons).toHaveLength(6);

    const addFolder = headButtons.find((btn) =>
      btn.title.includes("添加文件夹"),
    );
    expect(addFolder).toBeTruthy();
    expect(addFolder!.title).toContain("Ctrl+Shift+O");
    act(() => addFolder!.click());
    expect(calls.onAddFolder).toHaveBeenCalledTimes(1);

    const refresh = headButtons.find((btn) => btn.title === "刷新文件列表");
    expect(refresh).toBeTruthy();
    act(() => refresh!.click());
    expect(calls.onRefreshFolder).toHaveBeenCalledWith(keyAlpha);

    const close = headButtons.find(
      (btn) => btn.title === "关闭文件夹（不删除本地文件）",
    );
    expect(close).toBeTruthy();
    act(() => close!.click());
    expect(calls.onRemoveRoot).toHaveBeenCalledWith(keyAlpha);

    const cleanup = container.querySelector<HTMLButtonElement>(
      '.sidebar-tools [aria-label="清理未使用图片"]',
    );
    expect(cleanup).not.toBeNull();
    act(() => cleanup!.click());
    expect(calls.onCleanupUnusedAssets).toHaveBeenCalledWith(keyAlpha);

    const fileRow = container.querySelector<HTMLButtonElement>(
      '.tree-row-wrap[data-rel-path="root.md"] button.tree-row.file',
    );
    expect(fileRow).not.toBeNull();
    act(() => fileRow!.click());
    expect(calls.onSelectFile).toHaveBeenCalledWith(
      keyAlpha,
      "root.md",
      false,
    );
  });

  it("renders the zero-root recent state with folder open action", () => {
    render(makeProps([]));

    const aside = container.querySelector<HTMLElement>(".sidebar")!;
    expect(aside.dataset.rootKey).toBeUndefined();
    expect(
      container.querySelector(".sidebar-head-name")?.textContent,
    ).toBe("最近打开");
    expect(container.querySelector(".sidebar-tools")).toBeNull();
    expect(container.querySelector(".recent-list")).toBeNull();
    expect(container.textContent).toContain("还没有最近打开的文件");

    const buttons = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        ".sidebar-empty-actions button",
      ),
    );
    expect(buttons.map((btn) => btn.textContent)).toEqual([
      "打开文件…",
      "打开文件夹…",
    ]);
    act(() => buttons[0].click());
    act(() => buttons[1].click());
    expect(calls.onOpenFile).toHaveBeenCalledTimes(1);
    expect(calls.onAddFolder).toHaveBeenCalledTimes(1);
  });

  it("uses segmented roots in a narrow viewport without changing collapsed state", () => {
    const mm = installMatchMedia(true);
    const alpha = makeView("F:/Alpha", "Alpha", [
      node("a.md", "a.md", false),
    ]);
    const beta = makeView("F:/Beta", "Beta", [
      node("b.md", "b.md", false),
    ]);
    const keyAlpha = rootKeyOf(alpha.root.path);
    const keyBeta = rootKeyOf(beta.root.path);
    render(makeProps([alpha, beta], { activeRootKey: keyAlpha }));

    expect(
      container.querySelectorAll(".root-group.root-group-segment"),
    ).toHaveLength(2);
    expect(container.querySelectorAll(".root-group-body")).toHaveLength(0);
    expect(
      group(keyAlpha)
        .querySelector(".root-group-head")
        ?.getAttribute("aria-expanded"),
    ).toBe("false");

    act(() =>
      group(keyAlpha)
        .querySelector<HTMLButtonElement>(".root-group-head")!
        .click(),
    );
    expect(container.querySelectorAll(".root-group-body")).toHaveLength(1);
    expect(group(keyAlpha).textContent).toContain("a.md");
    expect(group(keyBeta).querySelector(".root-group-body")).toBeNull();
    expect(
      group(keyAlpha)
        .querySelector(".root-group-head")
        ?.getAttribute("aria-expanded"),
    ).toBe("true");
    expect(calls.onToggleRootCollapsed).not.toHaveBeenCalled();

    act(() =>
      group(keyBeta)
        .querySelector<HTMLButtonElement>(".root-group-head")!
        .click(),
    );
    expect(container.querySelectorAll(".root-group-body")).toHaveLength(1);
    expect(group(keyBeta).textContent).toContain("b.md");
    expect(group(keyAlpha).querySelector(".root-group-body")).toBeNull();
    expect(calls.onToggleRootCollapsed).not.toHaveBeenCalled();

    act(() =>
      group(keyBeta)
        .querySelector<HTMLButtonElement>(".root-group-head")!
        .click(),
    );
    expect(container.querySelectorAll(".root-group-body")).toHaveLength(0);

    mm.setMatches(false);
    expect(container.querySelectorAll(".root-group-segment")).toHaveLength(0);
    expect(container.querySelectorAll(".root-group-body")).toHaveLength(2);
    expect(calls.onToggleRootCollapsed).not.toHaveBeenCalled();
  });

  it("moves files across roots via the root header, root drop zone and target dir", () => {
    const alpha = makeView("F:/Alpha", "Alpha", [
      node("note.md", "note.md", false),
    ]);
    const beta = makeView("F:/Beta", "Beta", [
      node("docs", "docs", true, [
        node("other.md", "docs/other.md", false),
      ]),
      node("k.md", "k.md", false),
    ]);
    const keyAlpha = rootKeyOf(alpha.root.path);
    const keyBeta = rootKeyOf(beta.root.path);
    render(makeProps([alpha, beta], { activeRootKey: keyAlpha }));

    const aside = container.querySelector<HTMLElement>(".sidebar")!;
    const rowA = () =>
      group(keyAlpha).querySelector<HTMLDivElement>(
        '.tree-row-wrap[data-rel-path="note.md"]',
      )!;

    const dt = makeDataTransfer();
    fireDragEvent(rowA(), "dragstart", { dataTransfer: dt });
    expect(dt.getData("text/plain")).toBe("F:/Alpha/note.md");
    expect(aside.dataset.internalDrag).toBe("true");

    fireDragEvent(
      group(keyBeta).querySelector<HTMLDivElement>(".root-group-head")!,
      "dragover",
      { dataTransfer: dt },
    );
    expect(
      group(keyBeta)
        .querySelector(".root-group-head")
        ?.classList.contains("drag-over"),
    ).toBe(true);
    expect(
      group(keyBeta).querySelector(".tree-root-drop"),
    ).not.toBeNull();

    fireDragEvent(
      group(keyBeta).querySelector<HTMLDivElement>(".root-group-head")!,
      "drop",
      { dataTransfer: dt },
    );
    expect(calls.onMovePath).toHaveBeenCalledTimes(1);
    expect(calls.onMovePath).toHaveBeenNthCalledWith(
      1,
      { rootKey: keyAlpha, relPath: "note.md" },
      { rootKey: keyBeta, destRelDir: "" },
    );
    expect(aside.dataset.internalDrag).toBeUndefined();

    const dt2 = makeDataTransfer();
    fireDragEvent(rowA(), "dragstart", { dataTransfer: dt2 });
    const docsRow = group(keyBeta).querySelector<HTMLDivElement>(
      '.tree-row-wrap[data-rel-path="docs"]',
    )!;
    mockRect(docsRow, 100, 20);
    fireDragEvent(docsRow, "dragover", { clientY: 110, dataTransfer: dt2 });
    expect(docsRow.classList.contains("drag-over")).toBe(true);
    fireDragEvent(docsRow, "drop", { clientY: 110, dataTransfer: dt2 });
    expect(calls.onMovePath).toHaveBeenCalledTimes(2);
    expect(calls.onMovePath).toHaveBeenNthCalledWith(
      2,
      { rootKey: keyAlpha, relPath: "note.md" },
      { rootKey: keyBeta, destRelDir: "docs" },
    );

    const dt3 = makeDataTransfer();
    fireDragEvent(rowA(), "dragstart", { dataTransfer: dt3 });
    const kRow = group(keyBeta).querySelector<HTMLDivElement>(
      '.tree-row-wrap[data-rel-path="k.md"]',
    )!;
    mockRect(kRow, 200, 20);
    const gapOver = fireDragEvent(kRow, "dragover", {
      clientY: 200,
      dataTransfer: dt3,
    });
    expect(gapOver.defaultPrevented).toBe(false);
    expect(kRow.classList.contains("drop-before")).toBe(false);
    expect(kRow.classList.contains("drop-after")).toBe(false);
    const gapDrop = fireDragEvent(kRow, "drop", {
      clientY: 200,
      dataTransfer: dt3,
    });
    expect(gapDrop.defaultPrevented).toBe(false);
    expect(calls.onMovePath).toHaveBeenCalledTimes(2);
    fireDragEvent(rowA(), "dragend", { dataTransfer: dt3 });
    expect(aside.dataset.internalDrag).toBeUndefined();

  });

  it("does not move a folder dragged across roots", () => {
    const alpha = makeView("F:/Alpha", "Alpha", [
      node("docs", "docs", true, [node("inside.md", "docs/inside.md", false)]),
    ]);
    const beta = makeView("F:/Beta", "Beta", [
      node("b.md", "b.md", false),
    ]);
    const keyAlpha = rootKeyOf(alpha.root.path);
    const keyBeta = rootKeyOf(beta.root.path);
    render(makeProps([alpha, beta]));

    const docsRow = group(keyAlpha).querySelector<HTMLDivElement>(
      '.tree-row-wrap[data-rel-path="docs"]',
    )!;
    const dt = makeDataTransfer();
    fireDragEvent(docsRow, "dragstart", { dataTransfer: dt });
    const headB = group(keyBeta).querySelector<HTMLDivElement>(
      ".root-group-head",
    )!;
    const overRoot = fireDragEvent(headB, "dragover", { dataTransfer: dt });
    expect(overRoot.defaultPrevented).toBe(false);
    expect(headB.classList.contains("drag-over")).toBe(false);
    fireDragEvent(headB, "drop", { dataTransfer: dt });
    expect(calls.onMovePath).not.toHaveBeenCalled();
    expect(
      container.querySelector<HTMLElement>(".sidebar")!.dataset.internalDrag,
    ).toBeUndefined();
  });

  it("opens a child folder overview from the directory row action", () => {
    const alpha = makeView("F:/Alpha", "Alpha", [
      node("docs", "docs", true, [node("a.md", "docs/a.md", false)]),
    ]);
    const beta = makeView("F:/Beta", "Beta", [
      node("b.md", "b.md", false),
    ]);
    const keyAlpha = rootKeyOf(alpha.root.path);
    render(makeProps([alpha, beta]));

    const btn = group(keyAlpha).querySelector<HTMLButtonElement>(
      '.tree-row-actions button[aria-label="打开概览"]',
    );
    expect(btn).not.toBeNull();
    expect(btn!.title).toBe("打开概览");
    act(() => btn!.click());
    expect(calls.onOpenOverview).toHaveBeenCalledWith(keyAlpha, "docs");
    // The directory row itself must not toggle expand on action click.
    expect(group(keyAlpha).textContent).not.toContain("a.md");
  });
});
