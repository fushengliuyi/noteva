import type { MutableRefObject } from "react";
import { createPortal } from "react-dom";
import type { SlashCommandItem, SlashState } from "./types";

interface SlashMenuProps {
  state: SlashState;
  commands: SlashCommandItem[];
  menuRef: MutableRefObject<HTMLDivElement | null>;
  tableSizeHint: string;
  onSelect: (cmd: SlashCommandItem) => void;
}

export function SlashMenu({
  state,
  commands,
  menuRef,
  tableSizeHint,
  onSelect,
}: SlashMenuProps) {
  return createPortal(
    state.open && commands.length > 0 ? (
      <div
        className="slash-menu"
        ref={menuRef}
        style={{
          top: state.top ?? undefined,
          bottom: state.bottom ?? undefined,
          left: state.left,
          maxHeight: state.maxHeight,
        }}
      >
        <div className="slash-menu-title">插入内容块</div>
        {commands.map((cmd, idx) => {
          const Icon = cmd.icon;
          return (
            <button
              key={cmd.id}
              type="button"
              className={`slash-menu-item ${
                idx === state.selectedIndex ? "selected" : ""
              }`}
              onMouseDown={(e) => {
                e.preventDefault();
                onSelect(cmd);
              }}
            >
              <Icon size={15} />
              <span className="slash-menu-label">{cmd.label}</span>
              <span className="slash-menu-hint">
                {cmd.id === "table" ? tableSizeHint : cmd.hint}
              </span>
            </button>
          );
        })}
      </div>
    ) : null,
    document.body,
  );
}
