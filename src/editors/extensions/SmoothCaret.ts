import { Extension } from "@tiptap/core";
import { NodeSelection, Plugin, PluginKey, type PluginView } from "@tiptap/pm/state";
import { CellSelection } from "@tiptap/pm/tables";
import type { EditorView } from "@tiptap/pm/view";
import {
  DEFAULT_EDITOR_PREFS,
  type EditorPrefs,
} from "../../core/editorPrefs";

export interface SmoothCaretOptions {
  getPrefs: () => EditorPrefs;
  getLayer: () => HTMLElement | null;
  getHost: () => HTMLElement | null;
  subscribePrefs?: (listener: (prefs: EditorPrefs) => void) => () => void;
}

const smoothCaretKey = new PluginKey("notevaSmoothCaret");
const HOST_CLASS = "noteva-smooth-caret-on";

function nextFrame(callback: () => void): number {
  if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
    return window.requestAnimationFrame(callback);
  }
  return window.setTimeout(callback, 16);
}

function cancelFrame(id: number): void {
  if (typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
    window.cancelAnimationFrame(id);
    return;
  }
  window.clearTimeout(id);
}

class SmoothCaretView implements PluginView {
  private caret: HTMLDivElement | null = null;
  private frame: number | null = null;
  private trackingFrame: number | null = null;
  private movingTimer: number | null = null;
  private retryTimer: number | null = null;
  private pendingTracking = false;
  private composing = false;
  private reducedMotion = false;
  private lastTransform: string | null = null;
  private lastHeight: string | null = null;
  private destroyed = false;
  private mediaQuery: MediaQueryList | null = null;
  private mediaListener: (() => void) | null = null;
  private unsubscribePrefs: (() => void) | null = null;

  constructor(
    private readonly view: EditorView,
    private readonly options: SmoothCaretOptions,
  ) {
    if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
      const mql = window.matchMedia("(prefers-reduced-motion: reduce)");
      this.mediaQuery = mql;
      this.reducedMotion = Boolean(mql.matches);
      this.mediaListener = () => {
        this.reducedMotion = Boolean(mql.matches);
        this.schedule(true);
      };
      if (typeof mql.addEventListener === "function") {
        mql.addEventListener("change", this.mediaListener);
      } else if (typeof mql.addListener === "function") {
        mql.addListener(this.mediaListener);
      }
    }
    if (this.options.subscribePrefs) {
      this.unsubscribePrefs = this.options.subscribePrefs(() => {
        this.schedule(false);
      });
    }
    view.dom.addEventListener("focus", this.onFocus);
    view.dom.addEventListener("blur", this.onBlur);
    view.dom.addEventListener("compositionstart", this.onCompositionStart);
    view.dom.addEventListener("compositionend", this.onCompositionEnd);
    window.addEventListener("scroll", this.onScroll, { capture: true, passive: true });
    window.addEventListener("resize", this.onResize);
    this.schedule(true);
  }

  private onFocus = () => {
    this.schedule(false);
  };

  private onBlur = () => {
    this.hide();
  };

  private onCompositionStart = () => {
    this.composing = true;
    this.hide();
  };

  private onCompositionEnd = () => {
    this.composing = false;
    this.schedule(false);
  };

  private onScroll = () => {
    this.schedule(true);
  };

  private onResize = () => {
    this.schedule(true);
  };

  update(view: EditorView, prevState: EditorView["state"]): void {
    if (this.destroyed) return;
    const selectionChanged = !view.state.selection.eq(prevState.selection);
    if (selectionChanged || view.state.doc !== prevState.doc) {
      this.schedule(false);
    }
  }

  private schedule(tracking: boolean): void {
    if (this.destroyed) return;
    this.pendingTracking = this.pendingTracking || tracking;
    if (this.frame !== null) return;
    this.frame = nextFrame(() => {
      this.frame = null;
      const track = this.pendingTracking;
      this.pendingTracking = false;
      this.apply(track, true);
    });
  }

  private ensureCaret(layer: HTMLElement): HTMLDivElement | null {
    if (this.caret && this.caret.parentElement === layer) return this.caret;
    this.caret?.remove();
    const caret = document.createElement("div");
    caret.className = "noteva-smooth-caret";
    layer.appendChild(caret);
    this.caret = caret;
    this.lastTransform = null;
    this.lastHeight = null;
    return caret;
  }

  private hide(): void {
    const host = this.options.getHost();
    host?.classList.remove(HOST_CLASS);
    if (this.movingTimer !== null) {
      window.clearTimeout(this.movingTimer);
      this.movingTimer = null;
    }
    if (this.caret) {
      this.caret.classList.add("is-hidden");
      this.caret.classList.remove("is-moving", "is-tracking");
    }
    this.lastTransform = null;
    this.lastHeight = null;
  }

  private isCellSelection(selection: EditorView["state"]["selection"]): boolean {
    if (selection instanceof NodeSelection) return true;
    if (selection instanceof CellSelection) return true;
    const name = selection.constructor?.name;
    return name === "NodeSelection" || name === "CellSelection";
  }

  private shouldShow(): boolean {
    const prefs = this.options.getPrefs();
    if (!prefs.smoothCaret) return false;
    if (this.reducedMotion) return false;
    if (!this.view.editable) return false;
    if (!this.view.hasFocus()) return false;
    if (this.view.composing || this.composing) return false;
    const selection = this.view.state.selection;
    if (!selection.empty) return false;
    if (this.isCellSelection(selection)) return false;
    return true;
  }

  private apply(tracking: boolean, allowRetry: boolean): void {
    if (this.destroyed) return;
    const host = this.options.getHost();
    if (!this.shouldShow()) {
      this.hide();
      return;
    }
    const layer = this.options.getLayer();
    if (!layer) {
      this.hide();
      return;
    }
    const caret = this.ensureCaret(layer);
    if (!caret) return;

    const selection = this.view.state.selection;
    let coords: { left: number; top: number; bottom: number } | null = null;
    try {
      coords = this.view.coordsAtPos(selection.head);
    } catch {
      coords = null;
    }
    if (
      !coords ||
      !Number.isFinite(coords.left) ||
      !Number.isFinite(coords.top) ||
      !Number.isFinite(coords.bottom) ||
      coords.bottom - coords.top <= 0
    ) {
      this.hide();
      if (allowRetry && !this.destroyed) {
        if (this.retryTimer !== null) cancelFrame(this.retryTimer);
        this.retryTimer = nextFrame(() => {
          this.retryTimer = null;
          if (!this.destroyed) this.apply(true, false);
        });
      }
      return;
    }

    const height = Math.max(2, coords.bottom - coords.top);
    const transform = `translate3d(${coords.left}px, ${coords.top}px, 0)`;
    const heightStyle = `${height}px`;
    const changed =
      this.lastTransform !== transform || this.lastHeight !== heightStyle;
    caret.classList.remove("is-hidden");
    host?.classList.add(HOST_CLASS);

    if (tracking) {
      caret.classList.add("is-tracking");
      if (this.trackingFrame !== null) cancelFrame(this.trackingFrame);
    }
    caret.style.transform = transform;
    caret.style.height = heightStyle;
    if (tracking) {
      this.trackingFrame = nextFrame(() => {
        this.trackingFrame = null;
        caret.classList.remove("is-tracking");
      });
    }

    if (changed && !tracking) {
      caret.classList.add("is-moving");
      if (this.movingTimer !== null) window.clearTimeout(this.movingTimer);
      this.movingTimer = window.setTimeout(() => {
        this.movingTimer = null;
        caret.classList.remove("is-moving");
      }, 120);
    }
    this.lastTransform = transform;
    this.lastHeight = heightStyle;
  }

  destroy(): void {
    this.destroyed = true;
    if (this.frame !== null) cancelFrame(this.frame);
    if (this.trackingFrame !== null) cancelFrame(this.trackingFrame);
    if (this.retryTimer !== null) cancelFrame(this.retryTimer);
    if (this.movingTimer !== null) window.clearTimeout(this.movingTimer);
    this.frame = null;
    this.trackingFrame = null;
    this.retryTimer = null;
    this.movingTimer = null;
    this.unsubscribePrefs?.();
    this.unsubscribePrefs = null;
    this.options.getHost()?.classList.remove(HOST_CLASS);
    this.view.dom.removeEventListener("focus", this.onFocus);
    this.view.dom.removeEventListener("blur", this.onBlur);
    this.view.dom.removeEventListener("compositionstart", this.onCompositionStart);
    this.view.dom.removeEventListener("compositionend", this.onCompositionEnd);
    window.removeEventListener("scroll", this.onScroll, true);
    window.removeEventListener("resize", this.onResize);
    if (this.mediaQuery && this.mediaListener) {
      if (typeof this.mediaQuery.removeEventListener === "function") {
        this.mediaQuery.removeEventListener("change", this.mediaListener);
      } else if (typeof this.mediaQuery.removeListener === "function") {
        this.mediaQuery.removeListener(this.mediaListener);
      }
    }
    this.mediaQuery = null;
    this.mediaListener = null;
    this.caret?.remove();
    this.caret = null;
  }
}

export const SmoothCaret = Extension.create<SmoothCaretOptions>({
  name: "notevaSmoothCaret",

  addOptions() {
    return {
      getPrefs: () => DEFAULT_EDITOR_PREFS as EditorPrefs,
      getLayer: () => null,
      getHost: () => null,
      subscribePrefs: undefined,
    };
  },

  addProseMirrorPlugins() {
    const options = this.options;
    return [
      new Plugin({
        key: smoothCaretKey,
        view: (view) => new SmoothCaretView(view, options),
      }),
    ];
  },
});
