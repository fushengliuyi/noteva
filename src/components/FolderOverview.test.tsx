// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error Vitest runs on Node; this repo has no @types/node dependency.
import { readFileSync } from "node:fs";
import {
  createOverviewSession,
  defaultFolderOverviewPrefs,
} from "../core/folderOverview";
import { ipc } from "../ipc/bridge";
import type {
  DocumentSession,
  FolderOverviewFile,
  FolderOverviewFolder,
  FolderOverviewOptions,
  FolderOverviewPayload,
  FolderOverviewPrefs,
} from "../types/document";
import type { FolderRoot } from "../types/workspace";
import { FolderOverview, type FolderOverviewProps } from "./FolderOverview";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const ROOT_PATH = "F:/Notes";
const ROOTS: FolderRoot[] = [
  { path: ROOT_PATH, name: "Notes", collapsed: false, pinned: false },
];

function file(
  name: string,
  overrides: Partial<FolderOverviewFile> = {},
): FolderOverviewFile {
  return {
    name,
    relPath: name,
    fileType: name.endsWith(".md")
      ? "md"
      : name.includes(".")
        ? name.split(".").pop()!.toLowerCase()
        : "",
    kind: name.endsWith(".md") ? "markdown" : "text",
    sizeBytes: 1200,
    modifiedMs: 1_767_225_600_000,
    summary: `摘要 ${name}`,
    summaryTruncated: false,
    wordSample: "hello world from noteva",
    wordCountTruncated: false,
    readable: true,
    isSymlink: false,
    linkBroken: false,
    ...overrides,
  };
}

function folder(
  name: string,
  overrides: Partial<FolderOverviewFolder> = {},
): FolderOverviewFolder {
  return {
    name,
    relDir: name,
    modifiedMs: 1_767_225_600_000,
    noteCount: 3,
    noteCountTruncated: false,
    ...overrides,
  };
}

const PINNED_FILE = file("置顶.md", { summary: "置顶摘要" });
const BETA_FILE = file("beta.md", { summary: "贝塔摘要" });
const EMPTY_FILE = file("empty.md", { summary: null });
const UNREADABLE_FILE = file("broken.md", {
  summary: null,
  readable: false,
  wordSample: null,
});
const SQL_FILE = file("schema.sql", {
  summary: "select 1",
  fileType: "sql",
});
const FOLDER_A = folder("alpha-dir", { relDir: "alpha-dir", noteCount: 2 });
const FOLDER_B = folder("beta-dir", {
  relDir: "beta-dir",
  noteCount: 10,
  noteCountTruncated: true,
});

function payload(
  overrides: Partial<FolderOverviewPayload> = {},
): FolderOverviewPayload {
  return {
    rootPath: ROOT_PATH,
    relDir: "",
    recursive: false,
    generatedAt: 100,
    folders: [FOLDER_B, FOLDER_A],
    files: [BETA_FILE, SQL_FILE, EMPTY_FILE, UNREADABLE_FILE, PINNED_FILE],
    totalFolders: 2,
    totalFiles: 5,
    skippedFiles: 0,
    truncated: false,
    ...overrides,
  };
}

const PINNED_PATHS = [`${ROOT_PATH}/置顶.md`];

let host: HTMLDivElement;
let root: Root;

function createReadSpy() {
  return vi.spyOn(ipc, "readFolderOverview");
}

let readSpy: ReturnType<typeof createReadSpy>;

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function makeSession(relDir = ""): DocumentSession {
  return createOverviewSession(ROOT_PATH, "Notes", relDir);
}

function makeProps(
  session: DocumentSession,
  overrides: Partial<FolderOverviewProps> = {},
): FolderOverviewProps {
  return {
    paneId: "left",
    tab: session,
    roots: ROOTS,
    visible: true,
    overviewRevision: 0,
    prefs: defaultFolderOverviewPrefs(),
    pinnedPaths: PINNED_PATHS,
    onOpenPath: vi.fn(),
    onOpenInSplitPath: vi.fn(),
    onTogglePinned: vi.fn(),
    onCloseTab: vi.fn(),
    onRevealPath: vi.fn(),
    onCopyPath: vi.fn(),
    onSetViewMode: vi.fn(),
    onToggleSort: vi.fn(),
    onNavigate: vi.fn(),
    showToast: vi.fn(),
    ...overrides,
  };
}

function mount(props: FolderOverviewProps): void {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root.render(createElement(FolderOverview, props));
  });
}

function rerender(props: FolderOverviewProps): void {
  act(() => {
    root.render(createElement(FolderOverview, props));
  });
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    "value",
  )?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function click(element: Element | null): void {
  if (!element) throw new Error("click target missing");
  act(() => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

beforeEach(() => {
  document.body.innerHTML = "";
  readSpy = createReadSpy().mockResolvedValue(payload());
});

afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("FolderOverview styling", () => {
  it("declares content-visibility and intrinsic sizes for cards and rows", () => {
    const css: string = readFileSync(
      "src/styles/folder-overview.css",
      "utf8",
    );
    expect(css).toContain("content-visibility: auto");
    expect(css).toContain("contain-intrinsic-size: auto 168px 96px");
    expect(css).toContain("contain-intrinsic-size: auto 44px");
    expect(css).toContain("repeat(auto-fill, minmax(220px, 1fr))");
  });
});

describe("FolderOverview card view", () => {
  it("renders pinned, subfolder and document groups in order with summaries", async () => {
    mount(makeProps(makeSession()));
    await flush();

    const cards = Array.from(document.querySelectorAll(".overview-card"));
    expect(cards.length).toBe(7);
    const texts = cards.map((el) => el.textContent ?? "");
    // pinned first, then folders sorted by name, then unpinned docs
    expect(texts[0]).toContain("置顶");
    expect(texts[0]).toContain("置顶摘要");
    expect(texts[1]).toContain("alpha-dir");
    expect(texts[1]).toContain("2 篇笔记");
    expect(texts[2]).toContain("beta-dir");
    expect(texts[2]).toContain("10+ 篇笔记");
    expect(texts[3]).toContain("beta");
    expect(texts[3]).toContain("贝塔摘要");
    // markdown title strips extension; placeholder summaries
    expect(texts[3]).not.toContain("beta.md");
    expect(document.querySelector(".overview-section-title")?.textContent).toBe(
      "置顶",
    );
    const allText = host.textContent ?? "";
    expect(allText).toContain("空文件");
    expect(allText).toContain("无法读取该文件");
    expect(allText).toContain("SQL");
    expect(allText).toContain("schema");
    expect(allText).toContain("字");
    expect(host.querySelector(".overview-breadcrumb")?.textContent).toContain(
      "Notes",
    );
  });

  it("opens files on click / Ctrl+Enter and supports star toggling", async () => {
    const props = makeProps(makeSession());
    mount(props);
    await flush();

    const pinnedCard = Array.from(document.querySelectorAll(".overview-card")).find(
      (el) => el.textContent?.includes("置顶摘要"),
    ) as HTMLElement;
    click(pinnedCard);
    expect(props.onOpenPath).toHaveBeenCalledWith(
      `${ROOT_PATH}/置顶.md`,
      undefined,
    );

    act(() => {
      pinnedCard.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          ctrlKey: true,
          bubbles: true,
        }),
      );
    });
    expect(props.onOpenPath).toHaveBeenCalledWith(
      `${ROOT_PATH}/置顶.md`,
      { split: true },
    );

    const star = pinnedCard.querySelector(".overview-star") as HTMLButtonElement;
    expect(star.getAttribute("aria-pressed")).toBe("true");
    click(star);
    expect(props.onTogglePinned).toHaveBeenCalledWith(
      `${ROOT_PATH}/置顶.md`,
      false,
    );
    // Star click must not open the card.
    expect(props.onOpenPath).toHaveBeenCalledTimes(2);
  });

  it("navigates into subfolders and breadcrumbs while clearing the filter", async () => {
    const props = makeProps(makeSession("归档"));
    readSpy.mockResolvedValue(payload({ relDir: "归档", folders: [], files: [BETA_FILE] }));
    mount(props);
    await flush();
    const filter = document.querySelector(
      ".overview-filter",
    ) as HTMLInputElement;
    setInputValue(filter, "beta");
    const cardsBefore = document.querySelectorAll(".overview-card");
    expect(cardsBefore.length).toBe(1);

    const rootCrumb = Array.from(
      document.querySelectorAll("button.overview-crumb"),
    )[0] as HTMLButtonElement;
    click(rootCrumb);
    expect(props.onNavigate).toHaveBeenCalledWith(props.tab.key, "");
    expect(filter.value).toBe("");
  });

  it("shows filter-empty state and clears the filter", async () => {
    mount(makeProps(makeSession()));
    await flush();
    const filter = document.querySelector(
      ".overview-filter",
    ) as HTMLInputElement;
    setInputValue(filter, "no-such-note");
    expect(host.textContent).toContain("没有匹配「no-such-note」的笔记");
    const clear = Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent === "清空筛选",
    );
    click(clear ?? null);
    expect((document.querySelector(".overview-filter") as HTMLInputElement).value).toBe(
      "",
    );
    expect(host.querySelectorAll(".overview-card").length).toBeGreaterThan(0);
  });
});

describe("FolderOverview list view and controls", () => {
  const listPrefs: FolderOverviewPrefs = {
    ...defaultFolderOverviewPrefs(),
    viewMode: "list",
  };

  it("renders four columns, folder dashes, word counts and sorting headers", async () => {
    const props = makeProps(makeSession(), { prefs: listPrefs });
    mount(props);
    await flush();
    const headers = Array.from(document.querySelectorAll('[role="columnheader"]'));
    expect(headers.map((h) => h.textContent?.replace(/[^一-龥]/g, ""))).toEqual([
      "名称",
      "修改时间",
      "大小",
      "字数",
    ]);
    expect(headers[0].getAttribute("aria-sort")).toBe("ascending");
    expect(headers[1].getAttribute("aria-sort")).toBe("none");

    const rows = Array.from(document.querySelectorAll(".overview-row"));
    expect(rows.length).toBe(7);
    expect(rows[0].textContent).toContain("置顶");
    expect(rows[1].textContent).toContain("alpha-dir");
    expect(rows[1].textContent).toContain("—");
    expect(rows[2].textContent).toContain("beta-dir");
    const sqlRow = rows.find((r) => r.textContent?.includes("schema.sql"));
    expect(sqlRow?.textContent).toContain("—");
    const sqlCells = sqlRow?.querySelectorAll('[role="gridcell"]');
    expect(sqlCells?.[3].textContent).toBe("—");
    const mdRow = rows.find((r) => r.textContent?.includes("beta.md"));
    expect(mdRow?.querySelectorAll('[role="gridcell"]')[3].textContent).not.toBe(
      "—",
    );

    click(headers[1].querySelector("button"));
    expect(props.onToggleSort).toHaveBeenCalledWith(
      "f:/notes",
      "modified",
    );
  });

  it("switches sort indicator from prefs and view mode/refresh controls", async () => {
    const prefs: FolderOverviewPrefs = {
      ...listPrefs,
      folderSorts: {
        "f:/notes": { key: "size", dir: "desc" },
      },
    };
    const props = makeProps(makeSession(), { prefs });
    mount(props);
    await flush();
    const sizeHeader = document.querySelectorAll('[role="columnheader"]')[2];
    expect(sizeHeader.getAttribute("aria-sort")).toBe("descending");

    click(document.querySelector('button[aria-label="刷新"]'));
    await flush();
    expect(readSpy).toHaveBeenCalledTimes(2);

    click(document.querySelector('button[aria-label="卡片视图"]'));
    expect(props.onSetViewMode).toHaveBeenCalledWith("card");
    expect(
      document
        .querySelector('button[aria-label="列表视图"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("true");
  });

  it("requests recursive payloads when including subfolders", async () => {
    readSpy.mockImplementation(
      (
        _root: string,
        _rel: string,
        options?: FolderOverviewOptions,
      ) =>
      Promise.resolve(
        payload({
          recursive: options?.recursive === true,
          folders: options?.recursive ? [] : [FOLDER_A],
          files: options?.recursive
            ? [
                file("deep.md", {
                  relPath: "sub/deep.md",
                  summary: "深层摘要",
                }),
              ]
            : [BETA_FILE],
        }),
      ),
    );
    mount(makeProps(makeSession()));
    await flush();
    expect(
      document.querySelector(".overview-folder-card"),
    ).not.toBeNull();

    const checkbox = document.querySelector(
      '.overview-scope input[type="checkbox"]',
    ) as HTMLInputElement;
    act(() => {
      checkbox.click();
    });
    await flush();
    expect(readSpy).toHaveBeenLastCalledWith(
      ROOT_PATH,
      "",
      { includeSummaries: true, recursive: true },
    );
    expect(document.querySelector(".overview-folder-card")).toBeNull();
    expect(host.textContent).toContain("深层摘要");
    expect(host.querySelector(".overview-card-path")?.textContent).toBe("sub");
  });
});

describe("FolderOverview context menu", () => {
  it("offers open, split, pin, reveal and copy actions", async () => {
    const props = makeProps(makeSession(), { pinnedPaths: [] });
    mount(props);
    await flush();
    const card = Array.from(document.querySelectorAll(".overview-card")).find(
      (el) => el.textContent?.includes("贝塔摘要"),
    ) as HTMLElement;
    act(() => {
      card.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          clientX: 30,
          clientY: 40,
        }),
      );
    });
    const menu = document.querySelector(".overview-menu");
    expect(menu).not.toBeNull();
    expect(menu?.textContent).toContain("打开");
    expect(menu?.textContent).toContain("向右分屏打开");
    expect(menu?.textContent).toContain("固定");
    expect(menu?.textContent).toContain("在资源管理器中显示");
    expect(menu?.textContent).toContain("复制文件路径");

    const items = Array.from(
      menu!.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    );
    click(items.find((b) => b.textContent?.includes("向右分屏打开")) ?? null);
    expect(props.onOpenInSplitPath).toHaveBeenCalledWith(
      `${ROOT_PATH}/beta.md`,
    );

    act(() => {
      card.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, clientX: 30, clientY: 40 }),
      );
    });
    const again = document.querySelector(".overview-menu");
    const pinItem = Array.from(
      again!.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ).find((b) => b.textContent === "固定");
    click(pinItem ?? null);
    expect(props.onTogglePinned).toHaveBeenCalledWith(
      `${ROOT_PATH}/beta.md`,
      true,
    );

    act(() => {
      card.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, clientX: 30, clientY: 40 }),
      );
    });
    const third = document.querySelector(".overview-menu");
    const copyItem = Array.from(
      third!.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ).find((b) => b.textContent === "复制文件路径");
    click(copyItem ?? null);
    expect(props.onCopyPath).toHaveBeenCalledWith(`${ROOT_PATH}/beta.md`);
  });

  it("closes the menu on Escape", async () => {
    mount(makeProps(makeSession()));
    await flush();
    const card = document.querySelector(".overview-card") as HTMLElement;
    act(() => {
      card.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, clientX: 10, clientY: 10 }),
      );
    });
    expect(document.querySelector(".overview-menu")).not.toBeNull();
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(document.querySelector(".overview-menu")).toBeNull();
  });
});

describe("FolderOverview states and edge cases", () => {
  it("shows empty-folder state", async () => {
    readSpy.mockResolvedValue(payload({ files: [], folders: [] }));
    mount(makeProps(makeSession()));
    await flush();
    expect(host.textContent).toContain("这个文件夹里还没有笔记");
    expect(host.textContent).toContain("新建 .md 文档后会显示在这里");
  });

  it("shows error state, toasts once, and retries", async () => {
    const props = makeProps(makeSession());
    readSpy.mockRejectedValueOnce(new Error("Error: disk down"));
    mount(props);
    await flush();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(
      "无法读取该文件夹概览",
    );
    expect(host.textContent).toContain("disk down");
    expect(props.showToast).toHaveBeenCalledTimes(1);

    readSpy.mockResolvedValueOnce(payload());
    const retry = Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent === "重试",
    );
    click(retry ?? null);
    await flush();
    expect(host.querySelectorAll(".overview-card").length).toBeGreaterThan(0);
    expect(props.showToast).toHaveBeenCalledTimes(1);
  });

  it("shows removed-root state without calling IPC", async () => {
    readSpy.mockClear();
    const props = makeProps(makeSession(), { roots: [] });
    mount(props);
    await flush();
    expect(readSpy).not.toHaveBeenCalled();
    expect(host.textContent).toContain("该文件夹已移除");
    const close = Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent === "关闭标签",
    );
    click(close ?? null);
    expect(props.onCloseTab).toHaveBeenCalled();
  });

  it("renders truncation notice", async () => {
    readSpy.mockResolvedValue(
      payload({
        files: [BETA_FILE],
        folders: [FOLDER_A],
        totalFiles: 4,
        totalFolders: 1,
        truncated: true,
      }),
    );
    mount(makeProps(makeSession()));
    await flush();
    expect(host.textContent).toContain("仅显示前 2 项（共 5 项）");
  });

  it("renders 500 entries in card and list views", async () => {
    const many = Array.from({ length: 500 }, (_, index) =>
      file(`note-${index}.md`, { relPath: `note-${index}.md` }),
    );
    readSpy.mockResolvedValue(
      payload({ files: many, folders: [], totalFiles: 500, totalFolders: 0 }),
    );
    const props = makeProps(makeSession());
    mount(props);
    await flush();
    expect(host.querySelectorAll(".overview-card").length).toBe(500);

    rerender(
      makeProps(makeSession(), {
        prefs: { ...defaultFolderOverviewPrefs(), viewMode: "list" },
      }),
    );
    expect(host.querySelectorAll(".overview-row").length).toBe(500);
  });

  it("drops stale responses after navigating to another directory", async () => {
    let resolveFirst: (value: FolderOverviewPayload) => void = () => {};
    const first = new Promise<FolderOverviewPayload>((resolve) => {
      resolveFirst = resolve;
    });
    readSpy.mockImplementationOnce(() => first);
    readSpy.mockResolvedValueOnce(
      payload({ relDir: "归档", files: [BETA_FILE], folders: [] }),
    );
    mount(makeProps(makeSession("")));
    expect(host.textContent).toContain("正在读取文件夹概览…");
    const nextSession = makeSession("归档");
    rerender(makeProps(nextSession));
    await flush();
    expect(host.textContent).toContain("贝塔摘要");

    await act(async () => {
      resolveFirst(payload({ files: [SQL_FILE], folders: [] }));
      await Promise.resolve();
    });
    await flush();
    expect(host.textContent).toContain("贝塔摘要");
    expect(host.textContent).not.toContain("schema.sql");
  });
});
