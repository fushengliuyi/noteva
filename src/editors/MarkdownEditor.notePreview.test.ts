// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { setOutlinePanelVisible } from "../core/outline";
import { ipc } from "../ipc/bridge";
import type { WorkspaceNote } from "../types/workspace";
import { MarkdownEditor } from "./MarkdownEditor";

beforeAll(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  const emptyRects = (): DOMRectList => {
    const list = Object.assign([], { item: () => null });
    return list as unknown as DOMRectList;
  };
  const zeroRect = (): DOMRect =>
    ({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      width: 0,
      height: 0,
      toJSON: () => ({}),
    }) as DOMRect;
  if (!Range.prototype.getClientRects) {
    Range.prototype.getClientRects = emptyRects;
  }
  if (!Range.prototype.getBoundingClientRect) {
    Range.prototype.getBoundingClientRect = zeroRect;
  }
  if (!Element.prototype.getClientRects) {
    Element.prototype.getClientRects = emptyRects;
  }
  if (!Element.prototype.getBoundingClientRect) {
    Element.prototype.getBoundingClientRect = zeroRect;
  }
  if (!HTMLElement.prototype.scrollIntoView) {
    HTMLElement.prototype.scrollIntoView = () => {};
  }
  if (typeof window.matchMedia !== "function") {
    window.matchMedia = (() =>
      ({
        matches: false,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }) as unknown as MediaQueryList) as typeof window.matchMedia;
  }
});

async function settle(ms = 0) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root) {
    act(() => {
      root?.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
  vi.restoreAllMocks();
  setOutlinePanelVisible(false);
});

describe("NoteEmbed preview inside MarkdownEditor", () => {
  it("toggles preview without emitting content changes, dirtying, or rewriting the source", async () => {
    const previewSpy = vi
      .spyOn(ipc, "readNotePreview")
      .mockResolvedValue("## 目标标题\n\n目标正文\n\n![[嵌套笔记]]\n");
    vi.spyOn(ipc, "readNoteSummary").mockResolvedValue("目标摘要");
    const onChange = vi.fn();
    const workspaceNotes: WorkspaceNote[] = [
      {
        relPath: "周报.md",
        fileName: "周报.md",
        title: "周报",
        absolutePath: "F:/Notes/note-preview-integration/周报.md",
      },
    ];
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(
        createElement(MarkdownEditor, {
          docPath: "F:/Notes/note-preview-integration/主文档.md",
          docKey: "left::note-preview-integration::v0::rich",
          initialContent: "![[周报]]\n\n正文",
          workspaceNotes,
          onChange,
        }),
      );
    });
    await settle(30);

    const embed = container.querySelector(
      ".noteva-note-embed",
    ) as HTMLElement | null;
    expect(embed).not.toBeNull();
    const toggle = embed!.querySelector(
      ".noteva-note-embed-toggle",
    ) as HTMLButtonElement;
    expect(toggle.textContent).toBe("预览");
    expect(
      embed!.querySelector(".noteva-note-embed-preview")?.hasAttribute("hidden"),
    ).toBe(true);
    onChange.mockClear();

    act(() => {
      toggle.click();
    });
    await settle(30);
    expect(embed!.classList.contains("is-preview")).toBe(true);
    expect(
      embed!.querySelector(".noteva-note-embed-preview")?.hasAttribute("hidden"),
    ).toBe(false);
    const content = embed!.querySelector(
      ".noteva-note-embed-preview-content",
    ) as HTMLElement;
    expect(content.textContent).toContain("目标标题");
    expect(content.textContent).toContain("目标正文");
    expect(content.querySelector(".noteva-preview-embed")).not.toBeNull();
    expect(content.querySelector('[data-type="note-embed"]')).toBeNull();
    expect(content.querySelector("button")).toBeNull();
    expect(previewSpy).toHaveBeenCalledWith(
      "F:/Notes/note-preview-integration/周报.md",
    );

    act(() => {
      toggle.click();
    });
    await settle(30);
    expect(embed!.classList.contains("is-preview")).toBe(false);
    expect(onChange).not.toHaveBeenCalled();
    expect(
      (
        embed!.querySelector(
          ".noteva-note-embed-source",
        ) as HTMLElement
      ).textContent,
    ).toBe("![[周报]]");

    const editor = (
      window as unknown as {
        __notevaEditor?: {
          state: { doc: { textContent: string; toJSON: () => unknown } };
        };
      }
    ).__notevaEditor;
    const json = editor?.state.doc.toJSON() as {
      content?: { type?: string; attrs?: Record<string, unknown> }[];
    };
    const embedNode = json?.content?.find((n) => n.type === "noteEmbed");
    expect(embedNode?.attrs?.source).toBe("![[周报]]");
    expect(embedNode?.attrs?.target).toBe("周报");
    expect(editor?.state.doc.textContent).toContain("正文");
  });
});
