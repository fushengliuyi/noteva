import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import {
  isDefaultEditorPrefs,
  type CodeBlockIndent,
  type EditorPrefs,
  type EditorPrefsSource,
} from "../core/editorPrefs";

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])';

export interface EditorPrefsModalStore extends EditorPrefsSource {
  update(patch: Partial<Omit<EditorPrefs, "version">>): Promise<void>;
  resetDefaults(): Promise<void>;
}

export interface EditorPrefsModalProps {
  store: EditorPrefsModalStore;
  onClose: () => void;
  returnFocusRef?: RefObject<HTMLElement | null>;
  /** Optional hook fired when the dialog opens (e.g. refresh from disk). */
  onOpened?: () => void;
}

type ToggleField =
  | "spellcheck"
  | "inlineEval"
  | "autoPair"
  | "codeBlockLineNumbers"
  | "codeBlockWrap"
  | "vimMode"
  | "smoothCaret";

interface ToggleItem {
  field: ToggleField;
  label: string;
  description?: string;
}

const BODY_ITEMS: ToggleItem[] = [
  {
    field: "spellcheck",
    label: "拼写检查",
    description: "用系统拼写检查在正文标出疑似错误（代码与行内代码不检查）",
  },
  {
    field: "inlineEval",
    label: "行内算式求值",
    description:
      "在段落末尾输入「算式=」时自动补上结果，例如 3.14*2.5+144^0.5=",
  },
  {
    field: "autoPair",
    label: "自动配对括号与引号",
    description: "输入 ( [ { \" ' 自动补全右半边；有选中文字时包裹选区",
  },
];

const KEYBOARD_ITEMS: ToggleItem[] = [
  {
    field: "vimMode",
    label: "Vim 模式",
    description:
      "正文编辑使用 Vim 按键：Normal / Insert / Visual，移动、操作符、文本对象、计数与 . 重复；默认关闭，关闭时键位与现状一致",
  },
];

const CODE_ITEMS: ToggleItem[] = [
  { field: "codeBlockLineNumbers", label: "显示行号" },
  { field: "codeBlockWrap", label: "自动换行" },
];

const INDENT_OPTIONS: Array<{ value: CodeBlockIndent; label: string }> = [
  { value: "2", label: "2 空格" },
  { value: "4", label: "4 空格" },
  { value: "tab", label: "Tab" },
];

const CARET_ITEMS: ToggleItem[] = [
  {
    field: "smoothCaret",
    label: "平滑光标",
    description:
      "方向键、点击与输入时光标平滑移动；系统开启「减弱动态效果」时自动停用",
  },
];

const SCOPE_NOTE = "以下偏好作用于正文编辑模式（源码视图不受影响）";

export function EditorPrefsModal({
  store,
  onClose,
  returnFocusRef,
  onOpened,
}: EditorPrefsModalProps) {
  const titleId = "editor-prefs-title";
  const cardRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onOpenedRef = useRef(onOpened);
  onOpenedRef.current = onOpened;

  const subscribe = useCallback(
    (listener: () => void) => store.subscribe(listener),
    [store],
  );
  const getSnapshot = useCallback(() => store.getSnapshot(), [store]);
  const prefs = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  // Initial focus + restore the opener (or overflow button fallback) on close.
  useEffect(() => {
    const active = document.activeElement;
    previousFocusRef.current =
      active instanceof HTMLElement &&
      active !== document.body &&
      active !== document.documentElement
        ? active
        : null;
    onOpenedRef.current?.();
    const timer = window.setTimeout(() => cardRef.current?.focus(), 0);
    return () => {
      window.clearTimeout(timer);
      const previous = previousFocusRef.current;
      if (previous && previous.isConnected) {
        previous.focus();
        return;
      }
      const fallback = returnFocusRef?.current;
      if (fallback && fallback.isConnected) fallback.focus();
    };
    // Mount-only: returnFocusRef is stable for a given open cycle.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Panel-level keyboard: focus trap + Esc close.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (document.querySelector(".confirm-dialog")) return;
      if (event.key === "Tab") {
        const card = cardRef.current;
        if (!card) return;
        const focusables = Array.from(
          card.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
        ).filter((element) => !element.hasAttribute("disabled"));
        if (focusables.length === 0) {
          event.preventDefault();
          card.focus();
          return;
        }
        const active = document.activeElement as HTMLElement | null;
        const index = active ? focusables.indexOf(active) : -1;
        if (event.shiftKey) {
          if (index <= 0) {
            event.preventDefault();
            focusables[focusables.length - 1].focus();
          }
        } else if (index === -1 || index === focusables.length - 1) {
          event.preventDefault();
          focusables[0].focus();
        }
        return;
      }
      if (event.key !== "Escape") return;
      if (event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      onCloseRef.current();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const toggle = useCallback(
    (field: ToggleField) => {
      const current = store.getSnapshot();
      void store.update({ [field]: !current[field] });
    },
    [store],
  );

  const selectIndent = useCallback(
    (value: CodeBlockIndent) => {
      if (store.getSnapshot().codeBlockIndent === value) return;
      void store.update({ codeBlockIndent: value });
    },
    [store],
  );

  const atDefaults = useMemo(() => isDefaultEditorPrefs(prefs), [prefs]);

  const renderSwitch = (item: ToggleItem) => {
    const checked = prefs[item.field];
    return (
      <div className="editor-prefs-row" key={item.field}>
        <div className="editor-prefs-row-text">
          <span className="editor-prefs-label">{item.label}</span>
          {item.description && (
            <span className="editor-prefs-desc">{item.description}</span>
          )}
        </div>
        <button
          type="button"
          className="quick-note-switch"
          role="switch"
          aria-checked={checked}
          aria-label={item.label}
          onClick={() => toggle(item.field)}
        >
          <span className="quick-note-switch-thumb" aria-hidden="true" />
        </button>
      </div>
    );
  };

  return createPortal(
    <div className="modal-backdrop" onClick={() => onCloseRef.current()}>
      <div
        ref={cardRef}
        className="modal-card editor-prefs-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="modal-header editor-prefs-header">
          <div className="modal-title-row">
            <h3 id={titleId}>编辑偏好</h3>
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={() => onCloseRef.current()}
            aria-label="关闭"
          >
            <X size={15} />
          </button>
        </div>

        <div className="editor-prefs-body">
          <section
            className="editor-prefs-section"
            aria-label="正文"
          >
            <h4 className="editor-prefs-section-title">正文</h4>
            {BODY_ITEMS.map(renderSwitch)}
          </section>

          <section
            className="editor-prefs-section"
            aria-label="键盘"
          >
            <h4 className="editor-prefs-section-title">键盘</h4>
            {KEYBOARD_ITEMS.map(renderSwitch)}
          </section>

          <section
            className="editor-prefs-section"
            aria-label="代码块"
          >
            <h4 className="editor-prefs-section-title">代码块</h4>
            {CODE_ITEMS.map(renderSwitch)}
            <div className="editor-prefs-row">
              <span className="editor-prefs-label">缩进单位</span>
              <div
                className="editor-prefs-segmented"
                role="radiogroup"
                aria-label="缩进单位"
              >
                {INDENT_OPTIONS.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    className="editor-prefs-segment"
                    role="radio"
                    aria-checked={prefs.codeBlockIndent === option.value}
                    onClick={() => selectIndent(option.value)}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </div>
          </section>

          <section
            className="editor-prefs-section"
            aria-label="光标"
          >
            <h4 className="editor-prefs-section-title">光标</h4>
            {CARET_ITEMS.map(renderSwitch)}
          </section>

          <p className="editor-prefs-scope">{SCOPE_NOTE}</p>
        </div>

        <div className="editor-prefs-footer">
          <button
            type="button"
            className="editor-prefs-secondary-btn"
            disabled={atDefaults}
            onClick={() => void store.resetDefaults()}
          >
            全部恢复默认
          </button>
          <button
            type="button"
            className="modal-primary"
            onClick={() => onCloseRef.current()}
          >
            关闭
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
