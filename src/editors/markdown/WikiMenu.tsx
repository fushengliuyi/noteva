import type { MutableRefObject } from "react";
import { createPortal } from "react-dom";
import type { WorkspaceNote } from "../../types/workspace";
import type { WikiState } from "./types";

interface WikiMenuProps {
  state: WikiState;
  notes: WorkspaceNote[];
  selectedIndex: number;
  menuRef: MutableRefObject<HTMLDivElement | null>;
  onAccept: (note: WorkspaceNote) => void;
  onQueryChange: (query: string) => void;
}

export function WikiMenu({
  state,
  notes,
  selectedIndex,
  menuRef,
  onAccept,
  onQueryChange,
}: WikiMenuProps) {
  return createPortal(
    state.open ? (
      <div
        className="wiki-menu"
        ref={menuRef}
        style={{
          top: state.top ?? undefined,
          bottom: state.bottom ?? undefined,
          left: state.left,
          maxHeight: state.maxHeight,
        }}
      >
        <div className="wiki-menu-title">
          {state.mode === "embed" ? "嵌入文档" : "链接到笔记"}
        </div>
        {state.mode === "embed" && (
          <input
            className="wiki-menu-input"
            type="text"
            value={state.query}
            placeholder="过滤笔记…"
            aria-label="过滤笔记"
            autoFocus
            onChange={(event) => onQueryChange(event.target.value)}
          />
        )}
        {notes.length === 0 ? (
          <div className="wiki-menu-empty">没有匹配的笔记</div>
        ) : (
          notes.map((note, idx) => (
            <button
              key={note.relPath}
              type="button"
              className={`wiki-menu-item ${
                idx === selectedIndex ? "selected" : ""
              }`}
              onMouseDown={(e) => {
                e.preventDefault();
                onAccept(note);
              }}
            >
              <span className="wiki-menu-label">{note.title}</span>
              <span className="wiki-menu-hint">{note.relPath}</span>
            </button>
          ))
        )}
      </div>
    ) : null,
    document.body,
  );
}
