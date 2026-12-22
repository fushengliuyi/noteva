// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExportMarkdownModal } from "./ExportMarkdownModal";

describe("ExportMarkdownModal", () => {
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

  function render(onConfirm = vi.fn(), onClose = vi.fn()) {
    act(() => {
      root.render(
        createElement(ExportMarkdownModal, { onConfirm, onClose }),
      );
    });
    const dialog = document.body.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="导出 Markdown"]',
    );
    expect(dialog).not.toBeNull();
    return { dialog: dialog as HTMLElement, onConfirm, onClose };
  }

  it("defaults to all content and confirms the chosen scope", () => {
    const { dialog, onConfirm } = render();
    const radios = Array.from(
      dialog.querySelectorAll<HTMLInputElement>('input[type="radio"]'),
    );
    expect(radios).toHaveLength(2);
    expect(radios[0].checked).toBe(true);
    expect(radios[1].checked).toBe(false);

    act(() => radios[1].click());
    expect(radios[1].checked).toBe(true);
    const confirm = Array.from(dialog.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("选择保存位置"),
    );
    expect(confirm).toBeDefined();
    act(() => confirm?.click());
    expect(onConfirm).toHaveBeenCalledWith("text");
  });

  it("closes on Escape and backdrop click", () => {
    const { dialog, onClose } = render();
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    act(() => {
      dialog.parentElement?.click();
    });
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
