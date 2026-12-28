// @vitest-environment jsdom
import { act, createElement, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  defaultSidebarSortPrefs,
  normalizeTreePath,
  type FolderSortOverride,
  type SidebarSortMode,
  type SidebarSortPrefs,
} from "../core/fileTreeSort";
import { dismissToast, getToastsSnapshot } from "../core/toastStore";
import type { AuthorizedPath, FileNode } from "../types/workspace";
import { rootKeyOf } from "../core/folderRoots";
import { Sidebar } from "./Sidebar";

function node(
  name: string,
  relPath: string,
  isDir: boolean,
  modifiedMs: number,
  children?: FileNode[],
): FileNode {
  return {
    name,
    relPath,
    isDir,
    fileType: isDir ? null : name.split(".").pop() ?? null,
    modifiedMs,
    children: children ?? null,
  };
}

const FOLDER: AuthorizedPath = { path: "F:/Notes", isDir: true, name: "Notes" };

const baseTree: FileNode[] = [
  node("docs", "docs", true, 500, [
    node("inner-z.md", "docs/inner-z.md", false, 20),
    node("inner-a.md", "docs/inner-a.md", false, 90),
  ]),
  node("other", "other", true, 400, []),
  node("z.md", "z.md", false, 100),
  node("a.md", "a.md", false, 300),
  node("b.md", "b.md", false, 200),
];

const calls = {
  move: vi.fn(),
  setGlobal: vi.fn(),
  setFolder: vi.fn(),
  setManual: vi.fn(),
  select: vi.fn(),
  togglePin: vi.fn(),
  rename: vi.fn(),
};

function Harness({
  tree = baseTree,
  initialPrefs = defaultSidebarSortPrefs(),
  pinnedPaths = [],
  activePath = null,
}: {
  tree?: FileNode[];
  initialPrefs?: SidebarSortPrefs;
  pinnedPaths?: string[];
  activePath?: string | null;
}) {
  const [prefs, setPrefs] = useState(initialPrefs);
  useEffect(() => {
    (globalThis as { __sidebarTestPrefs?: SidebarSortPrefs }).__sidebarTestPrefs =
      prefs;
  }, [prefs]);
  (globalThis as { __sidebarTestPrefs?: SidebarSortPrefs }).__sidebarTestPrefs =
    prefs;
  return createElement(Sidebar, {
    roots: [
      {
        root: {
          path: FOLDER.path,
          name: FOLDER.name,
          collapsed: false,
          pinned: false,
        },
        tree,
        loading: false,
        error: null,
      },
    ],
    activeRootKey: rootKeyOf(FOLDER.path),
    recentFiles: [],
    activePath,
    onOpenFile: () => {},
    onAddFolder: () => {},
    onRemoveRoot: () => {},
    onRefreshFolder: () => {},
    onSelectFile: (_rootKey: string, relPath: string, split?: boolean) =>
      calls.select(relPath, split),
    onOpenRecent: () => {},
    onRemoveRecent: () => {},
    onRenamePath: (_rootKey: string, relPath: string, newName: string) =>
      calls.rename(relPath, newName),
    onTrashPath: () => {},
    onCreateEntry: () => {},
    pinnedPaths,
    sortPrefs: prefs,
    onSetGlobalSortMode: (mode: SidebarSortMode) => {
      calls.setGlobal(mode);
      setPrefs((prev) => ({ ...prev, globalMode: mode }));
    },
    onSetFolderSortOverride: (
      folderPath: string,
      mode: FolderSortOverride | null,
    ) => {
      calls.setFolder(folderPath, mode);
      setPrefs((prev) => {
        const next = {
          ...prev,
          folderOverrides: { ...prev.folderOverrides },
        };
        const key = normalizeTreePath(folderPath);
        if (mode === null) delete next.folderOverrides[key];
        else next.folderOverrides[key] = mode;
        return next;
      });
    },
    onSetManualSortOrder: (parentPath: string, names: string[]) => {
      calls.setManual(parentPath, names);
      setPrefs((prev) => ({
        ...prev,
        manualOrders: {
          ...prev.manualOrders,
          [normalizeTreePath(parentPath)]: [...names],
        },
      }));
    },
    onTogglePinned: calls.togglePin,
    onToggleRootPinned: () => {},
    onToggleRootCollapsed: () => {},
    onMovePath: (
      source: { rootKey: string; relPath: string },
      dest: { rootKey: string; destRelDir: string },
    ) => calls.move(source.relPath, dest.destRelDir),
    onCleanupUnusedAssets: () => {},
  });
}

function latestPrefs(): SidebarSortPrefs {
  return (
    globalThis as { __sidebarTestPrefs?: SidebarSortPrefs }
  ).__sidebarTestPrefs!;
}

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
  options: { clientY?: number; dataTransfer?: ReturnType<typeof makeDataTransfer> } = {},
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

describe("Sidebar sorting (#74)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true;
    for (const key of Object.keys(calls) as (keyof typeof calls)[]) {
      calls[key].mockClear();
    }
    for (const toast of [...getToastsSnapshot()]) dismissToast(toast.id);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    document.body.querySelectorAll(".sort-menu").forEach((el) => el.remove());
    for (const toast of [...getToastsSnapshot()]) dismissToast(toast.id);
  });

  function render(props: Parameters<typeof Harness>[0] = {}) {
    act(() => {
      root.render(createElement(Harness, props));
    });
  }

  function row(relPath: string): HTMLDivElement {
    const el = container.querySelector<HTMLDivElement>(
      `[data-rel-path="${relPath}"]`,
    );
    expect(el).not.toBeNull();
    return el!;
  }

  function rowOrder(relPaths: string[]): string[] {
    return Array.from(
      container.querySelectorAll<HTMLDivElement>("[data-rel-path]"),
    )
      .map((el) => el.dataset.relPath!)
      .filter((rel) => relPaths.includes(rel));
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

  function menuButtons(): HTMLButtonElement[] {
    return Array.from(
      document.body.querySelectorAll<HTMLButtonElement>(
        '.sort-menu button[role="menuitemradio"]',
      ),
    );
  }

  it("opens the global sort menu, exposes checked state, selects manual and supports keyboard/Esc", () => {
    render();
    const trigger = container.querySelector<HTMLButtonElement>(
      ".sidebar-sort-btn",
    )!;
    expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
    expect(trigger.textContent).toContain("名称");

    act(() => trigger.click());
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    const menus = document.body.querySelectorAll(".sort-menu");
    expect(menus).toHaveLength(1);
    const buttons = menuButtons();
    expect(buttons.map((b) => b.textContent)).toEqual([
      "名称 A→Z",
      "最近修改",
      "手动排序",
    ]);
    expect(buttons[0].getAttribute("aria-checked")).toBe("true");
    expect(buttons[2].getAttribute("aria-checked")).toBe("false");
    expect(document.activeElement).toBe(buttons[0]);

    act(() => {
      buttons[0].dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
      );
    });
    expect(document.activeElement).toBe(buttons[1]);
    act(() => {
      buttons[1].dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }),
      );
    });
    expect(document.activeElement).toBe(buttons[0]);
    act(() => {
      buttons[0].dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });
    expect(document.body.querySelector(".sort-menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // ArrowDown on the trigger opens the menu and focuses the checked item.
    act(() => {
      trigger.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
      );
    });
    expect(document.body.querySelector(".sort-menu")).not.toBeNull();
    expect(document.activeElement?.getAttribute("role")).toBe("menuitemradio");
    act(() => {
      (document.activeElement as HTMLElement).dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });
    expect(document.activeElement).toBe(trigger);

    act(() => trigger.click());
    const manual = menuButtons().find((b) => b.textContent?.includes("手动排序"))!;
    act(() => manual.click());
    expect(calls.setGlobal).toHaveBeenCalledWith("manual");
    expect(document.body.querySelector(".sort-menu")).toBeNull();
    expect(trigger.textContent).toContain("手动");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  });

  it("renders manual order and keeps relative order for filtered results", () => {
    const filterTree: FileNode[] = [
      node("apple.md", "apple.md", false, 100),
      node("banana.md", "banana.md", false, 200),
      node("apricot.md", "apricot.md", false, 300),
    ];
    const prefs: SidebarSortPrefs = {
      globalMode: "manual",
      manualOrders: {
        [normalizeTreePath("F:/Notes")]: [
          "apricot.md",
          "banana.md",
          "apple.md",
        ],
      },
      folderOverrides: {},
    };
    render({ tree: filterTree, initialPrefs: prefs });
    expect(
      rowOrder(["apple.md", "banana.md", "apricot.md"]),
    ).toEqual(["apricot.md", "banana.md", "apple.md"]);

    const search = container.querySelector<HTMLInputElement>(
      ".search-input-wrap input",
    )!;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set;
      setter?.call(search, "ap");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    // Filtering drops banana.md while apricot.md still precedes apple.md.
    expect(rowOrder(["apple.md", "apricot.md"])).toEqual([
      "apricot.md",
      "apple.md",
    ]);
  });

  it("folder menu persists an independent override and follow-global clears it", () => {
    render({ initialPrefs: { ...defaultSidebarSortPrefs(), globalMode: "name" } });
    const docsSort = row("docs").querySelector<HTMLButtonElement>(
      "button.folder-sort-action",
    )!;
    expect(docsSort.getAttribute("aria-label")).toContain("排序：名称（跟随全局）");

    act(() => docsSort.click());
    let buttons = menuButtons();
    expect(buttons.map((b) => b.textContent)).toEqual([
      "跟随全局（全局：名称 A→Z）",
      "名称 A→Z",
      "最近修改",
      "手动排序全局排序不是手动排序，请先将全局切换为手动排序",
    ]);
    expect(buttons[0].getAttribute("aria-checked")).toBe("true");
    expect(buttons[3].disabled).toBe(true);
    expect(buttons[3].getAttribute("title")).toContain("全局排序不是手动排序");

    act(() => buttons[2].click());
    expect(calls.setFolder).toHaveBeenLastCalledWith(
      "F:/Notes/docs",
      "modified",
    );
    const updatedSort = row("docs").querySelector<HTMLButtonElement>(
      "button.folder-sort-action",
    )!;
    expect(updatedSort.getAttribute("aria-label")).toBe("排序：最近修改（独立）");
    expect(updatedSort.classList.contains("is-override")).toBe(true);

    act(() => updatedSort.click());
    buttons = menuButtons();
    const follow = buttons.find((b) => b.textContent === "跟随全局（全局：名称 A→Z）")!;
    expect(follow.getAttribute("aria-checked")).toBe("false");
    const modified = buttons.find((b) => b.textContent === "最近修改")!;
    expect(modified.getAttribute("aria-checked")).toBe("true");
    act(() => follow.click());
    expect(calls.setFolder).toHaveBeenLastCalledWith("F:/Notes/docs", null);
    expect(
      row("docs")
        .querySelector<HTMLButtonElement>("button.folder-sort-action")!
        .getAttribute("aria-label"),
    ).toBe("排序：名称（跟随全局）");
    expect(latestPrefs().folderOverrides).toEqual({});
  });

  it("folder override drives nested auto sorting and choosing manual restores stored manual order exactly", () => {
    const prefs: SidebarSortPrefs = {
      globalMode: "manual",
      manualOrders: {
        [normalizeTreePath("F:/Notes")]: ["docs", "other", "z.md", "a.md", "b.md"],
        [normalizeTreePath("F:/Notes/docs")]: ["inner-z.md", "inner-a.md"],
      },
      folderOverrides: {
        [normalizeTreePath("F:/Notes/docs")]: "modified",
      },
    };
    render({ initialPrefs: prefs });
    // Expand docs: override modified puts inner-a.md (90) before inner-z.md (20),
    // ignoring the stored manual order.
    act(() => row("docs").querySelector<HTMLButtonElement>(".tree-row.dir")!.click());
    expect(rowOrder(["docs/inner-z.md", "docs/inner-a.md"])).toEqual([
      "docs/inner-a.md",
      "docs/inner-z.md",
    ]);

    const docsSort = row("docs").querySelector<HTMLButtonElement>(
      "button.folder-sort-action",
    )!;
    act(() => docsSort.click());
    const manual = menuButtons().find((b) => b.textContent === "手动排序")!;
    expect(manual.disabled).toBe(false);
    act(() => manual.click());
    expect(calls.setFolder).toHaveBeenLastCalledWith("F:/Notes/docs", null);
    expect(latestPrefs().folderOverrides).toEqual({});
    expect(latestPrefs().manualOrders[normalizeTreePath("F:/Notes/docs")]).toEqual([
      "inner-z.md",
      "inner-a.md",
    ]);
    expect(rowOrder(["docs/inner-z.md", "docs/inner-a.md"])).toEqual([
      "docs/inner-z.md",
      "docs/inner-a.md",
    ]);
  });

  it("reorders same-level files by dragging to the lower/upper gap and leaves pinned order untouched", () => {
    const prefs: SidebarSortPrefs = {
      globalMode: "manual",
      manualOrders: {
        [normalizeTreePath("F:/Notes")]: ["docs", "other", "z.md", "a.md", "b.md"],
      },
      folderOverrides: {},
    };
    render({
      initialPrefs: prefs,
      pinnedPaths: ["F:/Notes/b.md", "F:/Notes/a.md"],
    });
    expect(
      Array.from(
        container.querySelectorAll(".tree-pinned-section .pinned-row .tree-label"),
      ).map((el) => el.textContent),
    ).toEqual(["b.md", "a.md"]);
    expect(row("docs").getAttribute("draggable")).toBe("true");
    expect(row("z.md").getAttribute("draggable")).toBe("true");

    const target = row("b.md");
    mockRect(target, 100, 20);
    const dt = makeDataTransfer();
    fireDragEvent(row("z.md"), "dragstart", { dataTransfer: dt });
    fireDragEvent(target, "dragover", { clientY: 118, dataTransfer: dt });
    expect(target.classList.contains("drop-after")).toBe(true);
    fireDragEvent(target, "drop", { clientY: 118, dataTransfer: dt });
    expect(calls.setManual).toHaveBeenCalledWith("F:/Notes", [
      "docs",
      "other",
      "a.md",
      "b.md",
      "z.md",
    ]);
    expect(rowOrder(["z.md", "a.md", "b.md"])).toEqual(["a.md", "b.md", "z.md"]);
    expect(row("b.md").classList.contains("drop-after")).toBe(false);
    fireDragEvent(row("z.md"), "dragend", { dataTransfer: dt });
  });

  it("reorders same-level folders across the folder group and keeps folders before files", () => {
    const prefs: SidebarSortPrefs = {
      globalMode: "manual",
      manualOrders: {
        [normalizeTreePath("F:/Notes")]: ["docs", "other", "z.md", "a.md", "b.md"],
      },
      folderOverrides: {},
    };
    render({ initialPrefs: prefs });
    const target = row("other");
    mockRect(target, 100, 20);
    const dt = makeDataTransfer();
    fireDragEvent(row("docs"), "dragstart", { dataTransfer: dt });
    fireDragEvent(target, "dragover", { clientY: 118, dataTransfer: dt });
    fireDragEvent(target, "drop", { clientY: 118, dataTransfer: dt });
    expect(calls.setManual).toHaveBeenCalledWith("F:/Notes", [
      "other",
      "docs",
      "z.md",
      "a.md",
      "b.md",
    ]);
    expect(
      rowOrder(["docs", "other"]).filter((rel) => !rel.includes("/")),
    ).toEqual(["other", "docs"]);
  });

  it("rejects gap drops in an auto-sorted directory with a toast and no write", () => {
    const prefs = defaultSidebarSortPrefs(); // global name => auto
    render({ initialPrefs: prefs });
    const before = rowOrder(["z.md", "a.md", "b.md"]);
    const target = row("b.md");
    mockRect(target, 100, 20);
    const dt = makeDataTransfer();
    fireDragEvent(row("z.md"), "dragstart", { dataTransfer: dt });
    fireDragEvent(target, "dragover", { clientY: 118, dataTransfer: dt });
    fireDragEvent(target, "drop", { clientY: 118, dataTransfer: dt });
    expect(calls.setManual).not.toHaveBeenCalled();
    const toast = getToastsSnapshot().at(-1);
    expect(toast?.type).toBe("warning");
    expect(toast?.message).toContain("自动排序");
    expect(toast?.message).toContain("手动排序");
    expect(rowOrder(["z.md", "a.md", "b.md"])).toEqual(before);
  });

  it("rejects cross-group/file-folder gap drops and cross-directory gap drops with a reason", () => {
    const prefs: SidebarSortPrefs = {
      globalMode: "manual",
      manualOrders: {
        [normalizeTreePath("F:/Notes")]: ["docs", "other", "z.md", "a.md", "b.md"],
        [normalizeTreePath("F:/Notes/docs")]: ["inner-z.md", "inner-a.md"],
      },
      folderOverrides: {},
    };
    render({ initialPrefs: prefs });
    // File onto folder-row gap is cross-group (both direct root children).
    const docsRow = row("docs");
    mockRect(docsRow, 100, 20);
    const dt = makeDataTransfer();
    fireDragEvent(row("z.md"), "dragstart", { dataTransfer: dt });
    fireDragEvent(docsRow, "dragover", { clientY: 118, dataTransfer: dt });
    fireDragEvent(docsRow, "drop", { clientY: 118, dataTransfer: dt });
    expect(calls.setManual).not.toHaveBeenCalled();
    expect(getToastsSnapshot().at(-1)?.message).toContain("分组");

    // Expand docs and drag its inner file onto a root file gap -> cross-directory.
    act(() => docsRow.querySelector<HTMLButtonElement>(".tree-row.dir")!.click());
    const target = row("a.md");
    mockRect(target, 100, 20);
    const dt2 = makeDataTransfer();
    fireDragEvent(row("docs/inner-a.md"), "dragstart", { dataTransfer: dt2 });
    fireDragEvent(target, "dragover", { clientY: 118, dataTransfer: dt2 });
    fireDragEvent(target, "drop", { clientY: 118, dataTransfer: dt2 });
    expect(calls.setManual).not.toHaveBeenCalled();
    expect(getToastsSnapshot().at(-1)?.message).toContain("同一层级");
  });

  it("keeps dropping a file on the folder row body as a move into that folder", () => {
    render();
    const docsRow = row("docs");
    mockRect(docsRow, 100, 20);
    const dt = makeDataTransfer();
    fireDragEvent(row("a.md"), "dragstart", { dataTransfer: dt });
    fireDragEvent(docsRow, "dragover", { clientY: 110, dataTransfer: dt });
    expect(docsRow.classList.contains("drag-over")).toBe(true);
    fireDragEvent(docsRow, "drop", { clientY: 110, dataTransfer: dt });
    expect(calls.move).toHaveBeenCalledWith("a.md", "docs");
    expect(calls.setManual).not.toHaveBeenCalled();
  });

  it("does not write when dragging onto itself or the same position", () => {
    const prefs: SidebarSortPrefs = {
      globalMode: "manual",
      manualOrders: {
        [normalizeTreePath("F:/Notes")]: ["docs", "other", "z.md", "a.md", "b.md"],
      },
      folderOverrides: {},
    };
    render({ initialPrefs: prefs });
    // Self: no gap indicator and no drop write.
    const self = row("z.md");
    mockRect(self, 100, 20);
    const dt = makeDataTransfer();
    fireDragEvent(self, "dragstart", { dataTransfer: dt });
    fireDragEvent(self, "dragover", { clientY: 102, dataTransfer: dt });
    expect(self.classList.contains("drop-before")).toBe(false);
    fireDragEvent(self, "drop", { clientY: 102, dataTransfer: dt });
    expect(calls.setManual).not.toHaveBeenCalled();

    // z.md is already before a.md; dropping on the upper half of a.md is a no-op.
    const target = row("a.md");
    mockRect(target, 100, 20);
    const dt2 = makeDataTransfer();
    fireDragEvent(row("z.md"), "dragstart", { dataTransfer: dt2 });
    fireDragEvent(target, "dragover", { clientY: 102, dataTransfer: dt2 });
    expect(target.classList.contains("drop-before")).toBe(true);
    fireDragEvent(target, "drop", { clientY: 102, dataTransfer: dt2 });
    expect(calls.setManual).not.toHaveBeenCalled();
    fireDragEvent(row("z.md"), "dragend", { dataTransfer: dt2 });
  });

  it("folder drag sources only reorder at gaps and never move into folder bodies or the root", () => {
    render({ initialPrefs: { ...defaultSidebarSortPrefs(), globalMode: "manual" } });
    const docsRow = row("docs");
    const otherRow = row("other");
    mockRect(docsRow, 100, 20);
    mockRect(otherRow, 200, 20);

    // Middle 50% of another folder row: no preventDefault, highlight, drop or toast.
    const dt = makeDataTransfer();
    fireDragEvent(otherRow, "dragstart", { dataTransfer: dt });
    const overOther = fireDragEvent(docsRow, "dragover", {
      clientY: 110,
      dataTransfer: dt,
    });
    expect(overOther.defaultPrevented).toBe(false);
    expect(docsRow.classList.contains("drag-over")).toBe(false);
    fireDragEvent(otherRow, "dragend", { dataTransfer: dt });

    const dtSelf = makeDataTransfer();
    fireDragEvent(otherRow, "dragstart", { dataTransfer: dtSelf });
    const overSelf = fireDragEvent(otherRow, "dragover", {
      clientY: 210,
      dataTransfer: dtSelf,
    });
    expect(overSelf.defaultPrevented).toBe(false);
    expect(otherRow.classList.contains("drag-over")).toBe(false);
    fireDragEvent(otherRow, "dragend", { dataTransfer: dtSelf });

    const dtDrop = makeDataTransfer();
    fireDragEvent(otherRow, "dragstart", { dataTransfer: dtDrop });
    fireDragEvent(docsRow, "dragover", { clientY: 110, dataTransfer: dtDrop });
    const dropEvent = fireDragEvent(docsRow, "drop", {
      clientY: 110,
      dataTransfer: dtDrop,
    });
    expect(dropEvent.defaultPrevented).toBe(false);
    expect(calls.move).not.toHaveBeenCalled();
    expect(calls.setManual).not.toHaveBeenCalled();
    expect(getToastsSnapshot()).toHaveLength(0);
  });

  it("hides the root drop zone for nested folder drags but keeps it for nested files", () => {
    const tree: FileNode[] = [
      node("docs", "docs", true, 500, [
        node("sub", "docs/sub", true, 400, [
          node("note.md", "docs/sub/note.md", false, 10),
        ]),
      ]),
      node("a.md", "a.md", false, 300),
    ];
    render({
      tree,
      initialPrefs: { ...defaultSidebarSortPrefs(), globalMode: "manual" },
    });
    act(() => row("docs").querySelector<HTMLButtonElement>(".tree-row.dir")!.click());
    act(() => row("docs/sub").querySelector<HTMLButtonElement>(".tree-row.dir")!.click());

    const folderDt = makeDataTransfer();
    fireDragEvent(row("docs/sub"), "dragstart", { dataTransfer: folderDt });
    expect(container.querySelector(".tree-root-drop")).toBeNull();
    fireDragEvent(row("docs/sub"), "dragend", { dataTransfer: folderDt });
    expect(calls.move).not.toHaveBeenCalled();

    const fileDt = makeDataTransfer();
    fireDragEvent(row("docs/sub/note.md"), "dragstart", { dataTransfer: fileDt });
    const rootDrop = container.querySelector<HTMLDivElement>(".tree-root-drop");
    expect(rootDrop).not.toBeNull();
    fireDragEvent(rootDrop!, "dragover", { dataTransfer: fileDt });
    expect(rootDrop!.classList.contains("drag-over")).toBe(true);
    fireDragEvent(rootDrop!, "drop", { dataTransfer: fileDt });
    expect(calls.move).toHaveBeenLastCalledWith("docs/sub/note.md", "");
  });

  it("inherited folder overrides drive menu state, aria and a disabled manual option with hint", () => {
    const tree: FileNode[] = [
      node("docs", "docs", true, 500, [
        node("sub", "docs/sub", true, 300, [
          node("inner.md", "docs/sub/inner.md", false, 10),
          node("other.md", "docs/sub/other.md", false, 20),
        ]),
      ]),
      node("other", "other", true, 400, []),
    ];
    const prefs: SidebarSortPrefs = {
      globalMode: "manual",
      manualOrders: {},
      folderOverrides: {
        [normalizeTreePath("F:/Notes/docs")]: "modified",
      },
    };
    render({ tree, initialPrefs: prefs });
    act(() => row("docs").querySelector<HTMLButtonElement>(".tree-row.dir")!.click());

    const docsSort = row("docs").querySelector<HTMLButtonElement>(
      "button.folder-sort-action",
    )!;
    expect(docsSort.getAttribute("aria-label")).toBe("排序：最近修改（独立）");
    expect(docsSort.classList.contains("is-override")).toBe(true);

    const subSort = row("docs/sub").querySelector<HTMLButtonElement>(
      "button.folder-sort-action",
    )!;
    expect(subSort.getAttribute("aria-label")).toBe(
      "排序：最近修改（跟随上级 docs）",
    );
    expect(subSort.getAttribute("aria-label")).not.toContain("跟随全局");
    expect(subSort.classList.contains("is-override")).toBe(false);
    expect(subSort.querySelector(".folder-sort-override-dot")).toBeNull();

    act(() => subSort.click());
    const buttons = menuButtons();
    expect(buttons).toHaveLength(4);
    expect(buttons[0].textContent).toBe("跟随上级：最近修改（来自 docs）");
    expect(buttons.map((b) => b.getAttribute("aria-checked"))).toEqual([
      "true",
      "false",
      "false",
      "false",
    ]);
    expect(buttons[0].getAttribute("aria-checked")).toBe("true");
    expect(buttons[3].disabled).toBe(true);
    expect(buttons[3].getAttribute("title")).toContain(
      "上级文件夹正在使用最近修改（来自 docs），请先在上级文件夹改为跟随全局或手动排序",
    );
    const before = latestPrefs();
    act(() => buttons[3].click());
    expect(calls.setFolder).not.toHaveBeenCalled();
    expect(latestPrefs()).toEqual(before);
  });

  it("clearing an own override under an ancestor returns to inheritance, and global manual without an ancestor allows manual restore", () => {
    const tree: FileNode[] = [
      node("docs", "docs", true, 500, [
        node("sub", "docs/sub", true, 300, [
          node("inner.md", "docs/sub/inner.md", false, 10),
          node("other.md", "docs/sub/other.md", false, 20),
        ]),
      ]),
      node("plain", "plain", true, 400, []),
    ];
    const prefs: SidebarSortPrefs = {
      globalMode: "manual",
      manualOrders: {
        [normalizeTreePath("F:/Notes/plain")]: [],
      },
      folderOverrides: {
        [normalizeTreePath("F:/Notes/docs")]: "modified",
        [normalizeTreePath("F:/Notes/docs/sub")]: "name",
        [normalizeTreePath("F:/Notes/plain")]: "name",
      },
    };
    render({ tree, initialPrefs: prefs });
    act(() => row("docs").querySelector<HTMLButtonElement>(".tree-row.dir")!.click());

    const subSort = row("docs/sub").querySelector<HTMLButtonElement>(
      "button.folder-sort-action",
    )!;
    expect(subSort.getAttribute("aria-label")).toBe("排序：名称（独立）");
    act(() => subSort.click());
    let buttons = menuButtons();
    expect(buttons[0].textContent).toBe("跟随上级：最近修改（来自 docs）");
    expect(buttons.map((b) => b.getAttribute("aria-checked"))).toEqual([
      "false",
      "true",
      "false",
      "false",
    ]);
    expect(buttons[3].disabled).toBe(true);
    expect(buttons[3].getAttribute("title")).toContain(
      "上级文件夹正在使用最近修改（来自 docs）",
    );
    act(() => buttons[0].click());
    expect(calls.setFolder).toHaveBeenLastCalledWith("F:/Notes/docs/sub", null);
    expect(latestPrefs().folderOverrides).toEqual({
      [normalizeTreePath("F:/Notes/docs")]: "modified",
      [normalizeTreePath("F:/Notes/plain")]: "name",
    });
    const inheritedSort = row("docs/sub").querySelector<HTMLButtonElement>(
      "button.folder-sort-action",
    )!;
    expect(inheritedSort.getAttribute("aria-label")).toBe(
      "排序：最近修改（跟随上级 docs）",
    );
    expect(inheritedSort.getAttribute("aria-label")).not.toContain("跟随全局");
    act(() => inheritedSort.click());
    buttons = menuButtons();
    expect(buttons[0].textContent).toBe("跟随上级：最近修改（来自 docs）");
    expect(buttons[0].getAttribute("aria-checked")).toBe("true");
    expect(buttons[1].getAttribute("aria-checked")).toBe("false");
    expect(buttons[2].getAttribute("aria-checked")).toBe("false");
    expect(buttons[3].disabled).toBe(true);
    act(() => buttons[0].click());
    expect(calls.setFolder).toHaveBeenCalledTimes(1);

    // `plain` has an own override but no ancestor: global manual enables the
    // manual action, which clears the override and restores its manual order.
    const plainSort = row("plain").querySelector<HTMLButtonElement>(
      "button.folder-sort-action",
    )!;
    expect(plainSort.getAttribute("aria-label")).toBe("排序：名称（独立）");
    act(() => plainSort.click());
    buttons = menuButtons();
    expect(buttons[0].textContent).toBe("跟随全局（全局：手动排序）");
    expect(buttons.map((b) => b.getAttribute("aria-checked"))).toEqual([
      "false",
      "true",
      "false",
      "false",
    ]);
    expect(buttons[3].disabled).toBe(false);
    expect(buttons[3].getAttribute("title")).toBeNull();
    act(() => buttons[3].click());
    expect(calls.setFolder).toHaveBeenLastCalledWith("F:/Notes/plain", null);
    expect(latestPrefs().folderOverrides).toEqual({
      [normalizeTreePath("F:/Notes/docs")]: "modified",
    });
    expect(latestPrefs().manualOrders[normalizeTreePath("F:/Notes/plain")]).toEqual([]);
    const restoredSort = row("plain").querySelector<HTMLButtonElement>(
      "button.folder-sort-action",
    )!;
    expect(restoredSort.getAttribute("aria-label")).toBe("排序：手动（跟随全局）");
    act(() => restoredSort.click());
    buttons = menuButtons();
    expect(buttons[0].getAttribute("aria-checked")).toBe("true");
    expect(buttons[3].disabled).toBe(false);
    act(() => buttons[3].click());
    expect(calls.setFolder).toHaveBeenCalledTimes(2);
  });

  it("reveals the active file's ancestors without disturbing pinned order", () => {
    render({
      activePath: "F:/Notes/docs/inner-z.md",
      pinnedPaths: ["F:/Notes/z.md"],
    });
    expect(row("docs/inner-z.md")).toBeTruthy();
    expect(
      containersLabel("docs/inner-z.md"),
    ).toContain("inner-z.md");
  });
});

function containersLabel(relPath: string): string {
  return (
    document.querySelector(`[data-rel-path="${relPath}"] .tree-label`)
      ?.textContent ?? ""
  );
}
