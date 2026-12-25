// @vitest-environment jsdom
import { Fragment, act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ipc } from "../ipc/bridge";
import type {
  ImportAnalysis,
  ImportConflictPreview,
  ImportExecuteRequest,
  ImportProgress,
  ImportSummary,
} from "../ipc/commands";
import type { AuthorizedPath, FileNode } from "../types/workspace";
import { clearToasts, getToastsSnapshot } from "../core/toastStore";
import { IMPORT_COPY } from "../core/importWizard";
import { ConfirmHost } from "./ConfirmDialog";
import {
  ImportWizardModal,
  type ImportWizardModalProps,
} from "./ImportWizardModal";

vi.mock("../ipc/bridge", () => ({
  ipc: {
    pickImportSourceFolder: vi.fn(),
    pickImportTargetFolder: vi.fn(),
    analyzeImportSource: vi.fn(),
    executeImport: vi.fn(),
    cancelImport: vi.fn(),
    onImportProgress: vi.fn(),
    createPathEntry: vi.fn(),
    revealInFileManager: vi.fn(),
  },
}));

const pickImportSourceFolder = vi.mocked(ipc.pickImportSourceFolder);
const pickImportTargetFolder = vi.mocked(ipc.pickImportTargetFolder);
const analyzeImportSource = vi.mocked(ipc.analyzeImportSource);
const executeImport = vi.mocked(ipc.executeImport);
const cancelImport = vi.mocked(ipc.cancelImport);
const onImportProgress = vi.mocked(ipc.onImportProgress);
const createPathEntry = vi.mocked(ipc.createPathEntry);
const revealInFileManager = vi.mocked(ipc.revealInFileManager);

const FOLDER: AuthorizedPath = { path: "F:/Notes", isDir: true, name: "Notes" };
const DEMO_SOURCE: AuthorizedPath = {
  path: "F:/导入演示/我的知识库",
  isDir: true,
  name: "我的知识库",
};
const EXTERNAL_TARGET: AuthorizedPath = {
  path: "D:/Archive",
  isDir: true,
  name: "Archive",
};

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

function file(name: string, relPath: string): FileNode {
  return { name, relPath, isDir: false, fileType: "md", modifiedMs: 0 };
}

const BASE_TREE: FileNode[] = [
  dir("模板", "模板", [file("周报模板.md", "模板/周报模板.md")]),
  dir("notes", "notes", [
    dir("archive", "notes/archive", []),
    file("a.md", "notes/a.md"),
  ]),
  dir("链接", "链接", [], { isSymlink: true }),
];

const SKIPPED = [
  { relPath: ".obsidian", reason: "app-config" as const, isDir: true },
  { relPath: ".secret.md", reason: "hidden" as const, isDir: false },
];

function conflict(
  overrides: Partial<ImportConflictPreview> = {},
): ImportConflictPreview {
  return {
    existingFileConflicts: 0,
    existingDirMerges: 0,
    targetUnsafeCount: 0,
    tooLongPathCount: 0,
    ...overrides,
  };
}

function makeAnalysis(overrides: Partial<ImportAnalysis> = {}): ImportAnalysis {
  return {
    sourceDir: DEMO_SOURCE.path,
    kind: "obsidian",
    markers: [".obsidian/"],
    warnings: [],
    markdownCount: 3,
    markdownBytes: 2048,
    imageCount: 1,
    attachmentCount: 3,
    attachmentBytes: 3072,
    totalBytes: 5120,
    dirCount: 5,
    hasImportable: true,
    skipped: SKIPPED,
    skippedTotal: 2,
    skippedTruncated: false,
    scanTruncated: false,
    scanLimit: 50000,
    conflict: null,
    ...overrides,
  };
}

function makeSummary(overrides: Partial<ImportSummary> = {}): ImportSummary {
  return {
    jobId: "job-1",
    sourceDir: DEMO_SOURCE.path,
    targetDir: "F:/Notes",
    kind: "obsidian",
    cancelled: false,
    abortedReason: null,
    importedCount: 6,
    renamedCount: 1,
    renamedDirCount: 0,
    createdDirCount: 3,
    mergedDirCount: 2,
    skippedExistingCount: 0,
    skippedCount: 2,
    skipped: SKIPPED,
    skippedTruncated: false,
    failed: [],
    failedCount: 0,
    failedTruncated: false,
    bytesCopied: 5120,
    notProcessedCount: 0,
    ...overrides,
  };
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

function codeError(code: string, message: string) {
  return Object.assign(new Error(message), { code, message });
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let progressListeners: Array<(progress: ImportProgress) => void> = [];
let unlistenSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  clearToasts();
  progressListeners = [];
  unlistenSpy = vi.fn();
  pickImportSourceFolder.mockReset();
  pickImportTargetFolder.mockReset();
  analyzeImportSource.mockReset();
  executeImport.mockReset();
  cancelImport.mockReset();
  onImportProgress.mockReset();
  createPathEntry.mockReset();
  revealInFileManager.mockReset();

  pickImportSourceFolder.mockResolvedValue(DEMO_SOURCE);
  pickImportTargetFolder.mockResolvedValue(EXTERNAL_TARGET);
  analyzeImportSource.mockImplementation(async (sourceDir, targetDir) => ({
    ...makeAnalysis({ sourceDir }),
    conflict: targetDir ? conflict() : null,
  }));
  cancelImport.mockResolvedValue(true);
  onImportProgress.mockImplementation(async (listener) => {
    progressListeners.push(listener);
    return unlistenSpy;
  });
  createPathEntry.mockResolvedValue("F:/Notes/新目录");
  revealInFileManager.mockResolvedValue(undefined);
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
  clearToasts();
  vi.useRealTimers();
});

async function flush(times = 3) {
  for (let i = 0; i < times; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function waitMs(ms: number) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
  await flush();
}

function defaultProps(
  overrides: Partial<ImportWizardModalProps> = {},
): ImportWizardModalProps {
  return {
    folder: FOLDER,
    tree: BASE_TREE,
    refreshFolder: vi.fn(async () => {}),
    openFolderPath: vi.fn(async () => {}),
    onImported: vi.fn(async () => {}),
    onClose: vi.fn(),
    ...overrides,
  };
}

function renderModal(overrides: Partial<ImportWizardModalProps> = {}) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const props = defaultProps(overrides);
  const render = () => {
    act(() => {
      root!.render(
        createElement(
          Fragment,
          null,
          createElement(ImportWizardModal, props),
          createElement(ConfirmHost),
        ),
      );
    });
  };
  render();
  return {
    props,
    rerender(next: Partial<ImportWizardModalProps>) {
      Object.assign(props, next);
      render();
    },
    renderRaw(next: Partial<ImportWizardModalProps>) {
      Object.assign(props, next);
      root!.render(
        createElement(
          Fragment,
          null,
          createElement(ImportWizardModal, props),
          createElement(ConfirmHost),
        ),
      );
    },
  };
}

function card(): HTMLElement {
  const node = document.body.querySelector<HTMLElement>(".import-modal");
  if (!node) throw new Error("import modal not rendered");
  return node;
}

function normalizeText(text: string | null | undefined) {
  return (text ?? "").replace(/\s+/g, "");
}

function findButton(
  text: string,
  scope: ParentNode = card(),
): HTMLButtonElement | undefined {
  return Array.from(scope.querySelectorAll<HTMLButtonElement>("button")).find(
    (button) => normalizeText(button.textContent).includes(normalizeText(text)),
  );
}

function requireButton(text: string, scope: ParentNode = card()): HTMLButtonElement {
  const button = findButton(text, scope);
  if (!button) {
    const available = Array.from(scope.querySelectorAll("button"))
      .map((b) => b.textContent?.trim())
      .filter(Boolean)
      .join(" | ");
    throw new Error(`button "${text}" not found; available: ${available}`);
  }
  return button;
}

async function clickButton(text: string, scope?: ParentNode) {
  const button = requireButton(text, scope ?? card());
  await act(async () => {
    button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await flush();
}

async function clickElement(element: HTMLElement) {
  await act(async () => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await flush();
}

async function setInputValue(input: HTMLInputElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function setSelectValue(select: HTMLSelectElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(
      HTMLSelectElement.prototype,
      "value",
    )!.set!;
    setter.call(select, value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await flush();
}

function dispatchWindowKey(init: KeyboardEventInit) {
  act(() => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        ...init,
      }),
    );
  });
}

function dispatchKey(target: EventTarget, init: KeyboardEventInit) {
  act(() => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        ...init,
      }),
    );
  });
}

function emitProgress(progress: ImportProgress) {
  act(() => {
    for (const listener of [...progressListeners]) listener(progress);
  });
}

function makeProgress(overrides: Partial<ImportProgress> = {}): ImportProgress {
  return {
    jobId: "job-1",
    phase: "scanning",
    processed: 0,
    total: 0,
    currentRelPath: null,
    bytesDone: 0,
    bytesTotal: 0,
    renamedCount: 0,
    failedCount: 0,
    ...overrides,
  };
}

async function selectSourceAndGoPreview() {
  await clickButton("选择文件夹…");
  await clickButton("下一步");
}

async function enterTargetStep() {
  await selectSourceAndGoPreview();
  await clickButton("下一步");
}

async function enterTargetReady() {
  await enterTargetStep();
  await waitMs(280);
}

function stepItems(): HTMLElement[] {
  return Array.from(card().querySelectorAll<HTMLElement>(".import-step-item"));
}

function statusTexts(): string[] {
  return Array.from(card().querySelectorAll('[role="status"]')).map(
    (node) => node.textContent ?? "",
  );
}

describe("ImportWizardModal three-step flow", () => {
  it("walks source → preview → target → running → result with aria and progress", async () => {
    const onImported = vi.fn(async () => {});
    const onClose = vi.fn();
    renderModal({ onImported, onClose });
    await flush();

    const dialog = card();
    expect(dialog.getAttribute("role")).toBe("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    const titleId = dialog.getAttribute("aria-labelledby");
    expect(titleId).toBeTruthy();
    const heading = document.getElementById(titleId!);
    expect(heading?.textContent).toBe("从其他应用导入");
    expect(document.activeElement).toBe(dialog);

    const stepList = dialog.querySelector(
      `ol[aria-label="${IMPORT_COPY.aria.steps}"]`,
    );
    expect(stepList).toBeTruthy();
    expect(stepItems()).toHaveLength(3);
    expect(stepItems()[0].getAttribute("aria-current")).toBe("step");
    expect(stepItems()[0].textContent).toContain("选择来源");
    expect(stepItems()[1].getAttribute("aria-current")).toBeNull();

    const dropzone = dialog.querySelector<HTMLElement>("[data-import-dropzone]");
    expect(dropzone).toBeTruthy();
    expect(dropzone!.textContent).toContain("选择要导入的文件夹");
    expect(dropzone!.textContent).toContain("点击下方按钮选择来源文件夹");
    expect(requireButton("下一步").disabled).toBe(true);
    expect(requireButton("取消")).toBeTruthy();

    const sourceDeferred = deferred<ImportAnalysis>();
    analyzeImportSource.mockReturnValueOnce(sourceDeferred.promise);
    await clickButton("选择文件夹…");
    expect(pickImportSourceFolder).toHaveBeenCalledTimes(1);
    expect(analyzeImportSource).toHaveBeenCalledWith(DEMO_SOURCE.path, FOLDER.path);
    expect(card().querySelector(".import-step-panel")?.getAttribute("aria-busy")).toBe(
      "true",
    );
    expect(statusTexts().join("\n")).toContain("正在分析来源文件夹…");
    expect(requireButton("下一步").disabled).toBe(true);

    await act(async () => {
      sourceDeferred.resolve(makeAnalysis());
      await sourceDeferred.promise;
    });
    await flush();
    expect(card().textContent).toContain("我的知识库");
    expect(card().textContent).toContain("识别为 Obsidian 库");
    expect(card().textContent).toContain("Obsidian 库（检测到 .obsidian/）");
    expect(requireButton("重新选择…")).toBeTruthy();
    expect(requireButton("下一步").disabled).toBe(false);

    // Preview step.
    await clickButton("下一步");
    expect(stepItems()[1].getAttribute("aria-current")).toBe("step");
    expect(stepItems()[0].className).toContain("is-done");
    expect(card().querySelector(".import-step-title")?.textContent).toBe("预览");
    expect(document.activeElement?.textContent).toBe("预览");
    const previewText = card().textContent ?? "";
    expect(previewText).toContain("Markdown 文件");
    expect(previewText).toContain("2.0 KB");
    expect(previewText).toContain("图片");
    expect(previewText).toContain("其他附件");
    expect(previewText).toContain("附件合计 3.0 KB");
    expect(previewText).toContain("复制总大小");
    expect(previewText).toContain("5.0 KB");
    expect(previewText).toContain("共 5 个文件夹");
    expect(previewText).toContain("选择目标位置后计算同名冲突数");
    expect(previewText).toContain("将跳过的项目（2 项）");
    expect(previewText).toContain("应用配置");
    expect(previewText).toContain("隐藏项");
    expect(previewText).toContain(".obsidian");
    expect(previewText).toContain(".secret.md");
    expect(card().textContent).not.toContain("…等");
    expect(requireButton("上一步")).toBeTruthy();
    expect(requireButton("下一步").disabled).toBe(false);
    expect(findButton("取消")).toBeUndefined();

    // Target step: conflict re-check runs after the debounce.
    const targetDeferred = deferred<ImportAnalysis>();
    analyzeImportSource.mockReturnValueOnce(targetDeferred.promise);
    await clickButton("下一步");
    expect(stepItems()[2].getAttribute("aria-current")).toBe("step");
    expect(card().querySelector(".import-step-title")?.textContent).toBe("目标位置");
    expect(card().textContent).toContain("正在检查目标…");
    expect(card().querySelector(".import-step-panel")?.getAttribute("aria-busy")).toBe(
      "true",
    );
    expect(requireButton("开始导入").disabled).toBe(true);
    expect(analyzeImportSource).toHaveBeenCalledTimes(1);
    await waitMs(280);
    expect(analyzeImportSource).toHaveBeenCalledWith(DEMO_SOURCE.path, "F:/Notes");

    const select = card().querySelector<HTMLSelectElement>(
      'select[aria-label="导入目标位置"]',
    );
    expect(select).toBeTruthy();
    expect(select!.value).toBe("");
    const optionTexts = Array.from(select!.options).map((option) => option.textContent);
    expect(optionTexts[0]).toBe("根目录（Notes）");
    expect(optionTexts).toContain("模板");
    expect(optionTexts).toContain("notes");
    expect(optionTexts).toContain("\u3000notes/archive");
    expect(card().textContent).toContain("将导入到：Notes");
    const checkbox = card().querySelector<HTMLInputElement>(
      '.import-skip-existing input[type="checkbox"]',
    );
    expect(checkbox).toBeTruthy();
    expect(checkbox!.checked).toBe(false);
    expect(card().textContent).toContain(
      "跳过目标中已存在的文件（不改名，保留目标中的版本）",
    );
    expect(card().textContent).toContain(
      "不勾选时，同名文件会保留双方并自动改名为 名称 (2).md",
    );
    expect(requireButton("上一步")).toBeTruthy();
    expect(requireButton("取消")).toBeTruthy();

    await act(async () => {
      targetDeferred.resolve(
        makeAnalysis({
          conflict: conflict({ existingFileConflicts: 2, existingDirMerges: 1 }),
        }),
      );
      await targetDeferred.promise;
    });
    await flush();
    expect(card().textContent).not.toContain("正在检查目标…");
    expect(card().textContent).toContain(
      "已有同名文件 2 个，默认自动改名（如 名称 (2).md），不会覆盖",
    );
    expect(card().textContent).toContain("同名目录 1 个将合并");
    expect(requireButton("开始导入").disabled).toBe(false);
    expect(requireButton("开始导入").textContent?.trim()).toBe("开始导入");

    // Running step.
    const runDeferred = deferred<ImportSummary>();
    executeImport.mockReturnValueOnce(runDeferred.promise);
    await clickButton("开始导入");
    expect(executeImport).toHaveBeenCalledTimes(1);
    const request = executeImport.mock.calls[0][0];
    expect(request.sourceDir).toBe(DEMO_SOURCE.path);
    expect(request.targetDir).toBe("F:/Notes");
    expect(request.skipExisting).toBe(false);
    expect(request.jobId.length).toBeGreaterThan(0);
    expect(onImportProgress).toHaveBeenCalledTimes(1);
    expect(card().querySelector("ol.import-steps")).toBeNull();
    expect(document.getElementById(titleId!)?.textContent).toBe("正在导入");
    expect(document.activeElement?.textContent).toBe("正在导入");
    expect(card().textContent).toContain("正在扫描来源文件夹…");
    expect(card().textContent).toContain("已访问条目 0");
    expect(card().querySelector('[role="progressbar"]')).toBeNull();
    expect(card().querySelector("[data-import-indeterminate]")).toBeTruthy();
    expect(requireButton("取消导入").disabled).toBe(false);

    emitProgress(makeProgress({ jobId: "other-job", phase: "copying", processed: 5, total: 6 }));
    await flush();
    expect(card().querySelector('[role="progressbar"]')).toBeNull();

    emitProgress(
      makeProgress({
        jobId: request.jobId,
        phase: "copying",
        processed: 3,
        total: 6,
        currentRelPath: "项目/计划.md",
        bytesDone: 1024,
        bytesTotal: 3072,
        renamedCount: 1,
        failedCount: 0,
      }),
    );
    await flush();
    const progressbar = card().querySelector<HTMLElement>('[role="progressbar"]');
    expect(progressbar).toBeTruthy();
    expect(progressbar!.getAttribute("aria-valuemin")).toBe("0");
    expect(progressbar!.getAttribute("aria-valuemax")).toBe("6");
    expect(progressbar!.getAttribute("aria-valuenow")).toBe("3");
    expect(progressbar!.getAttribute("aria-label")).toBe("导入进度");
    expect(progressbar!.getAttribute("aria-live")).toBe("off");
    expect(card().textContent).toContain("正在复制 3 / 6 个文件");
    expect(card().textContent).toContain("1.0 KB / 3.0 KB");
    expect(card().textContent).toContain("项目/计划.md");
    expect(card().textContent).toContain("已改名 1 · 失败 0");
    expect(requireButton("取消导入").textContent?.trim()).toBe("取消导入");

    const runningFooter = card().querySelector(".import-footer");
    expect(runningFooter?.querySelectorAll("button")).toHaveLength(1);

    // Result step.
    const summary = makeSummary();
    await act(async () => {
      runDeferred.resolve(summary);
      await runDeferred.promise;
    });
    await flush();
    expect(unlistenSpy).toHaveBeenCalledTimes(1);
    expect(onImported).toHaveBeenCalledWith(summary, "F:/Notes");
    expect(card().querySelector("ol.import-steps")).toBeNull();
    expect(document.getElementById(titleId!)?.textContent).toBe("导入结果");
    expect(document.activeElement?.textContent).toBe("导入结果");
    expect(card().querySelector(".import-result-title")?.textContent).toBe("导入完成");
    expect(card().textContent).toContain("已导入到：F:/Notes");
    const dl = card().querySelector("dl");
    expect(dl).toBeTruthy();
    const dlText = dl!.textContent ?? "";
    expect(dlText).toContain("成功导入");
    expect(dlText).toContain("6");
    expect(dlText).toContain("其中自动改名 1");
    expect(dlText).not.toContain("跳过已存在");
    expect(dlText).toContain("扫描时跳过");
    expect(dlText).toContain("失败");
    expect(dlText).toContain("复制大小");
    expect(dlText).toContain("5.0 KB");
    expect(card().textContent).toContain(
      "新建目录 3 · 合并目录 2 · 改名目录 0",
    );
    expect(card().textContent).toContain("将跳过的项目（2 项）");
    expect(requireButton("关闭")).toBeTruthy();
    expect(requireButton("在文件管理器中显示")).toBeTruthy();
    const doneButton = requireButton("完成");
    expect(doneButton.className).toContain("primary-btn");

    await clickButton("完成");
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(findButton("上一步")).toBeUndefined();
  });

  it("shows the empty-source hint and keeps 下一步 disabled (AC-06)", async () => {
    analyzeImportSource.mockResolvedValueOnce(
      makeAnalysis({
        markdownCount: 0,
        markdownBytes: 0,
        imageCount: 0,
        attachmentCount: 0,
        attachmentBytes: 0,
        totalBytes: 0,
        dirCount: 0,
        hasImportable: false,
        skipped: [],
        skippedTotal: 0,
      }),
    );
    renderModal();
    await clickButton("选择文件夹…");
    expect(card().textContent).toContain(
      "这个文件夹里没有可导入的 Markdown 文件或附件。",
    );
    expect(requireButton("下一步").disabled).toBe(true);
    // The empty card still shows the source name and detection badge.
    expect(card().textContent).toContain("我的知识库");
    expect(card().textContent).toContain("识别为 Obsidian 库");
  });

  it("shows the analysis failure alert and lets the user reselect", async () => {
    analyzeImportSource.mockRejectedValueOnce(
      codeError("IMPORT_ERROR", "来源文件夹不存在或不是文件夹"),
    );
    renderModal();
    await clickButton("选择文件夹…");
    const alert = card().querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("来源文件夹不存在或不是文件夹");
    expect(requireButton("下一步").disabled).toBe(true);
    expect(card().textContent).not.toContain("识别为 Obsidian 库");

    analyzeImportSource.mockResolvedValueOnce(makeAnalysis());
    await clickButton("重新选择…");
    expect(card().querySelector('[role="alert"]')).toBeNull();
    expect(card().textContent).toContain("识别为 Obsidian 库");
    expect(requireButton("下一步").disabled).toBe(false);
  });

  it("keeps the previous source when the folder picker is cancelled", async () => {
    pickImportSourceFolder.mockResolvedValueOnce(null);
    renderModal();
    await clickButton("选择文件夹…");
    expect(card().querySelector("[data-import-dropzone]")).toBeTruthy();
    expect(analyzeImportSource).not.toHaveBeenCalled();
  });

  it("hides the 新建目录 warning-free preview stats for truncated scans", async () => {
    analyzeImportSource.mockResolvedValueOnce(
      makeAnalysis({ scanTruncated: true, hasImportable: true }),
    );
    renderModal();
    await selectSourceAndGoPreview();
    expect(card().textContent).toContain("50,000");
    expect(card().textContent).toContain("结果以完成汇总为准");
  });
});

describe("ImportWizardModal target step", () => {
  it("validates and creates a subfolder with refreshFolder, then selects it (AC-35)", async () => {
    const refreshFolder = vi.fn(async () => {});
    const rendered = renderModal({ refreshFolder });
    analyzeImportSource.mockReset();
    analyzeImportSource.mockImplementation(async (sourceDir, targetDir) => ({
      ...makeAnalysis({ sourceDir }),
      conflict: targetDir ? conflict() : null,
    }));
    await enterTargetReady();

    await clickButton("新建子文件夹…");
    const input = card().querySelector<HTMLInputElement>(".import-subfolder-input");
    expect(input).toBeTruthy();
    const label = card().querySelector(".import-subfolder-label");
    expect(label?.textContent).toBe("子文件夹名称");
    expect(label?.getAttribute("for")).toBe(input!.id);
    await flush();
    expect(document.activeElement).toBe(input);

    // Invalid name: inline Chinese error, no IPC call.
    await setInputValue(input!, "bad/name");
    await clickButton("创建");
    expect(createPathEntry).not.toHaveBeenCalled();
    expect(card().querySelector('[role="alert"]')?.textContent).toContain(
      '文件夹名称不能包含 \\ / : * ? " < > | 或控制字符',
    );

    const invalidCases: Array<[string, string]> = [
      ["", "请输入文件夹名称"],
      ["..", "文件夹名称不能为 . 或 ..，且不能以句点结尾"],
      ["CON", "该名称为 Windows 保留名，请换一个名称"],
      ["a".repeat(201), "文件夹名称不能超过 200 个字符"],
    ];
    for (const [value, message] of invalidCases) {
      await setInputValue(input!, value);
      await clickButton("创建");
      expect(card().querySelector('[role="alert"]')?.textContent).toContain(message);
    }
    expect(createPathEntry).not.toHaveBeenCalled();

    // IME Enter is ignored.
    await setInputValue(input!, "新目录");
    dispatchKey(input!, { key: "Enter", isComposing: true, keyCode: 229 });
    await flush();
    expect(createPathEntry).not.toHaveBeenCalled();

    // Escape collapses the inline form without closing the wizard.
    dispatchKey(input!, { key: "Escape" });
    await flush();
    expect(card().querySelector(".import-subfolder-input")).toBeNull();
    expect(rendered.props.onClose).not.toHaveBeenCalled();
    const select = card().querySelector<HTMLSelectElement>(
      'select[aria-label="导入目标位置"]',
    );
    expect(document.activeElement).toBe(select);

    // Successful create through Enter, with the refreshed tree supplying the option.
    await clickButton("新建子文件夹…");
    const reopened = card().querySelector<HTMLInputElement>(".import-subfolder-input")!;
    refreshFolder.mockImplementationOnce(async () => {
      rendered.renderRaw({
        tree: [
          ...BASE_TREE,
          dir("新目录", "新目录"),
        ],
      });
    });
    createPathEntry.mockResolvedValueOnce("F:/Notes/新目录");
    await setInputValue(reopened, "新目录");
    await act(async () => {
      reopened.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await flush();
    expect(createPathEntry).toHaveBeenCalledWith({
      parentDir: "F:/Notes",
      name: "新目录",
      kind: "folder",
    });
    expect(refreshFolder).toHaveBeenCalledWith("F:/Notes");
    expect(card().querySelector(".import-subfolder-input")).toBeNull();
    const refreshedSelect = card().querySelector<HTMLSelectElement>(
      'select[aria-label="导入目标位置"]',
    );
    expect(refreshedSelect!.value).toBe("新目录");
    expect(card().textContent).toContain("将导入到：Notes/新目录");
    await flush();
    expect(document.activeElement).toBe(refreshedSelect);
    expect(card().querySelector('[role="alert"]')).toBeNull();
  });

  it("creates the subfolder inside the currently selected subdirectory", async () => {
    const refreshFolder = vi.fn(async () => {});
    renderModal({ refreshFolder });
    await enterTargetReady();
    const select = card().querySelector<HTMLSelectElement>(
      'select[aria-label="导入目标位置"]',
    )!;
    await setSelectValue(select, "模板");
    await waitMs(280);
    expect(select.value).toBe("模板");
    expect(card().textContent).toContain("将导入到：Notes/模板");

    await clickButton("新建子文件夹…");
    const input = card().querySelector<HTMLInputElement>(".import-subfolder-input")!;
    await setInputValue(input, "子目录");
    await clickButton("创建");
    expect(createPathEntry).toHaveBeenCalledWith({
      parentDir: "F:/Notes/模板",
      name: "子目录",
      kind: "folder",
    });
    expect(card().textContent).toContain("将导入到：Notes/模板/子目录");
  });

  it("maps real createPathEntry duplicate and IO failures to Chinese inline alerts (AC-35)", async () => {
    renderModal();
    await enterTargetReady();
    await clickButton("新建子文件夹…");
    const input = card().querySelector<HTMLInputElement>(".import-subfolder-input")!;

    // Real Rust contract: duplicate folder -> INVALID_PATH with a
    // `Target already exists: <abs path>` detail.
    createPathEntry.mockRejectedValueOnce(
      codeError(
        "INVALID_PATH",
        "Invalid path: Target already exists: F:/Notes/新目录",
      ),
    );
    await setInputValue(input, "新目录");
    await clickButton("创建");
    const duplicateAlert = card().querySelector('[role="alert"]')?.textContent ?? "";
    expect(duplicateAlert).toContain("目标位置已存在同名文件夹，请换一个名称");
    expect(duplicateAlert).not.toContain("Invalid path");
    expect(duplicateAlert).not.toContain("Target already exists");
    expect(duplicateAlert).not.toContain("F:/Notes/新目录");
    expect(duplicateAlert).not.toContain("标题无效");
    expect(duplicateAlert).not.toMatch(/[A-Za-z]/);
    // The form stays open so the name can be corrected.
    expect(card().querySelector(".import-subfolder-input")).toBeTruthy();

    // Permission / create failure -> IO_ERROR maps to fixed Chinese copy.
    createPathEntry.mockRejectedValueOnce(
      codeError("IO_ERROR", "I/O error: 拒绝访问。 (os error 5)"),
    );
    await clickButton("创建");
    const ioAlert = card().querySelector('[role="alert"]')?.textContent ?? "";
    expect(ioAlert).toContain("无法创建文件夹，请检查目标位置权限");
    expect(ioAlert).not.toContain("I/O error");
    expect(ioAlert).not.toContain("os error");
    expect(ioAlert).not.toMatch(/[A-Za-z]/);
    expect(card().querySelector(".import-subfolder-input")).toBeTruthy();
  });

  it("debounces target checks and ignores stale analyses (AC-10)", async () => {
    renderModal();
    analyzeImportSource.mockReset();
    analyzeImportSource.mockImplementation(async (sourceDir, targetDir) => ({
      ...makeAnalysis({ sourceDir }),
      conflict: targetDir ? conflict() : null,
    }));
    await selectSourceAndGoPreview();
    const firstTarget = deferred<ImportAnalysis>();
    const secondTarget = deferred<ImportAnalysis>();
    analyzeImportSource.mockReset();
    analyzeImportSource.mockReturnValueOnce(firstTarget.promise);
    analyzeImportSource.mockReturnValueOnce(secondTarget.promise);

    await clickButton("下一步");
    expect(analyzeImportSource).not.toHaveBeenCalled();
    expect(card().textContent).toContain("正在检查目标…");

    const select = card().querySelector<HTMLSelectElement>(
      'select[aria-label="导入目标位置"]',
    )!;
    // Change the target before the first debounce elapses: only the latest runs.
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLSelectElement.prototype,
        "value",
      )!.set!;
      setter.call(select, "模板");
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await waitMs(120);
    expect(analyzeImportSource).not.toHaveBeenCalled();
    await waitMs(180);
    expect(analyzeImportSource).toHaveBeenCalledTimes(1);
    expect(analyzeImportSource).toHaveBeenCalledWith(
      DEMO_SOURCE.path,
      "F:/Notes/模板",
    );
    expect(requireButton("开始导入").disabled).toBe(true);

    // Switch back before the first response arrives; that response becomes stale.
    await setSelectValue(select, "");
    await waitMs(280);
    expect(analyzeImportSource).toHaveBeenCalledTimes(2);
    expect(analyzeImportSource).toHaveBeenLastCalledWith(
      DEMO_SOURCE.path,
      "F:/Notes",
    );

    await act(async () => {
      firstTarget.resolve(
        makeAnalysis({ conflict: conflict({ existingFileConflicts: 99 }) }),
      );
      await firstTarget.promise;
    });
    await flush();
    expect(card().textContent).not.toContain("已有同名文件 99 个");
    expect(card().textContent).toContain("正在检查目标…");
    expect(requireButton("开始导入").disabled).toBe(true);

    await act(async () => {
      secondTarget.resolve(
        makeAnalysis({ conflict: conflict({ existingFileConflicts: 4 }) }),
      );
      await secondTarget.promise;
    });
    await flush();
    expect(card().textContent).toContain("已有同名文件 4 个");
    expect(card().textContent).not.toContain("正在检查目标…");
    expect(requireButton("开始导入").disabled).toBe(false);
  });

  it("disables starting when target re-analysis fails", async () => {
    const rendered = renderModal();
    await selectSourceAndGoPreview();
    analyzeImportSource.mockRejectedValueOnce(
      codeError("INVALID_PATH", "Invalid path: Not a folder: F:/Notes"),
    );
    await clickButton("下一步");
    await waitMs(280);
    const alert = card().querySelector('[role="alert"]');
    expect(alert?.textContent).toContain(
      "目标位置无效：目标位置不可用，请重新打开文件夹",
    );
    expect(card().textContent).not.toContain("正在检查目标…");
    expect(requireButton("开始导入").disabled).toBe(true);
    expect(rendered.props.onClose).not.toHaveBeenCalled();
  });

  it("passes skipExisting and created target to executeImport", async () => {
    const rendered = renderModal();
    await selectSourceAndGoPreview();
    analyzeImportSource.mockReset();
    analyzeImportSource.mockImplementation(async (sourceDir, targetDir) => ({
      ...makeAnalysis({ sourceDir }),
      conflict: targetDir ? conflict() : null,
    }));
    await clickButton("下一步");
    await waitMs(280);
    const select = card().querySelector<HTMLSelectElement>(
      'select[aria-label="导入目标位置"]',
    )!;
    await setSelectValue(select, "notes/archive");
    await waitMs(280);
    expect(card().textContent).toContain("将导入到：Notes/notes/archive");

    const checkbox = card().querySelector<HTMLInputElement>(
      '.import-skip-existing input[type="checkbox"]',
    )!;
    await act(async () => {
      checkbox.click();
    });
    expect(checkbox.checked).toBe(true);

    const pending = deferred<ImportSummary>();
    executeImport.mockReturnValueOnce(pending.promise);
    await clickButton("开始导入");
    expect(executeImport.mock.calls[0][0]).toMatchObject({
      sourceDir: DEMO_SOURCE.path,
      targetDir: "F:/Notes/notes/archive",
      skipExisting: true,
    });
    await act(async () => {
      pending.resolve(
        makeSummary({
          targetDir: "F:/Notes/notes/archive",
          importedCount: 0,
          renamedCount: 0,
          skippedExistingCount: 6,
          skippedCount: 0,
          skipped: [],
          bytesCopied: 0,
        }),
      );
      await pending.promise;
    });
    await flush();
    expect(card().querySelector("dl")?.textContent).toContain("跳过已存在");
    expect(card().querySelector("dl")?.textContent).toContain("6");
    expect(rendered.props.onImported).toHaveBeenCalled();
  });
});

describe("ImportWizardModal external target and no-folder flow", () => {
  it("uses an external target folder and opens it only from the result button", async () => {
    const openFolderPath = vi.fn(async () => {});
    const onClose = vi.fn();
    const rendered = renderModal({
      folder: null,
      tree: [],
      openFolderPath,
      onClose,
    });
    await clickButton("选择文件夹…");
    await clickButton("下一步");
    await clickButton("下一步");
    expect(card().textContent).toContain("尚未打开文件夹");
    expect(card().textContent).toContain(
      "请先选择一个目标文件夹（可在系统对话框里新建）；导入完成后可打开它查看。",
    );
    expect(card().querySelector('select[aria-label="导入目标位置"]')).toBeNull();
    expect(requireButton("开始导入").disabled).toBe(true);
    expect(openFolderPath).not.toHaveBeenCalled();

    await clickButton("选择目标文件夹…");
    expect(card().textContent).toContain("正在检查目标…");
    await waitMs(280);
    expect(analyzeImportSource).toHaveBeenLastCalledWith(
      DEMO_SOURCE.path,
      "D:/Archive",
    );
    expect(card().textContent).toContain("目标中暂无同名冲突项");
    expect(card().textContent).toContain("将导入到：D:/Archive");
    expect(requireButton("开始导入").disabled).toBe(false);
    expect(openFolderPath).not.toHaveBeenCalled();

    const run = deferred<ImportSummary>();
    executeImport.mockReturnValueOnce(run.promise);
    await clickButton("开始导入");
    const summary = makeSummary({
      targetDir: "D:/Archive",
      importedCount: 4,
      skippedExistingCount: 0,
    });
    await act(async () => {
      run.resolve(summary);
      await run.promise;
    });
    await flush();
    expect(card().textContent).toContain("已导入到：D:/Archive");
    expect(rendered.props.onImported).toHaveBeenCalledWith(summary, "D:/Archive");
    expect(findButton("完成")).toBeUndefined();
    expect(requireButton("在文件树中打开目标文件夹")).toBeTruthy();
    expect(openFolderPath).not.toHaveBeenCalled();

    await clickButton("在文件树中打开目标文件夹");
    expect(openFolderPath).toHaveBeenCalledWith({
      path: "D:/Archive",
      name: "Archive",
      isDir: true,
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("shows the external option in the target select when a folder is open", async () => {
    renderModal();
    await enterTargetReady();
    await clickButton("选择其他文件夹…");
    const select = card().querySelector<HTMLSelectElement>(
      'select[aria-label="导入目标位置"]',
    )!;
    expect(select.value).toBe("__import_external__");
    const externalOption = Array.from(select.options).find(
      (option) => option.value === "__import_external__",
    );
    expect(externalOption?.textContent).toBe("其他文件夹：D:/Archive");
    await waitMs(280);
    expect(analyzeImportSource).toHaveBeenLastCalledWith(
      DEMO_SOURCE.path,
      "D:/Archive",
    );
    expect(card().textContent).toContain("将导入到：D:/Archive");
    expect(requireButton("开始导入").disabled).toBe(false);
  });
});

describe("ImportWizardModal cancel and result outcomes", () => {
  async function startRunning(progressJobId = "job-1") {
    const rendered = renderModal();
    await enterTargetReady();
    const run = deferred<ImportSummary>();
    executeImport.mockReturnValueOnce(run.promise);
    await clickButton("开始导入");
    const request = executeImport.mock.calls[0][0] as ImportExecuteRequest;
    return { rendered, run, request, jobId: progressJobId };
  }

  it("confirms cancel through ConfirmDialog, focuses 继续导入, and reports cancellation (AC-36)", async () => {
    const { rendered, run, request } = await startRunning();
    emitProgress(
      makeProgress({
        jobId: request.jobId,
        phase: "copying",
        processed: 2,
        total: 6,
        currentRelPath: "首页.md",
        bytesDone: 512,
        bytesTotal: 3072,
      }),
    );
    await flush();
    expect(requireButton("取消导入").textContent?.trim()).toBe("取消导入");

    await clickButton("取消导入");
    const confirm = document.body.querySelector<HTMLElement>('[role="alertdialog"]');
    expect(confirm).toBeTruthy();
    expect(confirm?.querySelector(".confirm-title")?.textContent).toBe("取消导入？");
    expect(confirm?.querySelector(".confirm-message")?.textContent).toBe(
      "已完成 2 / 6 个文件。取消后会保留已导入的文件，并清理正在写入的临时文件。",
    );
    expect(document.activeElement?.textContent).toBe("继续导入");

    // Esc in the confirm dialog settles it as false: keep importing.
    dispatchWindowKey({ key: "Escape" });
    await flush();
    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull();
    expect(cancelImport).not.toHaveBeenCalled();
    expect(rendered.props.onClose).not.toHaveBeenCalled();
    expect(requireButton("取消导入").disabled).toBe(false);

    // Opening again and confirming calls cancelImport with the job id.
    await clickButton("取消导入");
    const confirmAgain = document.body.querySelector<HTMLElement>('[role="alertdialog"]')!;
    await clickButton("取消导入", confirmAgain);
    expect(cancelImport).toHaveBeenCalledTimes(1);
    expect(cancelImport).toHaveBeenCalledWith(request.jobId);
    const cancelling = requireButton("正在取消…");
    expect(cancelling.disabled).toBe(true);
    expect(cancelling.getAttribute("aria-busy")).toBe("true");

    const summary = makeSummary({
      jobId: request.jobId,
      cancelled: true,
      importedCount: 2,
      renamedCount: 0,
      skippedExistingCount: 1,
      notProcessedCount: 4,
    });
    await act(async () => {
      run.resolve(summary);
      await run.promise;
    });
    await flush();
    expect(card().querySelector(".import-result-title")?.textContent).toBe("已取消导入");
    expect(card().textContent).toContain(
      "已完成 3 个文件；其余 4 个未处理（已导入的文件保留在目标中）。",
    );
    expect(card().querySelector("dl")?.textContent).toContain("跳过已存在");
    expect(rendered.props.onImported).toHaveBeenCalledWith(summary, "F:/Notes");
    expect(requireButton("完成")).toBeTruthy();
  });

  it("keeps Tab/Shift+Tab inside the cancel confirm dialog and activates 取消导入 by keyboard (AC-36/AC-37)", async () => {
    const { rendered, run, request } = await startRunning();
    await clickButton("取消导入");
    const confirm = document.body.querySelector<HTMLElement>('[role="alertdialog"]');
    expect(confirm).toBeTruthy();
    const cancelButton = requireButton("取消导入", confirm!);
    const continueButton = requireButton("继续导入", confirm!);
    const closeButton = card().querySelector<HTMLButtonElement>(
      `button[aria-label="${IMPORT_COPY.aria.close}"]`,
    )!;
    expect(confirm!.contains(closeButton)).toBe(false);
    expect(document.activeElement).toBe(continueButton);
    expect(card().getAttribute("aria-hidden")).toBe("true");

    // Tab from 继续导入 moves to 取消导入 inside the confirm dialog; the wizard
    // card's focus trap does not steal it.
    dispatchWindowKey({ key: "Tab" });
    expect(document.activeElement).toBe(cancelButton);
    expect(card().contains(document.activeElement)).toBe(false);

    // Tab from the last button wraps back to 继续导入; Shift+Tab wraps backward.
    dispatchWindowKey({ key: "Tab" });
    expect(document.activeElement).toBe(continueButton);
    dispatchWindowKey({ key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(cancelButton);
    expect(document.activeElement).not.toBe(closeButton);
    expect(card().contains(document.activeElement)).toBe(false);

    // Keyboard activation of the focused 取消导入 confirms the cancel request;
    // jsdom does not synthesize the browser's default Enter -> click on buttons.
    await act(async () => {
      cancelButton.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
        }),
      );
      cancelButton.click();
      await Promise.resolve();
    });
    await flush();
    expect(cancelImport).toHaveBeenCalledTimes(1);
    expect(cancelImport).toHaveBeenCalledWith(request.jobId);
    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull();
    expect(card().getAttribute("aria-hidden")).toBeNull();
    expect(rendered.props.onClose).not.toHaveBeenCalled();

    await act(async () => {
      run.resolve(
        makeSummary({
          jobId: request.jobId,
          cancelled: true,
          importedCount: 0,
          renamedCount: 0,
          skippedExistingCount: 0,
          notProcessedCount: 6,
        }),
      );
      await run.promise;
    });
    await flush();
    expect(card().querySelector(".import-result-title")?.textContent).toBe("已取消导入");
  });

  it("opens the cancel confirm on Esc while running and ignores IME Esc", async () => {
    const { rendered } = await startRunning();
    dispatchWindowKey({ key: "Escape", isComposing: true });
    await flush();
    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull();
    expect(rendered.props.onClose).not.toHaveBeenCalled();

    dispatchWindowKey({ key: "Escape", keyCode: 229 });
    await flush();
    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull();

    dispatchWindowKey({ key: "Escape" });
    await flush();
    const confirm = document.body.querySelector<HTMLElement>('[role="alertdialog"]');
    expect(confirm?.querySelector(".confirm-title")?.textContent).toBe("取消导入？");
    expect(rendered.props.onClose).not.toHaveBeenCalled();
    expect(card().textContent).toContain("正在扫描来源文件夹…");

    await clickButton("继续导入", confirm!);
    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull();
    expect(rendered.props.onClose).not.toHaveBeenCalled();
  });

  it("lists failures, copies details with toasts, and reports reveal errors", async () => {
    const { run, request } = await startRunning();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const summary = makeSummary({
      jobId: request.jobId,
      importedCount: 4,
      renamedCount: 1,
      failedCount: 2,
      failedTruncated: true,
      bytesCopied: 700,
      failed: [
        { relPath: "a/b.md", code: "IO_ERROR", message: "permission denied" },
        { relPath: "c.md", code: "PATH_TOO_LONG", message: "too long" },
      ],
    });
    await act(async () => {
      run.resolve(summary);
      await run.promise;
    });
    await flush();
    expect(card().querySelector(".import-result-title")?.textContent).toBe(
      "导入完成，但有 2 个文件失败",
    );
    expect(card().textContent).toContain("失败明细（2）");
    const items = Array.from(card().querySelectorAll(".import-failure-item")).map(
      (item) => item.textContent,
    );
    expect(items).toEqual([
      "a/b.md — 读写失败（permission denied）",
      "c.md — 目标路径过长（too long）",
    ]);
    expect(card().textContent).toContain("仅显示前 200 条，共 2 条");

    await clickButton("复制失败明细");
    expect(writeText).toHaveBeenCalledWith(
      [
        "来源：F:/导入演示/我的知识库",
        "目标：F:/Notes",
        "",
        "a/b.md：读写失败（permission denied）",
        "c.md：目标路径过长（too long）",
      ].join("\n"),
    );
    expect(
      getToastsSnapshot().some(
        (toast) => toast.message === "已复制失败明细" && toast.type === "success",
      ),
    ).toBe(true);
    clearToasts();

    writeText.mockRejectedValueOnce(new Error("denied"));
    await clickButton("复制失败明细");
    expect(
      getToastsSnapshot().some(
        (toast) =>
          toast.message === "复制失败，请手动选择文本复制" &&
          toast.type === "error",
      ),
    ).toBe(true);
    clearToasts();

    revealInFileManager.mockRejectedValueOnce(new Error("unsupported"));
    await clickButton("在文件管理器中显示");
    expect(
      getToastsSnapshot().some(
        (toast) =>
          toast.message === "当前环境无法打开文件管理器" &&
          toast.type === "error",
      ),
    ).toBe(true);
  });

  it("shows a disk-full result heading", async () => {
    const { run, request } = await startRunning();
    await act(async () => {
      run.resolve(
        makeSummary({
          jobId: request.jobId,
          abortedReason: "DISK_FULL",
          importedCount: 5,
          notProcessedCount: 12,
        }),
      );
      await run.promise;
    });
    await flush();
    expect(card().querySelector(".import-result-title")?.textContent).toBe(
      "导入已中止：目标磁盘空间不足",
    );
    expect(card().textContent).toContain(
      "已完成 5 个文件，12 个未处理。请清理磁盘空间后重新导入。",
    );
    expect(requireButton("关闭")).toBeTruthy();
  });

  it("shows a failure result when executeImport rejects", async () => {
    const onClose = vi.fn();
    renderModal({ onClose });
    await enterTargetReady();
    executeImport.mockRejectedValueOnce(
      codeError("IMPORT_ERROR", "来源文件夹与目标文件夹不能相同"),
    );
    await clickButton("开始导入");
    expect(card().querySelector(".import-result-title")?.textContent).toBe("导入失败");
    expect(card().querySelector('[role="alert"]')?.textContent).toContain(
      "来源文件夹与目标文件夹不能相同",
    );
    expect(card().querySelector("dl")).toBeNull();
    expect(card().textContent).not.toContain("已导入到：");
    expect(findButton("在文件管理器中显示")).toBeUndefined();
    expect(findButton("完成")).toBeUndefined();
    expect(card().querySelector(".import-footer")?.querySelectorAll("button")).toHaveLength(
      1,
    );
    await clickButton("关闭");
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("ImportWizardModal keyboard, focus and aria (AC-37)", () => {
  it("closes on Esc and ignores IME Esc on steps and result", async () => {
    const onClose = vi.fn();
    renderModal({ onClose });
    await flush();
    dispatchWindowKey({ key: "Escape", isComposing: true });
    await flush();
    expect(onClose).not.toHaveBeenCalled();
    dispatchWindowKey({ key: "Escape", keyCode: 229 });
    await flush();
    expect(onClose).not.toHaveBeenCalled();

    dispatchWindowKey({ key: "Escape" });
    await flush();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("wraps Tab focus inside the dialog and restores focus on unmount", async () => {
    const trigger = document.createElement("button");
    trigger.textContent = "opener";
    document.body.appendChild(trigger);
    trigger.focus();
    renderModal();
    await flush();
    expect(document.activeElement).toBe(card());

    const focusableSelector =
      'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])';
    const focusables = Array.from(
      card().querySelectorAll<HTMLElement>(focusableSelector),
    );
    expect(focusables.length).toBeGreaterThan(1);
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    last.focus();
    const forward = new KeyboardEvent("keydown", {
      key: "Tab",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      window.dispatchEvent(forward);
    });
    expect(forward.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(first);

    first.focus();
    const backward = new KeyboardEvent("keydown", {
      key: "Tab",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      window.dispatchEvent(backward);
    });
    expect(backward.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(last);

    // Unmounting restores focus to the element that opened the wizard.
    act(() => root!.unmount());
    root = null;
    expect(document.activeElement).toBe(trigger);
  });

  it("falls back to the entry button when the opener unmounts before mount (AC-37)", async () => {
    const opener = document.createElement("button");
    opener.textContent = "menu-item";
    const fallback = document.createElement("button");
    fallback.textContent = "overflow-entry";
    document.body.append(opener, fallback);
    opener.focus();
    expect(document.activeElement).toBe(opener);

    // StatusBar's runAndClose unmounts the menu item before the wizard mounts,
    // so activeElement is body by the time the mount effect runs.
    opener.remove();
    expect(document.activeElement).toBe(document.body);

    renderModal({ returnFocusRef: { current: fallback } });
    await flush();
    expect(document.activeElement).toBe(card());

    act(() => root!.unmount());
    root = null;
    expect(document.activeElement).toBe(fallback);
  });

  it("announces step changes and moves focus to each heading", async () => {
    renderModal();
    await flush();
    const announcer = () =>
      card().querySelector('[data-import-announcer]')?.textContent;
    expect(announcer()).toBe("第 1 步，选择来源");

    await selectSourceAndGoPreview();
    expect(announcer()).toBe("第 2 步，预览");
    expect(document.activeElement?.textContent).toBe("预览");

    await clickButton("上一步");
    expect(announcer()).toBe("第 1 步，选择来源");
    expect(document.activeElement?.textContent).toBe("选择来源");
  });

  it("closes on backdrop click but not on card clicks", async () => {
    const onClose = vi.fn();
    renderModal({ onClose });
    await flush();
    const backdrop = document.body.querySelector<HTMLElement>(".modal-backdrop")!;
    await clickElement(card());
    expect(onClose).not.toHaveBeenCalled();
    await clickElement(backdrop);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("uses the close button label and keeps the header close on every step", async () => {
    const onClose = vi.fn();
    renderModal({ onClose });
    await flush();
    const close = card().querySelector<HTMLButtonElement>(
      `button[aria-label="${IMPORT_COPY.aria.close}"]`,
    );
    expect(close).toBeTruthy();
    await clickButton("选择文件夹…");
    expect(
      card().querySelector(`button[aria-label="${IMPORT_COPY.aria.close}"]`),
    ).toBeTruthy();
    await clickButton("下一步");
    await clickButton("下一步");
    expect(
      card().querySelector(`button[aria-label="${IMPORT_COPY.aria.close}"]`),
    ).toBeTruthy();
  });
});
