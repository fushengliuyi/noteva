import { useEffect, useRef, type FocusEvent, type KeyboardEvent } from "react";

interface CommentComposerProps {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  submitLabel: string;
  busyLabel?: string;
  busy?: boolean;
  disabled?: boolean;
  autoFocus?: boolean;
  /** Increment to refocus and move the caret to the end (new draft). */
  focusSeq?: number;
  showCancel?: boolean;
  cancelLabel?: string;
  ariaLabel?: string;
  onSubmit: () => void;
  onCancel?: () => void;
}

const MAX_TEXTAREA_LINES = 6;
const MIN_TEXTAREA_LINES = 2;

export function CommentComposer({
  value,
  onChange,
  placeholder,
  submitLabel,
  busyLabel = "保存中…",
  busy = false,
  disabled = false,
  autoFocus = false,
  focusSeq = 0,
  showCancel = true,
  cancelLabel = "取消",
  ariaLabel,
  onSubmit,
  onCancel,
}: CommentComposerProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const lastFocusSeqRef = useRef<number | null>(null);

  const resize = () => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    const style = window.getComputedStyle(el);
    const lineHeight = Number.parseFloat(style.lineHeight) || 20;
    const padding =
      (Number.parseFloat(style.paddingTop) || 0) +
      (Number.parseFloat(style.paddingBottom) || 0);
    const minHeight = lineHeight * MIN_TEXTAREA_LINES + padding;
    const maxHeight = lineHeight * MAX_TEXTAREA_LINES + padding;
    const next = Math.min(Math.max(el.scrollHeight, minHeight), maxHeight);
    el.style.height = `${next}px`;
    el.style.overflowY = el.scrollHeight > maxHeight + 1 ? "auto" : "hidden";
  };

  useEffect(() => {
    resize();
  }, [value]);

  useEffect(() => {
    if (!autoFocus || disabled) return;
    if (lastFocusSeqRef.current === focusSeq) return;
    const frame = window.requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      lastFocusSeqRef.current = focusSeq;
      el.focus();
      const end = el.value.length;
      try {
        el.setSelectionRange(end, end);
      } catch {
        // Selection APIs can be unavailable for a detached textarea.
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [autoFocus, focusSeq, disabled]);

  const submit = () => {
    if (busy || disabled) return;
    if (value.trim().length === 0) return;
    onSubmit();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (
      (event.ctrlKey || event.metaKey) &&
      !event.altKey &&
      !event.shiftKey &&
      event.key === "Enter"
    ) {
      event.preventDefault();
      event.stopPropagation();
      submit();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onCancel?.();
    }
  };

  const handleBlur = (event: FocusEvent<HTMLTextAreaElement>) => {
    const next = event.relatedTarget;
    if (next instanceof Node && containerRef.current?.contains(next)) return;
    if (value.trim().length === 0) onCancel?.();
  };

  return (
    <div
      className="comment-composer"
      ref={containerRef}
      onMouseDown={(event) => event.stopPropagation()}
    >
      <textarea
        ref={textareaRef}
        className="comment-composer-input"
        value={value}
        rows={MIN_TEXTAREA_LINES}
        placeholder={placeholder}
        aria-label={ariaLabel}
        disabled={disabled || busy}
        onChange={(event) => {
          onChange(event.target.value);
          resize();
        }}
        onKeyDown={handleKeyDown}
        onBlur={handleBlur}
      />
      <div className="comment-composer-actions">
        <span className="comment-composer-hint">Ctrl+Enter 提交 · Esc 取消</span>
        {showCancel && onCancel && (
          <button
            type="button"
            className="comment-composer-btn ghost"
            disabled={busy}
            onMouseDown={(event) => event.preventDefault()}
            onClick={onCancel}
          >
            {cancelLabel}
          </button>
        )}
        <button
          type="button"
          className="comment-composer-btn primary"
          disabled={busy || disabled || value.trim().length === 0}
          onMouseDown={(event) => event.preventDefault()}
          onClick={submit}
        >
          {busy ? busyLabel : submitLabel}
        </button>
      </div>
    </div>
  );
}
