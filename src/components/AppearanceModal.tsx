/**
 * Appearance modal (PRD §8.3): color-mode segmented control, 2×2 built-in
 * preset cards with live token previews, custom CSS theme management and
 * issue / ignored-file disclosure panels. All selections persist immediately.
 */

import { isKeyRecording } from "../core/keyRecording";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { Monitor, Moon, Sun, X } from "lucide-react";
import { ThemeEditorModal } from "./ThemeEditorModal";
import type { SaveThemeResult } from "../hooks/useAppearance";
import {
  PRESET_ORDER,
  formatThemeIssue,
  isBuiltinPreset,
  presetLabel,
  type AppearanceSettings,
  type ColorMode,
  type CustomThemeFileInfo,
  type CustomThemeSource,
  type IgnoredThemeFile,
  type ResolvedColorScheme,
  type ThemeIssue,
  type ThemeParseResult,
} from "../core/theme";

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])';

const COLOR_MODE_ITEMS: Array<{
  mode: ColorMode;
  label: string;
  Icon: typeof Sun;
}> = [
  { mode: "light", label: "浅色", Icon: Sun },
  { mode: "dark", label: "深色", Icon: Moon },
  { mode: "system", label: "跟随系统", Icon: Monitor },
];

const EMPTY_THEMES_TEXT =
  "还没有自定义主题。点击「导入 CSS…」选择本地 .css 文件，或「新建主题…」从模板开始。";

const BROWSER_ONLY_TEXT = "自定义 CSS 主题仅在桌面版可用";

export interface AppearanceModalProps {
  settings: AppearanceSettings;
  effectivePreset: string;
  resolved: ResolvedColorScheme;
  customThemes: CustomThemeFileInfo[];
  ignored: IgnoredThemeFile[];
  parsed: Map<string, ThemeParseResult>;
  activeIssues: ThemeIssue[];
  activeIssueTotal: number;
  fallbackReason: string | null;
  isDesktop: boolean;
  themeDisplayName: (id: string) => string;
  /** Immediate custom-theme refresh when the modal opens (PRD §6.4). */
  onOpened?: () => void | Promise<unknown>;
  /**
   * Fallback entry button when the element focused before opening (e.g. an
   * overflow menu item unmounted by runAndClose) is already gone.
   */
  returnFocusRef?: RefObject<HTMLElement>;
  onClose: () => void;
  onSelectPreset: (preset: string) => void | Promise<unknown>;
  onSelectColorMode: (mode: ColorMode) => void | Promise<unknown>;
  onResetAppearance: () => void | Promise<unknown>;
  onReloadThemes: () => void | Promise<unknown>;
  onImportTheme: () => void | Promise<unknown>;
  onOpenThemesDir: () => void | Promise<unknown>;
  onDeleteTheme: (id: string) => void | Promise<unknown>;
  onReadThemeSource: (id: string) => Promise<CustomThemeSource | null>;
  onSaveTheme: (
    id: string,
    css: string,
    options: { apply: boolean },
  ) => Promise<SaveThemeResult>;
}

interface EditorState {
  mode: "new" | "edit";
  themeId?: string;
  initialCss?: string;
}

interface ThemeRowStatus {
  text: string;
  error: boolean;
  title?: string;
}

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0.0 KB";
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function statusForResult(
  result: ThemeParseResult | undefined,
  isActive: boolean,
): ThemeRowStatus {
  if (!result) {
    return { text: "未加载：尚未读取", error: true };
  }
  if (!result.ok) {
    switch (result.reason) {
      case "forbidden":
        return {
          text: `被禁止：${result.message}`,
          error: true,
          title: result.message,
        };
      case "too-large":
        return {
          text: "未加载：文件超过 64 KiB",
          error: true,
          title: result.message,
        };
      case "invalid-encoding":
        return {
          text: "未加载：编码不是 UTF-8",
          error: true,
          title: result.message,
        };
      default:
        return {
          text: `未加载：${result.message}`,
          error: true,
          title: result.message,
        };
    }
  }
  const base = isActive ? "生效中" : "可用";
  if (result.issueTotal > 0) {
    return {
      text: `${base} · ${result.issueTotal} 项未生效`,
      error: false,
      title: `${result.issueTotal} 项未生效`,
    };
  }
  return { text: base, error: false };
}

export function AppearanceModal(props: AppearanceModalProps) {
  const {
    settings,
    effectivePreset,
    resolved,
    customThemes,
    ignored,
    parsed,
    activeIssues,
    activeIssueTotal,
    fallbackReason,
    isDesktop,
    themeDisplayName,
    onOpened,
    returnFocusRef,
    onClose,
    onSelectPreset,
    onSelectColorMode,
    onResetAppearance,
    onReloadThemes,
    onImportTheme,
    onOpenThemesDir,
    onDeleteTheme,
    onReadThemeSource,
    onSaveTheme,
  } = props;

  const titleId = useId();
  const cardRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const modeRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const editorOpenRef = useRef(false);
  const [editor, setEditor] = useState<EditorState | null>(null);
  editorOpenRef.current = editor !== null;

  // Initial focus + immediate theme refresh + restore the trigger on close.
  useEffect(() => {
    const active = document.activeElement;
    previousFocusRef.current =
      active instanceof HTMLElement &&
      active !== document.body &&
      active !== document.documentElement
        ? active
        : null;
    void onOpened?.();
    const timer = window.setTimeout(() => cardRef.current?.focus(), 0);
    return () => {
      window.clearTimeout(timer);
      const previous = previousFocusRef.current;
      if (previous && previous.isConnected) {
        previous.focus();
        return;
      }
      // The opener (e.g. an overflow menu item) was unmounted before mount:
      // fall back to the entry button.
      const fallback = returnFocusRef?.current;
      if (fallback && fallback.isConnected) fallback.focus();
    };
    // Mount-only: onOpened/returnFocusRef are stable for a given open cycle.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keyboard: Esc close (unless the editor or a confirm dialog is on top),
  // Tab focus loop inside the card. IME composition is ignored.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isKeyRecording()) return;
      if (event.isComposing || event.keyCode === 229) return;
      if (editorOpenRef.current) return;
      if (document.querySelector(".confirm-dialog")) return;
      if (event.key === "Tab") {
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
      if (event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const handleModeKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLButtonElement>, mode: ColorMode) => {
      const currentIndex = COLOR_MODE_ITEMS.findIndex((item) => item.mode === mode);
      let nextIndex: number | null = null;
      if (event.key === "ArrowRight" || event.key === "ArrowDown") {
        nextIndex = (currentIndex + 1) % COLOR_MODE_ITEMS.length;
      } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
        nextIndex =
          (currentIndex - 1 + COLOR_MODE_ITEMS.length) %
          COLOR_MODE_ITEMS.length;
      } else if (event.key === "Home") {
        nextIndex = 0;
      } else if (event.key === "End") {
        nextIndex = COLOR_MODE_ITEMS.length - 1;
      }
      if (nextIndex === null) return;
      event.preventDefault();
      const nextMode = COLOR_MODE_ITEMS[nextIndex].mode;
      void onSelectColorMode(nextMode);
      modeRefs.current[nextMode]?.focus();
    },
    [onSelectColorMode],
  );

  const openEditorNew = useCallback(() => {
    if (!isDesktop) return;
    setEditor({ mode: "new" });
  }, [isDesktop]);

  const openEditorEdit = useCallback(
    async (id: string) => {
      if (!isDesktop) return;
      const source = await onReadThemeSource(id);
      if (!source) return;
      setEditor({
        mode: "edit",
        themeId: id,
        initialCss: source.css,
      });
    },
    [isDesktop, onReadThemeSource],
  );

  const cards = useMemo(
    () =>
      PRESET_ORDER.map((preset) => {
        const label = presetLabel(preset);
        const pressed = effectivePreset === preset;
        const override = parsed.get(preset);
        const hasOverride = override !== undefined;
        const overrideInvalid = override !== undefined && !override.ok;
        return (
          <button
            key={preset}
            type="button"
            className="appearance-card"
            data-theme={preset}
            data-color-scheme={resolved}
            aria-pressed={pressed}
            onClick={() => void onSelectPreset(preset)}
          >
            <span className="appearance-card-preview" aria-hidden="true">
              <span className="appearance-preview-title" />
              <span className="appearance-preview-line" />
              <span className="appearance-preview-line short" />
              <span className="appearance-preview-block" />
              <span className="appearance-preview-accent" />
            </span>
            <span className="appearance-card-meta">
              <span className="appearance-card-name">{label}</span>
              <span className="appearance-card-badges">
                {pressed && <span className="appearance-badge">当前</span>}
                {hasOverride && (
                  <span className="appearance-badge">自定义覆盖</span>
                )}
                {overrideInvalid && (
                  <span className="appearance-badge is-warn">
                    覆盖文件无效，使用内置
                  </span>
                )}
              </span>
            </span>
          </button>
        );
      }),
    [effectivePreset, onSelectPreset, parsed, resolved],
  );

  const rows = useMemo(
    () =>
      customThemes.map((theme) => {
        const result = parsed.get(theme.id);
        const ok = result?.ok === true;
        const isActive = effectivePreset === theme.id && ok;
        const status = statusForResult(result, isActive);
        const parsedName =
          result && result.ok && result.meta.name ? result.meta.name : null;
        const displayName =
          parsedName ?? (themeDisplayName(theme.id) || theme.id);
        const colors = result && result.ok ? result.previewColors : undefined;
        return (
          <div
            key={theme.id}
            className={`appearance-theme-row${isActive ? " is-active" : ""}`}
          >
            <button
              type="button"
              className="appearance-theme-main"
              disabled={!ok}
              title={!ok ? status.title ?? status.text : undefined}
              onClick={() => {
                if (ok) void onSelectPreset(theme.id);
              }}
            >
              {(colors?.canvas || colors?.text || colors?.accent) && (
                <span className="appearance-theme-dots" aria-hidden="true">
                  {colors?.canvas && (
                    <span
                      className="appearance-dot"
                      style={{ backgroundColor: colors.canvas }}
                    />
                  )}
                  {colors?.text && (
                    <span
                      className="appearance-dot"
                      style={{ backgroundColor: colors.text }}
                    />
                  )}
                  {colors?.accent && (
                    <span
                      className="appearance-dot"
                      style={{ backgroundColor: colors.accent }}
                    />
                  )}
                </span>
              )}
              <span className="appearance-theme-info">
                <span className="appearance-theme-name" title={displayName}>
                  {displayName}
                </span>
                <span className="appearance-theme-sub">
                  {`${theme.id} · ${formatSize(theme.sizeBytes)}`}
                </span>
              </span>
            </button>
            <span
              className={`appearance-theme-status${isActive ? " is-active" : ""}${
                ok ? "" : " is-error"
              }`}
              title={status.title ?? status.text}
            >
              {status.text}
            </span>
            {isDesktop && (
              <span className="appearance-theme-actions">
                <button
                  type="button"
                  className="appearance-text-btn"
                  onClick={() => void openEditorEdit(theme.id)}
                >
                  编辑
                </button>
                <button
                  type="button"
                  className="appearance-text-btn danger"
                  onClick={() => void onDeleteTheme(theme.id)}
                >
                  删除
                </button>
                {isBuiltinPreset(theme.id) && (
                  <button
                    type="button"
                    className="appearance-text-btn"
                    onClick={() => void onDeleteTheme(theme.id)}
                  >
                    恢复默认
                  </button>
                )}
              </span>
            )}
          </div>
        );
      }),
    [
      customThemes,
      effectivePreset,
      isDesktop,
      onDeleteTheme,
      onSelectPreset,
      openEditorEdit,
      parsed,
      themeDisplayName,
    ],
  );

  const remainingIssues = Math.max(0, activeIssueTotal - activeIssues.length);

  return (
    <>
      {createPortal(
        <div className="modal-backdrop" onClick={onClose}>
          <div
            ref={cardRef}
            className="modal-card appearance-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby={titleId}
            tabIndex={-1}
            onClick={(event) => event.stopPropagation()}
          >
            <div className="appearance-header">
              <h3 id={titleId}>外观</h3>
              <button
                type="button"
                className="icon-btn"
                onClick={onClose}
                aria-label="关闭"
              >
                <X size={15} />
              </button>
            </div>

            <div className="appearance-body">
              {fallbackReason && (
                <p className="appearance-banner" role="alert">
                  {`当前主题已回退为宣纸白：${fallbackReason}`}
                </p>
              )}

              <section className="appearance-section">
                <div
                  className="appearance-mode"
                  role="radiogroup"
                  aria-label="颜色模式"
                >
                  {COLOR_MODE_ITEMS.map(({ mode, label, Icon }) => {
                    const checked = settings.colorScheme === mode;
                    return (
                      <button
                        key={mode}
                        ref={(el) => {
                          modeRefs.current[mode] = el;
                        }}
                        type="button"
                        role="radio"
                        aria-checked={checked}
                        tabIndex={checked ? 0 : -1}
                        onClick={() => void onSelectColorMode(mode)}
                        onKeyDown={(event) => handleModeKeyDown(event, mode)}
                      >
                        <Icon size={13} aria-hidden="true" />
                        <span>{label}</span>
                      </button>
                    );
                  })}
                </div>
                {settings.colorScheme === "system" && (
                  <p className="appearance-mode-note">
                    {`跟随系统：当前为${resolved === "dark" ? "深色" : "浅色"}`}
                  </p>
                )}
              </section>

              <section className="appearance-section">
                <h4 className="appearance-section-title">内置主题</h4>
                <div className="appearance-grid">{cards}</div>
              </section>

              <section className="appearance-section">
                <div className="appearance-custom-head">
                  <h4 className="appearance-section-title">自定义 CSS 主题</h4>
                  <div className="appearance-custom-actions">
                    <button
                      type="button"
                      className="appearance-tool-btn"
                      disabled={!isDesktop}
                      onClick={() => void onImportTheme()}
                    >
                      导入 CSS…
                    </button>
                    <button
                      type="button"
                      className="appearance-tool-btn"
                      disabled={!isDesktop}
                      onClick={openEditorNew}
                    >
                      新建主题…
                    </button>
                    <button
                      type="button"
                      className="appearance-tool-btn"
                      disabled={!isDesktop}
                      onClick={() => void onReloadThemes()}
                    >
                      重新加载
                    </button>
                    <button
                      type="button"
                      className="appearance-tool-btn"
                      disabled={!isDesktop}
                      onClick={() => void onOpenThemesDir()}
                    >
                      打开主题文件夹
                    </button>
                  </div>
                </div>

                {!isDesktop ? (
                  <p className="appearance-browser-note">{BROWSER_ONLY_TEXT}</p>
                ) : customThemes.length === 0 ? (
                  <p className="appearance-empty">{EMPTY_THEMES_TEXT}</p>
                ) : (
                  <div className="appearance-theme-list">{rows}</div>
                )}

                {isDesktop && ignored.length > 0 && (
                  <details className="appearance-details appearance-ignored">
                    <summary>{`文件夹中另有 ${ignored.length} 个文件被忽略`}</summary>
                    <ul className="appearance-ignored-list">
                      {ignored.map((item, index) => (
                        <li key={`${item.fileName}-${index}`}>
                          {`${item.fileName} — ${item.reason}`}
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </section>

              {activeIssues.length > 0 && (
                <section className="appearance-section">
                  <details className="appearance-details appearance-issues">
                    <summary>{`未生效项（${activeIssueTotal}）`}</summary>
                    <ul className="appearance-issue-list">
                      {activeIssues.map((issue, index) => (
                        <li key={index}>{formatThemeIssue(issue)}</li>
                      ))}
                      {remainingIssues > 0 && (
                        <li>{`另有 ${remainingIssues} 项未列出`}</li>
                      )}
                    </ul>
                  </details>
                </section>
              )}
            </div>

            <div className="appearance-footer">
              <div className="appearance-footer-left">
                <button
                  type="button"
                  className="appearance-tool-btn"
                  onClick={() => void onResetAppearance()}
                >
                  恢复默认外观
                </button>
                <span className="appearance-footer-note">
                  不会删除自定义主题文件
                </span>
              </div>
              <button type="button" className="primary-btn" onClick={onClose}>
                完成
              </button>
            </div>
          </div>
        </div>,
        document.body,
      )}

      {editor && (
        <ThemeEditorModal
          key={editor.mode === "edit" ? `edit-${editor.themeId}` : "new"}
          mode={editor.mode}
          themeId={editor.themeId}
          initialCss={editor.initialCss}
          isDesktop={isDesktop}
          onClose={() => setEditor(null)}
          onSave={onSaveTheme}
        />
      )}
    </>
  );
}
