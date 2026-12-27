// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  THEME_EDITOR_DESCRIPTION,
  THEME_ID_HINT,
  THEME_TEMPLATE_CSS,
  ThemeEditorModal,
  type ThemeEditorModalProps,
} from "./ThemeEditorModal";

const mocks = vi.hoisted(() => ({
  confirmAction: vi.fn(),
}));

vi.mock("./ConfirmDialog", () => ({ confirmAction: mocks.confirmAction }));

let container: HTMLDivElement | null = null;
let root: Root | null = null;

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    vi.advanceTimersByTime(ms);
    await flush();
  });
}

function dialog(): HTMLElement {
  const element = document.querySelector('[role="dialog"]');
  if (!(element instanceof HTMLElement)) throw new Error("dialog not mounted");
  return element;
}

function buttons(): HTMLButtonElement[] {
  return Array.from(dialog().querySelectorAll("button"));
}

function buttonByText(label: string): HTMLButtonElement {
  const found = buttons().find((button) => button.textContent?.trim() === label);
  if (!found) throw new Error(`button not found: ${label}`);
  return found;
}

function idInput(): HTMLInputElement {
  const input = dialog().querySelector('input[type="text"]');
  if (!(input instanceof HTMLInputElement)) throw new Error("id input not found");
  return input;
}

function textarea(): HTMLTextAreaElement {
  const area = dialog().querySelector("textarea");
  if (!(area instanceof HTMLTextAreaElement)) throw new Error("textarea not found");
  return area;
}

function setControlValue(
  element: HTMLInputElement | HTMLTextAreaElement,
  value: string,
): void {
  const proto =
    element instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (!setter) throw new Error("value setter missing");
  setter.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
}

async function click(element: HTMLElement): Promise<void> {
  await act(async () => {
    element.click();
    await flush();
  });
}

async function typeInto(
  element: HTMLInputElement | HTMLTextAreaElement,
  value: string,
): Promise<void> {
  await act(async () => {
    setControlValue(element, value);
    await flush();
  });
}

function baseProps(
  overrides: Partial<ThemeEditorModalProps> = {},
): ThemeEditorModalProps {
  return {
    mode: "new",
    isDesktop: true,
    onClose: vi.fn(),
    onSave: vi.fn().mockResolvedValue({ ok: true }),
    ...overrides,
  };
}

async function renderEditor(
  overrides: Partial<ThemeEditorModalProps> = {},
): Promise<ThemeEditorModalProps> {
  const props = baseProps(overrides);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(createElement(ThemeEditorModal, props));
    await flush();
  });
  return props;
}

beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  mocks.confirmAction.mockReset().mockResolvedValue(true);
});

afterEach(async () => {
  if (root) {
    const mounted = root;
    root = null;
    await act(async () => {
      mounted.unmount();
      await flush();
    });
  }
  container?.remove();
  container = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("ThemeEditorModal new mode", () => {
  it("shows the template, default id, invalid-id hint and portal dialog", async () => {
    await renderEditor();
    expect(container?.childNodes.length).toBe(0);
    const card = dialog();
    expect(card.parentElement?.parentElement).toBe(document.body);
    expect(card.getAttribute("aria-modal")).toBe("true");
    const heading = card.querySelector("h3");
    expect(heading?.textContent).toBe("新建 CSS 主题");
    expect(card.getAttribute("aria-labelledby")).toBe(heading?.id);
    expect(card.getAttribute("aria-describedby")).toBeDefined();
    expect(card.querySelector(".theme-editor-desc")?.textContent).toBe(
      THEME_EDITOR_DESCRIPTION,
    );

    const input = idInput();
    expect(input.value).toBe("custom");
    expect(input.readOnly).toBe(false);
    expect(input.disabled).toBe(false);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(textarea().value).toBe(THEME_TEMPLATE_CSS);
    expect(THEME_TEMPLATE_CSS).toContain("/* noteva-theme");
    expect(THEME_TEMPLATE_CSS).toContain("description: \n");
    expect(THEME_TEMPLATE_CSS).toContain(":root {");
    expect(THEME_TEMPLATE_CSS).toContain(':root[data-color-scheme="dark"] {');
    expect(THEME_TEMPLATE_CSS).toContain("h1 { color: var(--text-primary); }");
    expect(THEME_TEMPLATE_CSS).toContain(
      "blockquote { border-left: 3px solid var(--accent); }",
    );

    const hint = card.querySelector(".theme-editor-hint");
    expect(hint?.textContent).toBe(THEME_ID_HINT);
    expect(input.getAttribute("aria-describedby")).toBe(hint?.id);
    expect(buttonByText("保存").disabled).toBe(true);

    await advance(0);
    expect(card.contains(document.activeElement)).toBe(true);
    // Invalid id suppresses the parse summary entirely.
    expect(card.querySelector(".theme-editor-summary")?.textContent).toBe("");
  });

  it("enables save synchronously for a valid id while the summary parse stays debounced", async () => {
    const props = await renderEditor();
    await advance(200);

    await typeInto(idInput(), "my-theme");
    expect(idInput().getAttribute("aria-invalid")).toBeNull();
    expect(dialog().querySelector(".theme-editor-hint")).toBeNull();

    // Save eligibility follows the current source immediately; the displayed
    // summary still shows the previous debounced parse (for invalid id "custom").
    expect(buttonByText("保存").disabled).toBe(false);
    expect(dialog().querySelector(".theme-editor-summary")?.textContent).toContain(
      "无法保存：",
    );

    await advance(199);
    expect(buttonByText("保存").disabled).toBe(false);

    await advance(1);
    const summary = dialog().querySelector(".theme-editor-summary")?.textContent;
    expect(summary).toContain("已解析：4 条规则生效，0 项未生效");
    const save = buttonByText("保存");
    expect(save.disabled).toBe(false);

    await click(save);
    expect(props.onSave).toHaveBeenCalledWith("my-theme", THEME_TEMPLATE_CSS, {
      apply: true,
    });
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("shows parse failure messages and disables save for forbidden CSS", async () => {
    const props = await renderEditor();
    await typeInto(idInput(), "my-theme");
    await typeInto(textarea(), '@import "x.css";');
    await advance(200);

    const summary = dialog().querySelector(".theme-editor-summary");
    expect(summary?.textContent).toBe("无法保存：自定义主题不允许 @import（第 1 行）");
    expect(summary?.querySelector(".is-error")).not.toBeNull();
    expect(buttonByText("保存").disabled).toBe(true);
    expect(props.onSave).not.toHaveBeenCalled();
  });

  it("disables save immediately when valid CSS becomes forbidden or oversized (no debounce window)", async () => {
    const props = await renderEditor();
    await typeInto(idInput(), "my-theme");
    await advance(200);
    expect(buttonByText("保存").disabled).toBe(false);

    // Switch to hard-forbidden CSS and try to save without advancing timers.
    await typeInto(textarea(), '@import "x.css";');
    expect(buttonByText("保存").disabled).toBe(true);
    await click(buttonByText("保存"));
    expect(props.onSave).not.toHaveBeenCalled();

    await typeInto(textarea(), "h1 { background: url(https://example.com/x.png); }");
    expect(buttonByText("保存").disabled).toBe(true);
    await click(buttonByText("保存"));
    expect(props.onSave).not.toHaveBeenCalled();

    await typeInto(textarea(), "a".repeat(64 * 1024 + 1));
    expect(buttonByText("保存").disabled).toBe(true);
    await click(buttonByText("保存"));
    expect(props.onSave).not.toHaveBeenCalled();
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it("lists non-effective issues and caps the list with a remaining count", async () => {
    await renderEditor();
    await typeInto(idInput(), "my-theme");
    await typeInto(textarea(), "h1 { color: red; position: fixed; }");
    await advance(200);

    const summary = dialog().querySelector(".theme-editor-summary");
    expect(summary?.textContent).toContain("已解析：1 条规则生效，1 项未生效");
    const details = summary?.querySelector("details");
    expect(details?.querySelector("summary")?.textContent).toBe("未生效项（1）");
    const items = Array.from(details?.querySelectorAll("li") ?? []).map(
      (item) => item.textContent,
    );
    expect(items).toEqual(["第 1 行 · position：属性不在允许列表"]);

    const declarations = Array.from({ length: 120 }, (_, i) => `p${i}: x;`).join(" ");
    await typeInto(textarea(), `h1 { ${declarations} }`);
    await advance(200);
    const bigSummary = dialog().querySelector(".theme-editor-summary");
    expect(bigSummary?.textContent).toContain("已解析：0 条规则生效，120 项未生效");
    const bigItems = Array.from(bigSummary?.querySelectorAll("li") ?? []).map(
      (item) => item.textContent,
    );
    expect(bigItems).toHaveLength(101);
    expect(bigItems[100]).toBe("另有 20 项未列出");
  });

  it("rejects oversized sources with the 64 KiB message", async () => {
    await renderEditor();
    await typeInto(idInput(), "my-theme");
    await typeInto(textarea(), "a".repeat(64 * 1024 + 1));
    await advance(200);

    const summary = dialog().querySelector(".theme-editor-summary");
    expect(summary?.textContent).toBe("超出 64 KiB 上限");
    expect(buttonByText("保存").disabled).toBe(true);
  });

  it("keeps the dialog open and shows a save error on failure or rejection", async () => {
    const onSave = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, error: "保存失败" })
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce({ ok: true });
    const props = await renderEditor({ onSave });
    await typeInto(idInput(), "my-theme");
    await advance(200);

    await click(buttonByText("保存"));
    let alert = dialog().querySelector('[role="alert"]');
    expect(alert?.textContent).toBe("保存失败");
    expect(props.onClose).not.toHaveBeenCalled();

    await click(buttonByText("保存"));
    alert = dialog().querySelector('[role="alert"]');
    expect(alert?.textContent).toBe("boom");
    expect(props.onClose).not.toHaveBeenCalled();

    await click(buttonByText("保存"));
    expect(props.onClose).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenCalledTimes(3);
  });

  it("marks the save button busy and ignores double clicks while saving", async () => {
    let resolveSave: ((value: { ok: boolean }) => void) | null = null;
    const onSave = vi.fn(
      () =>
        new Promise<{ ok: boolean }>((resolve) => {
          resolveSave = resolve;
        }),
    );
    const props = await renderEditor({ onSave });
    await typeInto(idInput(), "my-theme");
    await advance(200);

    const save = buttonByText("保存");
    await act(async () => {
      save.click();
      await Promise.resolve();
    });
    expect(save.disabled).toBe(true);
    expect(save.getAttribute("aria-busy")).toBe("true");
    await click(save);
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(buttonByText("取消").disabled).toBe(true);

    await act(async () => {
      resolveSave?.({ ok: true });
      await flush();
    });
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("disables save in non-desktop mode", async () => {
    await renderEditor({ isDesktop: false });
    await typeInto(idInput(), "my-theme");
    await advance(200);
    expect(buttonByText("保存").disabled).toBe(true);
  });
});

describe("ThemeEditorModal edit mode", () => {
  it("keeps the id read-only, shows its hint, and saves without apply", async () => {
    const props = await renderEditor({
      mode: "edit",
      themeId: "demo-theme",
      initialCss: "h1 { color: red; }",
    });
    expect(dialog().querySelector("h3")?.textContent).toBe("编辑 CSS 主题");
    const input = idInput();
    expect(input.value).toBe("demo-theme");
    expect(input.readOnly).toBe(true);
    expect(input.disabled).toBe(true);
    const hint = dialog().querySelector(".theme-editor-hint");
    expect(hint?.textContent).toBe("标识创建后不可修改");
    expect(input.getAttribute("aria-describedby")).toBe(hint?.id);
    expect(textarea().value).toBe("h1 { color: red; }");
    // Valid id + valid source are evaluated synchronously; the 200 ms debounce
    // only delays the summary text.
    expect(buttonByText("保存").disabled).toBe(false);

    await advance(200);
    expect(dialog().querySelector(".theme-editor-summary")?.textContent).toContain(
      "已解析：1 条规则生效，0 项未生效",
    );
    await click(buttonByText("保存"));
    expect(props.onSave).toHaveBeenCalledWith(
      "demo-theme",
      "h1 { color: red; }",
      { apply: false },
    );
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("ignores attempts to change the edit id", async () => {
    await renderEditor({
      mode: "edit",
      themeId: "demo-theme",
      initialCss: "h1 { color: red; }",
    });
    await typeInto(idInput(), "other-theme");
    expect(idInput().value).toBe("demo-theme");
  });
});

describe("ThemeEditorModal cancel, keyboard and focus", () => {
  it("closes without confirmation when clean", async () => {
    const props = await renderEditor();
    await click(buttonByText("取消"));
    expect(mocks.confirmAction).not.toHaveBeenCalled();
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("confirms dirty cancel and only closes when confirmed", async () => {
    const props = await renderEditor({
      mode: "edit",
      themeId: "demo-theme",
      initialCss: "h1 { color: red; }",
    });
    await typeInto(textarea(), "h1 { color: blue; }");

    mocks.confirmAction.mockResolvedValueOnce(false);
    await click(buttonByText("取消"));
    expect(mocks.confirmAction).toHaveBeenCalledWith({
      title: "放弃未保存的修改？",
      destructive: true,
    });
    expect(props.onClose).not.toHaveBeenCalled();

    // The Close icon button and backdrop also route through cancel.
    mocks.confirmAction.mockResolvedValueOnce(true);
    await click(dialog().querySelector('button[aria-label="关闭"]') as HTMLElement);
    expect(props.onClose).toHaveBeenCalledTimes(1);

    mocks.confirmAction.mockResolvedValueOnce(true);
    await click(dialog().parentElement as HTMLElement);
    expect(props.onClose).toHaveBeenCalledTimes(2);
    expect(mocks.confirmAction).toHaveBeenCalledTimes(3);
  });

  it("ignores Esc while confirming, on IME composition, and closes on plain Esc when clean", async () => {
    const props = await renderEditor();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await act(async () => {
      await flush();
    });
    expect(props.onClose).toHaveBeenCalledTimes(1);

    // IME composition guard (keyCode 229 and isComposing).
    await typeInto(idInput(), "my-theme");
    const composing = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(composing, "isComposing", { value: true });
    window.dispatchEvent(composing);
    const keyCode229 = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(keyCode229, "keyCode", { value: 229 });
    window.dispatchEvent(keyCode229);
    await act(async () => {
      await flush();
    });
    expect(props.onClose).toHaveBeenCalledTimes(1);
    expect(mocks.confirmAction).not.toHaveBeenCalled();

    // Dirty plain Esc asks for confirmation instead of closing immediately.
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    await act(async () => {
      await flush();
    });
    expect(mocks.confirmAction).toHaveBeenCalledTimes(1);
    expect(props.onClose).toHaveBeenCalledTimes(2);
  });

  it("loops focus with Tab and Shift+Tab inside the dialog", async () => {
    await renderEditor();
    await advance(0);
    await typeInto(idInput(), "my-theme");
    await advance(200);

    const card = dialog();
    const focusables = Array.from(
      card.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), textarea:not([disabled])',
      ),
    );
    expect(focusables.length).toBeGreaterThan(1);
    const first = focusables[0];
    const last = focusables[focusables.length - 1];

    last.focus();
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }),
    );
    expect(document.activeElement).toBe(first);

    first.focus();
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Tab",
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(document.activeElement).toBe(last);
  });
});
