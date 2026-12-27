/**
 * Custom CSS theme editor modal (PRD §8.4). Create mode asks for a theme id
 * (default `custom`) and starts from the built-in template; edit mode keeps
 * the id read-only. The 200 ms debounce only drives the displayed parse
 * summary; save eligibility is evaluated synchronously against the current
 * source/id, so forbidden CSS cannot be saved inside a debounce window.
 */

import { isKeyRecording } from "../core/keyRecording";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { confirmAction } from "./ConfirmDialog";
import type { SaveThemeResult } from "../hooks/useAppearance";
import {
  THEME_CSS_MAX_BYTES,
  formatThemeIssue,
  isValidThemeId,
  parseThemeCss,
  type ThemeParseResult,
} from "../core/theme";

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])';

export const THEME_TEMPLATE_CSS = `/* noteva-theme
   name: 我的主题
   description: 
*/
:root {
  --bg-canvas: #ffffff;
  --bg-sidebar: #f7f6f3;
  --bg-elevated: #ffffff;
  --text-primary: #1f1e1b;
  --text-secondary: #57544d;
  --accent: #2563eb;
}
:root[data-color-scheme="dark"] {
  --bg-canvas: #1c1c1e;
  --bg-sidebar: #161618;
  --bg-elevated: #242427;
  --text-primary: #ecebe8;
  --text-secondary: #a8a59e;
  --accent: #7aa7ff;
}
h1 { color: var(--text-primary); }
blockquote { border-left: 3px solid var(--accent); }
`;

export const THEME_EDITOR_DESCRIPTION =
  "主题文件保存到 Noteva 的 AppData 主题文件夹，不会写入你的笔记目录。支持 :root 变量与受限的文档样式；@import、url() 等外部资源与 < 字符会被拒绝。";

export const THEME_ID_HINT =
  "主题标识无效：只能使用小写字母、数字和连字符，不能以连字符开头，最长 32 个字符";

const PARSE_DEBOUNCE_MS = 200;

export interface ThemeEditorModalProps {
  mode: "new" | "edit";
  /** Required in edit mode. */
  themeId?: string;
  /** Raw source for edit mode. */
  initialCss?: string;
  isDesktop: boolean;
  onClose: () => void;
  onSave: (
    id: string,
    css: string,
    options: { apply: boolean },
  ) => Promise<SaveThemeResult>;
}

function utf8Length(text: string): number {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(text).length;
  }
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

export function ThemeEditorModal({
  mode,
  themeId,
  initialCss,
  isDesktop,
  onClose,
  onSave,
}: ThemeEditorModalProps) {
  const titleId = useId();
  const descriptionId = useId();
  const cardRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const savingRef = useRef(false);
  const confirmOpenRef = useRef(false);

  const initialId = mode === "new" ? "custom" : (themeId ?? "");
  const initialSource =
    mode === "new" ? THEME_TEMPLATE_CSS : (initialCss ?? "");

  const [idValue, setIdValue] = useState(initialId);
  const [css, setCss] = useState(initialSource);
  const [parseResult, setParseResult] = useState<ThemeParseResult | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const id = mode === "new" ? idValue : (themeId ?? "");
  const targetId = id;
  const idValid = mode === "edit" ? isValidThemeId(id) : isValidThemeId(idValue);
  const dirty =
    css !== initialSource || (mode === "new" && idValue !== initialId);
  const tooLarge = utf8Length(css) > THEME_CSS_MAX_BYTES;
  // Synchronous gate for canSave / handleSave; never debounced.
  const currentParse = useMemo(
    () => parseThemeCss(css, targetId),
    [css, targetId],
  );

  // Debounced parse of the current id + source.
  useEffect(() => {
    let cancelled = false;
    const timer = window.setTimeout(() => {
      if (cancelled) return;
      const targetId = mode === "new" ? idValue : (themeId ?? "");
      setParseResult(parseThemeCss(css, targetId));
    }, PARSE_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [css, idValue, mode, themeId]);

  // Focus the card on mount and restore the previous focus on close.
  useEffect(() => {
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const timer = window.setTimeout(() => cardRef.current?.focus(), 0);
    return () => {
      window.clearTimeout(timer);
      const previous = previousFocusRef.current;
      if (previous && previous.isConnected) previous.focus();
    };
  }, []);

  const handleCancel = useCallback(() => {
    if (savingRef.current || confirmOpenRef.current) return;
    if (!dirty) {
      onClose();
      return;
    }
    confirmOpenRef.current = true;
    void confirmAction({
      title: "放弃未保存的修改？",
      destructive: true,
    }).then((confirmed) => {
      confirmOpenRef.current = false;
      if (confirmed) onClose();
    });
  }, [dirty, onClose]);

  const handleSave = useCallback(async () => {
    if (savingRef.current) return;
    if (!isValidThemeId(targetId)) return;
    if (utf8Length(css) > THEME_CSS_MAX_BYTES) return;
    // Re-validate synchronously right before saving; the debounced summary
    // must never widen the save gate.
    const check = parseThemeCss(css, targetId);
    if (!check.ok) return;
    savingRef.current = true;
    setSaving(true);
    setSaveError(null);
    try {
      const result = await onSave(targetId, css, { apply: mode === "new" });
      if (result && result.ok) {
        onClose();
      } else {
        setSaveError(result?.error ?? "保存主题失败");
      }
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "保存主题失败";
      setSaveError(message);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [css, mode, onSave, onClose, targetId]);

  // Window-level keyboard: IME guard, Esc, focus loop inside the card.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isKeyRecording()) return;
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Tab") {
        if (confirmOpenRef.current) return;
        const card = cardRef.current;
        if (!card) return;
        const focusables = Array.from(
          card.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
        );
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
      if (confirmOpenRef.current) return;
      event.preventDefault();
      event.stopPropagation();
      if (savingRef.current) return;
      handleCancel();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleCancel]);

  const canSave =
    isDesktop &&
    idValid &&
    !tooLarge &&
    !saving &&
    currentParse.ok;

  const renderSummary = () => {
    if (saveError) {
      return (
        <p className="is-error" role="alert">
          {saveError}
        </p>
      );
    }
    if (tooLarge) {
      return <p className="is-error">超出 64 KiB 上限</p>;
    }
    if (!idValid) return null;
    if (!parseResult) return null;
    if (!parseResult.ok) {
      return <p className="is-error">{`无法保存：${parseResult.message}`}</p>;
    }
    const remaining = Math.max(
      0,
      parseResult.issueTotal - parseResult.issues.length,
    );
    return (
      <>
        <p>{`已解析：${parseResult.ruleCount} 条规则生效，${parseResult.issueTotal} 项未生效`}</p>
        {parseResult.issueTotal > 0 && (
          <details>
            <summary>{`未生效项（${parseResult.issueTotal}）`}</summary>
            <ul>
              {parseResult.issues.map((issue, index) => (
                <li key={index}>{formatThemeIssue(issue)}</li>
              ))}
              {remaining > 0 && <li>{`另有 ${remaining} 项未列出`}</li>}
            </ul>
          </details>
        )}
      </>
    );
  };

  return createPortal(
    <div
      className="modal-backdrop"
      onClick={() => {
        handleCancel();
      }}
    >
      <div
        ref={cardRef}
        className="modal-card theme-editor-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        tabIndex={-1}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="theme-editor-header">
          <h3 id={titleId}>
            {mode === "new" ? "新建 CSS 主题" : "编辑 CSS 主题"}
          </h3>
          <button
            type="button"
            className="icon-btn"
            onClick={handleCancel}
            disabled={saving}
            aria-label="关闭"
          >
            <X size={15} />
          </button>
        </div>

        <div className="theme-editor-body">
          <p id={descriptionId} className="theme-editor-desc">
            {THEME_EDITOR_DESCRIPTION}
          </p>

          <div className="theme-editor-field">
            <label htmlFor={`${titleId}-id`}>主题标识</label>
            <div className="theme-editor-id-row">
              <input
                id={`${titleId}-id`}
                type="text"
                className="theme-editor-input"
                value={id}
                readOnly={mode === "edit"}
                disabled={mode === "edit"}
                spellCheck={false}
                autoComplete="off"
                aria-invalid={idValid ? undefined : "true"}
                aria-describedby={
                  mode === "edit" || !idValid ? `${titleId}-id-hint` : undefined
                }
                onChange={(event) => {
                  if (mode === "new") setIdValue(event.target.value);
                }}
              />
              {mode === "edit" ? (
                <span id={`${titleId}-id-hint`} className="theme-editor-hint">
                  标识创建后不可修改
                </span>
              ) : idValid ? null : (
                <span
                  id={`${titleId}-id-hint`}
                  className="theme-editor-hint is-error"
                >
                  {THEME_ID_HINT}
                </span>
              )}
            </div>
          </div>

          <textarea
            className="theme-editor-textarea"
            aria-label="主题 CSS"
            spellCheck={false}
            wrap="off"
            value={css}
            onChange={(event) => {
              setCss(event.target.value);
              setSaveError(null);
            }}
          />

          <div className="theme-editor-summary" aria-live="polite">
            {renderSummary()}
          </div>
        </div>

        <div className="theme-editor-footer">
          <div />
          <div className="theme-editor-footer-actions">
            <button
              type="button"
              className="appearance-tool-btn"
              onClick={handleCancel}
              disabled={saving}
            >
              取消
            </button>
            <button
              type="button"
              className="primary-btn"
              onClick={() => void handleSave()}
              disabled={!canSave}
              aria-busy={saving ? "true" : undefined}
            >
              保存
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
