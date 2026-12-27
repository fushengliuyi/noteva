import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import { isKeyRecording } from "../../core/keyRecording";
import {
  loadRecentSlash,
  loadSlashPinyin,
  parseTableSize,
  RECENT_SLASH_KEY,
  SLASH_MENU_ESTIMATE,
  SLASH_MENU_GAP,
  SLASH_MENU_MARGIN,
  SLASH_MENU_MIN_HEIGHT,
  SLASH_MENU_WIDTH,
  type EditorInstance,
  type PinyinModule,
} from "./helpers";
import { createSlashCommands, filterSlashCommands } from "./slashCommands";
import type { SlashCommandItem, SlashState } from "./types";

export interface SlashMenuStateApi {
  slashState: SlashState;
  setSlashState: Dispatch<SetStateAction<SlashState>>;
  slashMenuRef: MutableRefObject<HTMLDivElement | null>;
  slashQueryRef: MutableRefObject<string>;
  recentSlash: string[];
  setRecentSlash: Dispatch<SetStateAction<string[]>>;
  slashPinyin: PinyinModule | null;
  setSlashPinyin: Dispatch<SetStateAction<PinyinModule | null>>;
  closeSlash: () => void;
  openSlashFromTrigger: (
    instance: EditorInstance,
    pos: number,
    rawQuery: string,
  ) => void;
}

export function useSlashMenuState(): SlashMenuStateApi {
  const slashMenuRef = useRef<HTMLDivElement | null>(null);
  const slashQueryRef = useRef("");
  const [recentSlash, setRecentSlash] = useState<string[]>(loadRecentSlash);
  const [slashPinyin, setSlashPinyin] = useState<PinyinModule | null>(null);
  const [slashState, setSlashState] = useState<SlashState>({
    open: false,
    query: "",
    top: 0,
    bottom: null,
    left: 0,
    maxHeight: 440,
    selectedIndex: 0,
    navigated: false,
    fromPlus: false,
  });
  // Read the live query from a ref so the command list can stay memoized on
  // [editor] instead of rebuilding 15 closures on every typed character.
  slashQueryRef.current = slashState.query;

  const closeSlash = () => {
    setSlashState((prev) => (prev.open ? { ...prev, open: false } : prev));
  };

  const openSlashFromTrigger = (
    instance: EditorInstance,
    pos: number,
    rawQuery: string,
  ) => {
    const coords = instance.view.coordsAtPos(pos);
    // Clamp the caret to the viewport first: programmatic edits (or a
    // scroll container that has not caught up yet) can report it outside
    // the visible window, which would park the menu off-screen.
    const caretTop = Math.max(
      SLASH_MENU_MARGIN,
      Math.min(coords.top, window.innerHeight - SLASH_MENU_MARGIN),
    );
    const caretBottom = Math.max(
      SLASH_MENU_MARGIN,
      Math.min(coords.bottom, window.innerHeight - SLASH_MENU_MARGIN),
    );
    const spaceBelow =
      window.innerHeight - SLASH_MENU_MARGIN - (caretBottom + SLASH_MENU_GAP);
    const spaceAbove = caretTop - SLASH_MENU_GAP - SLASH_MENU_MARGIN;
    // Prefer opening downward, but flip above the caret when the window is
    // too short: the list is taller than most laptop viewports.
    const openAbove =
      spaceBelow < Math.min(SLASH_MENU_ESTIMATE, SLASH_MENU_MIN_HEIGHT) &&
      spaceAbove > spaceBelow;
    const left = Math.max(
      SLASH_MENU_MARGIN,
      Math.min(
        coords.left,
        window.innerWidth - SLASH_MENU_WIDTH - SLASH_MENU_MARGIN,
      ),
    );
    setSlashState({
      open: true,
      query: rawQuery.toLowerCase(),
      top: openAbove ? null : caretBottom + SLASH_MENU_GAP,
      bottom: openAbove ? window.innerHeight - caretTop + SLASH_MENU_GAP : null,
      left,
      // The menu scrolls inside whatever room its chosen side offers.
      maxHeight: Math.max(
        96,
        Math.min(SLASH_MENU_ESTIMATE, openAbove ? spaceAbove : spaceBelow),
      ),
      selectedIndex: 0,
      navigated: false,
      fromPlus: false,
    });
  };

  // The pinyin table loads lazily the first time the slash menu opens.
  useEffect(() => {
    if (!slashState.open || slashPinyin) return;
    let cancelled = false;
    loadSlashPinyin()
      .then((mod) => {
        if (!cancelled) setSlashPinyin(mod);
      })
      .catch(() => {
        // Without the table the menu falls back to literal matching.
      });
    return () => {
      cancelled = true;
    };
  }, [slashState.open, slashPinyin]);

  // Clicking anywhere outside the slash menu dismisses it.
  useEffect(() => {
    if (!slashState.open) return;
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest(".slash-menu")) return;
      setSlashState((prev) => (prev.open ? { ...prev, open: false } : prev));
    };
    window.addEventListener("mousedown", onMouseDown, true);
    return () => window.removeEventListener("mousedown", onMouseDown, true);
  }, [slashState.open]);

  // Keep the keyboard-selected command visible inside the scrollable menu.
  useEffect(() => {
    if (!slashState.open) return;
    slashMenuRef.current
      ?.querySelector<HTMLElement>(".slash-menu-item.selected")
      ?.scrollIntoView({ block: "nearest" });
  }, [slashState.open, slashState.selectedIndex]);

  return {
    slashState,
    setSlashState,
    slashMenuRef,
    slashQueryRef,
    recentSlash,
    setRecentSlash,
    slashPinyin,
    setSlashPinyin,
    closeSlash,
    openSlashFromTrigger,
  };
}

export function useSlashCommands(
  editor: EditorInstance | null,
  editorRef: MutableRefObject<EditorInstance | null>,
  slash: SlashMenuStateApi,
  onRequestEmbed?: () => void,
) {
  const {
    slashState,
    setSlashState,
    slashQueryRef,
    recentSlash,
    setRecentSlash,
    slashPinyin,
  } = slash;

  const markSlashUsed = (id: string) => {
    setRecentSlash((prev) => {
      const next = [id, ...prev.filter((x) => x !== id)].slice(0, 5);
      try {
        localStorage.setItem(RECENT_SLASH_KEY, JSON.stringify(next));
      } catch {
        // localStorage may be unavailable; recency stays in-memory.
      }
      return next;
    });
  };

  const runSlashCommand = (cmd: SlashCommandItem) => {
    markSlashUsed(cmd.id);
    cmd.run();
  };

  const onRequestEmbedRef = useRef(onRequestEmbed);
  onRequestEmbedRef.current = onRequestEmbed;

  const slashCommands = useMemo<SlashCommandItem[]>(() => {
    if (!editor) return [];
    return createSlashCommands(
      editor,
      slashQueryRef,
      setSlashState,
      () => onRequestEmbedRef.current?.(),
    );
  }, [editor, slashQueryRef, setSlashState]);

  const filteredCommands = useMemo(() => {
    return filterSlashCommands(
      slashCommands,
      slashState.query,
      recentSlash,
      slashPinyin,
    );
  }, [slashCommands, slashState.query, recentSlash, slashPinyin]);

  // The table command's hint reflects the `/table 4x5` size typed in the query.
  const tableSizeHint = useMemo(() => {
    const size = parseTableSize(slashState.query);
    return `${size.rows}×${size.cols}`;
  }, [slashState.query]);

  useEffect(() => {
    if (!slashState.open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (isKeyRecording()) return;
      if (e.key === "Escape") {
        e.preventDefault();
        setSlashState((prev) => ({ ...prev, open: false }));
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        setSlashState((prev) => ({
          ...prev,
          navigated: true,
          selectedIndex:
            filteredCommands.length > 0
              ? (prev.selectedIndex + 1) % filteredCommands.length
              : 0,
        }));
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setSlashState((prev) => ({
          ...prev,
          navigated: true,
          selectedIndex:
            filteredCommands.length > 0
              ? (prev.selectedIndex - 1 + filteredCommands.length) %
                filteredCommands.length
              : 0,
        }));
      } else if (e.key === "Enter") {
        // Pressing Enter right after “/” creates a normal new line, unless the user
        // has explicitly moved through the menu with the arrow keys, typed a query,
        // or opened the menu from the block handle `+`.
        const query = slashState.query.trim();
        const wantsCommand =
          query.length > 0 || slashState.navigated || slashState.fromPlus;
        if (!wantsCommand || filteredCommands.length === 0) {
          const inst = editorRef.current;
          if (inst) {
            const { $from } = inst.state.selection;
            const textBefore = $from.parent.textBetween(
              0,
              $from.parentOffset,
              undefined,
              "￼",
            );
            const trigger = textBefore.match(/\/([a-zA-Z0-9一-龥\s×*]*)$/);
            if (trigger) {
              const from = $from.pos - trigger[0].length;
              inst.chain().focus().deleteRange({ from, to: $from.pos }).run();
            }
          }
          setSlashState((prev) => ({ ...prev, open: false }));
          return; // let ProseMirror split the paragraph
        }
        e.preventDefault();
        const cmd = filteredCommands[slashState.selectedIndex];
        if (cmd) runSlashCommand(cmd);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    slashState.open,
    slashState.selectedIndex,
    slashState.query,
    slashState.fromPlus,
    filteredCommands,
  ]);

  return {
    slashCommands,
    filteredCommands,
    tableSizeHint,
    runSlashCommand,
  };
}
