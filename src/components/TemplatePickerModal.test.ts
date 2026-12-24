// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ipc } from "../ipc/bridge";
import type { AuthorizedPath, FileNode } from "../types/workspace";
import {
  TemplatePickerModal,
  type TemplateCreateOutcome,
  type TemplateCreateRequest,
  type TemplatePickerModalProps,
} from "./TemplatePickerModal";

vi.mock("../ipc/bridge", () => ({
  ipc: { readNotePreview: vi.fn() },
}));

const readNotePreview = vi.mocked(ipc.readNotePreview);

const TEST_FOLDER: AuthorizedPath = {
  path: "F:/Notes",
  isDir: true,
  name: "Notes",
};
const WEEKLY_SOURCE =
  "# {{title}}\n\n日期：{{date}} {{time}}\n\n{{cursor}}\n\n- [ ] 待办\n";

function file(name: string, relPath: string, extra: Partial<FileNode> = {}): FileNode {
  return { name, relPath, isDir: false, fileType: "md", modifiedMs: 0, ...extra };
}

function dir(
  name: string,
  relPath: string,
  children: FileNode[] = [],
  extra: Partial<FileNode> = {},
): FileNode {
  return {
    name,
    relPath,
    isDir: true,
    fileType: null,
    modifiedMs: 0,
    children,
    ...extra,
  };
}

interface TreeOptions {
  extraRoot?: FileNode[];
  templateChildren?: FileNode[];
  includeTemplateDir?: boolean;
}

function makeTree(options: TreeOptions = {}): FileNode[] {
  const nodes: FileNode[] = [
    dir("notes", "notes", [
      dir("archive", "notes/archive", [file("周报.md", "notes/archive/周报.md")]),
      file("a.md", "notes/a.md"),
    ]),
  ];
  if (options.includeTemplateDir !== false) {
    nodes.push(
      dir(
        "模板",
        "模板",
        options.templateChildren ?? [
          file("周报模板.md", "模板/周报模板.md"),
          file("会议模板.md", "模板/会议模板.md"),
          dir("sub", "模板/sub", [file("嵌套.md", "模板/sub/嵌套.md")]),
          file("图.png", "模板/图.png", { fileType: "png" }),
          file(".hidden.md", "模板/.hidden.md"),
          file("链接.md", "模板/链接.md", { isSymlink: true }),
          file("坏链接.md", "模板/坏链接.md", { isSymlink: true, linkBroken: true }),
        ],
      ),
    );
  }
  nodes.push(...(options.extraRoot ?? []));
  return nodes;
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;

beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  readNotePreview.mockReset();
  readNotePreview.mockResolvedValue(null);
});

afterEach(() => {
  if (root) {
    const current = root;
    act(() => current.unmount());
    root = null;
  }
  if (container) {
    container.remove();
    container = null;
  }
  document.body.innerHTML = "";
  vi.useRealTimers();
});

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function openModal(overrides: Partial<TemplatePickerModalProps> = {}) {
  if (root) {
    const previous = root;
    act(() => previous.unmount());
    root = null;
  }
  if (container) {
    container.remove();
    container = null;
  }
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const props: TemplatePickerModalProps = {
    folder: TEST_FOLDER,
    tree: makeTree(),
    activePath: null,
    refreshFolder: vi.fn(async () => {}),
    onClose: vi.fn(),
    onCreate: vi.fn(async () => ({ ok: true }) as TemplateCreateOutcome),
    ...overrides,
  };
  const currentRoot = root;
  await act(async () => {
    currentRoot.render(createElement(TemplatePickerModal, props));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const dialog = document.body.querySelector<HTMLElement>(".template-modal");
  if (!dialog) throw new Error("template dialog did not render");
  return { dialog, props, container, root: currentRoot };
}

function options(dialog: HTMLElement): HTMLButtonElement[] {
  return Array.from(dialog.querySelectorAll<HTMLButtonElement>('[role="option"]'));
}

function findOption(dialog: HTMLElement, label: string): HTMLButtonElement {
  for (const option of options(dialog)) {
    if (option.querySelector(".template-option-label")?.textContent === label) {
      return option;
    }
  }
  throw new Error(`option not found: ${label}`);
}

function selectedOption(dialog: HTMLElement): HTMLButtonElement {
  const option = dialog.querySelector<HTMLButtonElement>(
    '[role="option"][aria-selected="true"]',
  );
  if (!option) throw new Error("no selected option");
  return option;
}

function selectedLabel(dialog: HTMLElement): string {
  return selectedOption(dialog).querySelector(".template-option-label")?.textContent ?? "";
}

function titleInput(dialog: HTMLElement): HTMLInputElement {
  const input = dialog.querySelector<HTMLInputElement>(".template-title-field input");
  if (!input) throw new Error("title input not found");
  return input;
}

function createButton(dialog: HTMLElement): HTMLButtonElement {
  const button = dialog.querySelector<HTMLButtonElement>(
    ".template-footer-actions .primary-btn",
  );
  if (!button) throw new Error("create button not found");
  return button;
}

function findButton(dialog: HTMLElement, label: string): HTMLButtonElement {
  for (const button of Array.from(dialog.querySelectorAll<HTMLButtonElement>("button"))) {
    if (
      button.getAttribute("aria-label") === label ||
      button.textContent?.trim() === label
    ) {
      return button;
    }
  }
  throw new Error(`button not found: ${label}`);
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function typeTitle(dialog: HTMLElement, value: string) {
  act(() => setInputValue(titleInput(dialog), value));
}

function setSelectValue(select: HTMLSelectElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
  setter?.call(select, value);
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

function keyEvent(
  key: string,
  init: { isComposing?: boolean; keyCode?: number } = {},
): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key, bubbles: true });
  if (init.isComposing !== undefined) {
    Object.defineProperty(event, "isComposing", { value: init.isComposing });
  }
  if (init.keyCode !== undefined) {
    Object.defineProperty(event, "keyCode", { value: init.keyCode });
  }
  return event;
}

describe("TemplatePickerModal", () => {
  it("renders a portal dialog with accessible labels and focuses the title input", async () => {
    const { dialog, container: host } = await openModal();

    expect(host.contains(dialog)).toBe(false);
    expect(dialog.getAttribute("role")).toBe("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    const labelledBy = dialog.getAttribute("aria-labelledby");
    expect(labelledBy).toBeTruthy();
    expect(document.getElementById(labelledBy ?? "")?.textContent).toBe("从模板新建");

    const listbox = dialog.querySelector('[role="listbox"]');
    expect(listbox?.getAttribute("aria-label")).toBe("模板");
    expect(options(dialog)).toHaveLength(9);
    expect(selectedLabel(dialog)).toBe("会议纪要");
    expect(document.activeElement).toBe(titleInput(dialog));
  });

  it("lists direct visible non-symlink .md files from 模板 sorted by display name", async () => {
    const { dialog } = await openModal();

    const folderGroup = dialog.querySelector('[role="group"][aria-label="模板文件夹"]');
    expect(folderGroup).not.toBeNull();
    const labels = Array.from(
      folderGroup?.querySelectorAll(".template-option-label") ?? [],
    ).map((node) => node.textContent);
    expect(labels).toEqual(["会议模板", "周报模板"]);
    const subtitles = Array.from(
      folderGroup?.querySelectorAll(".template-option-sub") ?? [],
    ).map((node) => node.textContent);
    expect(subtitles).toEqual(["模板/会议模板.md", "模板/周报模板.md"]);
    const listText = dialog.querySelector('[role="listbox"]')?.textContent ?? "";
    expect(listText).not.toContain("图.png");
    expect(listText).not.toContain("嵌套");
    expect(listText).not.toContain(".hidden");
    expect(listText).not.toContain("链接");
  });

  it("accepts uppercase .MD template files and strips the suffix for display", async () => {
    const tree = makeTree({
      templateChildren: [
        file("周报模板.md", "模板/周报模板.md"),
        file("WEEK.MD", "模板/WEEK.MD"),
      ],
    });
    const { dialog } = await openModal({ tree });
    const folderLabels = Array.from(
      dialog.querySelectorAll(
        '[role="group"][aria-label="模板文件夹"] .template-option-label',
      ),
    ).map((node) => node.textContent);
    expect(folderLabels).toHaveLength(2);
    expect([...(folderLabels as string[])].sort()).toEqual(["WEEK", "周报模板"].sort());
    const week = findOption(dialog, "WEEK");
    expect(week.querySelector(".template-option-sub")?.textContent).toBe("模板/WEEK.MD");
  });

  it("shows the empty and missing-folder copy when no folder templates exist", async () => {
    const empty = await openModal({ tree: makeTree({ templateChildren: [] }) });
    const emptyText = empty.dialog.querySelector(".template-group-empty")?.textContent ?? "";
    expect(emptyText).toContain("把 .md 文件放进此文件夹即可作为模板");
    expect(emptyText).not.toContain("未找到「模板」文件夹");
    expect(options(empty.dialog)).toHaveLength(7);

    const missing = await openModal({ tree: makeTree({ includeTemplateDir: false }) });
    const missingText = missing.dialog.querySelector(".template-group-empty")?.textContent ?? "";
    expect(missingText).toContain("把 .md 文件放进此文件夹即可作为模板");
    expect(missingText).toContain("未找到「模板」文件夹（在根目录新建 `模板` 文件夹）");
    expect(options(missing.dialog)).toHaveLength(7);
  });

  it("creates from a built-in template without a folder using the title input Enter", async () => {
    const onCreate = vi.fn(
      async (_request: TemplateCreateRequest) => ({ ok: true }) as TemplateCreateOutcome,
    );
    const { dialog, props } = await openModal({ folder: null, onCreate });

    expect(dialog.querySelector('[role="group"][aria-label="模板文件夹"]')).toBeNull();
    expect(options(dialog)).toHaveLength(7);
    expect(dialog.querySelector('select[aria-label="保存位置"]')).toBeNull();
    expect(dialog.querySelector(".template-no-folder-hint")?.textContent).toBe(
      "未打开文件夹：将创建未命名缓冲，首次保存时再选择位置",
    );
    expect(props.refreshFolder).not.toHaveBeenCalled();

    typeTitle(dialog, "周报 2026-W52");
    expect(dialog.querySelector(".template-path-preview")?.textContent).toBe(
      "周报 2026-W52.md",
    );

    const input = titleInput(dialog);
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(onCreate).toHaveBeenCalledTimes(1);
    const request = onCreate.mock.calls[0][0];
    expect(request.title).toBe("周报 2026-W52");
    expect(request.fileName).toBe("周报 2026-W52.md");
    expect(request.targetRelDir).toBe("");
    expect(request.templateId).toBe("builtin:meeting-notes");
    expect(request.templateName).toBe("会议纪要");
    expect(request.content).toContain("# 周报 2026-W52");
    expect(request.content).not.toContain("{{title}}");
    expect(request.content).not.toContain("{{date}}");
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("reads a folder template on demand, previews it, toggles source, and caches the read", async () => {
    readNotePreview.mockResolvedValue(WEEKLY_SOURCE);
    const { dialog } = await openModal();
    typeTitle(dialog, "第 12 周");

    act(() => findOption(dialog, "周报模板").click());
    await flush();

    expect(readNotePreview).toHaveBeenCalledWith("F:/Notes/模板/周报模板.md");
    expect(dialog.querySelector(".template-preview-relpath")?.textContent).toBe(
      "模板/周报模板.md",
    );
    const preview = dialog.querySelector(".template-preview-content");
    expect(preview?.querySelector("h1")?.textContent).toBe("第 12 周");
    expect(preview?.textContent).toContain("日期：");
    expect(preview?.textContent).not.toContain("{{date}}");
    expect(preview?.textContent).not.toContain("{{cursor}}");

    const sourceButton = findButton(dialog, "源码");
    act(() => sourceButton.click());
    expect(sourceButton.getAttribute("aria-pressed")).toBe("true");
    expect(findButton(dialog, "预览").getAttribute("aria-pressed")).toBe("false");
    const raw = dialog.querySelector(".template-source code")?.textContent ?? "";
    expect(raw).toContain("{{title}}");
    expect(raw).toContain("{{cursor}}");

    act(() => findButton(dialog, "预览").click());
    expect(dialog.querySelector(".template-preview-content")).not.toBeNull();

    act(() => findOption(dialog, "会议纪要").click());
    act(() => findOption(dialog, "周报模板").click());
    await flush();
    expect(readNotePreview).toHaveBeenCalledTimes(1);
  });

  it("shows loading then the read-failure message and disables creation", async () => {
    let resolveRead!: (value: string | null) => void;
    readNotePreview.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveRead = resolve;
      }),
    );
    const { dialog, props } = await openModal();
    typeTitle(dialog, "周报");

    act(() => findOption(dialog, "周报模板").click());
    expect(dialog.textContent).toContain("正在读取模板…");
    expect(createButton(dialog).disabled).toBe(true);

    await act(async () => {
      resolveRead(null);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(dialog.textContent).toContain(
      "无法读取此模板：仅支持 256 KiB 以内的 UTF-8 Markdown 文件",
    );
    expect(dialog.querySelector(".template-option-warning")).not.toBeNull();
    expect(createButton(dialog).disabled).toBe(true);
    expect(props.onCreate).not.toHaveBeenCalled();

    act(() => findOption(dialog, "周报").click());
    await flush();
    expect(createButton(dialog).disabled).toBe(false);
    expect(dialog.textContent).not.toContain("无法读取此模板");
  });

  it("blocks a blank title and Enter turns the hint into an error", async () => {
    const { dialog, props } = await openModal();
    const input = titleInput(dialog);

    expect(createButton(dialog).disabled).toBe(true);
    expect(dialog.querySelector(".template-title-message .is-hint")?.textContent).toBe(
      "请输入标题",
    );
    expect(input.getAttribute("aria-invalid")).toBeNull();
    expect(input.getAttribute("aria-describedby")).toBe(
      dialog.querySelector(".template-title-message")?.id,
    );

    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await flush();

    expect(props.onCreate).not.toHaveBeenCalled();
    expect(props.onClose).not.toHaveBeenCalled();
    expect(dialog.querySelector(".template-title-message .is-error")?.textContent).toBe(
      "请输入标题",
    );
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(input);

    typeTitle(dialog, "   ");
    expect(createButton(dialog).disabled).toBe(true);
    expect(dialog.querySelector(".template-title-message .is-error")).not.toBeNull();
  });

  it("rejects invalid titles live without sanitizing and recovers once valid", async () => {
    const { dialog } = await openModal();
    const input = titleInput(dialog);
    const cases: Array<[string, string]> = [
      ["a/b", '标题不能包含 \\ / : * ? " < > | 或控制字符'],
      ["CON", "该名称为 Windows 保留名，请换一个标题"],
      ["周报.", "标题不能以句点结尾"],
      ["长".repeat(121), "标题不能超过 120 个字符"],
    ];
    for (const [value, message] of cases) {
      typeTitle(dialog, value);
      expect(dialog.querySelector(".template-title-message .is-error")?.textContent).toBe(
        message,
      );
      expect(input.getAttribute("aria-invalid")).toBe("true");
      expect(input.value).toBe(value);
      expect(createButton(dialog).disabled).toBe(true);
    }

    typeTitle(dialog, "v1.2 计划");
    expect(dialog.querySelector(".template-title-message .is-error")).toBeNull();
    expect(input.getAttribute("aria-invalid")).toBeNull();
    expect(createButton(dialog).disabled).toBe(false);
    expect(dialog.querySelector(".template-path-preview")?.textContent).toBe(
      "Notes/v1.2 计划.md",
    );
  });

  it("previews collision-free names case-insensitively and keeps explicit suffixes", async () => {
    const tree = makeTree({
      extraRoot: [file("第 12 周.md", "第 12 周.md"), file("REPORT.md", "REPORT.md")],
    });
    const { dialog } = await openModal({ tree });

    typeTitle(dialog, "第 12 周");
    expect(dialog.querySelector(".template-conflict-hint")?.textContent).toBe(
      "同名文件已存在，将自动保存为「第 12 周 (2).md」",
    );
    expect(dialog.querySelector(".template-path-preview")?.textContent).toBe(
      "Notes/第 12 周 (2).md",
    );
    expect(createButton(dialog).disabled).toBe(false);

    typeTitle(dialog, "report");
    expect(dialog.querySelector(".template-conflict-hint")?.textContent).toBe(
      "同名文件已存在，将自动保存为「report (2).md」",
    );

    typeTitle(dialog, "周报 2026-W52");
    expect(dialog.querySelector(".template-conflict-hint")).toBeNull();
    expect(dialog.querySelector(".template-path-preview")?.textContent).toBe(
      "Notes/周报 2026-W52.md",
    );

    typeTitle(dialog, "周报.MD");
    expect(dialog.querySelector(".template-conflict-hint")).toBeNull();
    expect(dialog.querySelector(".template-path-preview")?.textContent).toBe(
      "Notes/周报.MD",
    );
  });

  it("disables creation when every conflict candidate is taken", async () => {
    const taken = [
      file("第 12 周.md", "第 12 周.md"),
      ...Array.from({ length: 9998 }, (_, index) =>
        file(`第 12 周 (${index + 2}).md`, `第 12 周 (${index + 2}).md`),
      ),
    ];
    const { dialog } = await openModal({ tree: makeTree({ extraRoot: taken }) });
    typeTitle(dialog, "第 12 周");

    expect(dialog.querySelector(".template-conflict-error")?.textContent).toBe(
      "目标位置同名文件过多，无法自动重命名",
    );
    expect(dialog.querySelector(".template-path-preview")?.textContent).toBe("");
    expect(createButton(dialog).disabled).toBe(true);
  });

  it("defaults the target to the active document's folder and previews subfolder conflicts", async () => {
    const { dialog } = await openModal({ activePath: "F:/Notes/notes/a.md" });
    const select = dialog.querySelector<HTMLSelectElement>(
      'select[aria-label="保存位置"]',
    );
    expect(select).not.toBeNull();
    if (!select) return;

    expect(Array.from(select.options).map((option) => option.value)).toEqual([
      "",
      "notes",
      "notes/archive",
    ]);
    expect(Array.from(select.options).map((option) => option.textContent)).toEqual([
      "根文件夹（Notes）",
      "notes",
      "\u3000notes/archive",
    ]);
    expect(select.value).toBe("notes");

    typeTitle(dialog, "周报");
    expect(dialog.querySelector(".template-path-preview")?.textContent).toBe(
      "Notes/notes/周报.md",
    );
    expect(dialog.querySelector(".template-conflict-hint")).toBeNull();

    act(() => setSelectValue(select, "notes/archive"));
    expect(select.value).toBe("notes/archive");
    expect(dialog.querySelector(".template-path-preview")?.textContent).toBe(
      "Notes/notes/archive/周报 (2).md",
    );
    expect(dialog.querySelector(".template-conflict-hint")?.textContent).toBe(
      "同名文件已存在，将自动保存为「周报 (2).md」",
    );
  });

  it("falls back to the root target when the active path is outside or in the 模板 subtree", async () => {
    const outside = await openModal({ activePath: "F:/Elsewhere/a.md" });
    expect(
      outside.dialog.querySelector<HTMLSelectElement>('select[aria-label="保存位置"]')
        ?.value,
    ).toBe("");

    const inTemplate = await openModal({ activePath: "F:/Notes/模板/sub/nested.md" });
    expect(
      inTemplate.dialog.querySelector<HTMLSelectElement>('select[aria-label="保存位置"]')
        ?.value,
    ).toBe("");
  });

  it("submits the rendered content at confirmation time and closes on success", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 11, 25, 9, 5, 42));
    readNotePreview.mockResolvedValue(
      "# {{title}}\n\n日期：{{date}} {{time}}\n\n{{cursor}}下一段 {{unknown}}\n",
    );
    const onCreate = vi.fn(
      async (_request: TemplateCreateRequest) => ({ ok: true }) as TemplateCreateOutcome,
    );
    const { dialog, props } = await openModal({ onCreate });

    typeTitle(dialog, "  第 12 周  ");
    act(() => findOption(dialog, "周报模板").click());
    await flush();
    act(() => createButton(dialog).click());
    await flush();

    expect(onCreate).toHaveBeenCalledTimes(1);
    const request = onCreate.mock.calls[0][0];
    expect(request).toEqual({
      title: "第 12 周",
      fileName: "第 12 周.md",
      targetRelDir: "",
      content: "# 第 12 周\n\n日期：2026-12-25 09:05\n\n下一段 {{unknown}}\n",
      templateId: "folder:模板/周报模板.md",
      templateName: "周报模板",
    });
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("keeps the modal open with an inline alert when creation fails, then allows retry", async () => {
    const onCreate = vi
      .fn<(request: TemplateCreateRequest) => Promise<TemplateCreateOutcome>>()
      .mockResolvedValueOnce({ ok: false, message: "目标位置同名文件过多，无法自动重命名" })
      .mockResolvedValueOnce({ ok: true });
    const { dialog, props } = await openModal({ onCreate });
    typeTitle(dialog, "周报");

    act(() => createButton(dialog).click());
    await flush();

    expect(props.onClose).not.toHaveBeenCalled();
    expect(dialog.querySelector(".template-create-error")?.textContent).toBe(
      "目标位置同名文件过多，无法自动重命名",
    );
    expect(createButton(dialog).textContent).toBe("创建");
    expect(createButton(dialog).disabled).toBe(false);
    expect(document.activeElement).toBe(titleInput(dialog));

    act(() => createButton(dialog).click());
    await flush();

    expect(onCreate).toHaveBeenCalledTimes(2);
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("disables inputs while creating and ignores Escape and backdrop clicks", async () => {
    let resolveOutcome!: (value: TemplateCreateOutcome) => void;
    const onCreate = vi.fn(
      () =>
        new Promise<TemplateCreateOutcome>((resolve) => {
          resolveOutcome = resolve;
        }),
    );
    const { dialog, props } = await openModal({ onCreate });
    typeTitle(dialog, "周报");

    act(() => createButton(dialog).click());

    const create = createButton(dialog);
    expect(create.textContent).toBe("正在创建…");
    expect(create.disabled).toBe(true);
    expect(create.getAttribute("aria-busy")).toBe("true");
    expect(findButton(dialog, "取消").disabled).toBe(true);
    expect(findButton(dialog, "关闭").disabled).toBe(true);
    expect(titleInput(dialog).disabled).toBe(true);
    expect(
      dialog.querySelector<HTMLSelectElement>('select[aria-label="保存位置"]')?.disabled,
    ).toBe(true);

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    act(() => {
      dialog.parentElement?.click();
    });
    expect(props.onClose).not.toHaveBeenCalled();

    await act(async () => {
      resolveOutcome({ ok: true });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("closes on Escape, backdrop click and cancel without calling onCreate", async () => {
    const { dialog, props } = await openModal();
    typeTitle(dialog, "周报");

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(props.onClose).toHaveBeenCalledTimes(1);

    act(() => findButton(dialog, "取消").click());
    expect(props.onClose).toHaveBeenCalledTimes(2);

    act(() => {
      dialog.parentElement?.click();
    });
    expect(props.onClose).toHaveBeenCalledTimes(3);
    expect(props.onCreate).not.toHaveBeenCalled();
  });

  it("ignores Escape and Enter while an IME composition is active", async () => {
    const { dialog, props } = await openModal();
    typeTitle(dialog, "周报");
    const input = titleInput(dialog);

    act(() => {
      window.dispatchEvent(keyEvent("Escape", { isComposing: true }));
    });
    act(() => {
      window.dispatchEvent(keyEvent("Escape", { keyCode: 229 }));
    });
    act(() => {
      input.dispatchEvent(keyEvent("Enter", { isComposing: true }));
    });
    await flush();
    expect(props.onClose).not.toHaveBeenCalled();
    expect(props.onCreate).not.toHaveBeenCalled();

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("refreshes once on open and falls back when refresh removes templates and the target dir", async () => {
    const refreshFolder = vi.fn(async () => {});
    readNotePreview.mockResolvedValue(WEEKLY_SOURCE);
    const { dialog, props } = await openModal({
      activePath: "F:/Notes/notes/a.md",
      refreshFolder,
    });

    expect(refreshFolder).toHaveBeenCalledWith("F:/Notes");
    typeTitle(dialog, "周报");
    act(() => findOption(dialog, "周报模板").click());
    await flush();
    expect(
      dialog.querySelector<HTMLSelectElement>('select[aria-label="保存位置"]')?.value,
    ).toBe("notes");

    const nextTree = [file("a.md", "a.md")];
    await act(async () => {
      root?.render(createElement(TemplatePickerModal, { ...props, tree: nextTree }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(selectedLabel(dialog)).toBe("会议纪要");
    expect(
      dialog.querySelector<HTMLSelectElement>('select[aria-label="保存位置"]')?.value,
    ).toBe("");
    expect(dialog.textContent).toContain("把 .md 文件放进此文件夹即可作为模板");
    expect(dialog.textContent).toContain(
      "未找到「模板」文件夹（在根目录新建 `模板` 文件夹）",
    );
    expect(refreshFolder).toHaveBeenCalledTimes(1);
  });

  it("moves selection with arrow keys outside form controls and wraps around", async () => {
    readNotePreview.mockResolvedValue(WEEKLY_SOURCE);
    const { dialog } = await openModal();
    expect(selectedLabel(dialog)).toBe("会议纪要");

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    await flush();
    expect(selectedLabel(dialog)).toBe("周报");
    expect(selectedOption(dialog).classList.contains("is-selected")).toBe(true);

    const focused = selectedOption(dialog);
    act(() => {
      focused.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
      );
    });
    await flush();
    expect(selectedLabel(dialog)).toBe("日记");
    expect(document.activeElement).toBe(selectedOption(dialog));

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    });
    await flush();
    expect(selectedLabel(dialog)).toBe("周报");

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    });
    await flush();
    expect(selectedLabel(dialog)).toBe("会议纪要");

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    });
    await flush();
    expect(selectedLabel(dialog)).toBe("周报模板");

    const input = titleInput(dialog);
    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    expect(selectedLabel(dialog)).toBe("周报模板");
  });

  it("restores focus to the trigger element when unmounted", async () => {
    const trigger = document.createElement("button");
    trigger.textContent = "trigger";
    document.body.appendChild(trigger);
    trigger.focus();

    const { root: openedRoot } = await openModal();
    expect(document.activeElement).toBe(titleInput(document.body.querySelector(".template-modal") as HTMLElement));

    act(() => openedRoot.unmount());
    root = null;
    expect(document.activeElement).toBe(trigger);
  });
});
