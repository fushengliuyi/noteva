import { afterEach, describe, expect, it, vi } from "vitest";
import type { Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import {
  HTML_INTERACTIVE_VIEW_SUPPORTED,
  HTML_BLOCK_LOAD_SOURCE_EVENT,
  HTML_BLOCK_SET_VIEW_EVENT,
  resetHtmlBlockSession,
} from "../../core/htmlBlock";
import {
  createHtmlBlockController,
  type HtmlBlockController,
  type HtmlBlockViewDeps,
} from "./HtmlBlockView";

const FULL_DOC = [
  "<!doctype html>",
  "<html><head><title>示例</title></head>",
  "<body><h1>标题</h1><p>正文</p></body>",
  "</html>",
].join("\n");

function makeNode(attrs: Record<string, unknown> = {}): PMNode {
  return {
    type: { name: "rawHtmlBlock" },
    attrs: { source: FULL_DOC, kind: "fallback", ...attrs },
  } as unknown as PMNode;
}

interface SetupOptions {
  source?: string;
  editable?: boolean;
  deps?: Partial<HtmlBlockViewDeps>;
}

const mounted: Array<{ controller: HtmlBlockController; root: HTMLElement }> =
  [];

afterEach(() => {
  for (const { controller, root } of mounted) {
    controller.destroy();
    root.remove();
  }
  mounted.length = 0;
  resetHtmlBlockSession();
  vi.restoreAllMocks();
});

function setup(options: SetupOptions = {}) {
  let currentNode = makeNode({ source: options.source ?? FULL_DOC });
  let controller!: HtmlBlockController;
  const dispatch = vi.fn((tr: { next?: PMNode }) => {
    if (tr.next) {
      currentNode = tr.next;
      controller.update(currentNode);
    }
  });
  const setNodeMarkup = vi.fn(
    (_pos: number, _type: unknown, attrs: Record<string, unknown>) => ({
      next: makeNode(attrs),
    }),
  );
  const editor = {
    get isEditable() {
      return options.editable ?? true;
    },
    state: {
      doc: { nodeAt: () => currentNode },
      tr: {
        setNodeMarkup,
        setSelection: () => ({ selection: true }),
      },
      selection: {},
    },
    view: { dispatch },
  } as unknown as Editor;
  const root = document.createElement("div");
  document.body.appendChild(root);
  const pickHtmlFile = vi.fn(
    options.deps?.pickHtmlFile ?? (async () => null),
  );
  const readHtmlSource = vi.fn(
    options.deps?.readHtmlSource ?? (async () => FULL_DOC),
  );
  const notify = vi.fn(options.deps?.notify ?? (() => {}));
  controller = createHtmlBlockController(root, editor, () => 0, currentNode, {
    pickHtmlFile,
    readHtmlSource,
    notify,
  });
  mounted.push({ controller, root });
  return {
    root,
    controller,
    dispatch,
    setNodeMarkup,
    pickHtmlFile,
    readHtmlSource,
    notify,
  };
}

function setView(root: HTMLElement, view: string) {
  root.dispatchEvent(
    new CustomEvent(HTML_BLOCK_SET_VIEW_EVENT, { detail: { view } }),
  );
}

const frameOf = (root: HTMLElement) =>
  root.querySelector(".noteva-html-block-frame") as HTMLIFrameElement | null;

describe("HTML block node view", () => {
  it("opens in the static preview with a fully sandboxed srcdoc iframe", () => {
    const { root, dispatch, setNodeMarkup } = setup();
    expect(root.getAttribute("data-html-view")).toBe("preview");
    expect(root.classList.contains("is-preview")).toBe(true);
    const frame = frameOf(root);
    expect(frame).not.toBeNull();
    expect(frame!.getAttribute("sandbox")).toBe("");
    expect(frame!.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(frame!.getAttribute("src")).toBeNull();
    const srcdoc = frame!.getAttribute("srcdoc") ?? "";
    expect(srcdoc).toContain("Content-Security-Policy");
    expect(srcdoc).toContain("default-src 'none'");
    expect(srcdoc).toContain("script-src 'none'");
    expect(dispatch).not.toHaveBeenCalled();
    expect(setNodeMarkup).not.toHaveBeenCalled();
  });

  it("switches link / card / preview / source views without touching the document", () => {
    const { root, dispatch, setNodeMarkup } = setup();
    setView(root, "link");
    expect(root.getAttribute("data-html-view")).toBe("link");
    const link = root.querySelector(".noteva-html-block-link") as HTMLButtonElement;
    expect(link.textContent).toContain("HTML 块");
    expect(dispatch).not.toHaveBeenCalled();

    link.click();
    expect(root.getAttribute("data-html-view")).toBe("preview");
    expect(frameOf(root)).not.toBeNull();

    setView(root, "card");
    const card = root.querySelector(".noteva-html-block-card") as HTMLButtonElement;
    expect(card.textContent).toContain("HTML 块");
    expect(card.textContent).toContain("HTML 文档");
    expect(card.textContent).toMatch(/\d/);

    card.click();
    expect(root.getAttribute("data-html-view")).toBe("preview");

    setView(root, "source");
    const textarea = root.querySelector(
      ".noteva-html-block-source-input",
    ) as HTMLTextAreaElement;
    expect(textarea.value).toBe(FULL_DOC);
    expect(textarea.readOnly).toBe(false);

    setView(root, "preview");
    expect(root.getAttribute("data-html-view")).toBe("preview");
    expect(dispatch).not.toHaveBeenCalled();
    expect(setNodeMarkup).not.toHaveBeenCalled();
  });

  it("hides the interactive view and falls back to preview while unsupported", () => {
    expect(HTML_INTERACTIVE_VIEW_SUPPORTED).toBe(false);
    const { root } = setup();
    setView(root, "interactive");
    expect(root.getAttribute("data-html-view")).toBe("preview");
    expect(root.querySelector(".is-interactive")).toBeNull();
    expect(frameOf(root)!.getAttribute("sandbox")).toBe("");
  });

  it("shows an empty-block placeholder and never persists it", () => {
    const { root, dispatch } = setup({ source: "" });
    expect(root.classList.contains("is-empty")).toBe(true);
    const empty = root.querySelector(".noteva-html-block-empty");
    expect(empty?.textContent).toContain("空 HTML 块");
    expect(empty?.textContent).toContain("选择 HTML 文件");
    expect(root.querySelector(".noteva-html-block-frame")).toBeNull();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("loads a picked HTML file into an empty block and switches to preview", async () => {
    const { root, dispatch, setNodeMarkup, pickHtmlFile, readHtmlSource } =
      setup({
        source: "",
        deps: {
          pickHtmlFile: async () => ({
            path: "F:/Notes/demo.html",
            name: "demo.html",
            isDir: false,
          }),
          readHtmlSource: async () => FULL_DOC,
        },
      });
    const pickButton = Array.from(
      root.querySelectorAll(".noteva-html-block-action"),
    ).find((el) => el.textContent === "选择 HTML 文件") as HTMLButtonElement;
    pickButton.click();
    await vi.waitFor(() => expect(setNodeMarkup).toHaveBeenCalled());
    expect(pickHtmlFile).toHaveBeenCalledTimes(1);
    expect(readHtmlSource).toHaveBeenCalledWith("F:/Notes/demo.html");
    expect(setNodeMarkup).toHaveBeenCalledWith(
      0,
      undefined,
      expect.objectContaining({ source: FULL_DOC }),
    );
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(root.querySelector(".noteva-html-block-name")?.textContent).toBe(
      "demo.html",
    );
    expect(frameOf(root)!.getAttribute("sandbox")).toBe("");
  });

  it("reports an over-cap HTML file clearly without changing the block", async () => {
    const { root, dispatch, notify } = setup({
      source: "",
      deps: {
        pickHtmlFile: async () => ({
          path: "F:/Notes/huge.html",
          name: "huge.html",
          isDir: false,
        }),
        readHtmlSource: async () => {
          throw Object.assign(new Error("too large"), {
            code: "HTML_SOURCE_TOO_LARGE",
          });
        },
      },
    });
    const pickButton = Array.from(
      root.querySelectorAll(".noteva-html-block-action"),
    ).find((el) => el.textContent === "选择 HTML 文件") as HTMLButtonElement;
    pickButton.click();
    await vi.waitFor(() => expect(notify).toHaveBeenCalled());
    expect(notify.mock.calls[0][0]).toContain("512 KiB");
    expect(notify.mock.calls[0][1]).toBe("error");
    expect(dispatch).not.toHaveBeenCalled();
    expect(root.classList.contains("is-empty")).toBe(true);
  });

  it("accepts a dropped HTML source only while the block is empty", () => {
    const { root, dispatch } = setup({ source: "" });
    root.dispatchEvent(
      new CustomEvent(HTML_BLOCK_LOAD_SOURCE_EVENT, {
        detail: { source: FULL_DOC, name: "dropped.html" },
      }),
    );
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(root.getAttribute("data-html-view")).toBe("preview");
    expect(root.querySelector(".noteva-html-block-name")?.textContent).toBe(
      "dropped.html",
    );

    // A second drop must not overwrite a block that already has source.
    root.dispatchEvent(
      new CustomEvent(HTML_BLOCK_LOAD_SOURCE_EVENT, {
        detail: { source: "<div>second</div>", name: "second.html" },
      }),
    );
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("edits source only from the source view and dispatches a content transaction", () => {
    const { root, dispatch, setNodeMarkup } = setup();
    setView(root, "source");
    const textarea = root.querySelector(
      ".noteva-html-block-source-input",
    ) as HTMLTextAreaElement;
    textarea.value = "<div>edited</div>";
    textarea.dispatchEvent(new Event("input"));
    expect(setNodeMarkup).toHaveBeenCalledWith(
      0,
      undefined,
      expect.objectContaining({
        source: "<div>edited</div>",
        kind: "renderable",
      }),
    );
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(root.getAttribute("data-html-view")).toBe("source");
  });

  it("falls back to a calm message when static sanitisation cannot run", () => {
    const huge = `<html><body>${"a".repeat(512 * 1024 + 1)}</body></html>`;
    const { root } = setup({ source: huge });
    expect(root.querySelector(".noteva-html-block-fallback")).not.toBeNull();
    expect(frameOf(root)).toBeNull();
    const sourceButton = Array.from(
      root.querySelectorAll(".noteva-html-block-action"),
    ).find((el) => el.textContent === "查看源码") as HTMLButtonElement;
    sourceButton.click();
    expect(root.getAttribute("data-html-view")).toBe("source");
    expect(
      (root.querySelector(".noteva-html-block-source-input") as HTMLTextAreaElement)
        .value,
    ).toBe(huge);
  });
});
