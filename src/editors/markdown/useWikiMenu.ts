import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from "react";
import { isKeyRecording } from "../../core/keyRecording";
import { TextSelection } from "@tiptap/pm/state";
import {
  filterWikiNotes,
  formatWikiLink,
  matchWikiTrigger,
} from "../../core/wikiLinks";
import { formatNoteEmbed } from "../../core/noteEmbed";
import type { WorkspaceNote } from "../../types/workspace";
import { buildNoteEmbedTransaction } from "./wikiInsert";
import {
  EMPTY_WORKSPACE_NOTES,
  WIKI_MENU_ESTIMATE,
  WIKI_MENU_GAP,
  WIKI_MENU_MARGIN,
  WIKI_MENU_MIN_HEIGHT,
  WIKI_MENU_WIDTH,
  type EditorInstance,
} from "./helpers";
import type { WikiState } from "./types";

export function useWikiMenu(
  editorRef: MutableRefObject<EditorInstance | null>,
  workspaceNotes: WorkspaceNote[] | undefined,
  closeSlash: () => void,
) {
  const workspaceNotesRef = useRef<WorkspaceNote[]>(
    workspaceNotes ?? EMPTY_WORKSPACE_NOTES,
  );
  workspaceNotesRef.current = workspaceNotes ?? EMPTY_WORKSPACE_NOTES;
  const wikiMenuRef = useRef<HTMLDivElement | null>(null);
  const [wikiState, setWikiState] = useState<WikiState>({
    open: false,
    mode: "link",
    query: "",
    from: 0,
    to: 0,
    top: 0,
    bottom: null,
    left: 0,
    maxHeight: WIKI_MENU_ESTIMATE,
    selectedIndex: 0,
  });

  const closeWiki = () => {
    setWikiState((prev) => (prev.open ? { ...prev, open: false } : prev));
  };

  const setWikiQuery = (query: string) => {
    setWikiState((prev) =>
      prev.open && prev.mode === "embed"
        ? { ...prev, query, selectedIndex: 0 }
        : prev,
    );
  };

  const filteredWikiNotes = useMemo(() => {
    const notes = workspaceNotes ?? EMPTY_WORKSPACE_NOTES;
    return filterWikiNotes(notes, wikiState.query);
  }, [workspaceNotes, wikiState.query]);
  const wikiSelectedIndex =
    filteredWikiNotes.length === 0
      ? 0
      : Math.min(wikiState.selectedIndex, filteredWikiNotes.length - 1);

  /**
   * Position and open the wiki-link picker from the latest `[[query` text; when
   * no trigger matches, close any open picker and return false.
   */
  const syncWikiTrigger = (
    instance: EditorInstance,
    $from: { pos: number },
    textBefore: string,
  ): boolean => {
    // `[[query` opens the wiki-link picker for notes in the open folder.
    const wikiTrigger = matchWikiTrigger(textBefore);
    if (wikiTrigger && workspaceNotesRef.current.length > 0) {
      const coords = instance.view.coordsAtPos($from.pos);
      const caretTop = Math.max(
        WIKI_MENU_MARGIN,
        Math.min(coords.top, window.innerHeight - WIKI_MENU_MARGIN),
      );
      const caretBottom = Math.max(
        WIKI_MENU_MARGIN,
        Math.min(coords.bottom, window.innerHeight - WIKI_MENU_MARGIN),
      );
      const spaceBelow =
        window.innerHeight - WIKI_MENU_MARGIN - (caretBottom + WIKI_MENU_GAP);
      const spaceAbove = caretTop - WIKI_MENU_GAP - WIKI_MENU_MARGIN;
      const openAbove =
        spaceBelow < Math.min(WIKI_MENU_ESTIMATE, WIKI_MENU_MIN_HEIGHT) &&
        spaceAbove > spaceBelow;
      const left = Math.max(
        WIKI_MENU_MARGIN,
        Math.min(
          coords.left,
          window.innerWidth - WIKI_MENU_WIDTH - WIKI_MENU_MARGIN,
        ),
      );
      const query = wikiTrigger.query.toLowerCase();
      closeSlash();
      setWikiState((prev) => ({
        open: true,
        mode: "link",
        query,
        from: $from.pos - wikiTrigger.length,
        to: $from.pos,
        top: openAbove ? null : caretBottom + WIKI_MENU_GAP,
        bottom: openAbove
          ? window.innerHeight - caretTop + WIKI_MENU_GAP
          : null,
        left,
        maxHeight: Math.max(
          96,
          Math.min(WIKI_MENU_ESTIMATE, openAbove ? spaceAbove : spaceBelow),
        ),
        selectedIndex:
          prev.open && prev.query === query ? prev.selectedIndex : 0,
      }));
      return true;
    }
    closeWiki();
    return false;
  };

  /** Open the picker at the caret in embed mode (after `/嵌入文档` removed its trigger). */
  const openWikiEmbedPicker = (instance: EditorInstance) => {
    const { $from } = instance.state.selection;
    const coords = instance.view.coordsAtPos($from.pos);
    const caretTop = Math.max(
      WIKI_MENU_MARGIN,
      Math.min(coords.top, window.innerHeight - WIKI_MENU_MARGIN),
    );
    const caretBottom = Math.max(
      WIKI_MENU_MARGIN,
      Math.min(coords.bottom, window.innerHeight - WIKI_MENU_MARGIN),
    );
    const spaceBelow =
      window.innerHeight - WIKI_MENU_MARGIN - (caretBottom + WIKI_MENU_GAP);
    const spaceAbove = caretTop - WIKI_MENU_GAP - WIKI_MENU_MARGIN;
    const openAbove =
      spaceBelow < Math.min(WIKI_MENU_ESTIMATE, WIKI_MENU_MIN_HEIGHT) &&
      spaceAbove > spaceBelow;
    const left = Math.max(
      WIKI_MENU_MARGIN,
      Math.min(
        coords.left,
        window.innerWidth - WIKI_MENU_WIDTH - WIKI_MENU_MARGIN,
      ),
    );
    closeSlash();
    setWikiState({
      open: true,
      mode: "embed",
      query: "",
      from: $from.pos,
      to: $from.pos,
      top: openAbove ? null : caretBottom + WIKI_MENU_GAP,
      bottom: openAbove
        ? window.innerHeight - caretTop + WIKI_MENU_GAP
        : null,
      left,
      maxHeight: Math.max(
        96,
        Math.min(WIKI_MENU_ESTIMATE, openAbove ? spaceAbove : spaceBelow),
      ),
      selectedIndex: 0,
    });
  };

  // Replace the live `[[query` trigger at the caret with `[[note title]]`.
  const acceptWikiNote = (note: WorkspaceNote) => {
    const inst = editorRef.current;
    if (!inst) return;
    const { state, view } = inst;
    const { $from } = state.selection;
    const blockName = $from.parent.type.name;
    const editableBlock =
      blockName === "paragraph" || blockName === "heading";
    const textBefore = editableBlock
      ? $from.parent.textBetween(0, $from.parentOffset, undefined, "￼")
      : "";
    const embed = wikiState.mode === "embed";
    // Link mode tracks `[[query` live; embed mode must use the recorded
    // trigger range, otherwise `[[docs` earlier in the paragraph gets eaten.
    const trigger =
      !embed && editableBlock ? matchWikiTrigger(textBefore) : null;
    const from = trigger ? $from.pos - trigger.length : wikiState.from;
    const to = trigger ? $from.pos : wikiState.to;
    if (from < 0 || to < from || to > state.doc.content.size) {
      setWikiState((prev) => ({ ...prev, open: false }));
      return;
    }
    if (embed) {
      const embedTr = buildNoteEmbedTransaction(state, from, to, note.title);
      if (embedTr) {
        view.dispatch(embedTr.scrollIntoView());
        inst.commands.focus();
        setWikiState((prev) => ({ ...prev, open: false }));
        return;
      }
    }
    const insert = embed ? formatNoteEmbed(note.title) : formatWikiLink(note);
    const tr = state.tr.insertText(insert, from, to);
    tr.setSelection(
      TextSelection.create(
        tr.doc,
        Math.min(from + insert.length, tr.doc.content.size),
      ),
    );
    view.dispatch(tr.scrollIntoView());
    inst.commands.focus();
    setWikiState((prev) => ({ ...prev, open: false }));
  };

  // Clicking anywhere outside the wiki menu dismisses it.
  useEffect(() => {
    if (!wikiState.open) return;
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest(".wiki-menu")) return;
      setWikiState((prev) => (prev.open ? { ...prev, open: false } : prev));
    };
    window.addEventListener("mousedown", onMouseDown, true);
    return () => window.removeEventListener("mousedown", onMouseDown, true);
  }, [wikiState.open]);

  useEffect(() => {
    if (!wikiState.open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (isKeyRecording()) return;
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        const active = document.activeElement;
        if (active instanceof Element && active.closest(".wiki-menu")) {
          editorRef.current?.commands.focus();
        }
        setWikiState((prev) => ({ ...prev, open: false }));
        return;
      }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        if (filteredWikiNotes.length === 0) return;
        e.preventDefault();
        e.stopPropagation();
        const delta = e.key === "ArrowDown" ? 1 : -1;
        setWikiState((prev) => {
          const current =
            filteredWikiNotes.length === 0
              ? 0
              : Math.min(prev.selectedIndex, filteredWikiNotes.length - 1);
          return {
            ...prev,
            selectedIndex:
              (current + delta + filteredWikiNotes.length) %
              filteredWikiNotes.length,
          };
        });
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        const note = filteredWikiNotes[wikiSelectedIndex];
        if (!note) return;
        e.preventDefault();
        e.stopPropagation();
        acceptWikiNote(note);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    wikiState.open,
    wikiState.selectedIndex,
    wikiState.from,
    wikiState.to,
    filteredWikiNotes,
    wikiSelectedIndex,
  ]);

  // Keep the keyboard-selected wiki note visible inside its scroll box.
  useEffect(() => {
    if (!wikiState.open) return;
    wikiMenuRef.current
      ?.querySelector<HTMLElement>(".wiki-menu-item.selected")
      ?.scrollIntoView({ block: "nearest" });
  }, [wikiState.open, wikiSelectedIndex]);

  return {
    wikiState,
    setWikiState,
    setWikiQuery,
    closeWiki,
    openWikiEmbedPicker,
    filteredWikiNotes,
    wikiSelectedIndex,
    wikiMenuRef,
    syncWikiTrigger,
    acceptWikiNote,
  };
}
