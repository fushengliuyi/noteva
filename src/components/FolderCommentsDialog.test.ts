// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CommentRecord,
  FolderCommentsResult,
} from "../ipc/commands";
import { FolderCommentsDialog } from "./FolderCommentsDialog";

function record(overrides: Partial<CommentRecord>): CommentRecord {
  return {
    id: "id",
    docPath: "C:/notes/a.md",
    kind: "selection",
    anchor: {
      version: 1,
      quote: "quoted",
      prefix: "",
      suffix: "",
      offset: 0,
    },
    body: "comment body",
    author: "我",
    createdAt: 1000,
    updatedAt: 1000,
    resolved: false,
    resolvedAt: null,
    parentId: null,
    ...overrides,
  };
}

const data: FolderCommentsResult = {
  rootPath: "C:\\notes",
  totalUnresolved: 2,
  totalResolved: 1,
  groups: [
    {
      docPath: "C:\\notes\\z.md",
      unresolvedCount: 1,
      resolvedCount: 0,
      comments: [
        record({
          id: "z1",
          docPath: "C:\\notes\\z.md",
          kind: "block",
          anchor: { ...record({}).anchor, quote: "" },
          body: "block comment",
        }),
      ],
    },
    {
      docPath: "C:\\notes\\sub\\a.md",
      unresolvedCount: 2,
      resolvedCount: 1,
      comments: [
        record({
          id: "a-done",
          docPath: "C:\\notes\\sub\\a.md",
          resolved: true,
          resolvedAt: 2000,
          body: "done comment",
          createdAt: 500,
        }),
        record({
          id: "a-root",
          docPath: "C:\\notes\\sub\\a.md",
          body: "root comment",
          createdAt: 600,
        }),
        record({
          id: "a-reply",
          docPath: "C:\\notes\\sub\\a.md",
          parentId: "a-root",
          body: "reply comment",
          createdAt: 700,
        }),
        record({
          id: "a-doc",
          docPath: "C:\\notes\\sub\\a.md",
          kind: "document",
          anchor: { ...record({}).anchor, quote: "" },
          body: "document comment",
          createdAt: 800,
        }),
      ],
    },
  ],
};

describe("FolderCommentsDialog", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    document.body.querySelectorAll(".folder-comments-modal").forEach((el) => el.remove());
  });

  function render(
    overrides: Partial<Parameters<typeof FolderCommentsDialog>[0]> = {},
  ) {
    const props = {
      rootPath: "C:\\notes",
      loading: false,
      error: null as string | null,
      data: data as FolderCommentsResult | null,
      onClose: vi.fn(),
      onRetry: vi.fn(),
      onJump: vi.fn(),
      ...overrides,
    };
    act(() => {
      root.render(createElement(FolderCommentsDialog, props));
    });
    const dialog = document.body.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="查看评论"]',
    );
    expect(dialog).not.toBeNull();
    return { dialog: dialog as HTMLElement, props };
  }

  it("orders groups by unresolved count and threads with unresolved first", () => {
    const { dialog } = render();
    expect(dialog.querySelector(".folder-comments-root")?.textContent).toBe(
      "notes",
    );
    expect(dialog.querySelector(".folder-comments-summary")?.textContent).toContain(
      "未解决 2",
    );
    const groups = Array.from(dialog.querySelectorAll(".folder-comment-group"));
    expect(groups).toHaveLength(2);
    expect(
      groups.map(
        (group) => group.querySelector(".folder-comment-doc-name")?.textContent,
      ),
    ).toEqual(["a.md", "z.md"]);
    expect(
      groups[0].querySelector(".folder-comment-doc-rel")?.textContent,
    ).toBe("sub/a.md");

    const rootItems = Array.from(
      groups[0].querySelectorAll(".folder-comment-item"),
    );
    expect(rootItems.map((item) => item.textContent)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("root comment"),
        expect.stringContaining("document comment"),
        expect.stringContaining("done comment"),
      ]),
    );
    const order = rootItems.map((item) =>
      item.querySelector(".folder-comment-body-text")?.textContent,
    );
    expect(order).toEqual([
      "root comment",
      "document comment",
      "done comment",
    ]);
    // Reply records fold into their root instead of becoming extra top-level items.
    expect(rootItems).toHaveLength(3);
    expect(rootItems[0].textContent).toContain("1 条回复");
    expect(rootItems[0].textContent).toContain("quoted");
    expect(groups[1].querySelector(".folder-comment-quote")?.textContent).toBe(
      "块评论",
    );
    expect(
      groups[0].querySelectorAll(".folder-comment-status.is-resolved"),
    ).toHaveLength(1);
    expect(
      groups[0].querySelector(".folder-comment-item.is-resolved")?.textContent,
    ).toContain("done comment");
  });

  it("sends the clicked root record to onJump", () => {
    const { dialog, props } = render();
    const items = Array.from(
      dialog.querySelectorAll<HTMLButtonElement>(".folder-comment-item"),
    );
    const target = items.find((item) =>
      item.textContent?.includes("root comment"),
    );
    expect(target).toBeDefined();
    act(() => target?.click());
    expect((props.onJump as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1);
    expect((props.onJump as ReturnType<typeof vi.fn>).mock.calls[0][0].id).toBe(
      "a-root",
    );
  });

  it("renders loading, error/retry and empty states", () => {
    let { dialog } = render({
      loading: true,
      data: null,
    });
    expect(dialog.querySelector(".folder-comments-state")?.textContent).toContain(
      "正在加载文件夹评论",
    );

    act(() => root.unmount());
    root = createRoot(container);
    const errorRender = render({
      error: "加载失败",
      data: null,
    });
    dialog = errorRender.dialog;
    expect(dialog.querySelector(".folder-comments-error")?.textContent).toContain(
      "加载失败",
    );
    act(() =>
      dialog
        .querySelector<HTMLButtonElement>(".folder-comments-retry")
        ?.click(),
    );
    expect((errorRender.props.onRetry as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(
      1,
    );

    act(() => root.unmount());
    root = createRoot(container);
    const emptyRender = render({
      data: {
        rootPath: "C:\\notes",
        totalUnresolved: 0,
        totalResolved: 0,
        groups: [],
      },
    });
    expect(
      emptyRender.dialog.querySelector(".folder-comments-empty")?.textContent,
    ).toBe("此文件夹内暂无评论");
  });

  it("closes on Escape and backdrop click but not on card clicks", () => {
    const { dialog, props } = render();
    act(() => dialog.click());
    expect((props.onClose as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();

    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });
    expect((props.onClose as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1);
    act(() => dialog.parentElement?.click());
    expect((props.onClose as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(2);
  });
});
