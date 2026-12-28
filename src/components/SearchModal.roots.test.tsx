// @vitest-environment jsdom
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rootKeyOf } from "../core/folderRoots";
import { ipc } from "../ipc/bridge";
import type {
  ReadDocumentPayload,
  SearchMatch,
  SearchScope,
} from "../types/document";
import type { FileNode } from "../types/workspace";
import {
  SearchModal,
  type SearchRoot,
} from "./SearchModal";

// Literal scorer so quick-open ranking is deterministic without loading the
// real pinyin chunk.
vi.mock("../core/pinyin", () => ({
  pinyinMatchScore: (query: string, text: string) =>
    text.toLowerCase().includes(query.toLowerCase()) ? 1 : 0,
}));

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

function makeRoot(name: string, path: string, tree: FileNode[]): SearchRoot {
  return { key: rootKeyOf(path), path, name, tree };
}

function hit(
  rootPath: string,
  relPath: string,
  line = 1,
  preview = "foo bar",
): SearchMatch {
  return {
    rootPath,
    relPath,
    fileName: relPath.split("/").pop() ?? relPath,
    fileType: "md",
    line,
    column: 1,
    preview,
  };
}

const NOTES_ROOT = makeRoot("Notes", "F:/Notes", [
  node("docs", "docs", true, [node("alpha.md", "docs/alpha.md", false)]),
  node("alpha.md", "alpha.md", false),
]);
const WORK_ROOT = makeRoot("Work", "F:/Work", [
  node("beta.md", "beta.md", false),
  node("alpha.md", "alpha.md", false),
]);
const OUTER_ROOT = makeRoot("Outer", "F:/Notes", [
  node("sub", "sub", true, [node("x.md", "sub/x.md", false)]),
  node("only-outer.md", "only-outer.md", false),
]);
const INNER_ROOT = makeRoot("Inner", "F:/Notes/sub", [
  node("x.md", "x.md", false),
]);

let container: HTMLDivElement;
let root: Root;
let onClose: ReturnType<typeof vi.fn>;
let onScopeChange: ReturnType<typeof vi.fn>;
let onSelectResult: ReturnType<typeof vi.fn>;
let onSelectTabKey: ReturnType<typeof vi.fn>;
let onSwitchMode: ReturnType<typeof vi.fn>;

interface HarnessProps {
  mode: "files" | "content";
  roots: SearchRoot[];
  activeRootKey: string | null;
  initialScope?: SearchScope;
  initialQuery?: string;
  tabs?: Array<{
    key: string;
    path: string | null;
    fileName: string;
    content?: string;
  }>;
}

function Harness({
  mode,
  roots,
  activeRootKey,
  initialScope = "active",
  initialQuery,
  tabs = [],
}: HarnessProps) {
  const [scope, setScope] = useState<SearchScope>(initialScope);
  return createElement(SearchModal, {
    mode,
    roots,
    activeRootKey,
    scope,
    onScopeChange: (next: SearchScope) => {
      onScopeChange(next);
      setScope(next);
    },
    tabs,
    recentFiles: [],
    initialQuery,
    onClose,
    onSwitchMode,
    onSelectResult,
    onSelectTabKey,
  });
}

function render(props: HarnessProps) {
  act(() => {
    root.render(createElement(Harness, props));
  });
}

async function typeQuery(value: string) {
  const input = container.querySelector<HTMLInputElement>(
    ".search-modal-input input",
  );
  if (!input) throw new Error("search input not found");
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function flushMicrotasks(times = 6) {
  await act(async () => {
    for (let i = 0; i < times; i += 1) await Promise.resolve();
  });
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
  await flushMicrotasks();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function rows(): HTMLButtonElement[] {
  return Array.from(
    container.querySelectorAll<HTMLButtonElement>(".search-result-row"),
  );
}

function rowTitles(): string[] {
  return rows().map(
    (row) =>
      row.querySelector(".result-title")?.textContent?.trim() ?? "",
  );
}

function rowRoots(): Array<string | null> {
  return rows().map(
    (row) => row.querySelector(".result-root")?.textContent ?? null,
  );
}

function radios(): HTMLButtonElement[] {
  return Array.from(
    container.querySelectorAll<HTMLButtonElement>(
      '.search-scope-row [role="radio"]',
    ),
  );
}

function click(el: Element) {
  act(() => {
    (el as HTMLElement).click();
  });
}

describe("SearchModal multi-root", () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    onClose = vi.fn();
    onScopeChange = vi.fn();
    onSelectResult = vi.fn();
    onSelectTabKey = vi.fn();
    onSwitchMode = vi.fn();
    vi.spyOn(ipc, "readDocument").mockResolvedValue({
      content: "",
    } as unknown as ReadDocumentPayload);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("hides the scope control and root labels for a single root", async () => {
    render({
      mode: "files",
      roots: [NOTES_ROOT],
      activeRootKey: rootKeyOf("F:/Notes"),
      initialScope: "all",
    });
    await flushMicrotasks();
    expect(container.querySelector(".search-scope-row")).toBeNull();
    expect(rows().length).toBeGreaterThan(0);
    expect(container.querySelector(".result-root")).toBeNull();
  });

  it("shows scope radios for two roots and switches scope, recomputing files", async () => {
    render({
      mode: "files",
      roots: [NOTES_ROOT, WORK_ROOT],
      activeRootKey: rootKeyOf("F:/Notes"),
    });
    const scopeRow = container.querySelector(".search-scope-row");
    expect(scopeRow?.getAttribute("role")).toBe("radiogroup");
    const group = radios();
    expect(group).toHaveLength(2);
    expect(group[0].textContent).toBe("当前根（Notes）");
    expect(group[0].getAttribute("aria-checked")).toBe("true");
    expect(group[1].textContent).toBe("所有根（2）");
    expect(group[1].getAttribute("aria-checked")).toBe("false");

    await typeQuery("beta");
    expect(rows()).toHaveLength(0);
    expect(container.textContent).toContain("没有匹配的文件");

    click(group[1]);
    expect(onScopeChange).toHaveBeenCalledWith("all");
    expect(radios()[0].getAttribute("aria-checked")).toBe("false");
    expect(radios()[1].getAttribute("aria-checked")).toBe("true");
    expect(rowTitles()).toEqual(["beta.md"]);
    expect(rowRoots()).toEqual(["Work"]);

    click(radios()[0]);
    expect(onScopeChange).toHaveBeenLastCalledWith("active");
    expect(rows()).toHaveLength(0);
  });

  it("lists all roots' files with root labels and unique keys", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    render({
      mode: "files",
      roots: [NOTES_ROOT, WORK_ROOT],
      activeRootKey: rootKeyOf("F:/Notes"),
      initialScope: "all",
    });
    await typeQuery("alpha");
    expect(rowTitles().sort()).toEqual(["alpha.md", "alpha.md", "alpha.md"]);
    expect(rowRoots().filter((r) => r === "Notes")).toHaveLength(2);
    expect(rowRoots().filter((r) => r === "Work")).toHaveLength(1);
    const workRow = rows().find(
      (row) => row.querySelector(".result-root")?.textContent === "Work",
    )!;
    expect(workRow.querySelector(".result-sub")?.textContent).toBe(
      "Work · alpha.md",
    );
    expect(
      errorSpy.mock.calls.some((call) => String(call[0]).includes("same key")),
    ).toBe(false);
  });

  it("keeps only the deepest root's copy for nested roots", async () => {
    render({
      mode: "files",
      roots: [OUTER_ROOT, INNER_ROOT],
      activeRootKey: rootKeyOf("F:/Notes"),
      initialScope: "all",
    });
    await typeQuery("x.md");
    expect(rowTitles()).toEqual(["x.md"]);
    expect(rowRoots()).toEqual(["Inner"]);

    await typeQuery("only-outer");
    expect(rowTitles()).toEqual(["only-outer.md"]);
    expect(rowRoots()).toEqual(["Outer"]);
  });

  it("dedupes files already open as tabs and routes tab rows to onSelectTabKey", async () => {
    render({
      mode: "files",
      roots: [NOTES_ROOT, WORK_ROOT],
      activeRootKey: rootKeyOf("F:/Notes"),
      initialScope: "all",
      tabs: [
        {
          key: "tab-1",
          path: "F:/Work/beta.md",
          fileName: "beta.md",
          content: "# beta",
        },
      ],
    });
    await typeQuery("beta");
    expect(rows()).toHaveLength(1);
    const row = rows()[0];
    expect(row.textContent).toContain("已打开");
    expect(row.querySelector(".result-root")).toBeNull();
    click(row);
    expect(onSelectTabKey).toHaveBeenCalledWith("tab-1", undefined);
    expect(onSelectResult).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("routes a root file click to onSelectResult with absPath, rootKey and relPath", async () => {
    render({
      mode: "files",
      roots: [NOTES_ROOT, WORK_ROOT],
      activeRootKey: rootKeyOf("F:/Notes"),
      initialScope: "all",
    });
    await typeQuery("beta");
    click(rows()[0]);
    expect(onSelectResult).toHaveBeenCalledWith(
      {
        rootKey: rootKeyOf("F:/Work"),
        relPath: "beta.md",
        absPath: "F:/Work/beta.md",
      },
      undefined,
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("searches only the active root in active scope and selects content hits", async () => {
    vi.useFakeTimers();
    const search = vi.spyOn(ipc, "searchFolder").mockResolvedValue([
      hit("F:/Notes", "docs/alpha.md", 3, "foo bar"),
    ]);
    render({
      mode: "content",
      roots: [NOTES_ROOT, WORK_ROOT],
      activeRootKey: rootKeyOf("F:/Notes"),
    });
    await typeQuery("foo");
    await advance(180);
    expect(search).toHaveBeenCalledTimes(1);
    expect(search).toHaveBeenCalledWith("F:/Notes", "foo");
    expect(rows()).toHaveLength(1);
    expect(rowRoots()).toEqual(["Notes"]);
    expect(rows()[0].querySelector(".result-title")?.textContent).toBe(
      "docs/alpha.md",
    );
    expect(rows()[0].textContent).toContain("第 3 行");
    click(rows()[0]);
    expect(onSelectResult).toHaveBeenCalledWith(
      {
        rootKey: rootKeyOf("F:/Notes"),
        relPath: "docs/alpha.md",
        absPath: "F:/Notes/docs/alpha.md",
        line: 3,
        keyword: "foo",
      },
      undefined,
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("searches every root in all scope in display order and re-searches on scope switch", async () => {
    vi.useFakeTimers();
    const search = vi.spyOn(ipc, "searchFolder").mockImplementation(
      async (rootPath: string) => {
        if (rootPath === "F:/Work") {
          return [hit("F:/Work", "c.md", 5, "foo work")];
        }
        return [hit("F:/Notes", "a.md", 1, "foo notes")];
      },
    );
    // Display order (Work first) is the order App passes after sorting.
    render({
      mode: "content",
      roots: [WORK_ROOT, NOTES_ROOT],
      activeRootKey: rootKeyOf("F:/Notes"),
    });
    await typeQuery("foo");
    await advance(180);
    expect(search.mock.calls).toEqual([["F:/Notes", "foo"]]);
    expect(rowTitles()).toEqual(["a.md"]);

    click(radios()[1]);
    expect(onScopeChange).toHaveBeenCalledWith("all");
    await advance(1);
    expect(search.mock.calls).toEqual([
      ["F:/Notes", "foo"],
      ["F:/Work", "foo"],
      ["F:/Notes", "foo"],
    ]);
    expect(rowTitles()).toEqual(["c.md", "a.md"]);
    expect(rowRoots()).toEqual(["Work", "Notes"]);
  });

  it("isolates a single root failure, then reports all failures", async () => {
    vi.useFakeTimers();
    const search = vi.spyOn(ipc, "searchFolder").mockImplementation(
      async (rootPath: string) => {
        if (rootPath === "F:/Work") throw new Error("boom");
        return [hit("F:/Notes", "a.md", 1, "foo notes")];
      },
    );
    render({
      mode: "content",
      roots: [NOTES_ROOT, WORK_ROOT],
      activeRootKey: rootKeyOf("F:/Notes"),
      initialScope: "all",
    });
    await typeQuery("foo");
    await advance(180);
    expect(rows()).toHaveLength(1);
    expect(rowRoots()).toEqual(["Notes"]);
    expect(container.querySelector(".search-warning")?.textContent).toBe(
      "部分文件夹检索失败：Work",
    );

    search.mockRejectedValue(new Error("offline"));
    await typeQuery("bar");
    await advance(180);
    expect(rows()).toHaveLength(0);
    expect(container.querySelector(".search-warning")?.textContent).toBe(
      "部分文件夹检索失败：Notes、Work",
    );
    expect(container.querySelector(".panel-empty")?.textContent).toBe(
      "未找到匹配内容",
    );
  });

  it("drops stale results from a superseded query (race cancellation)", async () => {
    vi.useFakeTimers();
    const pending = new Map<string, ReturnType<typeof deferred<SearchMatch[]>>>();
    const search = vi.spyOn(ipc, "searchFolder").mockImplementation(
      (rootPath: string, query: string) => {
        const key = `${rootPath}|${query}`;
        let entry = pending.get(key);
        if (!entry) {
          entry = deferred<SearchMatch[]>();
          pending.set(key, entry);
        }
        return entry.promise;
      },
    );
    render({
      mode: "content",
      roots: [NOTES_ROOT, WORK_ROOT],
      activeRootKey: rootKeyOf("F:/Notes"),
      initialScope: "all",
    });
    await typeQuery("foo");
    await advance(180);
    expect(search).toHaveBeenCalledTimes(2);

    await typeQuery("bar");
    await advance(180);
    expect(search).toHaveBeenCalledTimes(4);

    await act(async () => {
      pending.get("F:/Notes|bar")!.resolve([hit("F:/Notes", "bar-n.md")]);
      pending.get("F:/Work|bar")!.resolve([hit("F:/Work", "bar-w.md")]);
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
    expect(rowTitles()).toEqual(["bar-n.md", "bar-w.md"]);

    await act(async () => {
      pending.get("F:/Notes|foo")!.resolve([hit("F:/Notes", "foo-old.md")]);
      pending.get("F:/Work|foo")!.resolve([hit("F:/Work", "foo-old-w.md")]);
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
    expect(rowTitles()).toEqual(["bar-n.md", "bar-w.md"]);
    expect(container.textContent).not.toContain("foo-old");
  });

  it("does not touch state after unmount while a request is pending", async () => {
    vi.useFakeTimers();
    const pending = deferred<SearchMatch[]>();
    vi.spyOn(ipc, "searchFolder").mockReturnValue(pending.promise);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    render({
      mode: "content",
      roots: [NOTES_ROOT],
      activeRootKey: rootKeyOf("F:/Notes"),
    });
    await typeQuery("foo");
    await advance(180);
    act(() => root.unmount());
    await act(async () => {
      pending.resolve([hit("F:/Notes", "late.md")]);
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("caps merged all-root results at 300 and shows the truncation hint", async () => {
    vi.useFakeTimers();
    const makeHits = (rootPath: string, prefix: string) =>
      Array.from({ length: 200 }, (_, i) =>
        hit(rootPath, `${prefix}-${i}.md`, i + 1, "foo content"),
      );
    vi.spyOn(ipc, "searchFolder").mockImplementation(async (rootPath: string) => {
      return rootPath === "F:/Notes"
        ? makeHits("F:/Notes", "n")
        : makeHits("F:/Work", "w");
    });
    render({
      mode: "content",
      roots: [NOTES_ROOT, WORK_ROOT],
      activeRootKey: rootKeyOf("F:/Notes"),
      initialScope: "all",
    });
    await typeQuery("foo");
    await advance(180);
    expect(rows()).toHaveLength(300);
    expect(container.querySelector(".search-truncated")?.textContent).toBe(
      "结果已截断",
    );
    expect(rowRoots()[199]).toBe("Notes");
    expect(rowRoots()[200]).toBe("Work");
    expect(rows()[299].querySelector(".result-title")?.textContent).toBe(
      "w-99.md",
    );
  });
});
