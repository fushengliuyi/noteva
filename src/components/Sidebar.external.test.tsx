// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultSidebarSortPrefs } from "../core/fileTreeSort";
import type { DragImportJobState, ExternalDropTarget } from "../core/dragImport";
import type { AuthorizedPath, FileNode } from "../types/workspace";
import { rootKeyOf } from "../core/folderRoots";
import { Sidebar } from "./Sidebar";

function node(
  name: string,
  relPath: string,
  isDir: boolean,
  children: FileNode[] | null = null,
): FileNode {
  return { name, relPath, isDir, fileType: isDir ? null : "md", modifiedMs: 0, children };
}

const FOLDER: AuthorizedPath = { path: "F:/Notes", isDir: true, name: "Notes" };
const TREE: FileNode[] = [
  node("docs", "docs", true, [
    node("a.md", "docs/a.md", false),
    node("nested", "docs/nested", true, [
      node("deep.md", "docs/nested/deep.md", false),
    ]),
  ]),
  node("root.md", "root.md", false),
];

interface RenderProps {
  tree?: FileNode[];
  pinnedPaths?: string[];
  externalDropTarget?: ExternalDropTarget | null;
  externalDropActive?: boolean;
  dragImportJob?: DragImportJobState | null;
  onCancelDragImport?: () => void;
  expandDirRequest?: {
    folderPath: string;
    relPath: string;
    seq: number;
  } | null;
}

function makeElement(props: RenderProps = {}) {
  return createElement(Sidebar, {
    width: 260,
    roots: [
      {
        root: {
          path: FOLDER.path,
          name: FOLDER.name,
          collapsed: false,
          pinned: false,
        },
        tree: props.tree ?? TREE,
        loading: false,
        error: null,
      },
    ],
    activeRootKey: rootKeyOf(FOLDER.path),
    recentFiles: [],
    activePath: null,
    onOpenFile: () => {},
    onAddFolder: () => {},
    onRemoveRoot: () => {},
    onRefreshFolder: () => {},
    onSelectFile: () => {},
    onOpenRecent: () => {},
    onRemoveRecent: () => {},
    onRenamePath: () => {},
    onTrashPath: () => {},
    onCreateEntry: () => {},
    pinnedPaths: props.pinnedPaths ?? [],
    sortPrefs: defaultSidebarSortPrefs(),
    onSetGlobalSortMode: () => {},
    onSetFolderSortOverride: () => {},
    onSetManualSortOrder: () => {},
    onTogglePinned: () => {},
    onMovePath: () => {},
    onToggleRootPinned: () => {},
    onToggleRootCollapsed: () => {},
    onCleanupUnusedAssets: () => {},
    externalDropTarget: props.externalDropTarget ?? null,
    externalDropActive: props.externalDropActive ?? false,
    dragImportJob: props.dragImportJob ?? null,
    onCancelDragImport: props.onCancelDragImport,
    expandDirRequest: props.expandDirRequest ?? null,
  });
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

function fireDrag(target: Element, type: "dragstart" | "dragend") {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", {
    value: makeDataTransfer(),
  });
  act(() => {
    target.dispatchEvent(event);
  });
}

describe("Sidebar external drop (#48)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  function render(props: RenderProps = {}) {
    act(() => {
      root.render(makeElement(props));
    });
  }

  function row(relPath: string): HTMLDivElement {
    const el = container.querySelector<HTMLDivElement>(
      `.tree-row-wrap[data-rel-path="${relPath}"]`,
    );
    if (!el) throw new Error(`row not found: ${relPath}`);
    return el;
  }

  it("marks the active dir row and hides row-level external state on pinned rows", () => {
    render({
      pinnedPaths: ["F:/Notes/root.md"],
      externalDropTarget: { kind: "dir", relPath: "docs" },
      externalDropActive: true,
    });
    const aside = container.querySelector<HTMLElement>(".sidebar")!;
    expect(aside.classList.contains("external-drop-active")).toBe(true);
    expect(aside.classList.contains("external-drop-root")).toBe(false);
    expect(row("docs").classList.contains("external-drop-into")).toBe(true);
    expect(row("root.md").classList.contains("external-drop-into")).toBe(false);
    expect(row("root.md").classList.contains("external-drop-before")).toBe(false);
    const pinned = container.querySelector<HTMLDivElement>(".pinned-row")!;
    expect(pinned).toBeTruthy();
    expect(pinned.classList.contains("external-drop-into")).toBe(false);
    expect(pinned.classList.contains("external-drop-before")).toBe(false);
    expect(pinned.classList.contains("external-drop-after")).toBe(false);
  });

  it("applies before/after gap classes and the root highlight separately", () => {
    render({
      externalDropTarget: {
        kind: "gap",
        relPath: "root.md",
        position: "before",
        destRelDir: "",
      },
      externalDropActive: true,
    });
    expect(row("root.md").classList.contains("external-drop-before")).toBe(true);
    expect(row("root.md").classList.contains("external-drop-after")).toBe(false);
    expect(row("docs").classList.contains("external-drop-before")).toBe(false);
    expect(row("docs").classList.contains("external-drop-into")).toBe(false);

    render({
      externalDropTarget: {
        kind: "gap",
        relPath: "root.md",
        position: "after",
        destRelDir: "",
      },
      externalDropActive: true,
    });
    expect(row("root.md").classList.contains("external-drop-after")).toBe(true);
    expect(row("root.md").classList.contains("external-drop-before")).toBe(false);

    render({
      externalDropTarget: { kind: "root" },
      externalDropActive: true,
    });
    const aside = container.querySelector<HTMLElement>(".sidebar")!;
    expect(aside.classList.contains("external-drop-root")).toBe(true);
    expect(aside.classList.contains("external-drop-active")).toBe(true);
    expect(container.querySelector(".external-drop-into")).toBeNull();
    expect(container.querySelector(".external-drop-before")).toBeNull();
    expect(container.querySelector(".external-drop-after")).toBeNull();
  });

  it("exposes data-internal-drag while an internal #24 drag is active", () => {
    render();
    const aside = container.querySelector<HTMLElement>(".sidebar")!;
    expect(aside.getAttribute("data-internal-drag")).toBeNull();
    expect(aside.classList.contains("internal-drag-active")).toBe(false);

    fireDrag(row("docs"), "dragstart");
    expect(aside.getAttribute("data-internal-drag")).toBe("true");
    expect(aside.classList.contains("internal-drag-active")).toBe(true);

    fireDrag(row("docs"), "dragend");
    expect(aside.getAttribute("data-internal-drag")).toBeNull();
    expect(aside.classList.contains("internal-drag-active")).toBe(false);
  });

  it("renders the scanning progressbar without value attributes and cancels", () => {
    const onCancel = vi.fn();
    render({
      dragImportJob: {
        jobId: "drag-1",
        destRelDir: "",
        destName: "Notes",
        phase: "scanning",
        processed: 7,
        total: 0,
        currentRelPath: "sub/file.md",
        cancelRequested: false,
      },
      onCancelDragImport: onCancel,
    });
    const strip = container.querySelector<HTMLDivElement>(".drag-import-strip")!;
    expect(strip).toBeTruthy();
    expect(strip.getAttribute("role")).toBeNull();
    const track = strip.querySelector<HTMLSpanElement>(".drag-import-track")!;
    expect(track.getAttribute("role")).toBe("progressbar");
    expect(track.getAttribute("aria-valuetext")).toBe("正在扫描来源…");
    expect(track.hasAttribute("aria-valuenow")).toBe(false);
    expect(track.hasAttribute("aria-valuemax")).toBe(false);
    expect(strip.getAttribute("title")).toBe("sub/file.md");
    expect(strip.textContent).toContain("正在扫描来源…");
    const cancel = strip.querySelector<HTMLButtonElement>(".drag-import-cancel")!;
    expect(cancel.parentElement).toBe(strip);
    expect(track.contains(cancel)).toBe(false);
    expect(cancel.textContent).toBe("取消");
    expect(cancel.disabled).toBe(false);
    act(() => cancel.click());
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("renders copying progress values, bar width and the cancelling state", () => {
    render({
      dragImportJob: {
        jobId: "drag-1",
        destRelDir: "docs",
        destName: "docs",
        phase: "copying",
        processed: 3,
        total: 10,
        currentRelPath: null,
        cancelRequested: false,
      },
    });
    let strip = container.querySelector<HTMLDivElement>(".drag-import-strip")!;
    let track = strip.querySelector<HTMLSpanElement>(".drag-import-track")!;
    expect(track.getAttribute("aria-valuemin")).toBe("0");
    expect(track.getAttribute("aria-valuemax")).toBe("10");
    expect(track.getAttribute("aria-valuenow")).toBe("3");
    expect(track.hasAttribute("aria-valuetext")).toBe(false);
    expect(strip.textContent).toContain("正在导入「docs」 3/10");
    const fill = strip.querySelector<HTMLSpanElement>(".drag-import-bar > span")!;
    expect(fill.style.width).toBe("30%");

    render({
      dragImportJob: {
        jobId: "drag-1",
        destRelDir: "docs",
        destName: "docs",
        phase: "copying",
        processed: 3,
        total: 10,
        currentRelPath: null,
        cancelRequested: true,
      },
    });
    strip = container.querySelector<HTMLDivElement>(".drag-import-strip")!;
    track = strip.querySelector<HTMLSpanElement>(".drag-import-track")!;
    const cancel = strip.querySelector<HTMLButtonElement>(".drag-import-cancel")!;
    expect(cancel.parentElement).toBe(strip);
    expect(track.contains(cancel)).toBe(false);
    expect(cancel.textContent).toBe("正在取消…");
    expect(cancel.disabled).toBe(true);
  });

  it("expands the target directory and all ancestors when expandDirRequest advances", () => {
    render();
    expect(container.textContent).not.toContain("deep.md");

    render({
      expandDirRequest: {
        folderPath: "f:/notes/",
        relPath: "docs/nested",
        seq: 1,
      },
    });
    expect(container.textContent).toContain("a.md");
    expect(container.textContent).toContain("deep.md");
  });

  it("drops a leftover expandDirRequest scoped to another folder after remount", () => {
    render();
    expect(container.textContent).not.toContain("a.md");

    act(() => root.unmount());
    container.remove();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    render({
      expandDirRequest: {
        folderPath: "F:/Other",
        relPath: "docs/nested",
        seq: 7,
      },
    });
    expect(container.textContent).not.toContain("a.md");
    expect(container.textContent).not.toContain("deep.md");
  });
});
