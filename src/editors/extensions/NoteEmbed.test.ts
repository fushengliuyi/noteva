import { afterEach, describe, expect, it, vi } from "vitest";
import type { NodeViewRendererProps } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { NodeView } from "@tiptap/pm/view";
import type { WorkspaceNote } from "../../types/workspace";
import {
  createNoteEmbedNodeView,
  NOTE_PREVIEW_DEFAULT_HEIGHT,
  NOTE_PREVIEW_FAILED_MESSAGE,
  NOTE_PREVIEW_MAX_HEIGHT,
  NOTE_PREVIEW_MIN_HEIGHT,
  type NoteEmbedOptions,
} from "./NoteEmbed";

const BASE_ATTRS = {
  source: "![[周报]]\n",
  target: "周报",
  label: null,
  heading: null,
};

function makeProps(attrs: Record<string, unknown> = {}): NodeViewRendererProps {
  const node = {
    type: { name: "noteEmbed" },
    attrs: { ...BASE_ATTRS, ...attrs },
  } as unknown as PMNode;
  return { node } as unknown as NodeViewRendererProps;
}

function noteAt(path: string, title = "周报"): WorkspaceNote {
  return {
    relPath: "周报.md",
    fileName: "周报.md",
    title,
    absolutePath: path,
  };
}

let caseId = 0;
const mounted: { view: NodeView; root: HTMLElement }[] = [];

afterEach(() => {
  for (const { view, root } of mounted) {
    view.destroy?.();
    root.remove();
  }
  mounted.length = 0;
  vi.restoreAllMocks();
});

function setup(
  options: {
    path?: string;
    notes?: WorkspaceNote[];
    attrs?: Record<string, unknown>;
    readPreview?: (path: string) => Promise<string | null>;
    readSummary?: (path: string) => Promise<string | null>;
    onOpenWikiLink?: (target: string, heading?: string | null) => void;
  } = {},
) {
  caseId += 1;
  const path =
    options.path ?? `F:/NoteEmbedTest/case-${caseId}/周报.md`;
  const notes = options.notes ?? [noteAt(path)];
  const readPreview = vi.fn(
    options.readPreview ?? (async () => "## 预览标题\n\n正文段落"),
  );
  const readSummary = vi.fn(options.readSummary ?? (async () => "卡片摘要"));
  const onOpenWikiLink = vi.fn(options.onOpenWikiLink ?? (() => {}));
  const props = makeProps(options.attrs);
  const config: NoteEmbedOptions = {
    getWorkspaceNotes: () => notes,
    getDocPath: () => `F:/NoteEmbedTest/case-${caseId}/主文档.md`,
    onOpenWikiLink,
    readSummary,
    readPreview,
  };
  const view = createNoteEmbedNodeView(props, config);
  const root = view.dom as HTMLElement;
  document.body.appendChild(root);
  mounted.push({ view, root });
  return {
    root,
    view,
    node: props.node,
    readPreview,
    readSummary,
    onOpenWikiLink,
    path,
  };
}

const previewPanelOf = (root: HTMLElement) =>
  root.querySelector(".noteva-note-embed-preview") as HTMLElement;
const previewContentOf = (root: HTMLElement) =>
  root.querySelector(
    ".noteva-note-embed-preview-content",
  ) as HTMLElement;
const toggleOf = (root: HTMLElement) =>
  root.querySelector(".noteva-note-embed-toggle") as HTMLButtonElement;
const openOf = (root: HTMLElement) =>
  root.querySelector(".noteva-note-embed-open") as HTMLButtonElement;

describe("NoteEmbed node view", () => {
  it("shows a card by default and keeps summary loading intact", async () => {
    const { root, readSummary, readPreview, path } = setup();
    expect(previewPanelOf(root).hidden).toBe(true);
    expect(toggleOf(root).textContent).toBe("预览");
    expect(root.querySelector(".noteva-note-embed-title")?.textContent).toBe(
      "周报",
    );
    expect(root.querySelector(".noteva-note-embed-meta")?.textContent).toBe(
      "周报.md",
    );
    expect(readPreview).not.toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(
        root.querySelector(".noteva-note-embed-summary")?.textContent,
      ).toBe("卡片摘要"),
    );
    expect(readSummary).toHaveBeenCalledWith(path);
  });

  it("toggles to a static read-only preview without mutating attrs or the print source", async () => {
    const { root, node, readPreview, readSummary, path } = setup({
      readPreview: async () => "## 预览标题\n\n- 条目\n\n![[子笔记]]\n",
    });
    const before = JSON.stringify(node.attrs);
    await vi.waitFor(() =>
      expect(
        root.querySelector(".noteva-note-embed-summary")?.textContent,
      ).toBe("卡片摘要"),
    );

    toggleOf(root).click();
    expect(root.classList.contains("is-preview")).toBe(true);
    expect(previewPanelOf(root).hidden).toBe(false);
    expect(toggleOf(root).textContent).toBe("卡片");

    await vi.waitFor(() =>
      expect(
        root.querySelector(".noteva-note-embed-preview-content h2")
          ?.textContent,
      ).toBe("预览标题"),
    );
    const content = previewContentOf(root);
    expect(content.textContent).toContain("条目");
    expect(content.querySelector(".noteva-preview-embed")).not.toBeNull();
    expect(content.querySelector('[data-type="note-embed"]')).toBeNull();
    expect(content.querySelector("button")).toBeNull();
    expect(content.querySelector("img")).toBeNull();
    expect(readPreview).toHaveBeenCalledTimes(1);
    expect(readPreview).toHaveBeenCalledWith(path);
    expect(readSummary).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(node.attrs)).toBe(before);
    expect(
      (root.querySelector(".noteva-note-embed-source") as HTMLElement)
        .textContent,
    ).toBe("![[周报]]\n");
    expect(
      root.querySelector(".noteva-note-embed-source")?.parentElement,
    ).toBe(root);

    // Returning to the card hides the panel; reopening preview uses cache.
    toggleOf(root).click();
    expect(previewPanelOf(root).hidden).toBe(true);
    expect(root.classList.contains("is-preview")).toBe(false);
    expect(toggleOf(root).textContent).toBe("预览");
    toggleOf(root).click();
    expect(previewPanelOf(root).hidden).toBe(false);
    await vi.waitFor(() =>
      expect(previewContentOf(root).querySelector("h2")?.textContent).toBe(
        "预览标题",
      ),
    );
    expect(readPreview).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(node.attrs)).toBe(before);
  });

  it("reuses successful preview text from the session cache on a new card", async () => {
    const path = "F:/NoteEmbedTest/session-cache/周报.md";
    const first = setup({ path, readPreview: async () => "缓存内容" });
    toggleOf(first.root).click();
    await vi.waitFor(() =>
      expect(previewContentOf(first.root).textContent).toContain("缓存内容"),
    );

    const secondRead = vi.fn(async () => "不应读取");
    const second = setup({ path, readPreview: secondRead });
    toggleOf(second.root).click();
    await vi.waitFor(() =>
      expect(previewContentOf(second.root).textContent).toContain("缓存内容"),
    );
    expect(secondRead).not.toHaveBeenCalled();
  });

  it("shows a quiet failure hint, stays operable, and retries after failures", async () => {
    const readPreview = vi
      .fn<(path: string) => Promise<string | null>>()
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce("恢复后的预览");
    const { root } = setup({ readPreview });

    toggleOf(root).click();
    await vi.waitFor(() =>
      expect(previewContentOf(root).textContent).toBe(
        NOTE_PREVIEW_FAILED_MESSAGE,
      ),
    );
    expect(
      previewContentOf(root).classList.contains(
        "noteva-note-embed-preview-failed",
      ),
    ).toBe(true);
    expect(root.classList.contains("is-missing")).toBe(false);
    expect(toggleOf(root).disabled).toBe(false);
    expect(openOf(root).disabled).toBe(false);
    expect(previewPanelOf(root).hidden).toBe(false);

    // Back to card, then retry after an IPC rejection: still quiet.
    toggleOf(root).click();
    expect(previewPanelOf(root).hidden).toBe(true);
    toggleOf(root).click();
    await vi.waitFor(() => expect(readPreview).toHaveBeenCalledTimes(2));
    await vi.waitFor(() =>
      expect(previewContentOf(root).textContent).toBe(
        NOTE_PREVIEW_FAILED_MESSAGE,
      ),
    );
    expect(
      previewContentOf(root).classList.contains(
        "noteva-note-embed-preview-failed",
      ),
    ).toBe(true);

    // A later success replaces the failure hint.
    toggleOf(root).click();
    toggleOf(root).click();
    await vi.waitFor(() =>
      expect(previewContentOf(root).textContent).toContain("恢复后的预览"),
    );
    expect(readPreview).toHaveBeenCalledTimes(3);
    expect(
      previewContentOf(root).classList.contains(
        "noteva-note-embed-preview-failed",
      ),
    ).toBe(false);
  });

  it("keeps the card with a missing hint when the target cannot be resolved", () => {
    const readPreview = vi.fn(async () => "never");
    const { root, readSummary } = setup({ notes: [], readPreview });
    expect(root.classList.contains("is-missing")).toBe(true);
    expect(root.querySelector(".noteva-note-embed-title")?.textContent).toBe(
      "周报",
    );
    expect(root.querySelector(".noteva-note-embed-meta")?.textContent).toBe(
      "未找到笔记",
    );
    expect(previewPanelOf(root).hidden).toBe(true);
    expect(toggleOf(root).disabled).toBe(true);
    expect(openOf(root).disabled).toBe(true);
    toggleOf(root).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(previewPanelOf(root).hidden).toBe(true);
    expect(readPreview).not.toHaveBeenCalled();
    expect(readSummary).not.toHaveBeenCalled();
  });

  it("reverts to the card when an update makes the target missing", async () => {
    const { root, view } = setup();
    toggleOf(root).click();
    await vi.waitFor(() =>
      expect(previewContentOf(root).textContent).toContain("预览标题"),
    );
    const updated = {
      type: { name: "noteEmbed" },
      attrs: {
        source: "![[不存在]]\n",
        target: "不存在",
        label: null,
        heading: null,
      },
    } as unknown as PMNode;
    (view.update as (node: PMNode) => boolean)(updated);
    expect(root.classList.contains("is-missing")).toBe(true);
    expect(root.classList.contains("is-preview")).toBe(false);
    expect(previewPanelOf(root).hidden).toBe(true);
    expect(toggleOf(root).disabled).toBe(true);
    expect(root.querySelector(".noteva-note-embed-meta")?.textContent).toBe(
      "未找到笔记",
    );
    expect(
      (root.querySelector(".noteva-note-embed-source") as HTMLElement)
        .textContent,
    ).toBe("![[不存在]]\n");
    expect(previewContentOf(root).textContent).toBe("");
  });

  it("drags and keyboard-adjusts preview height within the clamped range", async () => {
    const { root, node } = setup();
    toggleOf(root).click();
    await vi.waitFor(() =>
      expect(previewContentOf(root).textContent).toContain("预览标题"),
    );
    const scroll = root.querySelector(
      ".noteva-note-embed-preview-scroll",
    ) as HTMLElement;
    const handle = root.querySelector(
      ".noteva-note-embed-resize",
    ) as HTMLElement;
    expect(scroll.style.height).toBe(`${NOTE_PREVIEW_DEFAULT_HEIGHT}px`);
    expect(handle.getAttribute("role")).toBe("separator");
    expect(handle.getAttribute("aria-valuemin")).toBe(
      String(NOTE_PREVIEW_MIN_HEIGHT),
    );
    expect(handle.getAttribute("aria-valuemax")).toBe(
      String(NOTE_PREVIEW_MAX_HEIGHT),
    );
    expect(handle.getAttribute("aria-valuenow")).toBe(
      String(NOTE_PREVIEW_DEFAULT_HEIGHT),
    );

    handle.dispatchEvent(
      new MouseEvent("pointerdown", {
        bubbles: true,
        cancelable: true,
        button: 0,
        clientY: 200,
      }),
    );
    expect(root.classList.contains("is-resizing")).toBe(true);
    window.dispatchEvent(
      new MouseEvent("pointermove", { bubbles: true, clientY: 280 }),
    );
    expect(scroll.style.height).toBe("400px");
    expect(handle.getAttribute("aria-valuenow")).toBe("400");
    window.dispatchEvent(
      new MouseEvent("pointermove", { bubbles: true, clientY: 5000 }),
    );
    expect(scroll.style.height).toBe(`${NOTE_PREVIEW_MAX_HEIGHT}px`);
    window.dispatchEvent(
      new MouseEvent("pointermove", { bubbles: true, clientY: -5000 }),
    );
    expect(scroll.style.height).toBe(`${NOTE_PREVIEW_MIN_HEIGHT}px`);
    window.dispatchEvent(new MouseEvent("pointerup", { bubbles: true }));
    expect(root.classList.contains("is-resizing")).toBe(false);
    window.dispatchEvent(
      new MouseEvent("pointermove", { bubbles: true, clientY: 400 }),
    );
    expect(scroll.style.height).toBe(`${NOTE_PREVIEW_MIN_HEIGHT}px`);

    const arrowDown = new KeyboardEvent("keydown", {
      key: "ArrowDown",
      bubbles: true,
      cancelable: true,
    });
    handle.dispatchEvent(arrowDown);
    expect(arrowDown.defaultPrevented).toBe(true);
    expect(scroll.style.height).toBe("184px");
    handle.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "End",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(scroll.style.height).toBe(`${NOTE_PREVIEW_MAX_HEIGHT}px`);
    handle.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Home",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(scroll.style.height).toBe(`${NOTE_PREVIEW_MIN_HEIGHT}px`);
    handle.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "ArrowUp",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(scroll.style.height).toBe(`${NOTE_PREVIEW_MIN_HEIGHT}px`);

    // Height is view state only: node attrs stay untouched.
    expect(JSON.stringify(node.attrs)).toBe(JSON.stringify(BASE_ATTRS));

    // Non-primary pointer buttons never start a resize drag.
    handle.dispatchEvent(
      new MouseEvent("pointerdown", {
        bubbles: true,
        cancelable: true,
        button: 2,
        clientY: 200,
      }),
    );
    expect(root.classList.contains("is-resizing")).toBe(false);
  });

  it("still opens resolved notes from the card buttons and title", () => {
    const { root, onOpenWikiLink } = setup({ attrs: { heading: "进展" } });
    openOf(root).click();
    expect(onOpenWikiLink).toHaveBeenCalledWith("周报", "进展");
    onOpenWikiLink.mockClear();
    (root.querySelector(".noteva-note-embed-title") as HTMLElement).click();
    expect(onOpenWikiLink).toHaveBeenCalledWith("周报", "进展");
  });
});
