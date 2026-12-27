import { isKeyRecording } from "../core/keyRecording";
import { useEffect, useMemo, useRef, useState } from "react";
import { Command, Search } from "lucide-react";
import {
  literalMatchScore,
  rankCommands,
  type MatchScorer,
} from "../core/commandSearch";

export interface PaletteCommand {
  id: string;
  /** Primary label shown in the palette and matched by Chinese/English text. */
  title: string;
  /** Extra search terms (English aliases, pinyin) for fuzzy discovery. */
  keywords?: string[];
  /** Accent badge, e.g. a category name or current value. */
  hint?: string;
  /** Keyboard shortcut shown on the right. */
  shortcut?: string;
  /** Current toggle state / value, e.g. "开" / "关" / "标准". */
  state?: string;
  run: () => void;
}

interface CommandPaletteProps {
  open: boolean;
  commands: PaletteCommand[];
  onClose: () => void;
}

type PinyinModule = typeof import("../core/pinyin");
let pinyinPromise: Promise<PinyinModule> | null = null;

function loadPinyin(): Promise<PinyinModule> {
  pinyinPromise ??= import("../core/pinyin");
  return pinyinPromise;
}

export function CommandPalette({ open, commands, onClose }: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [pinyin, setPinyin] = useState<PinyinModule | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setSelectedIdx(0);
    let cancelled = false;
    loadPinyin()
      .then((mod) => {
        if (!cancelled) setPinyin(mod);
      })
      .catch(() => {
        // Literal matching stays available without the table.
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  const scorer: MatchScorer = pinyin ? pinyin.pinyinMatchScore : literalMatchScore;

  const filtered = useMemo(
    () => rankCommands(query, commands, scorer),
    [query, commands, scorer],
  );

  useEffect(() => {
    setSelectedIdx(0);
  }, [query]);

  useEffect(() => {
    if (!open) return;
    const selected = listRef.current?.querySelector(
      ".command-palette-row.selected",
    );
    if (selected && typeof selected.scrollIntoView === "function") {
      selected.scrollIntoView({ block: "nearest" });
    }
  }, [selectedIdx, filtered.length, open]);

  useEffect(() => {
    if (!open) return;
    const execute = (idx: number) => {
      const command = filtered[idx];
      if (!command) return;
      onClose();
      command.run();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (isKeyRecording()) return;
      // Never let an IME composition commit run a command.
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.key === "ArrowDown" && filtered.length > 0) {
        e.preventDefault();
        setSelectedIdx((prev) => (prev + 1) % filtered.length);
      } else if (e.key === "ArrowUp" && filtered.length > 0) {
        e.preventDefault();
        setSelectedIdx(
          (prev) => (prev - 1 + filtered.length) % filtered.length,
        );
      } else if (e.key === "Enter" && filtered.length > 0) {
        e.preventDefault();
        execute(selectedIdx);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, filtered, selectedIdx, onClose]);

  if (!open) return null;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card command-palette"
        role="dialog"
        aria-label="命令面板"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="command-palette-input">
          <Search size={15} />
          <input
            type="text"
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="输入命令、英文或拼音（如 ym / zhuti / export / pdf）..."
          />
          <span className="command-palette-kbd">
            <Command size={12} /> Esc
          </span>
        </div>
        <div className="command-palette-list" ref={listRef}>
          {filtered.length === 0 ? (
            <div className="panel-empty">没有匹配的命令</div>
          ) : (
            filtered.map((command, idx) => (
              <button
                key={command.id}
                type="button"
                className={`command-palette-row ${
                  idx === selectedIdx ? "selected" : ""
                }`}
                onMouseEnter={() => setSelectedIdx(idx)}
                onClick={() => {
                  onClose();
                  command.run();
                }}
              >
                <span className="command-palette-title">{command.title}</span>
                <span className="command-palette-meta">
                  {command.hint && (
                    <span className="command-palette-hint">{command.hint}</span>
                  )}
                  {command.state && (
                    <span className="command-palette-state">{command.state}</span>
                  )}
                  {command.shortcut && (
                    <kbd className="command-palette-shortcut">
                      {command.shortcut}
                    </kbd>
                  )}
                </span>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
